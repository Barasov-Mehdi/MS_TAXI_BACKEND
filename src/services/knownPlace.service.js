/**
 * Öz ünvan bazasında axtarış (KnownPlace) + admin idarəetməsi.
 * Müştəri tətbiqi əvvəlcə buradan soruşur; kifayət qədər nəticə yoxdursa Mapbox-a gedir.
 */
const mongoose = require('mongoose');
const { ByteCache, mb } = require('../utils/byteCache');
const { KnownPlace, StreetLine } = require('../models');
const { AppError } = require('../utils/errors');
const { haversineMeters: hav } = require('../utils/geo');

const haversineMeters = (a, b) => hav(a.lat, a.lng, b.lat, b.lng);
const { normalizeText, tokensOf, queryTokens, escapeRegex } = require('../utils/placeText');
const { houseNumberFromName } = require('../utils/osmPlaces');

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

function toClient(p, distanceM, score, extra = {}) {
  const [lng, lat] = p.location.coordinates;
  return {
    ...extra,
    id: extra.id || `kp:${p._id}`,
    title: extra.title || p.name,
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
 * Bütün ölkədə rank-ı ən yüksək CANDIDATES yer. Evlərin rank-ı 0-dır və bazanın çoxu evdir ("küç" 250 min evə uyğun gəlir):
 * hamısını oxuyub sıralamaq əvəzinə əvvəl rank > 0 olanlar sıralanır, yer qalarsa evlər sıralamasız əlavə olunur (nəticə eynidir).
 */
// Ünvan axtarışı ehtiyat serverdən (secondary) oxunur: ünvanlar nadir dəyişir, sifariş yazan əsas serverin CPU-su boş qalır
const FAR = 'secondaryPreferred';
async function topRanked(filter, fields) {
  const top = await KnownPlace.find({ ...filter, rank: { $gt: 0 } }).select(fields).sort({ rank: -1 }).limit(CANDIDATES).read(FAR).lean();
  if (top.length >= CANDIDATES) return top;
  const rest = await KnownPlace.find({ ...filter, rank: { $not: { $gt: 0 } } }).select(fields).limit(CANDIDATES - top.length).read(FAR).lean();
  return top.concat(rest);
}

/**
 * @param {string} query
 * @param {{lat:number,lng:number}|null} near
 * @returns {Promise<Array>} ən uyğun nəticələr (score azalan)
 */
async function search(query, near, { limit = 10, kinds = null } = {}) {
  const tokens = queryTokens(query);
  const normQuery = tokens.join(' ');
  if (!tokens.length || normQuery.length < 2) return [];

  const filter = {
    active: true,
    $and: tokens.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } })),
  };
  if (Array.isArray(kinds) && kinds.length) filter.kind = { $in: kinds.filter((k) => KINDS.includes(k)) };
  const fields = 'name address kind category location rank';
  const jobs = [topRanked(filter, fields)];
  if (near) {
    jobs.push(
      KnownPlace.find({
        ...filter,
        location: { $geoWithin: { $centerSphere: [[near.lng, near.lat], LOCAL_RADIUS_M / EARTH_RADIUS_M] } },
      })
        .select(fields)
        .limit(CANDIDATES)
        .read(FAR).lean()
    );
  }
  const lists = await Promise.all(jobs);
  // "Bülbül 2": 2 ilə başlayan 20–29, 200… evlər də uyğun gəlir və siyahını doldurub məhz 2 nömrəli evi kənarda qoya bilərdi.
  // Siyahı dolubsa dəqiq nömrə ayrıca soruşulur.
  const exactNum = houseNumberToken(tokens);
  if (near && exactNum && lists[1].length >= CANDIDATES) {
    lists.push(await KnownPlace.find({
      ...filter,
      $and: [{ tokens: exactNum }, ...filter.$and],
      location: { $geoWithin: { $centerSphere: [[near.lng, near.lat], LOCAL_RADIUS_M / EARTH_RADIUS_M] } },
    }).select(fields).limit(CANDIDATES).read(FAR).lean());
  }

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
  const results = out.map((s) => toClient(s.p, s.distanceM, s.score));

  // "Nizami 12" yazılıb, amma bazada 12 nömrəli ev yoxdur (kəndlərdə / kiçik şəhərlərdə OSM-də ev nömrəsi azdır):
  // küçənin özü "Nizami küçəsi 12" adı ilə təklif olunur. Koordinat küçənindir (təxmini), ev nömrəsi isə
  // sifarişin ünvan mətnində qalır — sürücü hansı evə gələcəyini görür.
  const num = houseNumberToken(tokens);
  const wantsAddress = !Array.isArray(kinds) || !kinds.length || kinds.includes('address');
  if (num && wantsAddress && results.length < limit && !results.some((r) => r.type === 'address' && hasNumber(r.title, num))) {
    const approx = await streetWithNumber(tokens, num, near);
    approx
      .filter((a) => !results.some((r) => normalizeText(r.title) === normalizeText(a.title)))
      .slice(0, limit - results.length)
      .forEach((a) => results.push(a));
  }
  return results;
}

