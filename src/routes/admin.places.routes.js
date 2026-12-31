/**
 * Admin paneli — öz ünvan bazası (KnownPlace).
 *
 *  GET    /admin/known-places?q=&source=osm|admin&page=1&limit=50   siyahı / axtarış
 *  GET    /admin/known-places/reverse?lat=&lng=   nöqtə yoxlaması (sərnişin burada hansı ünvanı görər)
 *  POST   /admin/known-places          { name, address?, kind?, category?, lat, lng, rank? }   yeni yer
 *  PATCH  /admin/known-places/:id      eyni sahələr + active                                   redaktə
 *  DELETE /admin/known-places/:id      admin yeri silinir, OSM yeri deaktiv edilir
 *
 *
 *  "Ev nömrələri" bölməsi (evləri xəritədə tez əlavə etmək):
 *  GET    /admin/known-places/houses?minLat=&minLng=&maxLat=&maxLng=   sahədəki evlər (maks ~13 km)
 *  GET    /admin/known-places/streets?lat=&lng=&q=                     yaxındakı küçələr / kəndlər
 *  POST   /admin/known-places/houses       { street, houseNumber, lat, lng }   yeni ev (409 HOUSE_EXISTS — təkrar)
 *  PATCH  /admin/known-places/houses/:id   { street?, houseNumber?, lat?, lng?, active? }
 *  POST   /admin/known-places/houses/confirm { ids: [...] }   avtomatik (təxmini) evləri toplu təsdiqlə (maks 500)
 *  GET    /admin/known-places/houses/area?lat&lng   nöqtənin kəndi / şəhəri + yaxın kəndlər
 *  POST   /admin/known-places/houses/purge-inactive { scope: 'box'|'all', box?, apply? }  gizli evləri say / birdəfəlik sil
 *  GET    /admin/known-places/houses/area?lat&lng   nöqtənin kəndi / şəhəri + yaxın kəndlər
 *  POST   /admin/known-places/houses/duplicates { scope, box?, filters }  təkrar nömrələr (eyni kənd + küçə + nömrə)
 *  POST   /admin/known-places/houses/duplicates/resolve { removeIds, mode: 'delete'|'hide' }
 *  POST   /admin/known-places/houses/purge  { scope, box?, filters, apply?, sampleLimit? }  filtrə görə say / birdəfəlik sil
 *  DELETE /admin/known-places/houses/:id/permanent   tək gizli evi birdəfəlik sil
 *  POST   /admin/known-places/houses/delete-many { ids }  xəritədə seçilmiş evləri birdəfəlik sil (hər mənbə)
 *  POST   /admin/known-places/villages/number   bütün kəndi bir kliklə nömrələ (önbaxış / tətbiq)
 *  POST   /admin/known-places/streets/renumber  küçə boyu bütün evləri nömrələ (önbaxış / tətbiq):
 *           { street, area?, key?, scheme?: 'odd-even'|'sequential', start?, reverse?, swapSides?,
 *             maxDistanceM?, includeManual?, apply? }
 *  Silmək: DELETE /admin/known-places/:id
 *
 *  "Ünvan təmizliyi" (yalnız baş admin; bax services/placeCleanup.service.js):
 *  GET    /admin/known-places/cleanup/regions                       bölgələr (Bakı, Zaqatala, Gəncə …)
 *  GET    /admin/known-places/cleanup?lat=&lng=&radiusKm=&source=&kind=&active=&q=&page=&limit=
 *  POST   /admin/known-places/cleanup/delete           { ids: [...] }                    seçilmişləri sil
 *  POST   /admin/known-places/cleanup/delete-matching  { ...süzgəc, expectedTotal }       süzgəcə uyğun hamısını sil
 *  GET    /admin/known-places/cleanup/duplicates?...süzgəc&distanceM=100&page=          təkrar qrupları
 *  POST   /admin/known-places/cleanup/duplicates/clean { ...süzgəc, distanceM, expectedExtras }  bütün təkrarları sil
 *  Silinən OSM yerləri növbəti importda geri gəlmir (osm_tombstones).
 *
 *  kind: city | village | district | street | address | poi (standart: poi)
 *  rank: 0-100 — böyük dəyər axtarışda yuxarı çıxır (məs. məşhur məkan üçün 10-20)
 */
const router = require('express').Router();
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const knownPlaces = require('../services/knownPlace.service');
const houses = require('../services/houseAdmin.service');
const houseDups = require('../services/houseDuplicates.service');
const streetRenumber = require('../services/streetRenumber.service');
const villageNumber = require('../services/villageNumber.service');
const cleanup = require('../services/placeCleanup.service');
const { requireSuperAdmin, requirePermission } = require('../middleware/adminScope');

