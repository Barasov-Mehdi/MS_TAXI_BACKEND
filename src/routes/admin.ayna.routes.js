/**
 * Admin paneli — AYNA və vergi (yalnız baş admin).
 *  GET  /admin/ayna/status
 *  PUT  /admin/ayna/settings            { requirePermit?, regions?: { mode: ALL|LIST, cityIds }, operator?: { name, address, voen, fin, permitNo } }
 *  GET  /admin/ayna/permits?filter=missing|expiring|ok&q=&page=
 *  GET / PUT /admin/ayna/permits/:driverId      (cavabda fin yalnız "doldurulub" kimi)
 *  POST /admin/ayna/permits/:driverId/check     AYNA-da yoxla
 *  GET  /admin/ayna/work-periods?driverId=&from=&to=
 *  GET  /admin/ayna/events?state=PENDING|FAILED|SENT      POST /admin/ayna/events/retry
 *  POST /admin/ayna/backfill            { from: 'YYYY-MM-DD' }   keçmiş sifarişləri növbəyə yaz
 *  GET  /admin/ayna/tax-report?month=YYYY-MM[&format=csv]
 */
const router = require('express').Router();
const { authenticate, requireRoles } = require('../middleware/auth');
const { requireSuperAdmin, loadDriverInScope } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { AuditLog, AynaEvent, DriverPermit, DriverWorkPeriod } = require('../models');
const { getSettings, setSetting } = require('../services/settings.service');
const cfg = require('../services/ayna/config');
const regions = require('../services/ayna/regions');
const capture = require('../services/ayna/capture');
const permits = require('../services/ayna/permits');
const tax = require('../services/ayna/taxReport');
const { INCOMPLETE } = require('../services/ayna/sender');

router.use(authenticate, requireRoles('ADMIN'), requireSuperAdmin);

const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { next(e); }
};
/** Jurnala FİN yazılmır. */
const audit = (req, action, entityId, newValue) => {
  const { fin, ...safe } = newValue || {};
  return AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType: 'Ayna', entityId, newValue: safe, ip: req.ip }).catch(() => {});
};

router.get('/status', wrap(async (req, res) => {
  const [pending, failed, incomplete, oldest, lastSent, stream, st] = await Promise.all([
    AynaEvent.countDocuments({ state: 'PENDING' }),
    AynaEvent.countDocuments({ state: 'FAILED' }),
    AynaEvent.countDocuments({ state: 'FAILED', error: INCOMPLETE }),
    AynaEvent.findOne({ state: 'PENDING' }).sort({ _id: 1 }).select('at error').lean(),
    AynaEvent.findOne({ state: 'SENT' }).sort({ sentAt: -1 }).select('sentAt').lean(),
    capture.readState(),
    getSettings(),
  ]);
  ok(res, {
    mode: cfg.mode(),
    misconfigured: cfg.misconfigured(),
    pullEnabled: !!cfg.pullKey(),
    // Axın lider serverdədir: digər server də vəziyyəti bazadakı işarədən bilir
    captureOk: !!(stream && stream.at && Date.now() - new Date(stream.at).getTime() < 90_000),
    pending, failed, incomplete, oldestAt: oldest ? oldest.at : null, lastError: oldest ? oldest.error : null, lastSentAt: lastSent ? lastSent.sentAt : null,
    requirePermit: cfg.permitRequired(st),
    requireForced: cfg.mode() === 'live', // göndərmə açıqdır: söndürmək olmaz
    operator: st.aynaOperator || {},
    regions: await regions.view(st),
  });
}));

router.put('/settings', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.requirePermit !== undefined) {
    if (typeof b.requirePermit !== 'boolean') throw new AppError('VALIDATION_ERROR', 'requirePermit: true / false', 400);
    if (!b.requirePermit && cfg.mode() === 'live') throw new AppError('AYNA_LIVE', 'AYNA-ya göndərmə açıq olanda sənədsiz sürücü işləyə bilməz', 409);
    await setSetting('aynaRequirePermit', b.requirePermit);
    if (b.requirePermit) permits.enforce().catch(() => {});
  }
  if (b.regions) {
    const { mode, cityIds } = b.regions;
    const ids = Array.isArray(cityIds) ? [...new Set(cityIds.map(String))] : null;
    if (!['ALL', 'LIST'].includes(mode) || !ids || ids.length > 300 || !ids.every((x) => /^[0-9a-f]{24}$/i.test(x))) throw new AppError('VALIDATION_ERROR', 'regions: { mode, cityIds }', 400);
    await setSetting('aynaRegions', { mode, cityIds: ids });
    permits.enforce().catch(() => {});
  }
  if (b.operator) {
    const s = (k, n) => String(b.operator[k] || '').trim().slice(0, n);
    const op = { name: s('name', 160), address: s('address', 200), voen: s('voen', 10), fin: s('fin', 7).toUpperCase(), permitNo: s('permitNo', 40) };
    if (op.voen && !/^\d{10}$/.test(op.voen)) throw new AppError('VALIDATION_ERROR', 'VÖEN 10 rəqəmdir', 400);
    await setSetting('aynaOperator', op);
  }
  audit(req, 'AYNA_SETTINGS', null, { requirePermit: b.requirePermit, operator: !!b.operator, regions: b.regions });
  ok(res, { saved: true });
}));

