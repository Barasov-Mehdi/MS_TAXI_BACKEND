/**
 * Hadisələrin tutulması — YALNIZ lider serverdə, Mongo dəyişiklik axını (change stream) ilə.
 *
 * Niyə axın: sürücünün statusu və sifariş onlarla yerdən dəyişir (tətbiq, dispatch, admin, avtomatik işlər). Axın hamısını
 * tutur və sifariş verməyi / qəbul etməyi YAVAŞLATMIR. Axının yeri (token) bazada saxlanılır: server yenidən başlayanda və
 * ya lider dəyişəndə qaldığı yerdən davam edir. Token köhnəlibsə (uzun fasilə) reconcile() boşluğu tarixçədən doldurur.
 */
const mongoose = require('mongoose');
const { Driver, Order, OrderStatusHistory, AynaEvent, AynaVehicleState, DriverWorkPeriod } = require('../../models');
const cfg = require('./config');
const regions = require('./regions');
const { officialStatus, vehicleStatus } = require('./format');

// Ayrı kolleksiya: ayarlar (SystemSetting) hər dəyişəndə bütün serverlərin ayar keşi silinir, token isə tez-tez yazılır
const stateCol = () => mongoose.connection.collection('ayna_state');
const readState = () => stateCol().findOne({ _id: 'stream' });
const DRIVER_FIELDS = ['isOnline', 'currentOrderId'];
const isDup = (e) => !!e && (e.code === 11000 || (Array.isArray(e.writeErrors) && e.writeErrors.every((w) => (w.err || w).code === 11000)));

/** Növbəyə yaz (yalnız live rejimində; eyni key ikinci dəfə yazılmır). */
async function enqueue(rows) {
  if (!rows.length || cfg.mode() !== 'live') return 0;
  try {
    const r = await AynaEvent.insertMany(rows, { ordered: false, rawResult: true });
    return r.insertedCount || 0;
  } catch (e) {
    if (!isDup(e)) throw e;
    return (e.result && (e.result.insertedCount ?? e.result.nInserted)) || 0;
  }
}

// ---------------------------------------------------------------- sifariş

/** İstifadəçi → sürücü id-si (dəyişmir, yaddaşda saxlanılır). */
const driverOf = new Map();
async function driverByUser(userId) {
  const k = String(userId);
  if (!driverOf.has(k)) {
    const d = await Driver.findOne({ userId }).select('_id').lean();
    if (!d) return null;
    if (driverOf.size > 50_000) driverOf.clear();
    driverOf.set(k, d._id);
  }
  return driverOf.get(k);
}

/**
 * Status tarixçəsinin sətri → hadisə. Addımı sürücü atıbsa hadisə ONUNDUR: sonradan imtina edibsə və ya sifariş başqasına
 * keçibsə, sifarişdə artıq başqa sürücü (və ya heç kim) yazılı olur.
 */
async function orderRow(h, order) {
  const status = officialStatus(h);
  if (!status) return null;
  const driverId = (h.actorRole === 'DRIVER' && h.actorId && (await driverByUser(h.actorId)))
    || (order && h.toStatus !== 'SEARCHING_DRIVER' ? order.driverId : null);
  return { kind: 'order', key: `o:${h._id}`, at: h.createdAt, driverId, orderId: h.orderId, data: { status } };
}

// ---------------------------------------------------------------- avtomobil və iş vaxtı

/** İş vaxtı həmişə bazaya yazılır, AYNA-ya yalnız məcburi bölgənin sürücüsü üçün gedir. */
async function enqueueWork(driverId, rows) {
  if (cfg.mode() === 'live' && (await regions.driverIdsInScope([driverId])).size) await enqueue(rows);
}

