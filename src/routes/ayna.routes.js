/**
 * AYNA-nın bizdən oxuması üçün API (yalnız oxumaq). Açar: X-API-Key = AYNA_PULL_KEY.
 *  GET /ayna/v1/orders?from=&to=&cursor=&limit=         sifariş statusları (bənd 2–7)
 *  GET /ayna/v1/vehicles                                 onlayn avtomobillər: status, mövqe, sürət (bənd 1, 7, 8)
 *  GET /ayna/v1/work-periods?from=&to=&cursor=&limit=    sürücülərin iş vaxtı (bənd 9, 10); arası istirahətdir
 * Sərnişinin adı, nömrəsi və ünvanı heç bir cavabda yoxdur. AYNA_PULL_KEY təyin olunmayıbsa bölmə bağlıdır (404).
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = require('express').Router();
const { ok, AppError } = require('../utils/errors');
const { Order, OrderStatusHistory, DriverWorkPeriod } = require('../models');
const cfg = require('../services/ayna/config');
const format = require('../services/ayna/format');
const regions = require('../services/ayna/regions');
const { orderRow } = require('../services/ayna/capture');
const { snapshot, complete } = require('../services/ayna/sender');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

router.use((req, res, next) => {
  const key = cfg.pullKey();
  if (!key) return next(new AppError('NOT_FOUND', 'Not found', 404));
  const ips = cfg.pullIps();
  const okKey = crypto.timingSafeEqual(sha(req.get('X-API-Key') || ''), sha(key));
  if (!okKey || (ips.length && !ips.includes(String(req.ip).replace(/^::ffff:/, '')))) return next(new AppError('UNAUTHORIZED', 'Unauthorized', 401));
  res.set('Cache-Control', 'no-store');
  return next();
});

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { next(e); }
};
/** Kimliyi boş yazılar verilmir, sayı isə açıq göstərilir (incomplete). */
const split = (rows) => ({ items: rows.filter(complete), incomplete: rows.filter((r) => !complete(r)).length });
const oid = (d) => mongoose.Types.ObjectId.createFromTime(Math.floor(d.getTime() / 1000));
/** from məcburidir; bir sorğuda ən çox 31 gün. cursor — əvvəlki cavabın nextCursor-u. */
function window(q) {
  const from = new Date(q.from);
  const to = q.to ? new Date(q.to) : new Date();
  if (!q.from || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from || to - from > 31 * 86400000) {
    throw new AppError('VALIDATION_ERROR', 'from / to: ISO 8601, max 31 days', 400);
  }
  if (q.cursor && !mongoose.isValidObjectId(q.cursor)) throw new AppError('VALIDATION_ERROR', 'cursor', 400);
  return { from, to, limit: Math.max(1, Math.min(500, Number(q.limit) || 200)) };
}

router.get('/orders', wrap(async (req, res) => {
  const w = window(req.query);
  const start = req.query.cursor ? { $gt: new mongoose.Types.ObjectId(String(req.query.cursor)) } : { $gte: oid(w.from) };
  const rows = await OrderStatusHistory.find({ _id: { ...start, $lt: oid(w.to) } }).sort({ _id: 1 }).limit(w.limit).lean();
  const need = rows.filter(format.officialStatus);
  const orders = new Map((await Order.find({ _id: { $in: need.map((h) => h.orderId) } }).select('driverId cityId pickup').lean()).map((o) => [String(o._id), o]));
  const scope = await regions.ordersInScope([...orders.values()]);
  const evs = [];
  for (const h of need) if (scope.has(String(h.orderId))) evs.push(await orderRow(h, orders.get(String(h.orderId))));
  ok(res, { ...split(await format.build(evs.filter(Boolean))), nextCursor: rows.length === w.limit ? String(rows[rows.length - 1]._id) : null });
}));

router.get('/vehicles', wrap(async (req, res) => ok(res, { at: new Date().toISOString(), ...split(await snapshot()) })));

router.get('/work-periods', wrap(async (req, res) => {
  const w = window(req.query);
  const q = { startAt: { $gte: w.from, $lt: w.to } };
  if (req.query.cursor) q._id = { $gt: new mongoose.Types.ObjectId(String(req.query.cursor)) };
  const rows = await DriverWorkPeriod.find(q).sort({ _id: 1 }).limit(w.limit).lean();
  const who = await format.identities(rows.map((r) => r.driverId));
  const scope = await regions.driverIdsInScope(rows.map((r) => r.driverId));
  ok(res, {
    ...split(rows.filter((r) => scope.has(String(r.driverId))).map((r) => ({ ...format.party(who.get(String(r.driverId))), period: 'WORK', startAt: r.startAt, endAt: r.endAt }))),
    nextCursor: rows.length === w.limit ? String(rows[rows.length - 1]._id) : null,
  });
}));

module.exports = router;