router.get('/permits', wrap(async (req, res) => ok(res, await permits.list(req.query))));
router.get('/permits/:driverId', wrap(async (req, res) => {
  const d = await loadDriverInScope(req, req.params.driverId);
  const p = await DriverPermit.findOne({ driverId: d._id }).select('+fin').lean();
  ok(res, { permit: { ...permits.view(p), hasFin: !!(p && p.fin) } });
}));
router.put('/permits/:driverId', wrap(async (req, res) => {
  const d = await loadDriverInScope(req, req.params.driverId);
  const permit = await permits.saveByAdmin(d._id, req.body || {}, req.user._id);
  if (!permit.valid) await permits.enforce(d._id);
  audit(req, 'AYNA_PERMIT_EDIT', d._id, req.body);
  ok(res, { permit });
}));
router.post('/permits/:driverId/check', wrap(async (req, res) => {
  const d = await loadDriverInScope(req, req.params.driverId);
  const permit = await permits.checkWithAyna(d._id);
  audit(req, 'AYNA_PERMIT_CHECK', d._id, { status: permit.status });
  ok(res, { permit });
}));

const dateOf = (v, name) => {
  const d = new Date(v);
  if (!v || Number.isNaN(d.getTime())) throw new AppError('VALIDATION_ERROR', `${name}: tarix səhvdir`, 400);
  return d;
};
router.get('/work-periods', wrap(async (req, res) => {
  const d = await loadDriverInScope(req, req.query.driverId, { allowDeleted: true });
  const to = req.query.to ? dateOf(req.query.to, 'to') : new Date();
  const from = req.query.from ? dateOf(req.query.from, 'from') : new Date(to.getTime() - 7 * 86400000);
  const items = await DriverWorkPeriod.find({ driverId: d._id, startAt: { $lt: to }, $or: [{ endAt: null }, { endAt: { $gt: from } }] }).sort({ startAt: -1 }).limit(500).lean();
  ok(res, { items: items.map((x) => ({ startAt: x.startAt, endAt: x.endAt, endReason: x.endReason, minutes: Math.round(((x.endAt || new Date()) - x.startAt) / 60000) })) });
}));

router.get('/events', wrap(async (req, res) => {
  const state = ['PENDING', 'FAILED', 'SENT'].includes(req.query.state) ? req.query.state : 'FAILED';
  const items = await AynaEvent.find({ state }).sort({ _id: -1 }).limit(100).lean();
  ok(res, { items: items.map((e) => ({ _id: e._id, kind: e.kind, at: e.at, status: e.data.status || e.data.period, attempts: e.attempts, error: e.error, sentAt: e.sentAt })) });
}));
router.post('/events/retry', wrap(async (req, res) => {
  const r = await AynaEvent.updateMany({ state: { $in: ['FAILED', 'PENDING'] } }, { $set: { state: 'PENDING', nextAt: new Date() } });
  audit(req, 'AYNA_RETRY', null, { count: r.modifiedCount });
  ok(res, { count: r.modifiedCount });
}));

router.post('/backfill', wrap(async (req, res) => {
  if (cfg.mode() !== 'live') throw new AppError('AYNA_NOT_CONFIGURED', 'Əvvəlcə AYNA bağlantısını qurun (AYNA_MODE=live)', 409);
  const from = dateOf(req.body && req.body.from, 'from');
  if (Date.now() - from.getTime() > 366 * 86400000) throw new AppError('VALIDATION_ERROR', 'Ən çox 1 il geriyə', 400);
  audit(req, 'AYNA_BACKFILL', null, { from });
  // Uzun çəkə bilər: cavab gözlədilmir, gedişat /status-da görünür
  capture.backfillOrders(from).then((n) => console.log(`[ayna] ${n} keçmiş hadisə növbəyə yazıldı`)).catch((e) => console.error('[ayna] backfill', e && e.message));
  ok(res, { started: true }, {}, 202);
}));

router.get('/tax-report', wrap(async (req, res) => {
  const r = await tax.build(req.query.month);
  audit(req, 'TAX_REPORT', null, { month: r.month, rows: r.items.length, format: req.query.format || 'json' });
  res.set('Cache-Control', 'no-store');
  if (req.query.format !== 'csv') return ok(res, r);
  res.set('Content-Disposition', `attachment; filename="vergi-${r.month}.csv"`);
  return res.type('text/csv; charset=utf-8').send(tax.toCsv(r.items));
}));

module.exports = router;
