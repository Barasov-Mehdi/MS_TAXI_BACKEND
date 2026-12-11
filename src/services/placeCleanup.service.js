/**
 * Ünvan bazasının təmizlənməsi (admin "Ünvan təmizliyi" bölməsi).
 *
 *  - Bölgə üzrə (Bakı, Zaqatala, Gəncə …: mərkəz + radius) ünvanları süzmək, seçib silmək
 *  - Süzgəcə uyğun BÜTÜN ünvanları silmək (məs. Zaqataladakı bütün OSM ünvanları)
 *  - Eyni məlumatlı (ad + alt sətir + növ + ev nömrəsi eyni, bir-birinə yaxın) təkrarları tapmaq və silmək
 *
 * Silinən OSM yerinin osmId-si "osm_tombstones" kolleksiyasına yazılır: növbəti OSM importu (scripts/import-osm.js)
 * həmin yeri geri gətirmir. Admin-in əlavə etdiyi yerlər sadəcə silinir.
 */
const mongoose = require('mongoose');
const { KnownPlace } = require('../models');
const { AppError } = require('../utils/errors');
const { haversineMeters } = require('../utils/geo');
const { queryTokens, escapeRegex } = require('../utils/placeText');
const knownPlaces = require('./knownPlace.service');

const EARTH_RADIUS_KM = 6378.1;
const KINDS = ['city', 'village', 'district', 'street', 'address', 'poi'];
const MAX_IDS = 2000; // bir sorğuda seçilib silinən maksimum
const DELETE_BATCH = 1000;
const DUP_SCAN_MAX = 200000; // təkrar axtarışında baxılan maksimum sənəd

/**
 * Hazır bölgələr (şəhər mərkəzi + standart radius, km). Admin "Şəhərlər" bölməsində mərkəzi olan şəhərlər
 * bu siyahıdakı eyni adlı bölgənin yerini tutur.
 */
const PRESET_REGIONS = [
  { name: 'Bakı', lat: 40.4093, lng: 49.8671, radiusKm: 30 },
  { name: 'Sumqayıt', lat: 40.5897, lng: 49.6686, radiusKm: 12 },
  { name: 'Gəncə', lat: 40.6828, lng: 46.3606, radiusKm: 15 },
  { name: 'Zaqatala', lat: 41.6336, lng: 46.6431, radiusKm: 15 },
  { name: 'Balakən', lat: 41.7263, lng: 46.4048, radiusKm: 12 },
  { name: 'Qax', lat: 41.4225, lng: 46.9206, radiusKm: 12 },
  { name: 'Şəki', lat: 41.1919, lng: 47.1706, radiusKm: 15 },
  { name: 'Qəbələ', lat: 40.9814, lng: 47.8458, radiusKm: 12 },
  { name: 'Mingəçevir', lat: 40.764, lng: 47.0595, radiusKm: 10 },
  { name: 'Şamaxı', lat: 40.6314, lng: 48.6414, radiusKm: 10 },
  { name: 'Quba', lat: 41.3611, lng: 48.5134, radiusKm: 12 },
  { name: 'Şirvan', lat: 39.9317, lng: 48.9203, radiusKm: 10 },
  { name: 'Lənkəran', lat: 38.7543, lng: 48.8506, radiusKm: 12 },
  { name: 'Naxçıvan', lat: 39.2089, lng: 45.4122, radiusKm: 15 },
];

const lowerAz = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('az');

/** Bölgələr: admin şəhərləri (mərkəzi olanlar) + hazır siyahıdan çatışmayanlar. */
async function regions() {
  const { City } = require('../models'); // eslint-disable-line global-require
  const cities = await City.find({}).sort({ sortOrder: 1, name: 1 }).lean();
  const out = [];
  const seen = new Set();
  for (const c of cities) {
    if (!c.center || c.center.lat == null || c.center.lng == null) continue;
    out.push({ name: c.name, lat: c.center.lat, lng: c.center.lng, radiusKm: Math.min(Number(c.radiusKm) || 15, 60), cityId: String(c._id) });
    seen.add(lowerAz(c.name));
  }
  for (const p of PRESET_REGIONS) if (!seen.has(lowerAz(p.name))) out.push({ ...p });
  return out;
}