// ------------------------------------------------------------------ keşli axtarış

// Eyni sorğu (məs. "aptek") eyni ərazidən dəfələrlə gəlir: 5 dəqiqə yaddaşda saxlanılır.
// Ərazi ~1 km dəqiqliklə yuvarlaqlaşdırılır; məsafə hər sorğuda dəqiq nöqtəyə görə yenidən hesablanır.
const SEARCH_CACHE_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 5000;
const searchCache = new Map();

async function searchCached(query, near, { limit = 10, kinds = null } = {}) {
  const tokens = queryTokens(query);
  if (!tokens.length) return [];
  const area = near ? `${near.lat.toFixed(2)},${near.lng.toFixed(2)}` : '-';
  const key = `${tokens.join(' ')}|${area}|${limit}|${(kinds || []).join(',')}`;
  const hit = searchCache.get(key);
  let list;
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) {
    list = hit.list;
  } else {
    const rounded = near ? { lat: Number(near.lat.toFixed(2)), lng: Number(near.lng.toFixed(2)) } : null;
    list = await search(query, rounded, { limit, kinds });
    if (searchCache.size >= SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
    searchCache.set(key, { at: Date.now(), list });
  }
  if (!near) return list.map((r) => ({ ...r }));
  return list.map((r) => ({ ...r, distanceM: Math.round(haversineMeters(near, { lat: r.lat, lng: r.lng })) }));
}

/** Admin yeni yer əlavə edəndə: axtarış dərhal yenilənsin. */
function clearSearchCache() {
  searchCache.clear();
  settlements = null;
}

// Ev nömrəsi kimi görünən söz: "12", "12a", "5б". Tək rəqəmli sorğu ("12") küçəsiz mənasızdır.
function houseNumberToken(tokens) {
  if (tokens.length < 2) return null;
  const t = tokens[tokens.length - 1];
  return /^\d{1,4}[a-zа-я]?$/.test(t) ? t : null;
}

const hasNumber = (title, num) => normalizeText(title).split(' ').includes(num);

// Təxmini nəticənin balı: Mapbox / dəqiq ev nəticələrindən aşağı qalır (müştəri tətbiqi OWN_GOOD_SCORE = 55)
const APPROX_MAX_SCORE = 50;

async function streetWithNumber(tokens, num, near) {
  const rest = tokens.filter((t) => t !== num);
  if (!rest.length) return [];
  const filter = {
    active: true,
    kind: 'street',
    $and: rest.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } })),
  };
  if (near) {
    filter.location = { $geoWithin: { $centerSphere: [[near.lng, near.lat], LOCAL_RADIUS_M / EARTH_RADIUS_M] } };
  }
  const rows = await KnownPlace.find(filter).select('name address kind category location rank').limit(50).lean();
  const normRest = rest.join(' ');
  return rows
    .filter((p) => p.location && Array.isArray(p.location.coordinates))
    .map((p) => {
      const [lng, lat] = p.location.coordinates;
      const distanceM = near ? haversineMeters(near, { lat, lng }) : null;
      return { p, distanceM, score: textScore(p, normRest, rest) + proximityScore(distanceM) };
    })
    .sort((a, b) => b.score - a.score || (a.distanceM ?? 0) - (b.distanceM ?? 0))
    .slice(0, 3)
    .map(({ p, distanceM, score }) =>
      toClient(p, distanceM, Math.min(APPROX_MAX_SCORE, score), {
        id: `kp:${p._id}:${num}`,
        title: `${p.name} ${num.toUpperCase()}`,
        type: 'address',
        houseNumber: num.toUpperCase(),
        approximate: true,
      })
    );
}

