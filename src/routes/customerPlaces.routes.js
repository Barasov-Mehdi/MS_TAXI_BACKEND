/**
 * Müştərinin ünvanları və planlı sifarişləri.
 *   /customers/places           GET, POST       ünvanlar (Ev, İş, digər)
 *   /customers/places/:id       PATCH, DELETE
 *   /customers/places/:id/use   POST            ünvan istifadə olundu (axtarışda yuxarı çıxır)
 *   /customers/places/search    GET             öz ünvan bazasında axtarış (OSM + admin yerləri)
 *   /customers/places/reverse   GET             GPS nöqtəsinin ünvanı öz bazadan
 *   /customers/scheduled-rides      GET, POST   planlı (avtomatik) sifarişlər
 *   /customers/scheduled-rides/:id  PATCH, DELETE
 */
const express = require('express');
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const places = require('../services/savedPlace.service');
const scheduled = require('../services/scheduledRide.service');
const knownPlaces = require('../services/knownPlace.service');

function checkId(code, message) {
  return (req, res, next, id) => (mongoose.isValidObjectId(id) ? next() : next(new AppError(code, message, 404)));
}

const placesRouter = express.Router();
placesRouter.use(authenticate, requireRoles('CUSTOMER'));
placesRouter.param('id', checkId('PLACE_NOT_FOUND', 'Ünvan tapılmadı'));

// Öz ünvan bazasında axtarış (pulsuz; tapılmasa tətbiq Mapbox-a müraciət edir)
//   GET /customers/places/search?q=aptek&lat=41.63&lng=46.64&limit=10
placesRouter.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').slice(0, 100);
    const near = knownPlaces.validPoint(req.query.lat, req.query.lng);
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 10));
    ok(res, { results: await knownPlaces.search(q, near, { limit }) });
  } catch (e) { next(e); }
});

// GPS nöqtəsinin ünvanı öz bazadan: { place: {label, address, lat, lng, kind, distanceM} | null }
//   GET /customers/places/reverse?lat=41.63&lng=46.64
placesRouter.get('/reverse', async (req, res, next) => {
  try {
    const pt = knownPlaces.validPoint(req.query.lat, req.query.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    ok(res, { place: await knownPlaces.reverse(pt) });
  } catch (e) { next(e); }
});

placesRouter.get('/', async (req, res, next) => {
  try {
    ok(res, { places: await places.list(req.customer._id) });
  } catch (e) { next(e); }
});
placesRouter.post('/', async (req, res, next) => {
  try {
    ok(res, { place: await places.create(req.customer._id, req.body || {}) }, {}, 201);
  } catch (e) { next(e); }
});
placesRouter.patch('/:id', async (req, res, next) => {
  try {
    ok(res, { place: await places.update(req.customer._id, req.params.id, req.body || {}) });
  } catch (e) { next(e); }
});
placesRouter.delete('/:id', async (req, res, next) => {
  try {
    ok(res, await places.remove(req.customer._id, req.params.id));
  } catch (e) { next(e); }
});
placesRouter.post('/:id/use', async (req, res, next) => {
  try {
    ok(res, await places.touch(req.customer._id, req.params.id));
  } catch (e) { next(e); }
});

const scheduledRouter = express.Router();
scheduledRouter.use(authenticate, requireRoles('CUSTOMER'));
scheduledRouter.param('id', checkId('SCHEDULE_NOT_FOUND', 'Plan tapılmadı'));

scheduledRouter.get('/', async (req, res, next) => {
  try {
    ok(res, { rides: await scheduled.list(req.customer._id) });
  } catch (e) { next(e); }
});
scheduledRouter.post('/', async (req, res, next) => {
  try {
    ok(res, { ride: await scheduled.create({ customer: req.customer, user: req.user }, req.body || {}) }, {}, 201);
  } catch (e) { next(e); }
});
scheduledRouter.patch('/:id', async (req, res, next) => {
  try {
    ok(res, { ride: await scheduled.update({ customer: req.customer }, req.params.id, req.body || {}) });
  } catch (e) { next(e); }
});
scheduledRouter.delete('/:id', async (req, res, next) => {
  try {
    ok(res, await scheduled.remove({ customer: req.customer }, req.params.id));
  } catch (e) { next(e); }
});

module.exports = { placesRouter, scheduledRouter };
