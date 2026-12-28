/**
 * Radarlar və piyada keçidləri (sürücü naviqasiyası).
 *
 * Yük svetoforlarla eyni prinsiplə azdır (services/trafficLight.service.js): sürücü siyahını bir dəfə yükləyir, sonra
 * yalnız ETag ilə yoxlayır (304, gövdəsiz). Yaxınlaşma TELEFONDA hesablanır — server sürücünün hər GPS-ində heç nə etmir.
 *
 * İlk məlumat: src/data/road-alerts.json (OpenStreetMap, ODbL). Server ilk dəfə qalxanda bazaya BİR DƏFƏ yazılır.
 */
const crypto = require('crypto');
const { RoadAlert, SystemSetting } = require('../models');
const { validPoint } = require('./trafficLight.service');

const CACHE_MS = Number(process.env.ROAD_ALERTS_CACHE_MS || 30_000);
const BROADCAST_DELAY_MS = Number(process.env.ROAD_ALERTS_BROADCAST_MS || 45_000);
const MAX_ITEMS = 50_000;
const KINDS = ['camera', 'crossing'];
const SEED_FLAG = 'migration_road_alerts_v1';

let cache = null; // { at, etag, body }
let inflight = null;
let broadcastTimer = null;

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const codeOf = (r) => (r.kind === 'camera' ? 1 : r.signals ? 3 : 2);

/** Tətbiq üçün sətir: [lng, lat, növ, hədd, istiqamət]; növ: 1 radar, 2 piyada keçidi, 3 işıqforlu piyada keçidi. */
function toApp(r) {
  const base = [round6(r.location.coordinates[0]), round6(r.location.coordinates[1]), codeOf(r)];
  return r.kind === 'camera' ? [...base, r.limit || 0, r.bearing == null ? -1 : r.bearing] : base;
}