router.use(authenticate, requireRoles('ADMIN'), requirePermission('map'));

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

// ---------------------------------------------------------------- ünvan təmizliyi (baş admin)
router.get('/cleanup/regions', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, { regions: await cleanup.regions() });
  } catch (e) { next(e); }
});

router.get('/cleanup', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, await cleanup.list(req.query || {}));
  } catch (e) { next(e); }
});

router.get('/cleanup/duplicates', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, await cleanup.duplicates(req.query || {}));
  } catch (e) { next(e); }
});

router.post('/cleanup/delete', requireSuperAdmin, async (req, res, next) => {
  try {
    const ids = (req.body && req.body.ids) || [];
    const result = await cleanup.deleteByIds(ids);
    audit(req, 'KNOWN_PLACE_BULK_DELETE', null, { count: result.deleted, selected: ids.length });
    ok(res, result);
  } catch (e) { next(e); }
});

router.post('/cleanup/delete-matching', requireSuperAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await cleanup.deleteMatching(body);
    audit(req, 'KNOWN_PLACE_FILTER_DELETE', null, { count: result.deleted, filter: { lat: body.lat, lng: body.lng, radiusKm: body.radiusKm, source: body.source, kind: body.kind, q: body.q, region: body.regionName } });
    ok(res, result);
  } catch (e) { next(e); }
});

router.post('/cleanup/duplicates/clean', requireSuperAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await cleanup.cleanDuplicates(body);
    audit(req, 'KNOWN_PLACE_DUPLICATES_CLEAN', null, { count: result.deleted, groups: result.groups, region: body.regionName, distanceM: body.distanceM });
    ok(res, result);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- ev nömrələri
router.get('/houses', async (req, res, next) => {
  try {
    ok(res, await houses.housesInBox(req.query || {}));
  } catch (e) { next(e); }
});

router.get('/streets', async (req, res, next) => {
  try {
    ok(res, { streets: await houses.streetsNear(req.query || {}) });
  } catch (e) { next(e); }
});

// Nöqtənin kəndi və şəhəri (panel: yeni ev əlavə edəndə avtomatik doldurulur) + yaxındakı kəndlər (təklif)
router.get('/houses/area', async (req, res, next) => {
  try {
    const pt = knownPlaces.validPoint(req.query.lat, req.query.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    ok(res, await houses.areaAt(pt));
  } catch (e) { next(e); }
});

router.post('/houses', async (req, res, next) => {
  try {
    const house = await houses.createHouse(req.body || {});
    audit(req, 'HOUSE_CREATE', house.id, { name: `${house.street} ${house.houseNumber}`, lat: house.lat, lng: house.lng });
    ok(res, { house }, {}, 201);
  } catch (e) { next(e); }
});

router.post('/houses/confirm', async (req, res, next) => {
  try {
    const r = await houses.confirmHouses(req.body || {});
    audit(req, 'HOUSE_CONFIRM', null, { count: r.confirmed });
    ok(res, r);
  } catch (e) { next(e); }
});

// Gizli (active: false) evlər: sahədə / bütün bazada say (apply=false) və ya birdəfəlik sil (apply=true).
// Bütün baza — yalnız baş admin.
router.post('/houses/purge-inactive', async (req, res, next) => {
  try {
    const body = req.body || {};
    const scope = body.scope === 'all' ? 'all' : 'box';
    const run = () => houses.purgeInactive({ scope, box: body.box, apply: body.apply === true });
    if (scope === 'all') {
      return requireSuperAdmin(req, res, async (err) => {
        if (err) return next(err);
        try {
          const r = await run();
          if (r.deleted) audit(req, 'HOUSES_PURGE_INACTIVE', null, { scope, deleted: r.deleted });
          ok(res, r);
        } catch (e) { next(e); }
      });
    }
    const r = await run();
    if (r.deleted) audit(req, 'HOUSES_PURGE_INACTIVE', null, { scope, box: body.box, deleted: r.deleted });
    return ok(res, r);
  } catch (e) { return next(e); }
});

// Filtrlə və sil: { scope: 'box'|'all', box?, filters: {state, source, origin, street, address, edited, estimated}, apply? }
// Bütün baza və ya GÖRÜNƏN (aktiv) evlərin silinməsi — yalnız baş admin.
router.post('/houses/purge', async (req, res, next) => {
  try {
    const body = req.body || {};
    const scope = body.scope === 'all' ? 'all' : 'box';
    const filters = body.filters || {};
    // Nömrəsiz ("?") evlər — zibil qeydlərdir: bölgə admini də (sahə üzrə) silə bilər, gizli olmasalar da
    const junkOnly = filters.numbered === 'no';
    const risky = scope === 'all' || (filters.state && filters.state !== 'hidden' && !junkOnly);
    const run = async () => {
      const r = await houses.purgeHouses({ scope, box: body.box, filters, apply: body.apply === true, sampleLimit: body.sampleLimit });
      if (r.deleted) audit(req, 'HOUSES_PURGE', null, { scope, box: scope === 'box' ? body.box : undefined, filters, deleted: r.deleted });
      ok(res, r);
    };
    if (risky) {
      return requireSuperAdmin(req, res, (err) => (err ? next(err) : run().catch(next)));
    }
    return await run();
  } catch (e) { return next(e); }
});

// Təkrar nömrələr: eyni şəhər + kənd + küçə + nömrə ilə bir neçə görünən ev
// { scope: 'box'|'all', box?, filters: {city, village, street} }
router.post('/houses/duplicates', async (req, res, next) => {
  try {
    const body = req.body || {};
    ok(res, await houseDups.findDuplicates({ scope: body.scope === 'all' ? 'all' : 'box', box: body.box, filters: body.filters || {} }));
  } catch (e) { next(e); }
});

// Artıqları həll et: { removeIds: [...], mode: 'delete'|'hide' }
router.post('/houses/duplicates/resolve', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await houseDups.resolveDuplicates({ removeIds: body.removeIds, mode: body.mode });
    audit(req, 'HOUSE_DUPLICATES_RESOLVE', null, { mode: r.mode, requested: r.requested, changed: r.changed });
    ok(res, r);
  } catch (e) { next(e); }
});

