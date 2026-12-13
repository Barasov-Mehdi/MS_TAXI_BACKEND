/**
 * Admin paneli — "Ev nömrələri" bölməsi: evləri xəritədə tez-tez əlavə etmək / düzəltmək.
 *
 * İş axını (paneldə): bölgə seçilir → küçə seçilir → başlanğıc nömrə və addım (1 və ya 2) →
 * xəritədə hər klik bir ev əlavə edir, nömrə avtomatik artır. Evlər KnownPlace (kind = address)
 * kimi saxlanılır: müştəri axtarışında, "olduğum yer" ünvanında və tətbiq xəritələrində dərhal görünür.
 */
const mongoose = require('mongoose');
const { KnownPlace, StreetLine } = require('../models');
const { AppError } = require('../utils/errors');
const { tokensOf, normalizeText, queryTokens, escapeRegex } = require('../utils/placeText');
const { haversineMeters } = require('../utils/geo');
const knownPlaces = require('./knownPlace.service');
const { houseNumberFromName } = require('../utils/osmPlaces');
const localOsm = require('./localOsm.service');

const MAX_BOX_DEG = 0.12; // ~13 km: bundan böyük sahə üçün evlər qaytarılmır (yaxınlaşdırın)
const BOX_LIMIT = 4000;
const DUPLICATE_RADIUS_M = 400; // eyni küçədə eyni nömrə bu məsafədədirsə — təkrar
const NUMBER_RE = /^[0-9]{1,5}[A-Za-zƏəÇçŞşÖöÜüĞğİıА-Яа-я]?(?:[/-][0-9]{1,4}[A-Za-zА-Яа-я]?)?$/;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Sahə: {minLat, minLng, maxLat, maxLng}. Yanlış və ya çox böyükdürsə xəta. */
function parseBox(q) {
  const b = { minLat: num(q.minLat), minLng: num(q.minLng), maxLat: num(q.maxLat), maxLng: num(q.maxLng) };
  if (Object.values(b).some((v) => v == null) || b.minLat >= b.maxLat || b.minLng >= b.maxLng) {
    throw new AppError('VALIDATION_ERROR', 'Yanlış sahə', 400);
  }
  if (b.maxLat - b.minLat > MAX_BOX_DEG || b.maxLng - b.minLng > MAX_BOX_DEG) {
    throw new AppError('AREA_TOO_LARGE', 'Sahə çox böyükdür — xəritəni yaxınlaşdırın', 400);
  }
  return b;
}

const polygonOf = (b) => ({
  type: 'Polygon',
  coordinates: [[[b.minLng, b.minLat], [b.maxLng, b.minLat], [b.maxLng, b.maxLat], [b.minLng, b.maxLat], [b.minLng, b.minLat]]],
});

/** Köhnə importda "street" sahəsi yoxdur: "Nizami küçəsi 12" → "Nizami küçəsi" ("Aptek, X 12" → "X"). */
function streetFromName(name, houseNumber) {
  const tail = String(name || '').split(', ').pop().trim();
  if (houseNumber && tail.endsWith(` ${houseNumber}`)) return tail.slice(0, -houseNumber.length - 1).trim();
  return '';
}

/** Paneldə göstərilən ev forması. */
function toHouse(p) {
  const [lng, lat] = p.location.coordinates;
  const houseNumber = p.houseNumber || houseNumberFromName(p.name) || '';
  return {
    id: String(p._id),
    houseNumber,
    street: p.street || streetFromName(p.name, houseNumber),
    name: p.name,
    address: p.address || '',
    ...areaOfDoc(p),
    lat,
    lng,
    source: p.source,
    // Avtomatik verilmiş (rəsmi olmayan) nömrə — admin paneldə fərqli rənglə göstərmək olar
    estimated: p.estimated === true,
    active: p.active !== false,
  };
}

/** Sahədəki bütün evlər (gizlədilmiş OSM evləri də — "Gizli" kimi göstərilir). */
async function housesInBox(query) {
  const b = parseBox(query || {});
  const rows = await KnownPlace.find({
    $or: [{ houseNumber: { $type: 'string' } }, { kind: 'address' }],
    location: { $geoWithin: { $geometry: polygonOf(b) } },
  })
    .select('name address houseNumber street village city location source active estimated')
    .limit(BOX_LIMIT)
    .lean();
  const houses = rows.filter((p) => p.location && Array.isArray(p.location.coordinates)).map(toHouse);
  return { houses, truncated: rows.length >= BOX_LIMIT };
}

