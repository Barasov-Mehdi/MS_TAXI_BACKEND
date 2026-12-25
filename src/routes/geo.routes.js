/**
 * Xəritə məlumatı (müştəri və sürücü tətbiqləri üçün ortaq).
 *   GET /geo/search?q=&lat=&lng=&limit=&poi=1   öz ünvan bazasında axtarış (OSM + admin)
 *   GET /geo/reverse?lat=&lng=                  GPS nöqtəsinin ünvanı öz bazadan
 *   GET /geo/house-numbers/:z/:x/:y   kafeldəki evlərin nömrələri (GeoJSON), yalnız z = 15
 *   POST /geo/route   marşrut (öz OSRM serveri, Mapbox Directions formatında): xətt + naviqasiya addımları
 *   POST /geo/distances   bir nöqtədən 24-ə qədər ünvana yol məsafəsi (öz OSRM, Mapbox Matrix əvəzinə)
 *
 * Qayda: tətbiqlər HƏMİŞƏ əvvəl buranı soruşur. Mapbox yalnız burada heç nə tapılmayanda
 * və ya müştəri "Daha çox nəticə" düyməsini basanda çağırılır.
 *
 * Tətbiq xəritəni ~15.5+ zoom-a yaxınlaşdıranda görünən kafelləri soruşur və evlərin üstündə
 * nömrəni yazır ("12", "12A"). Məlumat öz ünvan bazasındandır (OSM + admin-in əlavə etdiyi evlər).
 */
const express = require('express');
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const knownPlaces = require('../services/knownPlace.service');
const routeService = require('../services/route.service');

const router = express.Router();
router.use(authenticate, requireRoles('CUSTOMER', 'DRIVER'));

// poi=1 → yalnız məkanlar (aptek, kafe...) — sürücü tətbiqinin kateqoriya axtarışı üçün
router.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').slice(0, 100);
    const near = knownPlaces.validPoint(req.query.lat, req.query.lng);
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 10));
    const kinds = req.query.poi === '1' ? ['poi'] : null;
    ok(res, { results: await knownPlaces.searchCached(q, near, { limit, kinds }) });
  } catch (e) {
    next(e);
  }
});

// { place: {label, address, lat, lng, kind, distanceM} | null }
router.get('/reverse', async (req, res, next) => {
  try {
    const pt = knownPlaces.validPoint(req.query.lat, req.query.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    ok(res, { place: await knownPlaces.reverse(pt) });
  } catch (e) {
    next(e);
  }
});

router.get('/house-numbers/:z/:x/:y', async (req, res, next) => {
  try {
    const tile = knownPlaces.validTile(req.params.z, req.params.x, req.params.y);
    if (!tile) throw new AppError('INVALID_TILE', `Yalnız ${knownPlaces.HOUSE_TILE_ZOOM}-ci səviyyə kafelləri`, 400);
    const data = await knownPlaces.houseNumbersInTile(tile);
    // Ev nömrələri nadir dəyişir: telefon 10 dəqiqə öz keşindən istifadə edə bilər
    res.set('Cache-Control', 'private, max-age=600');
    ok(res, data);
  } catch (e) {
    next(e);
  }
});

/**
 * POST /geo/route  { points: [{lat,lng}, ...] (2–25), steps?: bool, heading?: dərəcə, curb?: bool (standart: yox) }
 *   → { code:'Ok', routes:[...Mapbox Directions formatı], source:'osrm'|'mapbox' }
 * Tətbiqlər Mapbox Directions-a birbaşa getmək əvəzinə buranı çağırır: marşrut öz OSRM serverimizdən gəlir
 * (pulsuz). OSRM cavab verməsə server Mapbox-a gündəlik limitlə müraciət edir; o da alınmasa 503 —
 * tətbiq öz ehtiyat yoluna keçir. Tıxac məlumatı (congestion) OSRM-də yoxdur.
 */
router.post('/route', async (req, res, next) => {
  try {
    const raw = Array.isArray(req.body && req.body.points) ? req.body.points : null;
    if (!raw || raw.length < 2 || raw.length > 25) throw new AppError('INVALID_ROUTE', '2–25 nöqtə lazımdır', 400);
    const points = raw.map((p) => knownPlaces.validPoint(p && p.lat, p && p.lng));
    if (points.some((p) => !p)) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    const heading = req.body.heading == null ? null : Number(req.body.heading);
    const result = await routeService.directions(points, { steps: req.body.steps === true, heading, curb: req.body.curb === true });
    if (!result) throw new AppError('ROUTE_UNAVAILABLE', 'Marşrut hazırda hesablana bilmir', 503);
    ok(res, result);
  } catch (e) {
    next(e);
  }
});

/**
 * POST /geo/distances  { origin: {lat,lng}, points: [{lat,lng}, ...] (1–24) }
 *   → { results: [{distanceM, durationMin} | null, ...] }  (points ilə eyni sırada; null — yol tapılmadı)
 * Server əlçatan deyilsə 503: tətbiq düz xətt məsafəsini göstərir (Mapbox-a getmir).
 */
router.post('/distances', async (req, res, next) => {
  try {
    const origin = knownPlaces.validPoint(req.body && req.body.origin && req.body.origin.lat, req.body && req.body.origin && req.body.origin.lng);
    const raw = Array.isArray(req.body && req.body.points) ? req.body.points : null;
    if (!origin || !raw || raw.length < 1 || raw.length > 24) throw new AppError('INVALID_POINTS', 'Başlanğıc və 1–24 ünvan lazımdır', 400);
    const points = raw.map((p) => knownPlaces.validPoint(p && p.lat, p && p.lng));
    if (points.some((p) => !p)) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    const results = await routeService.roadDistances(origin, points);
    if (!results) throw new AppError('ROUTE_UNAVAILABLE', 'Məsafə hazırda hesablana bilmir', 503);
    ok(res, { results });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
