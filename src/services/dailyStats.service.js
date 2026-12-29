/**
 * Admin hesabatları üçün günlük xülasə (DriverDailyStat) — qurulması və oxunması.
 *
 * Qayda:
 *  - Bitmiş Bakı günü bir dəfə TripEarning-dən toplanır (rollupDay) və "hazır" işarələnir (daily_rollup_meta).
 *    Əməliyyat idempotentdir: gün tam yenidən hesablanır, artıq qeydlər silinir.
 *  - Dünən gecə yarısından sonra bir neçə dəqiqə gec yazıla bilən qeydlər üçün dünən HƏR dövrdə yenidən toplanır
 *    (ROLLUP_REFRESH_DAYS, default 2: bu gün yox, dünən və srağagün).
 *  - Hesabat: aralığın tam, "hazır" günləri xülasədən; qalan hissə (bu gün, qismən günlər, hazır olmayan günlər)
 *    canlı TripEarning-dən. Nəticə canlı hesablamaya tam bərabərdir (test: audit-daily-stats.test.js).
 */
const mongoose = require('mongoose');
const { TripEarning, DriverDailyStat } = require('../models');

const DAY_MS = 86400000;
const OFFSET_MS = 4 * 3600 * 1000; // Bakı, yay vaxtı yoxdur
const META = () => mongoose.connection.collection('daily_rollup_meta');

const dayStart = (d) => {
  const local = new Date(new Date(d).getTime() + OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - OFFSET_MS);
};
const dayKey = (d) => new Date(new Date(d).getTime() + OFFSET_MS).toISOString().slice(0, 10);
const dayFromKey = (k) => new Date(`${k}T00:00:00+04:00`);

/** Bir Bakı gününü TripEarning-dən yenidən toplayır (idempotent). */
async function rollupDay(key) {
  const start = dayFromKey(key);
  const end = new Date(start.getTime() + DAY_MS);
  if (end > dayStart(new Date())) throw new Error(`rollupDay: ${key} hələ bitməyib`);
  const rows = await TripEarning.aggregate([
    { $match: { completedAt: { $gte: start, $lt: end } } },
    {
      $group: {
        _id: '$driverId',
        trips: { $sum: 1 },
        grossMinor: { $sum: '$grossMinor' },
        commissionMinor: { $sum: { $ifNull: ['$commissionMinor', 0] } },
        netMinor: { $sum: '$netMinor' },
        distanceMeters: { $sum: { $ifNull: ['$distanceMeters', 0] } },
      },
    },
  ]).allowDiskUse(true);
  const ids = [];
  for (let i = 0; i < rows.length; i += 1000) {
    const ops = rows.slice(i, i + 1000).map((r) => {
      const _id = `${r._id}:${key}`;
      ids.push(_id);
      return {
        replaceOne: {
          filter: { _id },
          replacement: { _id, driverId: r._id, day: key, trips: r.trips, grossMinor: r.grossMinor, commissionMinor: r.commissionMinor, netMinor: r.netMinor, distanceMeters: r.distanceMeters, updatedAt: new Date() },
          upsert: true,
        },
      };
    });
    // eslint-disable-next-line no-await-in-loop
    await DriverDailyStat.bulkWrite(ops, { ordered: false });
  }
  // Bu gündə artıq qazancı qalmayan sürücülərin köhnə qeydi (məs. qeyd düzəldilib) silinir
  await DriverDailyStat.deleteMany({ day: key, _id: { $nin: ids } });
  await META().updateOne({ _id: key }, { $set: { rolledAt: new Date(), drivers: rows.length } }, { upsert: true });
  return rows.length;
}

/** Hazır (toplanmış) günlərin siyahısı [fromKey, toKey] aralığında. */
async function rolledDays(fromKey, toKey) {
  const docs = await META().find({ _id: { $gte: fromKey, $lte: toKey } }).project({ _id: 1 }).toArray();
  return new Set(docs.map((d) => d._id));
}

const REFRESH_DAYS = () => Math.max(1, Number(process.env.ROLLUP_REFRESH_DAYS || 2));
const BACKFILL_DAYS = () => Math.max(1, Number(process.env.ROLLUP_BACKFILL_DAYS || 400));

/**
 * Bir dövr: son REFRESH_DAYS günü həmişə yenidən toplayır; daha köhnə, hələ toplanmamış günləri
 * (ən yenidən geriyə) MAX_PER_TICK qədər doldurur. Məlumatı olmayan köhnə günlər də "hazır" işarələnir.
 */
async function runOnce({ maxPerTick = Number(process.env.ROLLUP_MAX_DAYS_PER_TICK || 30) } = {}) {
  const today = dayStart(new Date());
  let done = 0;
  for (let i = 1; i <= REFRESH_DAYS(); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await rollupDay(dayKey(new Date(today.getTime() - i * DAY_MS)));
    done += 1;
  }
  const oldest = new Date(today.getTime() - BACKFILL_DAYS() * DAY_MS);
  const ready = await rolledDays(dayKey(oldest), dayKey(today));
  for (let t = today.getTime() - (REFRESH_DAYS() + 1) * DAY_MS; t >= oldest.getTime() && done < maxPerTick + REFRESH_DAYS(); t -= DAY_MS) {
    const key = dayKey(new Date(t));
    if (ready.has(key)) continue;
    // eslint-disable-next-line no-await-in-loop
    await rollupDay(key);
    done += 1;
  }
  return done;
}