const LINE_NEAR_M = 150; // evə klik: bu məsafədə küçə xətti axtarılır

/**
 * Nöqtəyə ən yaxın küçələr — küçə XƏTLƏRİNƏ görə (StreetLine). Ən yaxın birincidir.
 * Evə klikləyəndə küçə adı buradan avtomatik götürülür.
 */
async function streetLinesNear(pt, q) {
  const query = {};
  const text = String(q || '').trim();
  if (text) query.name = { $regex: escapeRegex(text), $options: 'i' };
  const rows = await StreetLine.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: text ? 15000 : LINE_NEAR_M,
        spherical: true,
        query,
      },
    },
    { $limit: 80 },
    { $project: { name: 1, address: 1, distanceM: 1 } },
  ]);
  const seen = new Set();
  const out = [];
  rows.forEach((r) => {
    const key = normalizeText(r.name);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: r.name, address: r.address || '', kind: 'street', distanceM: Math.round(r.distanceM), line: true });
  });
  return out;
}

const HOUSE_STREET_NEAR_M = 120; // yaxındakı evlərin küçə adları (admin-in yazdığı küçələr "öyrənilir")

/**
 * Yaxındakı evlərin küçələri. OSM-də olmayan / adsız küçəni admin bir dəfə yazanda (məs. "Çökək oba küç."),
 * həmin ərazidə növbəti kliklərdə o küçə avtomatik təklif olunur.
 */
async function streetsFromHouses(pt) {
  const rows = await KnownPlace.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: HOUSE_STREET_NEAR_M,
        spherical: true,
        query: { active: true, kind: { $in: ['address', 'poi'] }, street: { $type: 'string', $ne: '' } },
      },
    },
    { $limit: 60 },
    { $project: { street: 1, distanceM: 1 } },
  ]);
  const seen = new Set();
  const out = [];
  rows.forEach((r) => {
    const key = normalizeText(r.street);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ name: r.street, address: '', kind: 'street', distanceM: Math.round(r.distanceM), fromHouses: true });
  });
  return out;
}

/** İki siyahını birləşdirir: eyni ad bir dəfə (ən yaxın məsafə ilə), məsafəyə görə sıralı. */
function mergeStreets(...lists) {
  const best = new Map();
  lists.flat().forEach((s) => {
    const key = normalizeText(s.name);
    const cur = best.get(key);
    if (!cur || s.distanceM < cur.distanceM) best.set(key, cur ? { ...s, address: s.address || cur.address } : s);
  });
  return [...best.values()].sort((a, b) => a.distanceM - b.distanceM);
}

/**
 * Küçə seçimi: nöqtəyə yaxın küçələr. Küçə xətləri (OSM) + yaxındakı evlərin küçələri (admin-in yazdıqları);
 * ən yaxını birinci. Heç biri yoxdursa
 * və ya yaxında yoxdursa — köhnə üsul (küçə nöqtələri + kəndlər: kənddə küçə adı olmaya bilər, "Car 12").
 * q verilibsə ada görə süzülür.
 */
async function streetsNear({ lat, lng, q }) {
  const pt = knownPlaces.validPoint(lat, lng);
  if (!pt) throw new AppError('INVALID_LOCATION', 'Yanlış koordinat', 400);
  const [lines, fromHouses] = await Promise.all([
    streetLinesNear(pt, q).catch(() => []),
    q ? Promise.resolve([]) : streetsFromHouses(pt).catch(() => []),
  ]);
  const merged = mergeStreets(lines, fromHouses);
  if (merged.length) return merged.slice(0, 20);
  const query = { active: true, kind: { $in: ['street', 'village', 'district'] } };
  const tokens = queryTokens(q || '');
  if (tokens.length) query.$and = tokens.map((t) => ({ tokens: { $regex: `^${escapeRegex(t)}` } }));
  const rows = await KnownPlace.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: tokens.length ? 15000 : 3000,
        spherical: true,
        query,
      },
    },
    { $limit: 60 },
    { $project: { name: 1, address: 1, kind: 1, distanceM: 1 } },
  ]);
  // OSM-də eyni küçə bir neçə parça ola bilər: ad üzrə bir dəfə (ən yaxını)
  const seen = new Set();
  const out = [];
  rows.forEach((r) => {
    const key = normalizeText(r.name);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: r.name, address: r.address || '', kind: r.kind, distanceM: Math.round(r.distanceM) });
  });
  return out.slice(0, 20);
}