// ------------------------------------------------------------------ xəritə: ev nömrələri

const HOUSE_TILE_ZOOM = 15; // ~1.2 km kvadrat (Azərbaycan enliyində)
const HOUSE_TILE_LIMIT = 2500;
// Qısa: bir neçə dyno olanda admin-in əlavə etdiyi ev digər serverlərdə də tez görünsün
const HOUSE_CACHE_MS = 2 * 60 * 1000;
// "15/x/y" → GeoJSON. Sıx məhəllədə bir kvadrat 770 KB-a qədər yer tutur: say ilə yox, yaddaşla məhduddur
const houseCache = new ByteCache({ maxBytes: mb('HOUSE_CACHE_MB', 24), ttlMs: HOUSE_CACHE_MS });

function tileBounds(z, x, y) {
  const n = 2 ** z;
  const lng = (i) => (i / n) * 360 - 180;
  const lat = (j) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
  return { minLng: lng(x), maxLng: lng(x + 1), maxLat: lat(y), minLat: lat(y + 1) };
}

/** Kafel nömrələri düzgündürmü: yalnız z = 15 və Azərbaycan ətrafı. */
function validTile(z, x, y) {
  const Z = Number(z);
  const X = Number(x);
  const Y = Number(y);
  if (Z !== HOUSE_TILE_ZOOM || !Number.isInteger(X) || !Number.isInteger(Y)) return null;
  const n = 2 ** Z;
  if (X < 0 || Y < 0 || X >= n || Y >= n) return null;
  const b = tileBounds(Z, X, Y);
  // Azərbaycan (Naxçıvan daxil) qutusundan kənar kafellər üçün bazaya getmirik
  if (b.maxLng < 44.5 || b.minLng > 51 || b.maxLat < 38.2 || b.minLat > 42.1) return { z: Z, x: X, y: Y, empty: true };
  return { z: Z, x: X, y: Y, bounds: b };
}

/**
 * Kafeldəki evlərin nömrələri (GeoJSON). Tətbiq xəritəsində evin üstündə yazılır.
 * properties: n = ev nömrəsi, s = küçə (toxunanda göstərmək üçün).
 */
async function houseNumbersInTile(tile) {
  const key = `${tile.z}/${tile.x}/${tile.y}`;
  const hit = houseCache.get(key);
  if (hit) return hit;

  let features = [];
  if (!tile.empty) {
    const b = tile.bounds;
    const rows = await KnownPlace.find({
      active: true,
      $or: [{ houseNumber: { $type: 'string' } }, { kind: 'address' }],
      location: {
        $geoWithin: {
          $geometry: {
            type: 'Polygon',
            coordinates: [[[b.minLng, b.minLat], [b.maxLng, b.minLat], [b.maxLng, b.maxLat], [b.minLng, b.maxLat], [b.minLng, b.minLat]]],
          },
        },
      },
    })
      .select('name houseNumber street location')
      .limit(HOUSE_TILE_LIMIT)
      .lean();
    const seen = new Set();
    features = rows
      .map((p) => {
        const n = (p.houseNumber || houseNumberFromName(p.name) || '').trim();
        const c = p.location && p.location.coordinates;
        if (!n || !Array.isArray(c)) return null;
        // Eyni ev OSM-də həm nöqtə, həm bina kimi ola bilər: ~5 m dəqiqliklə bir dəfə yazılır
        const k = `${n}|${c[0].toFixed(4)}|${c[1].toFixed(4)}`;
        if (seen.has(k)) return null;
        seen.add(k);
        return {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: c },
          properties: { n, s: p.street || '' },
        };
      })
      .filter(Boolean);
  }
  const data = { type: 'FeatureCollection', features };
  houseCache.set(key, data);
  return data;
}

/** Toplu silmədən sonra bütün ev nömrəsi keşi silinir. */
function clearHouseCache() {
  houseCache.clear();
}

