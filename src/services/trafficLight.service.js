/**
 * Svetoforlar (sürücü xəritəsi).
 *
 * Yük: bütün ölkədə bir neçə min nöqtədir (OSM-də Azərbaycan üzrə ~800). Sürücü tətbiqi siyahını BİR DƏFƏ yükləyir
 * və telefonda saxlayır; sonra yalnız ETag ilə yoxlayır (dəyişiklik yoxdursa 304, gövdə yoxdur). Server siyahını
 * hər prosesdə CACHE_MS müddətinə yaddaşda saxlayır: minlərlə sürücü eyni anda soruşsa belə Mongo-ya prosesdə
 * 30 san-də ən çox bir sorğu gedir. ETag = məzmunun SHA-1-i (versiya sayğacı / saat fərqi problemi yoxdur).
 *
 * Admin dəyişəndə: bu prosesin keşi dərhal təmizlənir, sürücülərə `traffic_lights_changed` hadisəsi isə
 * BROADCAST_DELAY_MS sonra (ardıcıl redaktələr bir hadisəyə yığılır; o vaxta qədər bütün proseslərin keşi
 * yenilənmiş olur). Tətbiq hadisəni alanda təsadüfi gecikmə ilə yenidən soruşur (eyni saniyədə yüklənmə olmasın).
 */
const crypto = require('crypto');
const { TrafficLight } = require('../models');

const CACHE_MS = Number(process.env.TRAFFIC_LIGHTS_CACHE_MS || 30_000);
const BROADCAST_DELAY_MS = Number(process.env.TRAFFIC_LIGHTS_BROADCAST_MS || 45_000);
const MAX_ITEMS = 50_000;
// Azərbaycan və ətrafı (səhv klik / sıfır koordinat qəbul olunmasın)
const BOUNDS = { minLat: 38.0, maxLat: 42.2, minLng: 44.5, maxLng: 51.0 };

let cache = null; // { at, etag, body }
let broadcastTimer = null;