/** Nöqtənin aid olduğu kənd / məhəllə / şəhər adı (evin alt sətri üçün). */
async function settlementName(pt) {
  const rows = await KnownPlace.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        distanceField: 'distanceM',
        maxDistance: knownPlaces.SETTLEMENT_MAX_M.city,
        spherical: true,
        query: { active: true, kind: { $in: ['village', 'district', 'city'] } },
      },
    },
    { $limit: 10 },
    { $project: { name: 1, kind: 1, distanceM: 1 } },
  ]);
  const local = rows.find((r) => r.kind !== 'city' && r.distanceM <= knownPlaces.SETTLEMENT_MAX_M[r.kind]);
  const city = rows.find((r) => r.kind === 'city');
  return [local && local.name, city && city.name].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
}

function cleanHouse(body, { partial = false } = {}) {
  const out = {};
  if (body.street !== undefined || !partial) {
    const street = String(body.street || '').trim().replace(/\s+/g, ' ');
    if (!street) throw new AppError('VALIDATION_ERROR', 'Küçə (və ya kənd) adını yazın', 400);
    out.street = street.slice(0, 200);
  }
  if (body.houseNumber !== undefined || !partial) {
    const n = String(body.houseNumber || '').trim().replace(/\s+/g, '').toUpperCase();
    if (!NUMBER_RE.test(n)) throw new AppError('VALIDATION_ERROR', 'Ev nömrəsi düzgün deyil (məs. 12, 12A, 12/3)', 400);
    out.houseNumber = n;
  }
  if (body.lat !== undefined || body.lng !== undefined || !partial) {
    const pt = knownPlaces.validPoint(body.lat, body.lng);
    if (!pt) throw new AppError('INVALID_LOCATION', 'Xəritədə nöqtə seçin', 400);
    out.pt = pt;
  }
  // Kənd / şəhər (istəyə bağlı): yazılmayıbsa nöqtəyə görə avtomatik tapılır
  if (body.village !== undefined) out.village = String(body.village || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  if (body.city !== undefined) out.city = String(body.city || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  return out;
}

/** Eyni küçədə eyni nömrə yaxında varsa — təkrar. */
async function findDuplicate({ street, houseNumber, pt }, exceptId) {
  const rows = await KnownPlace.find({
    active: true,
    houseNumber,
    // Avtomatik (təxmini) nömrələr admin-in real evini bloklamır
    estimated: { $ne: true },
    location: { $geoWithin: { $centerSphere: [[pt.lng, pt.lat], DUPLICATE_RADIUS_M / 6378100] } },
  })
    .select('name street houseNumber location')
    .limit(20)
    .lean();
  const want = normalizeText(street);
  return rows.find((r) => String(r._id) !== String(exceptId || '') && normalizeText(r.street || r.name).startsWith(want)) || null;
}

/**
 * Nöqtənin kəndi və şəhəri (rayonu): { village, city, villages[] }.
 * Əvvəl bazadakı yaşayış məntəqələri (KnownPlace: village / district / city), yoxdursa — baza boşdursa —
 * serverdəki OSM rayon faylları (localOsm). Kənd adı şəhər adı ilə eynidirsə (şəhərin özü) kənd boş qalır.
 */
async function areaAt(pt) {
  const [dbRows, local] = await Promise.all([
    KnownPlace.aggregate([
      {
        $geoNear: {
          near: { type: 'Point', coordinates: [pt.lng, pt.lat] },
          distanceField: 'distanceM',
          maxDistance: knownPlaces.SETTLEMENT_MAX_M.city,
          spherical: true,
          query: { active: true, kind: { $in: ['village', 'district', 'city'] } },
        },
      },
      { $limit: 10 },
      { $project: { name: 1, kind: 1, distanceM: 1 } },
    ]).catch(() => []),
    localOsm.nearestArea(pt).catch(() => ({ village: '', city: '', villages: [] })),
  ]);
  const dbLocal = dbRows.find((r) => r.kind !== 'city' && r.distanceM <= knownPlaces.SETTLEMENT_MAX_M[r.kind]);
  const dbCity = dbRows.find((r) => r.kind === 'city');
  const city = local.city || (dbCity && dbCity.name) || '';
  let village = (dbLocal && dbLocal.name) || local.village || '';
  if (normalizeText(village) === normalizeText(city)) village = '';
  const villages = [...new Set([...(dbLocal ? [dbLocal.name] : []), ...(local.villages || [])])].slice(0, 12);
  return { village, city, villages };
}

/** Alt sətir: "Yuxarı Tala, Zaqatala" (küçə adı ilə eyni hissə atılır). */
function addressOf({ village, city }, street) {
  return [village, city]
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .filter((v, i, a) => a.findIndex((y) => normalizeText(y) === normalizeText(v)) === i)
    .filter((v) => normalizeText(v) !== normalizeText(street || ''))
    .join(', ')
    .slice(0, 300);
}

/** Köhnə qeydlərdə kənd / şəhər ayrıca yoxdur: alt sətirdən ("Yuxarı Tala, Zaqatala") götürülür. */
function areaOfDoc(p) {
  if (p.village !== undefined || p.city !== undefined) return { village: p.village || '', city: p.city || '' };
  const parts = String(p.address || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length >= 2) return { village: parts[0], city: parts[parts.length - 1] };
  return { village: '', city: parts[0] || '' };
}

function fill(doc, { street, houseNumber, pt }, area) {
  doc.street = street;
  doc.houseNumber = houseNumber;
  // Məkanın (aptek, mağaza) öz adı saxlanılır; adi ev "Küçə Nömrə" adlanır
  if (doc.kind !== 'poi') doc.name = `${street} ${houseNumber}`;
  if (area !== undefined) {
    // area: { village, city } (yeni) və ya ['Kənd', 'Şəhər'] (köhnə çağırışlar)
    const a = Array.isArray(area) ? { village: area.length > 1 ? area[0] : '', city: area[area.length - 1] || '' } : area;
    doc.village = String(a.village || '').trim().slice(0, 100) || undefined;
    doc.city = String(a.city || '').trim().slice(0, 100) || undefined;
    doc.address = addressOf(a, street);
  }
  doc.location = { type: 'Point', coordinates: [pt.lng, pt.lat] };
  doc.tokens = [...new Set([...(doc.kind === 'poi' ? doc.tokens || [] : []), ...tokensOf(doc.name, doc.address, street, houseNumber)])];
}

/**
 * Admin real ev yazdı: eyni binadakı (≈15 m) və eyni küçədə eyni nömrəni daşıyan (≈400 m) avtomatik, təxmini
 * evlər gizlədilir (edited: true — növbəti avtomatik idxal onları geri qaytarmır).
 */
const AUTO_SAME_BUILDING_M = 15;
const AUTO_SAME_STREET_M = 400;
async function replaceAutoHouses(pt, street, houseNumber, exceptId) {
  const lock = { $set: { active: false, edited: true } };
  const near = (m) => ({ $geoWithin: { $centerSphere: [[pt.lng, pt.lat], m / 6378100] } });
  await KnownPlace.updateMany({ source: 'auto', estimated: true, active: true, _id: { $ne: exceptId }, location: near(AUTO_SAME_BUILDING_M) }, lock);
  const want = normalizeText(street);
  const same = await KnownPlace.find({ source: 'auto', estimated: true, active: true, houseNumber, location: near(AUTO_SAME_STREET_M) })
    .select('street name')
    .lean();
  const ids = same.filter((r) => normalizeText(r.street || r.name).startsWith(want)).map((r) => r._id);
  if (ids.length) await KnownPlace.updateMany({ _id: { $in: ids } }, lock);
}

async function createHouse(body) {
  const data = cleanHouse(body || {});
  const dup = await findDuplicate(data);
  if (dup) throw new AppError('HOUSE_EXISTS', `${dup.name} artıq var`, 409, toHouse(dup));
  const doc = { kind: 'address', source: 'admin', active: true, rank: 0 };
  // Kənd / şəhər: admin yazıbsa o, yoxsa nöqtəyə görə avtomatik
  const auto = data.village === undefined || data.city === undefined ? await areaAt(data.pt) : {};
  fill(doc, data, {
    village: data.village !== undefined ? data.village : auto.village,
    city: data.city !== undefined ? data.city : auto.city,
  });
  const place = await KnownPlace.create(doc);
  await replaceAutoHouses(data.pt, data.street, data.houseNumber, place._id);
  knownPlaces.forgetHouseTileAt(place.location.coordinates);
  knownPlaces.clearSearchCache();
  return toHouse(place.toObject ? place.toObject() : place);
}

/** Nömrə / küçə / yer dəyişir (sürüşdürmə də bununla). OSM evi "redaktə edilib" olur — importda üzərinə yazılmır. */
async function updateHouse(id, body) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Ev tapılmadı', 404);
  const place = await KnownPlace.findById(id);
  if (!place) throw new AppError('PLACE_NOT_FOUND', 'Ev tapılmadı', 404);
  if (place.kind !== 'address' && place.kind !== 'poi') throw new AppError('PLACE_NOT_FOUND', 'Ev tapılmadı', 404);
  const [lng0, lat0] = place.location.coordinates;
  const oldNumber = place.houseNumber || houseNumberFromName(place.name) || '';
  // OSM evində küçə olmaya bilər (kəndlərdə addr:street əvəzinə addr:place): alt sətirdəki kənd adı küçə sayılır
  const oldStreet = place.street || streetFromName(place.name, oldNumber) || String(place.address || '').split(',')[0].trim();
  // Dəyişməyən sahə yoxlanılmır: OSM-də nömrə "12;14" / "12 к1" kimi qeyri-standart ola bilər — yalnız küçəni
  // dəyişəndə və ya evi sürüşdürəndə köhnə nömrə səbəbilə xəta çıxmasın
  const input = { ...(body || {}) };
  const same = (a, b) => normalizeText(String(a || '')) === normalizeText(String(b || ''));
  if (input.houseNumber !== undefined && same(String(input.houseNumber).replace(/\s+/g, ''), oldNumber.replace(/\s+/g, ''))) delete input.houseNumber;
  // Boş küçə: OSM evində küçə heç olmayıbsa "dəyişməyib" sayılır (panel boş sahə göndərir)
  if (input.street !== undefined && (same(input.street, oldStreet) || (!String(input.street || '').trim() && !place.street))) delete input.street;
  const patch = cleanHouse(input, { partial: true });
  const current = {
    street: oldStreet,
    houseNumber: oldNumber,
    pt: { lat: lat0, lng: lng0 },
  };
  const next = { ...current, ...patch };
  if (!next.street) throw new AppError('VALIDATION_ERROR', 'Küçə (və ya kənd) adını yazın', 400);
  if (!next.houseNumber) throw new AppError('VALIDATION_ERROR', 'Ev nömrəsini yazın', 400);
  // Təkrar yoxlanışı yalnız küçə / nömrə həqiqətən dəyişəndə (OSM-də eyni evin bina + giriş nöqtəsi ola bilər)
  if (patch.street || patch.houseNumber) {
    const dup = await findDuplicate(next, place._id);
    if (dup) throw new AppError('HOUSE_EXISTS', `${dup.name} artıq var`, 409, toHouse(dup));
  }
  knownPlaces.forgetHouseTileAt(place.location.coordinates);
  // Yer 300 m-dən çox dəyişibsə alt sətir (kənd / şəhər) yenidən hesablanır
  const moved = patch.pt && haversineMeters(current.pt.lat, current.pt.lng, next.pt.lat, next.pt.lng) > 300;
  let area;
  if (patch.village !== undefined || patch.city !== undefined) {
    const was = areaOfDoc(place);
    area = { village: patch.village !== undefined ? patch.village : was.village, city: patch.city !== undefined ? patch.city : was.city };
  } else if (moved || !place.address) {
    area = await areaAt(next.pt);
  } else if (place.village === undefined && place.city === undefined) {
    area = areaOfDoc(place); // köhnə qeyd: kənd / şəhər ayrıca sahələrə köçürülür
  }
  fill(place, next, area);
  if (body && body.active !== undefined) place.active = !!body.active;
  if (place.source === 'osm' || place.source === 'auto') place.edited = true;
  // Admin əl ilə düzəltdi: artıq alətin nəticəsi deyil ("Kəndi hesabla" redo:false olanda toxunmur)
  if (place.numberedBy) place.numberedBy = undefined;
  // Admin avtomatik evi yoxlayıb düzəltdi / təsdiqlədi: nömrə artıq təxmini deyil
  if (place.source === 'auto') place.estimated = false;
  await place.save();
  knownPlaces.forgetHouseTileAt(place.location.coordinates);
  knownPlaces.clearSearchCache();
  return toHouse(place.toObject());
}

/**
 * Avtomatik (təxmini) evləri toplu təsdiqləmək: nömrə düzgündür → estimated: false, edited: true
 * (növbəti avtomatik idxal onlara toxunmur). Yalnız source: 'auto' sənədlərə təsir edir.
 */
const CONFIRM_MAX = 500;
async function confirmHouses(body) {
  const ids = (Array.isArray(body && body.ids) ? body.ids : []).filter((id) => mongoose.isValidObjectId(id)).slice(0, CONFIRM_MAX);
  if (!ids.length) throw new AppError('VALIDATION_ERROR', 'Təsdiqlənəcək ev seçilməyib', 400);
  const rows = await KnownPlace.find({ _id: { $in: ids }, source: 'auto' }).select('location').lean();
  if (!rows.length) return { confirmed: 0 };
  await KnownPlace.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { estimated: false, edited: true } });
  rows.forEach((r) => r.location && knownPlaces.forgetHouseTileAt(r.location.coordinates));
  knownPlaces.clearSearchCache();
  return { confirmed: rows.length };
}