// Tək gizli evi birdəfəlik sil
router.post('/houses/delete-many', async (req, res, next) => {
  try {
    const ids = (req.body && req.body.ids) || [];
    const r = await houses.deleteHouses(ids);
    audit(req, 'HOUSE_DELETE_MANY', null, { requested: r.requested, deleted: r.deleted });
    ok(res, r);
  } catch (e) { next(e); }
});

router.delete('/houses/:id/permanent', async (req, res, next) => {
  try {
    const r = await houses.removeInactiveHouse(req.params.id);
    audit(req, 'HOUSE_DELETE_PERMANENT', req.params.id, r);
    ok(res, r);
  } catch (e) { next(e); }
});

// Bütün kəndi bir kliklə nömrələ: { village?, city?, lat?, lng?, scheme?, maxDistanceM?, noStreet?, excludeStreets?, apply? }
router.post('/villages/number', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await villageNumber.numberVillage(body);
    if (r.applied) {
      audit(req, 'VILLAGE_NUMBER', null, { village: r.village.name, city: r.village.city, numbered: r.counts.numbered, streets: r.counts.streets });
    }
    ok(res, r);
  } catch (e) { next(e); }
});

// Küçəni nömrələ: apply=false → önbaxış (heç nə yazılmır), apply=true → bazaya yazılır (audit jurnalına düşür)
router.post('/streets/renumber', async (req, res, next) => {
  try {
    const body = req.body || {};
    const r = await streetRenumber.renumberStreet(body);
    if (r.applied) {
      audit(req, 'STREET_RENUMBER', null, {
        street: r.street && r.street.name,
        area: body.area || '',
        changed: r.counts.changed,
        total: r.counts.total,
      });
    }
    ok(res, r);
  } catch (e) { next(e); }
});

router.patch('/houses/:id', async (req, res, next) => {
  try {
    const house = await houses.updateHouse(req.params.id, req.body || {});
    audit(req, 'HOUSE_UPDATE', house.id, req.body || {});
    ok(res, { house });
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
    knownPlaces.clearSearchCache(); // axtarışda dərhal görünsün
    audit(req, 'KNOWN_PLACE_CREATE', place._id, { name: place.name });
    ok(res, { place }, {}, 201);
  } catch (e) { next(e); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const place = await knownPlaces.adminUpdate(req.params.id, req.body || {});
    knownPlaces.clearSearchCache(); // axtarışda dərhal görünsün
    audit(req, 'KNOWN_PLACE_UPDATE', place._id, req.body || {});
    ok(res, { place });
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const result = await knownPlaces.adminRemove(req.params.id);
    knownPlaces.clearSearchCache(); // axtarışda dərhal görünsün
    audit(req, 'KNOWN_PLACE_DELETE', req.params.id, result);
    ok(res, result);
  } catch (e) { next(e); }
});

module.exports = router;
