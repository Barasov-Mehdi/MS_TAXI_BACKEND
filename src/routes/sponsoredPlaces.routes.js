/**
 * Sponsorlu (reklamlı) məkanlar.
 *
 * Müştəri (giriş tələb olunur):
 *  GET  /customers/sponsored-places           aktiv siyahı (ETag / 304)
 *  POST /customers/sponsored-places/events    { events: [{ id, t }] }  t: v (göstərildi) | t (toxundu) | n (Buraya get)
 *
 * Admin:
 *  GET    /admin/sponsored-places              hamısı + son 30 günün cəmi
 *  GET    /admin/sponsored-places/:id/stats?days=30   gün-gün
 *  POST   /admin/sponsored-places              yeni (loqo əvvəlcə POST /admin/news/image ilə yüklənir)
 *  PATCH  /admin/sponsored-places/:id          dəyiş / dayandır (active=false)
 *  DELETE /admin/sponsored-places/:id
 */
const express = require('express');
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { requireSuperAdmin } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const svc = require('../services/sponsoredPlace.service');

const wrapInvalid = (e) => (e instanceof svc.Invalid ? new AppError('VALIDATION_ERROR', e.message, 400, { field: e.field }) : e);
const checkId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('NOT_FOUND', 'Məkan tapılmadı', 404);
};

// ---------------------------------------------------------------- müştəri
const customerRouter = express.Router();
customerRouter.use(authenticate, requireRoles('CUSTOMER'));

customerRouter.get('/', async (req, res, next) => {
  try {
    await svc.sendPayload(req, res);
  } catch (e) { next(e); }
});

customerRouter.post('/events', async (req, res, next) => {
  try {
    const events = req.body && Array.isArray(req.body.events) ? req.body.events : [];
    await svc.recordEvents(events);
    res.status(204).end();
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- admin
const adminRouter = express.Router();
adminRouter.use(authenticate, requireRoles('ADMIN'), requireSuperAdmin); // reklam yalnız baş admin

const audit = (req, action, entityId, newValue) =>
  AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType: 'SponsoredPlace', entityId, newValue, ip: req.ip }).catch(() => {});

adminRouter.get('/', async (req, res, next) => {
  try {
    ok(res, await svc.list(req.query));
  } catch (e) { next(e); }
});

adminRouter.get('/:id/stats', async (req, res, next) => {
  try {
    checkId(req.params.id);
    ok(res, await svc.daily(req.params.id, req.query.days));
  } catch (e) { next(e); }
});

adminRouter.post('/', async (req, res, next) => {
  try {
    const r = await svc.create(req.body || {}, req.user._id);
    audit(req, 'SPONSORED_PLACE_ADD', r.item._id, { name: r.item.name, startAt: r.item.startAt, endAt: r.item.endAt });
    ok(res, r, {}, 201);
  } catch (e) { next(wrapInvalid(e)); }
});

adminRouter.patch('/:id', async (req, res, next) => {
  try {
    checkId(req.params.id);
    const r = await svc.update(req.params.id, req.body || {});
    if (r.error) throw new AppError('NOT_FOUND', 'Məkan tapılmadı', 404);
    const { wallArt, ...changes } = req.body || {}; // lövhənin şəkli uzun texniki sətirdir — jurnala yazılmır
    audit(req, 'SPONSORED_PLACE_EDIT', req.params.id, changes);
    ok(res, r);
  } catch (e) { next(wrapInvalid(e)); }
});

adminRouter.delete('/:id', async (req, res, next) => {
  try {
    checkId(req.params.id);
    const r = await svc.remove(req.params.id);
    if (r.error) throw new AppError('NOT_FOUND', 'Məkan tapılmadı', 404);
    audit(req, 'SPONSORED_PLACE_DELETE', req.params.id, null);
    ok(res, r);
  } catch (e) { next(e); }
});

module.exports = { customerRouter, adminRouter };