// Azərbaycan hərflərinə həssas olmayan axtarış ("Hezi" ↔ "Həzi", "kuc" ↔ "küç")
const AZ_CLASS = { a: 'aAəƏ', e: 'eEəƏ', i: 'iIıİ', o: 'oOöÖ', u: 'uUüÜ', s: 'sSşŞ', c: 'cCçÇ', g: 'gGğĞ' };
function azContains(text) {
  const norm = normalizeText(text).slice(0, 60);
  if (!norm) return null;
  return [...norm].map((ch) => (ch === ' ' ? '[\\s.,-]+' : AZ_CLASS[ch] ? `[${AZ_CLASS[ch]}]` : escapeRegex(ch))).join('');
}

const tri = (v) => (v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null);

/**
 * Ev filtri (panel → "Evləri filtrlə və sil"):
 *  state:    'hidden' (active: false, standart) | 'visible' | 'any'
 *  source:   'auto' | 'osm' | 'admin' | ''  (hamısı)
 *  origin:   'ms' — Microsoft bina konturları (osmId "auto:ms-…") | 'osm' — OSM binaları | ''
 *  street:   küçə adında (və ya evin adında) olan mətn — "Həzi Aslanov"
 *  address:  alt sətirdə (kənd / rayon) olan mətn — "Zaqatala"
 *  edited / estimated: true | false | null (fərq etmir)
 *  numbered: 'no' — nömrəsiz ("?") | 'yes' — nömrəli | '' (fərq etmir)
 */