function validPoint(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  if (la < BOUNDS.minLat || la > BOUNDS.maxLat || ln < BOUNDS.minLng || ln > BOUNDS.maxLng) return null;
  return { lat: la, lng: ln };
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/** Sürücü tətbiqi üçün yığcam siyahı: [[id, lng, lat], ...] (id — son 8 simvol, yalnız açar kimi). */
async function buildPayload() {
  const rows = await TrafficLight.find({ active: true })
    .select({ location: 1 })
    .sort({ _id: 1 })
    .limit(MAX_ITEMS)
    .lean();
  const items = rows.map((r) => [String(r._id).slice(-8), round6(r.location.coordinates[0]), round6(r.location.coordinates[1])]);
  const json = JSON.stringify(items);
  const etag = `"tl-${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
  return { etag, body: `{"success":true,"data":{"etag":${JSON.stringify(etag)},"items":${json}},"error":null,"meta":{}}` };
}

/** Keşlənmiş siyahı (prosesdə CACHE_MS). Eyni anda gələn sorğular bir Mongo sorğusunu paylaşır. */
let inflight = null;
async function getPayload(now = Date.now()) {
  if (cache && now - cache.at < CACHE_MS) return cache;
  if (!inflight) {
    inflight = buildPayload()
      .then((p) => {
        cache = { ...p, at: Date.now() };
        return cache;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** HTTP cavabı (sürücü route-u): ETag uyğun gəlirsə 304 gövdəsiz, əks halda hazır JSON. */
async function sendPayload(req, res) {
  const p = await getPayload();
  res.set('ETag', p.etag);
  res.set('Cache-Control', 'private, no-cache');
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').map((x) => x.trim().replace(/^W\//, '')).includes(p.etag)) {
    return res.status(304).end();
  }
  return res.type('application/json').send(p.body);
}

function invalidate() {
  cache = null;
}

/** Sürücülərə xəbər (ardıcıl redaktələr bir hadisəyə yığılır). */
function scheduleBroadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    try {
      require('../websocket/emitter').toDrivers(null, 'traffic_lights_changed', { at: new Date().toISOString() });
    } catch (_) {
      /* soket yoxdursa tətbiq növbəti yoxlamada yeniləyəcək */
    }
  }, BROADCAST_DELAY_MS);
  if (broadcastTimer.unref) broadcastTimer.unref();
}

function changed() {
  invalidate();
  scheduleBroadcast();
}

// ---------------------------------------------------------------- admin

const view = (d) => ({
  _id: d._id,
  lat: d.location.coordinates[1],
  lng: d.location.coordinates[0],
  source: d.source,
  active: d.active !== false,
  note: d.note || '',
  updatedAt: d.updatedAt,
});

/** Xəritənin görünən hissəsindəki svetoforlar (admin). Gizlədilmiş OSM svetoforları da (boz). */
async function listBox({ minLat, minLng, maxLat, maxLng }, { includeHidden = true, limit = 3000 } = {}) {
  const box = [Number(minLng), Number(minLat), Number(maxLng), Number(maxLat)];
  if (box.some((v) => !Number.isFinite(v))) return { items: [], total: 0 };
  const filter = {
    location: {
      $geoWithin: {
        $geometry: {
          type: 'Polygon',
          coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]],
        },
      },
    },
    ...(includeHidden ? {} : { active: true }),
  };
  const rows = await TrafficLight.find(filter).limit(Math.min(limit, 5000)).lean();
  return { items: rows.map(view) };
}

async function stats() {
  const [active, hidden, admin] = await Promise.all([
    TrafficLight.countDocuments({ active: true }),
    TrafficLight.countDocuments({ active: false }),
    TrafficLight.countDocuments({ source: 'admin', active: true }),
  ]);
  return { active, hidden, admin, osm: active - admin };
}

/** Yaxında (8 m) aktiv svetofor varsa təkrar əlavə edilmir. */
async function create({ lat, lng, note }, userId) {
  const pt = validPoint(lat, lng);
  if (!pt) return { error: 'INVALID_LOCATION' };
  const dup = await TrafficLight.findOne({
    active: true,
    location: { $nearSphere: { $geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] }, $maxDistance: 8 } },
  }).lean();
  if (dup) return { error: 'DUPLICATE', item: view(dup) };
  const doc = await TrafficLight.create({
    location: { type: 'Point', coordinates: [pt.lng, pt.lat] },
    source: 'admin',
    note: String(note || '').slice(0, 120),
    createdBy: userId || null,
  });
  changed();
  return { item: view(doc.toObject()) };
}

async function update(id, { lat, lng, note, active }) {
  const doc = await TrafficLight.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  if (lat !== undefined || lng !== undefined) {
    const pt = validPoint(lat, lng);
    if (!pt) return { error: 'INVALID_LOCATION' };
    doc.location = { type: 'Point', coordinates: [pt.lng, pt.lat] };
  }
  if (note !== undefined) doc.note = String(note || '').slice(0, 120);
  if (active !== undefined) doc.active = !!active;
  if (doc.source === 'osm') doc.edited = true;
  await doc.save();
  changed();
  return { item: view(doc.toObject()) };
}

/** Admin svetoforu silinir; OSM svetoforu gizlədilir (növbəti importda geri gəlməsin). */
async function remove(id) {
  const doc = await TrafficLight.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  if (doc.source === 'osm') {
    doc.active = false;
    doc.edited = true;
    await doc.save();
  } else {
    await TrafficLight.deleteOne({ _id: doc._id });
  }
  changed();
  return { removed: true, hidden: doc.source === 'osm' };
}

module.exports = {
  validPoint, getPayload, sendPayload, invalidate, changed, scheduleBroadcast, listBox, stats, create, update, remove,
  BOUNDS, CACHE_MS, BROADCAST_DELAY_MS,
  _resetForTests: () => {
    cache = null;
    inflight = null;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
  },
};