/** İş vaxtı: onlayn → açılır, oflayn → bağlanır. Aradakı müddət istirahət kimi göndərilir. */
async function syncWork(driver, at) {
  const prev = await DriverWorkPeriod.findOne({ driverId: driver._id }).sort({ startAt: -1 }).lean();
  const open = prev && !prev.endAt ? prev : null;
  if (driver.isOnline && !open) {
    const startAt = driver.onlineSince || at;
    if (prev && prev.startAt >= new Date(startAt)) return; // axın təkrar oxunur: bu iş vaxtı artıq yazılıb
    try {
      await DriverWorkPeriod.create({ driverId: driver._id, startAt });
    } catch (e) {
      if (isDup(e)) return; // başqa hadisə artıq açıb
      throw e;
    }
    const t = new Date(startAt).getTime();
    const rows = [{ kind: 'work', key: `w:${driver._id}:${t}:s`, at: startAt, driverId: driver._id, data: { period: 'WORK', startAt, endAt: null } }];
    if (prev && prev.endAt) rows.push({ kind: 'work', key: `r:${driver._id}:${t}:e`, at: startAt, driverId: driver._id, data: { period: 'REST', startAt: prev.endAt, endAt: startAt } });
    await enqueueWork(driver._id, rows);
  } else if (!driver.isOnline && open) {
    if (open.startAt - new Date(at) > 5000) return; // köhnə hadisə (axın təkrar oxunur)
    const endAt = new Date(Math.max(new Date(open.startAt).getTime(), new Date(at).getTime()));
    const r = await DriverWorkPeriod.updateOne({ _id: open._id, endAt: null }, { $set: { endAt, endReason: driver.offlineReason || null } });
    if (!r.modifiedCount) return;
    const t = new Date(open.startAt).getTime();
    await enqueueWork(driver._id, [
      { kind: 'work', key: `w:${driver._id}:${t}:e`, at: endAt, driverId: driver._id, data: { period: 'WORK', startAt: open.startAt, endAt } },
      { kind: 'work', key: `r:${driver._id}:${endAt.getTime()}:s`, at: endAt, driverId: driver._id, data: { period: 'REST', startAt: endAt, endAt: null } },
    ]);
  }
}

/**
 * Avtomobillərin statusu (dəyişəni hadisə olur). Bütün dəstə bir neçə sorğu ilə işlənir: hər sürücü üçün ayrıca sorğu
 * edildikdə lider serverdə sifariş axını nəzərə çarpacaq qədər yavaşlayırdı (yük testi, dekabr 2026).
 * @param {Map<string, Date>} at  driverId → dəyişmə vaxtı
 */
async function refreshVehicles(at) {
  if (!at.size || cfg.mode() !== 'live') return;
  const ids = [...at.keys()];
  const [drivers, states] = await Promise.all([
    Driver.find({ _id: { $in: ids } }).select('isOnline currentOrderId cityId location').lean(),
    AynaVehicleState.find({ _id: { $in: ids } }).lean(),
  ]);
  const orderIds = drivers.map((d) => d.currentOrderId).filter(Boolean);
  const orders = orderIds.length ? await Order.find({ _id: { $in: orderIds } }).select('status cityId pickup driverId').lean() : [];
  const statusOf = new Map(orders.map((o) => [String(o._id), o.status]));
  const old = new Map(states.map((x) => [String(x._id), x.status]));
  const changed = drivers
    .map((d) => ({ d, status: vehicleStatus(d, statusOf.get(String(d.currentOrderId))) }))
    .filter((x) => old.get(String(x.d._id)) !== x.status);
  if (!changed.length) return;
  // Məcburi bölgə: sürücünün özü oradadır və ya oradan götürülən sifarişi aparır
  const byPlace = await regions.driversInScope(changed.map((x) => x.d));
  const busy = new Set(changed.filter((x) => !byPlace.has(String(x.d._id))).map((x) => String(x.d.currentOrderId)));
  const byOrder = busy.size ? await regions.ordersInScope(orders.filter((o) => busy.has(String(o._id)))) : new Set();
  const rows = changed.filter((x) => byPlace.has(String(x.d._id)) || byOrder.has(String(x.d.currentOrderId)));
  if (!rows.length) return;
  const time = (x) => at.get(String(x.d._id));
  await enqueue(rows.map((x) => ({ kind: 'vehicle', key: `v:${x.d._id}:${new Date(time(x)).getTime()}:${x.status}`, at: time(x), driverId: x.d._id, data: { status: x.status } })));
  await AynaVehicleState.bulkWrite(rows.map((x) => ({ updateOne: { filter: { _id: x.d._id }, update: { $set: { status: x.status, at: time(x) } }, upsert: true } })), { ordered: false });
}

