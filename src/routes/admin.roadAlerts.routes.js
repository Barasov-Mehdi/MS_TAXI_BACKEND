/**
 * Admin paneli — radarlar və piyada keçidləri (sürücü naviqasiyasında görünür və xəbərdarlıq verir).
 *
 *  GET    /admin/road-alerts?kind=camera|crossing&minLat=&minLng=&maxLat=&maxLng=
 *  GET    /admin/road-alerts/stats?kind=
 *  POST   /admin/road-alerts        { kind, lat, lng, limit?, bearing? }   (8 m-də eyni növ varsa 409)
 *  PATCH  /admin/road-alerts/:id    { lat?, lng?, limit?, bearing?, active? }
 *  DELETE /admin/road-alerts/:id    admin nöqtəsi silinir, OSM nöqtəsi gizlədilir
 */
const router = require('express').Router();
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { requirePermission } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const svc = require('../services/roadAlert.service');

router.use(authenticate, requireRoles('ADMIN'), requirePermission('map'));

const audit = (req, action, entityId, newValue) =>
  AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType: 'RoadAlert', entityId, newValue, ip: req.ip }).catch(() => {});

const fail = (r) => {
  if (r.error === 'INVALID_KIND') throw new AppError('VALIDATION_ERROR', 'Növ: camera və ya crossing', 400);
  if (r.error === 'INVALID_LOCATION') throw new AppError('INVALID_LOCATION', 'Nöqtə Azərbaycan ərazisində deyil', 400);
  if (r.error === 'NOT_FOUND') throw new AppError('NOT_FOUND', 'Nöqtə tapılmadı', 404);
  if (r.error === 'DUPLICATE') throw new AppError('DUPLICATE', 'Bu yerdə artıq var', 409, { item: r.item });
};
const checkId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('NOT_FOUND', 'Nöqtə tapılmadı', 404);
};
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (e) { next(e); }
};

router.get('/', wrap(async (req, res) => ok(res, await svc.listBox(req.query))));
router.get('/stats', wrap(async (req, res) => ok(res, await svc.stats(req.query.kind))));

router.post('/', wrap(async (req, res) => {
  const r = await svc.create(req.body || {}, req.user._id);
  fail(r);
  audit(req, 'ROAD_ALERT_ADD', r.item._id, { kind: r.item.kind, lat: r.item.lat, lng: r.item.lng, limit: r.item.limit });
  ok(res, r, {}, 201);
}));

router.patch('/:id', wrap(async (req, res) => {
  checkId(req.params.id);
  const { lat, lng, limit, bearing, active } = req.body || {};
  const r = await svc.update(req.params.id, { lat, lng, limit, bearing, active });
  fail(r);
  audit(req, 'ROAD_ALERT_EDIT', req.params.id, { lat, lng, limit, bearing, active });
  ok(res, r);
}));

router.delete('/:id', wrap(async (req, res) => {
  checkId(req.params.id);
  const r = await svc.remove(req.params.id);
  fail(r);
  audit(req, r.hidden ? 'ROAD_ALERT_HIDE' : 'ROAD_ALERT_DELETE', req.params.id, null);
  ok(res, r);
}));

module.exports = router;
