/**
 * Xəritə məlumatı (müştəri və sürücü tətbiqləri üçün ortaq).
 *   GET /geo/search?q=&lat=&lng=&limit=&poi=1   öz ünvan bazasında axtarış (OSM + admin)
 *   GET /geo/reverse?lat=&lng=                  GPS nöqtəsinin ünvanı öz bazadan
 *   GET /geo/house-numbers/:z/:x/:y   kafeldəki evlərin nömrələri (GeoJSON), yalnız z = 15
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

module.exports = router;