function houseFilter(f = {}) {
  const q = { kind: 'address' };
  const state = f.state === 'visible' || f.state === 'any' ? f.state : 'hidden';
  if (state === 'hidden') q.active = false;
  if (state === 'visible') q.active = { $ne: false };
  if (['auto', 'osm', 'admin'].includes(f.source)) q.source = f.source;
  if (f.origin === 'ms') q.osmId = { $regex: '^auto:ms-' };
  if (f.origin === 'osm') q.osmId = { $regex: '^(osm:|auto:[wnr][0-9]|[wnr][0-9])' };
  const and = [];
  const st = azContains(f.street || '');
  if (st) and.push({ $or: [{ street: { $regex: st, $options: 'i' } }, { name: { $regex: st, $options: 'i' } }] });
  const ad = azContains(f.address || '');
  if (ad) q.address = { $regex: ad, $options: 'i' };
  const ed = tri(f.edited);
  if (ed !== null) q.edited = ed ? true : { $ne: true };
  const es = tri(f.estimated);
  if (es !== null) q.estimated = es ? true : { $ne: true };
  // Nömrə: 'no' — nömrəsiz (xəritədə "?" görünən evlər), 'yes' — nömrəli
  if (f.numbered === 'no') and.push({ $or: [{ houseNumber: { $exists: false } }, { houseNumber: null }, { houseNumber: '' }] });
  if (f.numbered === 'yes') and.push({ houseNumber: { $type: 'string', $ne: '' } });
  if (and.length) q.$and = and;
  return { q, state };
}