let timer = null;
let running = false;
function startScheduler(intervalMs, { isLeader } = {}) {
  if (timer || process.env.DAILY_ROLLUP === 'false') return timer;
  const leader = typeof isLeader === 'function' ? isLeader : () => true;
  const tick = async () => {
    if (running || !leader()) return;
    running = true;
    try {
      await runOnce();
    } catch (e) {
      console.error('[daily-rollup] xəta', e && e.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, intervalMs || Number(process.env.ROLLUP_INTERVAL_MS || 10 * 60 * 1000));
  if (timer.unref) timer.unref();
  const first = setTimeout(tick, 60 * 1000);
  if (first.unref) first.unref();
  return timer;
}
function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

const SUMS = (src) => ({
  trips: { $sum: src.trips },
  gross: { $sum: src.gross },
  commission: { $sum: { $ifNull: [src.commission, 0] } },
  net: { $sum: src.net },
  distance: { $sum: { $ifNull: [src.distance, 0] } },
});

/** [from, to) aralığını "hazır" günlərə (xülasədən) və canlı intervallara (TripEarning) bölür. */
async function plan(from, to) {
  const now = new Date();
  let end = to && !Number.isNaN(new Date(to).getTime()) ? new Date(to) : now;
  // Panel "23:59:59" göndərir: günün son saniyəsi → günün sonu sayılır (həmin gün tam gün kimi xülasədən oxunsun)
  const endDay = dayStart(end);
  if (endDay.getTime() + DAY_MS - end.getTime() <= 1000) end = new Date(endDay.getTime() + DAY_MS);
  if (end > now) end = now;
  const start = new Date(from);
  if (!(start < end)) return { rolled: [], live: [] };
  const todayStart = dayStart(now);
  const firstFull = start.getTime() === dayStart(start).getTime() ? start : new Date(dayStart(start).getTime() + DAY_MS);
  const lastFullEnd = new Date(Math.min(dayStart(end).getTime(), todayStart.getTime()));
  const fullKeys = [];
  for (let t = firstFull.getTime(); t < lastFullEnd.getTime(); t += DAY_MS) fullKeys.push(dayKey(new Date(t)));
  const ready = fullKeys.length ? await rolledDays(fullKeys[0], fullKeys[fullKeys.length - 1]) : new Set();
  const rolled = fullKeys.filter((k) => ready.has(k));
  const live = [];
  let cursor = start;
  for (const k of rolled) {
    const st = dayFromKey(k);
    if (cursor < st) live.push([cursor, st]);
    cursor = new Date(st.getTime() + DAY_MS);
  }
  if (cursor < end) live.push([cursor, end]);
  return { rolled, live };
}

/**
 * Hesabat: aralıq üzrə gün ('day') və ya sürücü ('driver') səviyyəsində cəmlər, qruplaşdırma Mongo-da.
 * Qaytarır: [{ _id, trips, gross, commission, net, distance }] (_id = 'YYYY-MM-DD' və ya driverId).
 */
async function aggregate({ from, to, driverIds = null, by = 'day' }) {
  const { rolled, live } = await plan(from, to);
  const parts = [];
  if (rolled.length) {
    const match = { day: { $in: rolled } };
    if (driverIds) match.driverId = { $in: driverIds };
    parts.push(DriverDailyStat.aggregate([
      { $match: match },
      // Sürücü üzrə: $unwind nəticəni dəyişmir (driverId tək dəyərdir), amma MongoDB 8 qruplaşdırmanı klassik mühərrikdə edir.
      // Standart (SBE) mühərrik on minlərlə qrupda ~10 dəfə yavaşdır: 180 gün × 22 000 sürücü 50 san → 5 san.
      ...(by === 'day' ? [] : [{ $unwind: '$driverId' }]),
      { $group: { _id: by === 'day' ? '$day' : '$driverId', ...SUMS({ trips: '$trips', gross: '$grossMinor', commission: '$commissionMinor', net: '$netMinor', distance: '$distanceMeters' }) } },
    ]).allowDiskUse(true));
  }
  if (live.length) {
    const match = { $or: live.map(([a, b]) => ({ completedAt: { $gte: a, $lt: b } })) };
    if (driverIds) match.driverId = { $in: driverIds };
    parts.push(TripEarning.aggregate([
      { $match: match },
      {
        $group: {
          _id: by === 'day' ? { $dateToString: { format: '%Y-%m-%d', date: '$completedAt', timezone: '+04:00' } } : '$driverId',
          ...SUMS({ trips: 1, gross: '$grossMinor', commission: '$commissionMinor', net: '$netMinor', distance: '$distanceMeters' }),
        },
      },
    ]).allowDiskUse(true));
  }
  const merged = new Map();
  for (const list of await Promise.all(parts)) {
    for (const r of list) {
      const k = String(r._id);
      const g = merged.get(k);
      if (!g) merged.set(k, { ...r });
      else {
        g.trips += r.trips; g.gross += r.gross; g.commission += r.commission; g.net += r.net; g.distance += r.distance;
      }
    }
  }
  return [...merged.values()];
}

/** Artıq qruplaşdırılmış sətirləri yeni açar üzrə birləşdirir (məs. sürücü → şəhər). keyFn(row) → string|null */
function regroup(list, keyFn) {
  const m = new Map();
  for (const r of list) {
    const k = keyFn(r);
    let g = m.get(k);
    if (!g) {
      g = { _id: k, trips: 0, gross: 0, commission: 0, net: 0, distance: 0 };
      m.set(k, g);
    }
    g.trips += r.trips || 0;
    g.gross += r.gross || 0;
    g.commission += r.commission || 0;
    g.net += r.net || 0;
    g.distance += r.distance || 0;
  }
  return [...m.values()];
}

module.exports = { rollupDay, runOnce, aggregate, regroup, plan, startScheduler, stopScheduler, dayKey, dayStart };
