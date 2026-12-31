/**
 * Admin paneli — reklam lövhələri (bilbord).
 *  GET    /admin/billboards              hamısı + son 30 günün cəmi
 *  GET    /admin/billboards/:id/stats    gün-gün
 *  POST   /admin/billboards              yeni (şəkillər əvvəlcə POST /admin/news/image ilə yüklənir)
 *  PATCH  /admin/billboards/:id
 *  DELETE /admin/billboards/:id
 */
const router = require('express').Router();
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { requireSuperAdmin } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const svc = require('../services/billboard.service');
const sponsored = require('../services/sponsoredPlace.service');

router.use(authenticate, requireRoles('ADMIN'), requireSuperAdmin);

const audit = (req, action, entityId, newValue) =>
  AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType: 'Billboard', entityId, newValue, ip: req.ip }).catch(() => {});
const notFound = () => new AppError('NOT_FOUND', 'Lövhə tapılmadı', 404);
const wrap = (fn) => async (req, res, next) => {
  try {
    if (req.params.id && !mongoose.isValidObjectId(req.params.id)) throw notFound();
    await fn(req, res);
  } catch (e) {
    next(e instanceof sponsored.Invalid ? new AppError('VALIDATION_ERROR', e.message, 400, { field: e.field }) : e);
  }
};

router.get('/', wrap(async (req, res) => ok(res, await svc.list(req.query))));
router.get('/:id/stats', wrap(async (req, res) => ok(res, await sponsored.daily(req.params.id, req.query.days))));
router.post('/', wrap(async (req, res) => {
  const r = await svc.create(req.body || {}, req.user._id);
  audit(req, 'BILLBOARD_ADD', r.item._id, { title: r.item.title, startAt: r.item.startAt, endAt: r.item.endAt });
  ok(res, r, {}, 201);
}));
router.patch('/:id', wrap(async (req, res) => {
  const r = await svc.update(req.params.id, req.body || {});
  if (r.error) throw notFound();
  audit(req, 'BILLBOARD_EDIT', req.params.id, req.body);
  ok(res, r);
}));
router.delete('/:id', wrap(async (req, res) => {
  const r = await svc.remove(req.params.id);
  if (r.error) throw notFound();
  audit(req, 'BILLBOARD_DELETE', req.params.id, null);
  ok(res, r);
}));

module.exports = router;