/**
 * Filtrə uyğun evləri saymaq / BİRDƏFƏLİK silmək.
 *  scope 'box' — sahə (minLat/minLng/maxLat/maxLng, ~13 km-ə qədər), 'all' — bütün baza (route: yalnız baş admin)
 *  apply false → say + nümunə (ilk 30), heç nə silinmir
 * Qeyd: OSM / avtomatik ev silinəndən sonra təkrar idxal onu yenidən gətirə bilər (gizli saxlamaq bunun qarşısını alırdı).
 */
async function purgeHouses({ scope, box, filters, apply, sampleLimit = 30 } = {}) {
  const limit = Math.max(1, Math.min(1000, Number(sampleLimit) || 30));
  const { q, state } = houseFilter(filters || {});
  if (scope !== 'all') {
    const b = parseBox(box || {});
    q.location = { $geoWithin: { $geometry: polygonOf(b) } };
  }
  const [count, sample] = await Promise.all([
    KnownPlace.countDocuments(q),
    apply
      ? Promise.resolve([])
      : KnownPlace.find(q).select('name address street houseNumber source active edited estimated osmId location').limit(limit).lean(),
  ]);
  if (!apply || !count) {
    return {
      count,
      deleted: 0,
      state,
      sample: (sample || []).map((p) => ({
        id: String(p._id),
        name: p.name,
        houseNumber: p.houseNumber || '',
        address: p.address || '',
        source: p.source,
        active: p.active !== false,
        edited: !!p.edited,
        osmId: p.osmId || '',
        lat: p.location && p.location.coordinates ? p.location.coordinates[1] : null,
        lng: p.location && p.location.coordinates ? p.location.coordinates[0] : null,
      })),
    };
  }
  const r = await KnownPlace.deleteMany(q);
  knownPlaces.clearHouseCache();
  knownPlaces.clearSearchCache();
  return { count, deleted: r.deletedCount || 0, state };
}

