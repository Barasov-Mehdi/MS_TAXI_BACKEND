/**
 * Öz ünvan bazasında axtarış (KnownPlace) + admin idarəetməsi.
 * Müştəri tətbiqi əvvəlcə buradan soruşur; kifayət qədər nəticə yoxdursa Mapbox-a gedir.
 */
const mongoose = require('mongoose');
const { KnownPlace } = require('../models');
const { AppError } = require('../utils/errors');
const { haversineMeters: hav } = require('../utils/geo');

const haversineMeters = (a, b) => hav(a.lat, a.lng, b.lat, b.lng);
const { normalizeText, tokensOf, queryTokens, escapeRegex } = require('../utils/placeText');

const LOCAL_RADIUS_M = 40000; // "öz bölgəsi"
const EARTH_RADIUS_M = 6378100;
const CANDIDATES = 200; // hər sorğuda baxılan maksimum namizəd
const KINDS = ['city', 'village', 'district', 'street', 'address', 'poi'];

// Müştəri tətbiqinin başa düşdüyü növ adları (typeLabel)
const CLIENT_TYPE = {
  city: 'place',
  village: 'locality',
  district: 'neighborhood',
  street: 'street',
  address: 'address',
  poi: 'poi',
};

function validPoint(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  return { lat: la, lng: ln };
}

function textScore(place, normQuery, tokens) {
  const name = normalizeText(place.name);
  const full = `${name} ${normalizeText(place.address)}`;
  let score = 0;
  if (name === normQuery) score += 70;
  else if (name.startsWith(normQuery)) score += 55;
  else if (name.split(' ').some((w) => w.startsWith(tokens[0]))) score += 35;
  else if (name.includes(tokens[0])) score += 15;
  const words = full.split(' ');
  const inName = tokens.filter((t) => name.split(' ').some((w) => w.startsWith(t))).length;
  const inFull = tokens.filter((t) => words.some((w) => w.startsWith(t))).length;
  score += (inName / tokens.length) * 20 + (inFull / tokens.length) * 10;
  // "Nizami 12" → ev nömrəsi tutan ünvan
  const num = normQuery.match(/\b\d+[a-z]?\b/);
  if (num && name.split(' ').includes(num[0])) score += 12;
  return score;
}

function proximityScore(distanceM) {
  if (distanceM == null) return 0;
  if (distanceM < 1000) return 16;
  if (distanceM < 5000) return 12;
  if (distanceM < LOCAL_RADIUS_M) return 8;
  return 0;
}

const KIND_BOOST = { address: 5, poi: 4, street: 3, city: 2, village: 1, district: 1 };

function toClient(p, distanceM, score) {
  const [lng, lat] = p.location.coordinates;
  return {
    id: `kp:${p._id}`,
    title: p.name,
    subtitle: p.address || '',
    lat,
    lng,
    provider: 'own',
    type: CLIENT_TYPE[p.kind] || 'poi',
    category: p.category || undefined,
    distanceM: distanceM == null ? undefined : Math.round(distanceM),
    score: Math.round(score),
  };
}

/**
 * @param {string} query
 * @param {{lat:number,lng:number}|null} near
 * @returns {Promise<Array>} ən uyğun nəticələr (score azalan)
 */
async function search(query, near, { limit = 10 } = {}) {
  const tokens = queryTokens(query);
  const normQuery = tokens.join(' ');
  if (!tokens.length || normQuery.length < 2) return [];

  const filter = {
    active: true,
    $and: tokens.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } })),
  };
  const fields = 'name address kind category location rank';
  const jobs = [KnownPlace.find(filter).select(fields).sort({ rank: -1 }).limit(CANDIDATES).lean()];
  if (near) {
    jobs.push(
      KnownPlace.find({
        ...filter,
        location: { $geoWithin: { $centerSphere: [[near.lng, near.lat], LOCAL_RADIUS_M / EARTH_RADIUS_M] } },
      })
        .select(fields)
        .limit(CANDIDATES)
        .lean()
    );
  }
  const lists = await Promise.all(jobs);

  const seen = new Set();
  const scored = [];
  lists.flat().forEach((p) => {
    const id = String(p._id);
    if (seen.has(id) || !p.location || !Array.isArray(p.location.coordinates)) return;
    seen.add(id);
    const [lng, lat] = p.location.coordinates;
    const distanceM = near ? haversineMeters(near, { lat, lng }) : null;
    const score =
      textScore(p, normQuery, tokens) + proximityScore(distanceM) + (KIND_BOOST[p.kind] || 0) + Math.min(p.rank || 0, 20);
    scored.push({ p, distanceM, score });
  });

  scored.sort((a, b) => b.score - a.score || (a.distanceM ?? 0) - (b.distanceM ?? 0));

  // Eyni ad + 60 m-dən yaxın = eyni yer (OSM-də nöqtə və bina ayrıca ola bilər)
  const out = [];
  for (const s of scored) {
    if (out.length >= limit) break;
    const [lng, lat] = s.p.location.coordinates;
    const dup = out.some(
      (o) => normalizeText(o.p.name) === normalizeText(s.p.name) && haversineMeters({ lat, lng }, { lat: o.lat, lng: o.lng }) < 60
    );
    if (!dup) out.push({ ...s, lat, lng });
  }
  return out.map((s) => toClient(s.p, s.distanceM, s.score));
}

// ------------------------------------------------------------------ reverse