/** Admin ev əlavə edəndə / dəyişəndə həmin kafelin keşi silinir (dərhal görünsün). */
function forgetHouseTileAt(coordinates) {
  if (!Array.isArray(coordinates)) return;
  const [lng, lat] = coordinates;
  const n = 2 ** HOUSE_TILE_ZOOM;
  const x = Math.floor(((lng + 180) / 360) * n);
  const rad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  houseCache.delete(`${HOUSE_TILE_ZOOM}/${x}/${y}`);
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
// Şəhər üçün geniş radius: yol kənarında / çöldə olsa da ən azı "Zaqatala yaxınlığı" çıxsın, Mapbox-a getməsin
const SETTLEMENT_MAX_M = { village: 3000, district: 2000, city: 25000 };

/**
 * GPS nöqtəsinin ünvanı öz bazadan. Yaxında uyğun yer yoxdursa null (tətbiq Mapbox-a müraciət edir).
 * Qaytarılan koordinat həmişə nöqtənin özüdür (tapılan binanınkı yox).
 * @returns {Promise<{label:string,address:string,lat:number,lng:number,kind:string,distanceM:number}|null>}
 */
// "Olduğum yer": ev / məkan yoxdursa bu məsafədə küçə XƏTTİ axtarılır (küçə nöqtəsindən dəqiqdir)
const STREET_LINE_REVERSE_M = 40;

async function nearestStreetLine(pt) {
  if (!StreetLine) return null;
  try {
    const rows = await StreetLine.aggregate([
      {
        $geoNear: {
          near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
          distanceField: 'distanceM',
          maxDistance: STREET_LINE_REVERSE_M,
          spherical: true,
        },
      },
      { $limit: 1 },
      { $project: { name: 1, address: 1, distanceM: 1 } },
    ]).read(FAR);
    return rows[0] ? { ...rows[0], kind: 'street' } : null;
  } catch {
    return null; // xətlər import olunmayıb — köhnə üsul işləyir
  }
}

// Kənd, məhəllə və şəhərlər (bir neçə min sətir) yaddaşda saxlanılır. $geoNear ilə axtaranda baza ən yaxın kəndi tapana qədər
// 25 km-dəki bütün evləri oxuyurdu: Bakıda bir sorğu 0,5 saniyə çəkirdi.
const SETTLEMENT_CACHE_MS = 2 * 60 * 1000;
let settlements = null; // { at, rows: Promise }

function loadSettlements() {
  if (settlements && Date.now() - settlements.at < SETTLEMENT_CACHE_MS) return settlements.rows;
  const mine = { at: Date.now() };
  mine.rows = KnownPlace.find({ kind: { $in: Object.keys(SETTLEMENT_MAX_M) }, active: true })
    .select('name address kind location')
    .lean()
    .then((rows) => rows.filter((r) => r.location && Array.isArray(r.location.coordinates)))
    .catch((e) => {
      if (settlements === mine) settlements = null;
      throw e;
    });
  settlements = mine;
  return mine.rows;
}

/** Nöqtəyə yaxın yaşayış yerləri, yaxından uzağa. */
async function nearSettlements(pt) {
  const out = [];
  for (const r of await loadSettlements()) {
    const [lng, lat] = r.location.coordinates;
    if (Math.abs(lat - pt.lat) > 0.3) continue; // 25 km ≈ 0,23°
    const distanceM = haversineMeters(pt, { lat, lng });
    if (distanceM <= SETTLEMENT_MAX_M[r.kind]) out.push({ name: r.name, address: r.address, kind: r.kind, distanceM });
  }
  return out.sort((a, b) => a.distanceM - b.distanceM);
}

async function reverse(pt) {
  const linePromise = nearestStreetLine(pt);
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
  ]).read(FAR);
  const asResult = (hit) => ({
    label: hit.name,
    address: [hit.name, hit.address].filter(Boolean).join(', '),
    lat: pt.lat,
    lng: pt.lng,
    kind: hit.kind,
    distanceM: Math.round(hit.distanceM),
  });
  const line = await linePromise;
  for (const rule of REVERSE_RULES) {
    // Ev və ya məkan yoxdursa: küçə xətti (varsa) küçə nöqtəsindən üstündür
    if (rule.kind === 'street' && line) return asResult(line);
    const hit = rows.find((r) => r.kind === rule.kind && r.distanceM <= rule.maxM);
    if (hit) return asResult(hit);
  }

  // Yaxında küçə / ünvan yoxdursa (kəndlərdə OSM-də çox vaxt olmur): ən yaxın kənd / məhəllə, sonra şəhər
  const around = await nearSettlements(pt);
  const local = around.find((r) => r.kind !== 'city');
  if (local) return asResult(local);
  const city = around.find((r) => r.kind === 'city');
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
  if (body.houseNumber !== undefined) out.houseNumber = String(body.houseNumber || '').trim().slice(0, 200);
  if (body.street !== undefined) out.street = String(body.street || '').trim().slice(0, 200);
  if (body.lat !== undefined || body.lng !== undefined || !partial) {
    const pt = validPoint(body.lat, body.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
    out.location = { type: 'Point', coordinates: [pt.lng, pt.lat] };
  }
  return out;
}