// ---------------------------------------------------------------- axın

let stream = null;
let running = false;
let retryTimer = null;
let pending = []; // axından oxunub hələ işlənməyən hadisələr
let working = null;
let savedAt = 0;
const info = { open: false, lastEventAt: null, error: null };

const saveToken = (token) => stateCol().updateOne({ _id: 'stream' }, { $set: { token, at: new Date() } }, { upsert: true });

const pipeline = () => [
  {
    $match: {
      $or: [
        { 'ns.coll': OrderStatusHistory.collection.name, operationType: 'insert' },
        {
          'ns.coll': Driver.collection.name,
          operationType: 'update',
          $or: DRIVER_FIELDS.map((f) => ({ [`updateDescription.updatedFields.${f}`]: { $exists: true } })),
        },
      ],
    },
  },
  { $project: { ns: 1, operationType: 1, documentKey: 1, wallTime: 1, clusterTime: 1, fullDocument: 1, 'updateDescription.updatedFields.isOnline': 1, 'updateDescription.updatedFields.onlineSince': 1, 'updateDescription.updatedFields.offlineReason': 1 } },
];

const timeOf = (ev) => ev.wallTime || (ev.clusterTime && ev.clusterTime.high ? new Date(ev.clusterTime.high * 1000) : new Date());

/** Tarixçə sətirləri → növbəyə yazılır. Qaytarır: yeni hadisə sayı + toxunulan sürücülər (id → vaxt). */
async function enqueueHistory(rows) {
  const need = cfg.mode() === 'live' ? rows.filter(officialStatus) : [];
  const drivers = new Map();
  if (!need.length) return { n: 0, drivers };
  const orders = new Map((await Order.find({ _id: { $in: need.map((h) => h.orderId) } }).select('driverId cityId pickup').lean()).map((o) => [String(o._id), o]));
  const scope = await regions.ordersInScope([...orders.values()]);
  const evs = [];
  for (const h of need) {
    if (!scope.has(String(h.orderId))) continue;
    const row = await orderRow(h, orders.get(String(h.orderId)));
    evs.push(row);
    if (row.driverId) drivers.set(String(row.driverId), row.at);
  }
  return { n: await enqueue(evs), drivers };
}

const PARALLEL = 10;
const GATHER_MS = 500;
async function each(list, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, async () => {
    while (i < list.length) await fn(list[i++]);
  }));
}

/** Bir dəstə hadisə. Müxtəlif sürücülər paralel, eyni sürücünün hadisələri ardıcıl işlənir. */
async function handleBatch(batch) {
  const { drivers } = await enqueueHistory(batch.filter((e) => e.fullDocument && e.ns.coll === OrderStatusHistory.collection.name).map((e) => e.fullDocument));
  const online = new Map(); // driverId → onlayn / oflayn keçidləri (dəqiq vaxtı ilə)
  for (const e of batch) {
    if (e.ns.coll !== Driver.collection.name) continue;
    const id = String(e.documentKey._id);
    drivers.set(id, timeOf(e));
    const f = (e.updateDescription && e.updateDescription.updatedFields) || {};
    if (typeof f.isOnline === 'boolean') online.set(id, [...(online.get(id) || []), { at: timeOf(e), d: { _id: e.documentKey._id, ...f } }]);
  }
  await each([...online.values()], async (steps) => {
    for (const x of steps) await syncWork(x.d, x.at);
  });
  await refreshVehicles(drivers);
  info.lastEventAt = new Date();
}

/**
 * Boşluğu doldurur: axın işləməyən vaxtın sifariş hadisələri tarixçədən götürülür, sürücülərin vəziyyəti yoxlanılır.
 * İlk dəfə (since yoxdur) yalnız sürücülərin hazırkı vəziyyəti yazılır.
 */
async function reconcile(since) {
  let n = 0;
  if (since) n = await backfillOrders(since);
  const open = await DriverWorkPeriod.find({ endAt: null }).distinct('driverId');
  let last = null;
  for (;;) {
    const q = { $or: [{ isOnline: true }, { _id: { $in: open } }] };
    const rows = await Driver.find(last ? { $and: [q, { _id: { $gt: last } }] } : q).sort({ _id: 1 }).limit(500).select('isOnline onlineSince offlineReason').lean();
    if (!rows.length) break;
    last = rows[rows.length - 1]._id;
    const now = new Date();
    await each(rows, (d) => syncWork(d, now));
    await refreshVehicles(new Map(rows.map((d) => [String(d._id), now])));
  }
  return n;
}