// Nöqtənin ünvanı: hansı növ, hansı məsafəyə qədər qəbul olunur (prioritet sırası ilə)
const REVERSE_RULES = [
  { kind: 'address', maxM: 35 },
  { kind: 'poi', maxM: 30 },
  { kind: 'street', maxM: 120 },
  { kind: 'address', maxM: 80 },
  { kind: 'poi', maxM: 60 },
];
const REVERSE_MAX_M = 120;
// Küçə tapılmayanda: kənd / məhəllə / şəhər mərkəzinə qədər maksimum məsafə
const SETTLEMENT_MAX_M = { village: 3000, district: 2000, city: 10000 };

/**
 * GPS nöqtəsinin ünvanı öz bazadan. Yaxında uyğun yer yoxdursa null (tətbiq Mapbox-a müraciət edir).
 * Qaytarılan koordinat həmişə nöqtənin özüdür (tapılan binanınkı yox).
 * @returns {Promise<{label:string,address:string,lat:number,lng:number,kind:string,distanceM:number}|null>}
 */
async function reverse(pt) {
  const rows = await KnownPlace.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: REVERSE_MAX_M,
        spherical: true,
        query: { active: true, kind: { $in: ['address', 'poi', 'street'] } },
      },
    },
    { $limit: 30 },
    { $project: { name: 1, address: 1, kind: 1, distanceM: 1 } },
  ]);
  const asResult = (hit) => ({
    label: hit.name,
    address: [hit.name, hit.address].filter(Boolean).join(', '),
    lat: pt.lat,
    lng: pt.lng,
    kind: hit.kind,
    distanceM: Math.round(hit.distanceM),
  });
  for (const rule of REVERSE_RULES) {
    const hit = rows.find((r) => r.kind === rule.kind && r.distanceM <= rule.maxM);
    if (hit) return asResult(hit);
  }

  // Yaxında küçə / ünvan yoxdursa (kəndlərdə OSM-də çox vaxt olmur): ən yaxın kənd / məhəllə, sonra şəhər
  const settlements = await KnownPlace.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: SETTLEMENT_MAX_M.city,
        spherical: true,
        query: { active: true, kind: { $in: ['village', 'district', 'city'] } },
      },
    },
    { $limit: 10 },
    { $project: { name: 1, address: 1, kind: 1, distanceM: 1 } },
  ]);
  const local = settlements.find((r) => r.kind !== 'city' && r.distanceM <= SETTLEMENT_MAX_M[r.kind]);
  if (local) return asResult(local);
  const city = settlements.find((r) => r.kind === 'city');
  return city ? asResult(city) : null;
}

// ------------------------------------------------------------------ admin

function cleanInput(body, { partial = false } = {}) {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = String(body.name || '').trim();
    if (!name) throw new AppError('VALIDATION_ERROR', 'Ad boş ola bilməz', 400);
    out.name = name.slice(0, 200);
  }
  if (body.address !== undefined) out.address = String(body.address || '').trim().slice(0, 300);
  if (body.category !== undefined) out.category = String(body.category || '').trim().slice(0, 60);
  if (body.kind !== undefined || !partial) {
    const kind = body.kind || 'poi';
    if (!KINDS.includes(kind)) throw new AppError('VALIDATION_ERROR', 'Yanlış növ', 400);
    out.kind = kind;
  }
  if (body.rank !== undefined) {
    const rank = Number(body.rank);
    if (!Number.isFinite(rank)) throw new AppError('VALIDATION_ERROR', 'Yanlış sıra', 400);
    out.rank = Math.max(0, Math.min(100, Math.round(rank)));
  }
  if (body.active !== undefined) out.active = !!body.active;
  if (body.lat !== undefined || body.lng !== undefined || !partial) {
    const pt = validPoint(body.lat, body.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    out.location = { type: 'Point', coordinates: [pt.lng, pt.lat] };
  }
  return out;
}

async function adminList({ q = '', source, page = 1, limit = 50 } = {}) {
  const filter = {};
  if (source === 'osm' || source === 'admin') filter.source = source;
  const tokens = queryTokens(q);
  if (tokens.length) filter.$and = tokens.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } }));
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const pg = Math.max(1, Number(page) || 1);
  const [items, total] = await Promise.all([
    KnownPlace.find(filter).sort({ rank: -1, name: 1 }).skip((pg - 1) * lim).limit(lim).lean(),
    KnownPlace.countDocuments(filter),
  ]);
  return { items, total, page: pg, limit: lim };
}

async function adminCreate(body) {
  const data = cleanInput(body || {});
  data.tokens = tokensOf(data.name, data.address);
  data.source = 'admin';
  return KnownPlace.create(data);
}

async function adminUpdate(id, body) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const place = await KnownPlace.findById(id);
  if (!place) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const data = cleanInput(body || {}, { partial: true });
  Object.assign(place, data);
  if (place.source === 'osm') place.edited = true;
  // OSM yerində alternativ adlar tokenlərdə qalsın: yalnız yeni sözlər əlavə olunur
  const fresh = tokensOf(place.name, place.address);
  place.tokens = place.source === 'osm' ? [...new Set([...(place.tokens || []), ...fresh])] : fresh;
  await place.save();
  return place;
}

/** Admin yeri: silinir. OSM yeri: deaktiv edilir (növbəti importda geri qayıtmasın). */
async function adminRemove(id) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const place = await KnownPlace.findById(id);
  if (!place) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  if (place.source === 'osm') {
    place.active = false;
    await place.save();
    return { id, deactivated: true };
  }
  await KnownPlace.deleteOne({ _id: place._id });
  return { id, deleted: true };
}

module.exports = { search, reverse, adminList, adminCreate, adminUpdate, adminRemove, validPoint, textScore };
