/**
 * Admin xəritələrində axtarış (Ev nömrələri, Radar və keçidlər, Svetoforlar, Reklam lövhələri, Sponsorlu məkanlar).
 *  GET /admin/map-search?q=&lat=&lng=     ev ünvanı, küçə, kənd, şəhər, məkan və ya koordinat ("41.63, 46.64")
 *  GET /admin/map-search/near?kind=camera|crossing|light&lat=&lng=   həmin yerə ən yaxın 20 nöqtə (≤ 5 km)
 */
const router = require('express').Router();
const { authenticate, requireRoles } = require('../middleware/auth');
const { requirePermission } = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const knownPlaces = require('../services/knownPlace.service');
const { RoadAlert, TrafficLight, City } = require('../models');
const { haversineMeters } = require('../utils/geo');
const { normalizeText: fold } = require('../utils/placeText');

router.use(authenticate, requireRoles('ADMIN'), requirePermission('map'));

/** "41.6312, 46.6433" / "41.6312 46.6433" → nöqtə (Google Maps-dən köçürülən) */
function coordinates(q) {
  const m = /^\s*(-?\d{1,2}[.,]\d+)\s*[,; ]\s*(-?\d{1,3}[.,]\d+)\s*$/.exec(q);
  return m ? knownPlaces.validPoint(m[1].replace(',', '.'), m[2].replace(',', '.')) : null;
}

router.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 100);
    const pt = coordinates(q);
    if (pt) return ok(res, { results: [{ id: 'coord', title: `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`, address: 'Koordinat', type: 'point', lat: pt.lat, lng: pt.lng }] });
    const near = knownPlaces.validPoint(req.query.lat, req.query.lng);
    const [list, cities] = await Promise.all([knownPlaces.searchCached(q, near, { limit: 15 }), City.find().select('name center').lean()]);
    const town = q.length < 2 ? [] : cities
      .filter((c) => c.center && c.center.lat != null && fold(c.name).startsWith(fold(q))).slice(0, 3)
      .map((c) => ({ id: `city:${c._id}`, title: c.name, address: 'Şəhər / rayon', type: 'place', lat: c.center.lat, lng: c.center.lng }));
    return ok(res, {
      results: [...town, ...list.map((r) => ({ id: r.id, title: r.title, address: r.subtitle || '', type: r.type, lat: r.lat, lng: r.lng, distanceM: r.distanceM ?? null, approximate: !!r.approximate }))],
    });
  } catch (e) { return next(e); }
});

router.get('/near', async (req, res, next) => {
  try {
    const pt = knownPlaces.validPoint(req.query.lat, req.query.lng);
    const { kind } = req.query;
    if (!pt || !['camera', 'crossing', 'light'].includes(kind)) throw new AppError('VALIDATION_ERROR', 'kind, lat, lng', 400);
    const Model = kind === 'light' ? TrafficLight : RoadAlert;
    const rows = await Model.find({
      active: true,
      ...(kind === 'light' ? {} : { kind }),
      location: { $nearSphere: { $geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] }, $maxDistance: 5000 } },
    }).select('location limit source').limit(20).lean();
    const items = rows.map((r) => {
      const [lng, lat] = r.location.coordinates;
      return { id: r._id, lat, lng, limit: r.limit || 0, source: r.source, distanceM: Math.round(haversineMeters(pt.lat, pt.lng, lat, lng)) };
    });
    // Hər nöqtənin ünvanı: siyahıda "50 m" yox, "Heydər Əliyev prospekti" görünsün
    const places = await Promise.all(items.map((i) => knownPlaces.reverse(i).catch(() => null)));
    ok(res, { items: items.map((i, k) => ({ ...i, address: (places[k] && (places[k].label || places[k].address)) || '' })) });
  } catch (e) { next(e); }
});

module.exports = router;