/** Bu tarixdən sonrakı sifariş statuslarını növbəyə yazır (təkrar yazılanlar atlanır). */
async function backfillOrders(since, until = new Date()) {
  const oid = (d) => mongoose.Types.ObjectId.createFromTime(Math.floor(new Date(d).getTime() / 1000));
  let last = oid(since);
  const end = oid(new Date(new Date(until).getTime() + 1000));
  let n = 0;
  for (;;) {
    const rows = await OrderStatusHistory.find({ _id: { $gt: last, $lt: end } }).sort({ _id: 1 }).limit(500).lean();
    if (!rows.length) return n;
    last = rows[rows.length - 1]._id;
    n += (await enqueueHistory(rows)).n;
  }
}

async function open() {
  if (!running || stream) return;
  try {
    const v = await readState();
    if (!v || !v.token) {
      // Əvvəl axın açılır, sonra vəziyyət oxunur: arada heç nə itmir
      stream = mongoose.connection.db.watch(pipeline());
      await stream.tryNext();
      await saveToken(stream.resumeToken);
      await reconcile(v && v.at);
    } else {
      stream = mongoose.connection.db.watch(pipeline(), { resumeAfter: v.token });
    }
    info.open = true;
    info.error = null;
    loop(stream);
  } catch (e) {
    await fail(e);
  }
}

/** Oxuyan: hadisələri yığır. Boşdursa tryNext ~1 san gözləyib null qaytarır. */
async function loop(s) {
  savedAt = 0;
  pending = [];
  try {
    while (running && stream === s) {
      const ev = await s.tryNext();
      if (ev) {
        pending.push(ev);
        if (!working) working = work(s).finally(() => { working = null; });
        if (pending.length >= 2000) await working; // yaddaş dolmasın
      } else if (!working && !pending.length && s.resumeToken && Date.now() - savedAt > 30_000) {
        savedAt = Date.now();
        await saveToken(s.resumeToken);
      }
    }
  } catch (e) {
    if (stream === s) await fail(e);
  }
}

/** İşləyən. Token YALNIZ dəstə işləndikdən sonra yazılır: proses ortada dayansa hadisələr təkrar gəlir (key təkrarı atır). */
async function work(s) {
  try {
    while (pending.length && stream === s) {
      if (pending.length < 200) await new Promise((r) => { setTimeout(r, GATHER_MS); }); // tək-tək yox, dəstə ilə
      const batch = pending.splice(0, 200);
      await handleBatch(batch);
      if (Date.now() - savedAt > 1000 || !pending.length) {
        savedAt = Date.now();
        await saveToken(batch[batch.length - 1]._id);
      }
    }
  } catch (e) {
    if (stream === s) await fail(e);
  }
}

async function fail(e) {
  const s = stream;
  stream = null;
  info.open = false;
  info.error = (e && e.message) || String(e);
  if (s) await s.close().catch(() => {});
  if (!running) return;
  console.error('[ayna] axın dayandı, 5 san sonra yenidən:', info.error);
  // Token artıq etibarsızdır (oplog keçib): növbəti açılışda boşluq tarixçədən doldurulur
  if (e && (e.code === 286 || e.code === 280 || e.code === 260 || e.hasErrorLabel?.('NonResumableChangeStreamError'))) {
    await stateCol().updateOne({ _id: 'stream' }, { $set: { token: null } }).catch(() => {});
  }
  retryTimer = setTimeout(open, 5000);
  if (retryTimer.unref) retryTimer.unref();
}

async function start() {
  if (running) return;
  running = true;
  await open();
}
async function stop() {
  running = false;
  clearTimeout(retryTimer);
  const s = stream;
  stream = null;
  info.open = false;
  if (working) await working;
  if (s) await s.close().catch(() => {});
}

module.exports = { start, stop, info, orderRow, syncWork, refreshVehicles, handleBatch, reconcile, backfillOrders, readState };