/** Köhnə API: yalnız gizli evlər (filtrsiz). */
async function purgeInactive({ scope, box, apply } = {}) {
  const r = await purgeHouses({ scope, box, apply, filters: { state: 'hidden' } });
  return { count: r.count, deleted: r.deleted };
}

/** Tək gizli evi birdəfəlik silmək (aktiv evə icazə yoxdur — əvvəl gizlədilməlidir). */
async function removeInactiveHouse(id) {
  if (!mongoose.isValidObjectId(id)) throw new AppError('PLACE_NOT_FOUND', 'Ev tapılmadı', 404);
  const place = await KnownPlace.findById(id).select('active kind location').lean();
  if (!place || place.kind !== 'address') throw new AppError('PLACE_NOT_FOUND', 'Ev tapılmadı', 404);
  if (place.active !== false) throw new AppError('HOUSE_ACTIVE', 'Yalnız gizlədilmiş ev birdəfəlik silinə bilər', 400);
  await KnownPlace.deleteOne({ _id: id });
  knownPlaces.forgetHouseTileAt(place.location && place.location.coordinates);
  knownPlaces.clearSearchCache();
  return { id, deleted: true };
}

/**
 * Xəritədə seçilmiş evləri BİRDƏFƏLİK silmək (hansı mənbədən olursa olsun: əl ilə, avtomatik, OSM).
 * Avtomatik / OSM binası silinəndən sonra həmin yer yenidən nömrələnəndə (küçə / kənd aləti) bina təkrar gələ bilər.
 */
async function deleteHouses(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!list.length) throw new AppError('VALIDATION_ERROR', 'Ev seçilməyib', 400);
  if (list.length > 5000) throw new AppError('VALIDATION_ERROR', 'Bir dəfəyə ən çox 5000 ev silmək olar', 400);
  const docs = await KnownPlace.find({ _id: { $in: list }, kind: 'address' }).select('location').lean();
  if (!docs.length) return { requested: list.length, deleted: 0 };
  const r = await KnownPlace.deleteMany({ _id: { $in: docs.map((d) => d._id) }, kind: 'address' });
  docs.forEach((d) => knownPlaces.forgetHouseTileAt(d.location && d.location.coordinates));
  knownPlaces.clearHouseCache();
  knownPlaces.clearSearchCache();
  return { requested: list.length, deleted: r.deletedCount || 0 };
}

module.exports = { streetFromName, deleteHouses, areaAt, addressOf, areaOfDoc, purgeHouses, houseFilter, purgeInactive, removeInactiveHouse, housesInBox, streetsNear, streetLinesNear, createHouse, updateHouse, confirmHouses, parseBox, MAX_BOX_DEG, settlementName };