/** Bütün ölkənin siyahısı — YALNIZ köhnə tətbiq versiyaları üçün. Yeniləri bölgə-bölgə alır: mapSigns.service.js */
async function buildPayload() {
  const rows = await RoadAlert.find({ active: true })
    .select({ location: 1, kind: 1, limit: 1, bearing: 1, signals: 1 })
    .sort({ _id: 1 })
    .limit(MAX_ITEMS)
    .lean();
  const items = rows.map(toApp);
  const json = JSON.stringify(items);
  const etag = `"ra-${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
  return { etag, body: `{"success":true,"data":{"etag":${JSON.stringify(etag)},"items":${json}},"error":null,"meta":{}}` };
}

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

async function sendPayload(req, res) {
  const p = await getPayload();
  res.set('ETag', p.etag);
  res.set('Cache-Control', 'private, no-cache');
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').map((x) => x.trim().replace(/^W\//, '')).includes(p.etag)) return res.status(304).end();
  return res.type('application/json').send(p.body);
}

/** points: dəyişən nöqtələrin [lng, lat] yerləri (köhnə və yeni). */
function changed(points = null) {
  cache = null;
  require('./mapSigns.service').touch(points);
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    try {
      const emitter = require('../websocket/emitter');
      const at = new Date().toISOString();
      emitter.toDrivers(null, 'road_alerts_changed', { at });
      emitter.toCustomers('road_alerts_changed', { at });
    } catch (_) { /* soket yoxdursa tətbiq növbəti yoxlamada yeniləyəcək */ }
  }, BROADCAST_DELAY_MS);
  if (broadcastTimer.unref) broadcastTimer.unref();
}

// ---------------------------------------------------------------- admin

const view = (d) => ({
  _id: d._id,
  kind: d.kind,
  lat: d.location.coordinates[1],
  lng: d.location.coordinates[0],
  limit: d.limit || 0,
  bearing: d.bearing == null ? -1 : d.bearing,
  signals: !!d.signals,
  source: d.source,
  active: d.active !== false,
});

const cleanLimit = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 5 && n <= 150 ? n : 0;
};
const cleanBearing = (v) => {
  if (v === null || v === undefined || v === '') return -1;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n < 360 ? n : -1;
};

async function listBox({ kind, minLat, minLng, maxLat, maxLng }, limit = 3000) {
  const box = [Number(minLng), Number(minLat), Number(maxLng), Number(maxLat)];
  if (box.some((v) => !Number.isFinite(v))) return { items: [] };
  const rows = await RoadAlert.find({
    ...(KINDS.includes(kind) ? { kind } : {}),
    location: {
      $geoWithin: {
        $geometry: {
          type: 'Polygon',
          coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]],
        },
      },
    },
  }).limit(limit).lean();
  return { items: rows.map(view) };
}

async function stats(kind) {
  const k = KINDS.includes(kind) ? { kind } : {};
  const [active, hidden, admin] = await Promise.all([
    RoadAlert.countDocuments({ ...k, active: true }),
    RoadAlert.countDocuments({ ...k, active: false }),
    RoadAlert.countDocuments({ ...k, source: 'admin', active: true }),
  ]);
  return { active, hidden, admin, osm: active - admin };
}

/** 8 m-də eyni növ aktiv nöqtə varsa təkrar əlavə edilmir (əks istiqamətli radar istisna). */
async function create({ kind, lat, lng, limit, bearing }, userId) {
  if (!KINDS.includes(kind)) return { error: 'INVALID_KIND' };
  const pt = validPoint(lat, lng);
  if (!pt) return { error: 'INVALID_LOCATION' };
  const b = kind === 'camera' ? cleanBearing(bearing) : -1;
  const dup = await RoadAlert.findOne({
    active: true,
    kind,
    ...(kind === 'camera' ? { bearing: b } : {}),
    location: { $nearSphere: { $geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] }, $maxDistance: 8 } },
  }).lean();
  if (dup) return { error: 'DUPLICATE', item: view(dup) };
  const doc = await RoadAlert.create({
    kind,
    location: { type: 'Point', coordinates: [pt.lng, pt.lat] },
    limit: kind === 'camera' ? cleanLimit(limit) : 0,
    bearing: b,
    source: 'admin',
    createdBy: userId || null,
  });
  changed([[pt.lng, pt.lat]]);
  return { item: view(doc.toObject()) };
}

async function update(id, { lat, lng, limit, bearing, active }) {
  const doc = await RoadAlert.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  const from = [...doc.location.coordinates];
  if (lat !== undefined || lng !== undefined) {
    const pt = validPoint(lat, lng);
    if (!pt) return { error: 'INVALID_LOCATION' };
    doc.location = { type: 'Point', coordinates: [pt.lng, pt.lat] };
  }
  if (doc.kind === 'camera' && limit !== undefined) doc.limit = cleanLimit(limit);
  if (doc.kind === 'camera' && bearing !== undefined) doc.bearing = cleanBearing(bearing);
  if (active !== undefined) doc.active = !!active;
  if (doc.source === 'osm') doc.edited = true;
  await doc.save();
  changed([from, [...doc.location.coordinates]]);
  return { item: view(doc.toObject()) };
}

async function remove(id) {
  const doc = await RoadAlert.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  const hidden = doc.source === 'osm';
  if (hidden) {
    doc.active = false;
    doc.edited = true;
    await doc.save();
  } else {
    await RoadAlert.deleteOne({ _id: doc._id });
  }
  changed([[...doc.location.coordinates]]);
  return { removed: true, hidden };
}

// ---------------------------------------------------------------- ilk məlumat

/**
 * OSM radarları və keçidləri bazaya bir dəfə yazılır (bayraq: SystemSetting). Bir neçə server eyni anda başlasa da
 * təkrar yaranmır: osmId unikaldır, upsert yalnız olmayanı əlavə edir. Yarımçıq qalsa növbəti başlanğıcda tamamlanır.
 */
async function seedOnce() {
  if (await SystemSetting.findOne({ key: SEED_FLAG }).lean()) return { skipped: true };
  const rows = require('../data/road-alerts.json');
  await RoadAlert.createIndexes();
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 1000) {
    const ops = rows.slice(i, i + 1000).map(([kind, lng, lat, limit, bearing, osmId, signals]) => ({
      updateOne: {
        filter: { osmId },
        update: {
          $setOnInsert: {
            kind, location: { type: 'Point', coordinates: [lng, lat] }, limit, bearing, signals: !!signals,
            source: 'osm', osmId, active: true, edited: false,
          },
        },
        upsert: true,
      },
    }));
    try {
      const r = await RoadAlert.bulkWrite(ops, { ordered: false });
      inserted += r.upsertedCount || 0;
    } catch (e) {
      if (!e || e.code !== 11000) throw e; // başqa server eyni anda yazıb
    }
  }
  await SystemSetting.updateOne({ key: SEED_FLAG }, { $set: { value: new Date().toISOString() } }, { upsert: true });
  cache = null;
  if (inserted) await require('./mapSigns.service').touch(null);
  return { inserted };
}

module.exports = {
  toApp, getPayload, sendPayload, changed, listBox, stats, create, update, remove, seedOnce, KINDS, SEED_FLAG,
  _resetForTests: () => {
    cache = null;
    inflight = null;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
  },
};