async function adminList({ q = '', source, page = 1, limit = 50 } = {}) {
  const filter = {};
  if (source === 'osm' || source === 'admin' || source === 'auto') filter.source = source;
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

/** Ünvan növlü yerdə nömrə yazılmayıbsa addan götürülür: "Nizami küçəsi 12" → "12". */
function fillHouseNumber(doc) {
  if (!doc.houseNumber && doc.kind === 'address') {
    const n = houseNumberFromName(doc.name);
    if (n) doc.houseNumber = n;
  }
  if (doc.houseNumber === '') doc.houseNumber = undefined;
  if (doc.street === '') doc.street = undefined;
}

async function adminCreate(body) {
  const data = cleanInput(body || {});
  fillHouseNumber(data);
  data.tokens = tokensOf(data.name, data.address, data.street);
  data.source = 'admin';
  const place = await KnownPlace.create(data);
  forgetHouseTileAt(place.location && place.location.coordinates);
  return place;
}

async function adminUpdate(id, body) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const place = await KnownPlace.findById(id);
  if (!place) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const data = cleanInput(body || {}, { partial: true });
  forgetHouseTileAt(place.location && place.location.coordinates); // köhnə yer
  Object.assign(place, data);
  fillHouseNumber(place);
  if (place.source === 'osm' || place.source === 'auto') place.edited = true;
  // Admin avtomatik evi yoxlayıb düzəltdi: nömrə artıq təxmini deyil, növbəti avtomatik idxal toxunmur
  if (place.source === 'auto') place.estimated = false;
  // OSM yerində alternativ adlar tokenlərdə qalsın: yalnız yeni sözlər əlavə olunur
  const fresh = tokensOf(place.name, place.address);
  place.tokens = place.source === 'osm' || place.source === 'auto' ? [...new Set([...(place.tokens || []), ...fresh])] : fresh;
  await place.save();
  forgetHouseTileAt(place.location && place.location.coordinates); // yeni yer
  return place;
}

/** Admin yeri: silinir. OSM yeri: deaktiv edilir (növbəti importda geri qayıtmasın). */
async function adminRemove(id) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  const place = await KnownPlace.findById(id);
  if (!place) throw new AppError('PLACE_NOT_FOUND', 'Yer tapılmadı', 404);
  forgetHouseTileAt(place.location && place.location.coordinates);
  // OSM və avtomatik ev: silinmir, deaktiv edilir (növbəti idxalda geri qayıtmasın)
  if (place.source === 'osm' || place.source === 'auto') {
    place.active = false;
    await place.save();
    return { id, deactivated: true };
  }
  await KnownPlace.deleteOne({ _id: place._id });
  return { id, deleted: true };
}

module.exports = {
  search,
  reverse,
  adminList,
  adminCreate,
  adminUpdate,
  adminRemove,
  searchCached,
  clearSearchCache,
  forgetHouseTileAt,
  clearHouseCache,
  SETTLEMENT_MAX_M,
  validPoint,
  textScore,
  validTile,
  tileBounds,
  houseNumbersInTile,
  HOUSE_TILE_ZOOM,
};
