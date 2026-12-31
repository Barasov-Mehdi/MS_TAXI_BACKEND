/**
 * Admin paneli — svetoforlar (sürücü xəritəsində görünür).
 *
 *  GET    /admin/traffic-lights?minLat=&minLng=&maxLat=&maxLng=   xəritənin görünən hissəsi (gizlədilmiş OSM daxil)
 *  GET    /admin/traffic-lights/stats                            say: aktiv / gizli / admin / OSM
 *  POST   /admin/traffic-lights          { lat, lng, note? }      yeni (8 m-də aktiv varsa 409 DUPLICATE)
 *  PATCH  /admin/traffic-lights/:id      { lat?, lng?, note?, active? }   yerini dəyiş / gizlət / bərpa et
 *  DELETE /admin/traffic-lights/:id      admin svetoforu silinir, OSM svetoforu gizlədilir
 *
 * Dəyişiklik sürücülərə ~1 dəqiqə ərzində çatır (services/trafficLight.service.js).
 */
const router = require('express').Router();
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { requirePermission } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const svc = require('../services/trafficLight.service');

router.use(authenticate, requireRoles('ADMIN'), requirePermission('map'));

const audit = (req, action, entityId, newValue) =>
  AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType: 'TrafficLight', entityId, newValue, ip: req.ip }).catch(() => {});

const fail = (r) => {
  if (r.error === 'INVALID_LOCATION') throw new AppError('INVALID_LOCATION', 'Nöqtə Azərbaycan ərazisində deyil', 400);
  if (r.error === 'NOT_FOUND') throw new AppError('NOT_FOUND', 'Svetofor tapılmadı', 404);
  if (r.error === 'DUPLICATE') throw new AppError('DUPLICATE', 'Bu yerdə artıq svetofor var', 409, { item: r.item });
};
const checkId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('NOT_FOUND', 'Svetofor tapılmadı', 404);
};

router.get('/', async (req, res, next) => {
  try {
    ok(res, await svc.listBox(req.query));
  } catch (e) { next(e); }
});

router.get('/stats', async (req, res, next) => {
  try {
    ok(res, await svc.stats());
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const r = await svc.create(req.body || {}, req.user._id);
    fail(r);
    audit(req, 'TRAFFIC_LIGHT_ADD', r.item._id, { lat: r.item.lat, lng: r.item.lng });
    ok(res, r, {}, 201);
  } catch (e) { next(e); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    checkId(req.params.id);
    const b = req.body || {};
    const patch = {};
    if (b.lat !== undefined || b.lng !== undefined) Object.assign(patch, { lat: b.lat, lng: b.lng });
    if (b.note !== undefined) patch.note = b.note;
    if (b.active !== undefined) patch.active = b.active;
    const r = await svc.update(req.params.id, patch);
    fail(r);
    audit(req, 'TRAFFIC_LIGHT_EDIT', req.params.id, patch);
    ok(res, r);
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    checkId(req.params.id);
    const r = await svc.remove(req.params.id);
    fail(r);
    audit(req, r.hidden ? 'TRAFFIC_LIGHT_HIDE' : 'TRAFFIC_LIGHT_DELETE', req.params.id, null);
    ok(res, r);
  } catch (e) { next(e); }
});

module.exports = router;
