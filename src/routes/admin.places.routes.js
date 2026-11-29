/**
 * Admin paneli — öz ünvan bazası (KnownPlace).
 *
 *  GET    /admin/known-places?q=&source=osm|admin&page=1&limit=50   siyahı / axtarış
 *  GET    /admin/known-places/reverse?lat=&lng=   nöqtə yoxlaması (sərnişin burada hansı ünvanı görər)
 *  POST   /admin/known-places          { name, address?, kind?, category?, lat, lng, rank? }   yeni yer
 *  PATCH  /admin/known-places/:id      eyni sahələr + active                                   redaktə
 *  DELETE /admin/known-places/:id      admin yeri silinir, OSM yeri deaktiv edilir
 *
 *  kind: city | village | district | street | address | poi (standart: poi)
 *  rank: 0-100 — böyük dəyər axtarışda yuxarı çıxır (məs. məşhur məkan üçün 10-20)
 */
const router = require('express').Router();
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const knownPlaces = require('../services/knownPlace.service');

router.use(authenticate, requireRoles('ADMIN'));

const audit = (req, action, entityId, newValue) =>
  AuditLog.create({
    actorId: req.user._id,
    actorRole: 'ADMIN',
    action,
    entityType: 'KnownPlace',
    entityId,
    newValue,
    ip: req.ip,
  }).catch(() => {});

// Nöqtə yoxlaması: sərnişin bu nöqtədə olsa, tətbiqdə hansı ünvan görünəcək (öz bazadan; null → Mapbox)
router.get('/reverse', async (req, res, next) => {
  try {
    const pt = knownPlaces.validPoint(req.query.lat, req.query.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    ok(res, { place: await knownPlaces.reverse(pt) });
  } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
  try {
    ok(res, await knownPlaces.adminList(req.query || {}));
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const place = await knownPlaces.adminCreate(req.body || {});
    audit(req, 'KNOWN_PLACE_CREATE', place._id, { name: place.name });
    ok(res, { place }, {}, 201);
  } catch (e) { next(e); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const place = await knownPlaces.adminUpdate(req.params.id, req.body || {});
    audit(req, 'KNOWN_PLACE_UPDATE', place._id, req.body || {});
    ok(res, { place });
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const result = await knownPlaces.adminRemove(req.params.id);
    audit(req, 'KNOWN_PLACE_DELETE', req.params.id, result);
    ok(res, result);
  } catch (e) { next(e); }
});

module.exports = router;
