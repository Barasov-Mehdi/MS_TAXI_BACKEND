/** Növbəni və canlı mövqeləri AYNA-ya göndərir (yalnız lider server, yalnız live rejimi). */
const { AynaEvent, Driver, Order } = require('../../models');
const live = require('../liveLocation.service');
const cfg = require('./config');
const format = require('./format');
const regions = require('./regions');
const { post } = require('./transport');

const BATCH = 100;
const LOCATION_BATCH = 500;
const MAX_BACKOFF_MS = 10 * 60_000;
const info = { lastSentAt: null, lastError: null, lastErrorAt: null, locationsAt: null, locations: 0 };

const backoff = (n) => Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(n, 8));
const note = (e) => {
  info.lastError = e.message;
  info.lastErrorAt = new Date();
};

const markSent = (rows) => AynaEvent.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { state: 'SENT', sentAt: new Date(), error: null } });

/** AYNA-ya boş kimlik getmir: nişan, vəsiqə və VÖEN hamısı dolu olmalıdır. */
const complete = (x) => !!(x.vehicle.plate && x.driver.licenseNo && x.carrier.voen);
const INCOMPLETE = 'INCOMPLETE';

async function sendRows(kind, allRows) {
  let rows = allRows;
  try {
    const built = await format.build(rows);
    const missing = rows.filter((_, i) => !complete(built[i]));
    if (missing.length) {
      // Silinmir: paneldə görünür, sənəd doldurulub "Yenidən göndər" basılanda gedir
      await AynaEvent.updateMany({ _id: { $in: missing.map((r) => r._id) } }, { $set: { state: 'FAILED', error: INCOMPLETE } });
      rows = rows.filter((_, i) => complete(built[i]));
      if (!rows.length) return true;
    }
    await post(kind, { events: built.filter(complete) });
    await markSent(rows);
    info.lastSentAt = new Date();
    return true;
  } catch (e) {
    // Paketdə bir səhv sətir hamısını saxlamasın: paket yarıya bölünür, səhv sətir tək qalanda FAILED olur
    if (e.permanent && rows.length > 1) {
      const m = Math.floor(rows.length / 2);
      const a = await sendRows(kind, rows.slice(0, m));
      const b = await sendRows(kind, rows.slice(m));
      return a && b;
    }
    note(e);
    const now = Date.now();
    await AynaEvent.bulkWrite(rows.map((r) => ({
      updateOne: {
        filter: { _id: r._id },
        update: {
          $set: { state: e.permanent ? 'FAILED' : 'PENDING', error: String(e.message).slice(0, 500), nextAt: new Date(now + backoff(r.attempts)) },
          $inc: { attempts: 1 },
        },
      },
    })));
    return false;
  }
}

/** Vaxtı çatmış hadisələri göndərir. Şəbəkə xətasında dayanır (növbəti dövrdə davam). */
async function flush(max = 50) {
  let sent = 0;
  for (let i = 0; i < max; i += 1) {
    const rows = await AynaEvent.find({ state: 'PENDING', nextAt: { $lte: new Date() } }).sort({ _id: 1 }).limit(BATCH).lean();
    if (!rows.length) return sent;
    for (const kind of ['order', 'vehicle', 'work']) {
      const part = rows.filter((r) => r.kind === kind);
      if (part.length && !(await sendRows(kind, part))) return sent;
      sent += part.length;
    }
  }
  return sent;
}

/** Onlayn avtomobillərin mövqeyi, sürəti və statusu (bənd 7, 8). */
async function snapshot() {
  const online = await Driver.find({ isOnline: true, connectionLostAt: null }).select('currentOrderId cityId location locationMeta locationFixAt').lean();
  if (!online.length) return [];
  // Yalnız tələbin tətbiq olunduğu bölgələr (sürücünün yeri / bölgəsi və ya apardığı sifariş)
  const [byPlace, trips] = await Promise.all([
    regions.driversInScope(online),
    Order.find({ _id: { $in: online.map((d) => d.currentOrderId).filter(Boolean) } }).select('cityId pickup driverId').lean().then((l) => regions.ordersInScope(l)),
  ]);
  const drivers = online.filter((d) => byPlace.has(String(d._id)) || trips.has(String(d.currentOrderId)));
  if (!drivers.length) return [];
  const [who, pos, orders] = await Promise.all([
    format.identities(drivers.map((d) => d._id)),
    live.ready() ? live.getMany(drivers.map((d) => d._id)) : new Map(),
    Order.find({ _id: { $in: drivers.map((d) => d.currentOrderId).filter(Boolean) } }).select('status').lean(),
  ]);
  const status = new Map(orders.map((o) => [String(o._id), o.status]));
  return drivers.map((d) => {
    const p = pos.get(String(d._id));
    const c = (d.location && d.location.coordinates) || [];
    const lat = p ? p.lat : c[1];
    const lng = p ? p.lng : c[0];
    if (!lat || !lng) return null;
    const speed = p ? p.speed : d.locationMeta && d.locationMeta.speed;
    const at = p ? p.fixAt || p.updatedAt : d.locationFixAt;
    return {
      ...format.party(who.get(String(d._id))),
      orderId: d.currentOrderId ? String(d.currentOrderId) : null,
      status: format.vehicleStatus({ isOnline: true, currentOrderId: d.currentOrderId }, status.get(String(d.currentOrderId))),
      lat,
      lng,
      speedKmh: Number.isFinite(speed) && speed >= 0 ? Math.round(speed * 3.6) : null,
      heading: (p ? p.heading : d.locationMeta && d.locationMeta.heading) ?? null,
      at: at ? new Date(at).toISOString() : null,
    };
  }).filter(Boolean);
}

async function sendLocations() {
  const rows = (await snapshot()).filter(complete);
  for (let i = 0; i < rows.length; i += LOCATION_BATCH) await post('location', { at: new Date().toISOString(), vehicles: rows.slice(i, i + LOCATION_BATCH) });
  info.locationsAt = new Date();
  info.locations = rows.length;
}

const timers = [];
/** Dövr bitməmiş növbəti başlamır. */
function every(ms, fn) {
  let stopped = false;
  let t = null;
  const next = () => {
    if (stopped) return;
    t = setTimeout(async () => {
      try { await fn(); } catch (e) { note(e); }
      next();
    }, ms());
    if (t.unref) t.unref();
  };
  next();
  timers.push(() => { stopped = true; clearTimeout(t); });
}
function start({ isLeader }) {
  const on = () => isLeader() && cfg.mode() === 'live';
  every(() => 1000, async () => on() && flush());
  // Mövqe köhnələndə mənasızdır: alınmasa növbəti dövrdə təzəsi gedir (növbəyə yazılmır)
  every(() => cfg.locationMs(), async () => on() && sendLocations());
}
const stop = () => timers.splice(0).forEach((f) => f());

module.exports = { INCOMPLETE, complete, start, stop, flush, snapshot, sendLocations, info };