/** Sorğu parametrlərindən MongoDB süzgəci. lat/lng/radiusKm verilməsə bütün ölkə. */
function buildFilter(params = {}) {
  const filter = {};
  const lat = Number(params.lat);
  const lng = Number(params.lng);
  const radiusKm = Number(params.radiusKm);
  if (params.lat != null && params.lat !== '' && Number.isFinite(lat) && Number.isFinite(lng)) {
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    const r = Math.min(Math.max(Number.isFinite(radiusKm) ? radiusKm : 15, 0.1), 300);
    filter.location = { $geoWithin: { $centerSphere: [[lng, lat], r / EARTH_RADIUS_KM] } };
  }
  if (params.source === 'osm' || params.source === 'admin' || params.source === 'auto') filter.source = params.source;
  if (KINDS.includes(params.kind)) filter.kind = params.kind;
  if (params.active === 'true') filter.active = { $ne: false };
  if (params.active === 'false') filter.active = false;
  const tokens = queryTokens(params.q || '');
  if (tokens.length) filter.$and = tokens.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } }));
  return filter;
}

const PROJECTION = 'name address kind category source osmId houseNumber street active edited rank location createdAt';

async function list(params = {}) {
  const filter = buildFilter(params);
  const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
  const page = Math.max(1, Number(params.page) || 1);
  const [items, total] = await Promise.all([
    KnownPlace.find(filter).select(PROJECTION).sort({ name: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    KnownPlace.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

/** Silinən OSM yerləri importda geri gəlməsin. */
async function tombstone(osmIds) {
  const ids = osmIds.filter(Boolean);
  if (!ids.length) return;
  const at = new Date();
  await mongoose.connection.collection('osm_tombstones').bulkWrite(
    ids.map((id) => ({ updateOne: { filter: { _id: id }, update: { $setOnInsert: { at } }, upsert: true } })),
    { ordered: false }
  );
}

function clearCaches() {
  knownPlaces.clearSearchCache();
  if (typeof knownPlaces.clearHouseCache === 'function') knownPlaces.clearHouseCache();
}

/** _id siyahısı ilə silmə (daxili; batch-lərlə). */
async function removeIds(ids) {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const chunk = ids.slice(i, i + DELETE_BATCH);
    // eslint-disable-next-line no-await-in-loop
    const osm = await KnownPlace.find({ _id: { $in: chunk }, source: 'osm', osmId: { $exists: true } }).select('osmId').lean();
    // eslint-disable-next-line no-await-in-loop
    await tombstone(osm.map((d) => d.osmId));
    // eslint-disable-next-line no-await-in-loop
    const r = await KnownPlace.deleteMany({ _id: { $in: chunk } });
    deleted += r.deletedCount || 0;
  }
  if (deleted) clearCaches();
  return deleted;
}

/** Seçilmiş yerləri silir. */
async function deleteByIds(rawIds) {
  if (!Array.isArray(rawIds) || !rawIds.length) throw new AppError('VALIDATION_ERROR', 'Silinəcək ünvan seçilməyib', 400);
  if (rawIds.length > MAX_IDS) throw new AppError('VALIDATION_ERROR', `Bir dəfəyə ən çox ${MAX_IDS} ünvan silinə bilər`, 400);
  const ids = [...new Set(rawIds.map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('VALIDATION_ERROR', 'Yanlış ünvan seçimi', 400);
  return { deleted: await removeIds(ids.map((id) => new mongoose.Types.ObjectId(id))) };
}

/**
 * Süzgəcə uyğun BÜTÜN yerləri silir. expectedTotal admin ekranda gördüyü saydır: arada say dəyişibsə
 * (başqa admin silib / import gedib) silinmir, 409 qaytarılır — admin yenidən baxıb təsdiqləyir.
 */
async function deleteMatching(params = {}) {
  const filter = buildFilter(params);
  if (!filter.location && !filter.source && !filter.kind && !filter.$and && params.all !== true) {
    throw new AppError('VALIDATION_ERROR', 'Bütün bazanı silmək üçün bölgə və ya süzgəc seçin', 400);
  }
  const total = await KnownPlace.countDocuments(filter);
  const expected = Number(params.expectedTotal);
  if (!Number.isFinite(expected) || expected !== total) {
    throw new AppError('COUNT_CHANGED', `Say dəyişib (indi ${total}). Siyahını yeniləyin və yenidən təsdiqləyin`, 409, { total });
  }
  let deleted = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await KnownPlace.find(filter).select('_id').limit(DELETE_BATCH).lean();
    if (!batch.length) break;
    // eslint-disable-next-line no-await-in-loop
    deleted += await removeIds(batch.map((d) => d._id));
    if (batch.length < DELETE_BATCH) break;
  }
  return { deleted };
}

// ---------------------------------------------------------------- təkrarlar

/** Eyni məlumat açarı: ad + alt sətir + növ + ev nömrəsi (Azərbaycan hərfləri ilə kiçik hərf). */
const dupKey = (p) => [lowerAz(p.name), lowerAz(p.address), p.kind || '', lowerAz(p.houseNumber)].join('|');

/** Saxlanılacaq yer: admin > redaktə olunmuş > aktiv > yüksək sıra > ev nömrəli > köhnə. */
function keeperOrder(a, b) {
  const score = (p) => [p.source === 'admin' ? 1 : 0, p.edited ? 1 : 0, p.active !== false ? 1 : 0, Number(p.rank) || 0, p.houseNumber ? 1 : 0];
  const sa = score(a);
  const sb = score(b);
  for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return sb[i] - sa[i];
  return new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
}

const pt = (p) => ({ lat: p.location.coordinates[1], lng: p.location.coordinates[0] });

/**
 * Təkrar qrupları: eyni açar VƏ bir-birinə distanceM-dən yaxın. (Eyni adlı, amma fərqli yerlərdəki
 * məkanlar — məs. "Aptek", alt sətir "Bakı" — ayrı qrupa düşür, səhvən silinmir.)
 */
async function findDuplicateGroups(params = {}) {
  const filter = buildFilter(params);
  const distanceM = Math.min(Math.max(Number(params.distanceM) || 100, 5), 2000);
  const byKey = new Map();
  let scanned = 0;
  const cursor = KnownPlace.find(filter).select(PROJECTION).lean().batchSize(5000).cursor();
  // eslint-disable-next-line no-restricted-syntax
  for await (const p of cursor) {
    scanned += 1;
    if (scanned > DUP_SCAN_MAX) {
      await cursor.close();
      throw new AppError('TOO_MANY', `Bölgədə ${DUP_SCAN_MAX}-dən çox ünvan var: daha kiçik bölgə və ya süzgəc seçin`, 400);
    }
    if (!p.location || !Array.isArray(p.location.coordinates)) continue;
    const k = dupKey(p);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(p);
  }
  const groups = [];
  for (const items of byKey.values()) {
    if (items.length < 2) continue;
    // Yaxınlıq üzrə klasterlər (sadə, qrup kiçik olur)
    const clusters = [];
    for (const p of items) {
      const c = clusters.find((cl) => cl.some((q) => haversineMeters(pt(p).lat, pt(p).lng, pt(q).lat, pt(q).lng) <= distanceM));
      if (c) c.push(p);
      else clusters.push([p]);
    }
    for (const cl of clusters) {
      if (cl.length < 2) continue;
      cl.sort(keeperOrder);
      groups.push({ key: `${String(cl[0]._id)}`, keepId: String(cl[0]._id), items: cl });
    }
  }
  groups.sort((a, b) => b.items.length - a.items.length || String(a.items[0].name).localeCompare(String(b.items[0].name), 'az'));
  const extras = groups.reduce((n, g) => n + g.items.length - 1, 0);
  return { groups, scanned, extras, distanceM };
}

async function duplicates(params = {}) {
  const { groups, scanned, extras, distanceM } = await findDuplicateGroups(params);
  const limit = Math.max(1, Math.min(200, Number(params.limit) || 50));
  const page = Math.max(1, Number(params.page) || 1);
  return { groups: groups.slice((page - 1) * limit, page * limit), totalGroups: groups.length, extras, scanned, distanceM, page, limit };
}

/** Bütün təkrar qruplarında ən yaxşısını saxlayıb qalanlarını silir. */
async function cleanDuplicates(params = {}) {
  const { groups, extras } = await findDuplicateGroups(params);
  const expected = Number(params.expectedExtras);
  if (!Number.isFinite(expected) || expected !== extras) {
    throw new AppError('COUNT_CHANGED', `Təkrar sayı dəyişib (indi ${extras}). Siyahını yeniləyin və yenidən təsdiqləyin`, 409, { extras });
  }
  const ids = groups.flatMap((g) => g.items.slice(1).map((p) => p._id));
  return { deleted: await removeIds(ids), groups: groups.length };
}

module.exports = {
  regions,
  buildFilter,
  list,
  deleteByIds,
  deleteMatching,
  duplicates,
  cleanDuplicates,
  findDuplicateGroups,
  dupKey,
  keeperOrder,
  PRESET_REGIONS,
};
