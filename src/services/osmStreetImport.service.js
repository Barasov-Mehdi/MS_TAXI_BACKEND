/**
 * OpenStreetMap-dən CANLI yükləmə (Overpass API) — admin "Küçəni nömrələ"də küçə adını yazanda bazada heç nə
 * yoxdursa (və ya küçənin yanında ev yoxdursa) çağırılır:
 *
 *   1) kənd / şəhər (admin bölgə yazıbsa): OSM-də place=village/town/city … → KnownPlace (kind: village/city)
 *   2) küçə: highway=* xətləri, adı uyğun gələn (name / name:az) → StreetLine
 *   3) küçə boyu binalar (building=*, küçədən maxDistanceM-ə qədər) → KnownPlace (kind: address)
 *        - OSM-də real nömrəsi (addr:housenumber) olan bina: source 'osm', nömrə saxlanılır (toxunulmur)
 *        - nömrəsiz bina: source 'auto', estimated — sonra streetRenumber onu nömrələyir
 *        - kiçik tikililər (< 30 m²) və ev olmayan binalar (qaraj, anbar, məktəb …) atılır
 *
 * Mənbə ardıcıllığı: əvvəl backend-in içindəki rayon faylları (localOsm.service — internetsiz, sürətli), orada
 * tapılmayanda Overpass API (pulsuz server tez-tez yüklü olur və 504 qaytarır — ona görə ikinci yoldur).
 *
 * Təkrar çağırışda mövcud sənədlər DƏYİŞMİR ($setOnInsert): admin-in düzəlişləri qorunur.
 * Lisenziya: ODbL — tətbiqlərdə "© OpenStreetMap" göstərilir.
 */
const { KnownPlace, StreetLine } = require('../models');
const { AppError } = require('../utils/errors');
const { normalizeText, tokensOf } = require('../utils/placeText');
const local = require('./localOsm.service');

const ENDPOINTS = (process.env.OVERPASS_URLS || 'https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Heroku sorğunu 30 san-də kəsir: bütün OSM işi bu müddətə sığmalıdır
const TOTAL_BUDGET_MS = Number(process.env.OVERPASS_BUDGET_MS || 20000);
const AZ_BBOX = '38.3,44.7,41.95,50.7'; // Azərbaycan (s,w,n,e)
const PLACE_RADIUS_M = { city: 15000, town: 7000, village: 4000, suburb: 3000, hamlet: 2500, neighbourhood: 2000, quarter: 2000 };
const MIN_AREA_M2 = 30;
const NON_HOUSE = new Set([
  'school', 'manufacture', 'warehouse', 'industrial', 'cowshed', 'barn', 'garage', 'garages', 'shed', 'hospital',
  'kindergarten', 'mosque', 'church', 'retail', 'commercial', 'roof', 'greenhouse', 'service', 'stable',
  'farm_auxiliary', 'ruins', 'construction', 'transformer_tower', 'carport', 'hut', 'toilets', 'bunker',
]);

/** Overpass sorğusu: güzgülər ardıcıl yoxlanılır, ümumi vaxt büdcəsi daxilində. */
async function overpass(query, deadline) {
  let lastErr = null;
  for (const url of ENDPOINTS) {
    const left = deadline - Date.now();
    if (left < 2500) break;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), left);
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'baras-taxi-admin/1.0' },
        body: `data=${encodeURIComponent(query)}`,
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // eslint-disable-next-line no-await-in-loop
      const json = await res.json();
      return json.elements || [];
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new AppError(
    'OSM_UNAVAILABLE',
    `OpenStreetMap serveri cavab vermədi (${(lastErr && lastErr.message) || 'vaxt bitdi'}). Bir az sonra yenidən cəhd edin və ya kənd adını da yazın`,
    503
  );
}

// Overpass regex (POSIX) üçün Azərbaycan hərflərinə həssas olmayan forma: "muradov" → "m[uü]r[aə]dov"
const OP_CLASS = { a: 'aAəƏ', e: 'eEəƏ', i: 'iIıİ', o: 'oOöÖ', u: 'uUüÜ', s: 'sSşŞ', c: 'cCçÇ', g: 'gGğĞ' };
function opRegex(word) {
  return [...word].map((ch) => (OP_CLASS[ch] ? `[${OP_CLASS[ch]}]` : ch.replace(/[^a-z0-9]/g, '.'))).join('');
}

const tagName = (t) => (t && (t['name:az'] || t.name || t['name:en'] || '')) || '';

/** Bölgə adına uyğun yaşayış məntəqələri (OSM). */
async function findPlaces(areaCore, deadline) {
  if (!areaCore.length) return [];
  const longest = [...areaCore].sort((a, b) => b.length - a.length)[0];
  const re = opRegex(longest.slice(0, 6));
  const q = `[out:json][timeout:20];
(
  node["place"~"^(city|town|village|suburb|hamlet|neighbourhood|quarter)$"]["name"~"${re}",i](${AZ_BBOX});
  node["place"~"^(city|town|village|suburb|hamlet|neighbourhood|quarter)$"]["name:az"~"${re}",i](${AZ_BBOX});
);
out tags;`;
  const els = await overpass(q, deadline);
  const seen = new Set();
  return els
    .filter((e) => e.type === 'node' && Number.isFinite(e.lat) && Number.isFinite(e.lon))
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      const have = normalizeText(tagName(e.tags)).split(' ');
      return areaCore.every((w) => have.some((h) => h.startsWith(w) || w.startsWith(h)));
    })
    .map((e) => ({ id: e.id, name: tagName(e.tags), place: e.tags.place, lat: e.lat, lng: e.lon }));
}

/** Küçə xətləri (adı uyğun gələn highway=*) — bölgə verilibsə onun ətrafında, yoxsa bütün ölkədə. */
async function findStreetWays(streetCore, places, deadline, nameMatches) {
  const longest = [...streetCore].sort((a, b) => b.length - a.length)[0];
  const re = opRegex(longest.slice(0, 6));
  const scopes = places.length
    ? places.slice(0, 6).map((p) => `(around:${PLACE_RADIUS_M[p.place] || 4000},${p.lat},${p.lng})`)
    : [`(${AZ_BBOX})`];
  const parts = scopes
    .map((sc) => `way["highway"]["name"~"${re}",i]${sc};way["highway"]["name:az"~"${re}",i]${sc};`)
    .join('\n');
  const els = await overpass(`[out:json][timeout:20];\n(\n${parts}\n);\nout tags geom;`, deadline);
  const seen = new Set();
  return els
    .filter((e) => e.type === 'way' && Array.isArray(e.geometry) && e.geometry.length >= 2)
    .filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return nameMatches(streetCore, tagName(e.tags));
    })
    .map((e) => ({
      id: e.id,
      name: tagName(e.tags),
      highway: e.tags.highway || '',
      coords: e.geometry.map((g) => [g.lon, g.lat]),
    }));
}

/** Kiçik çoxbucaqlının sahəsi (m²) və mərkəzi. */
function areaAndCenter(geom) {
  const lat0 = geom.reduce((s, g) => s + g.lat, 0) / geom.length;
  const lng0 = geom.reduce((s, g) => s + g.lon, 0) / geom.length;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const p = geom.map((g) => [(g.lon - lng0) * kx, (g.lat - lat0) * ky]);
  let a = 0;
  for (let i = 0; i < p.length - 1; i++) a += p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1];
  return { area: Math.abs(a / 2), center: [+lng0.toFixed(7), +lat0.toFixed(7)] };
}

/** Xətlər boyunca binalar (küçədən radiusM məsafəyə qədər). */
async function findBuildings(lines, radiusM, deadline) {
  // Overpass "around" xətt üzrə: koordinatlar sadələşdirilir (sorğu çox uzun olmasın)
  const polys = lines.map((coords) => {
    const step = Math.max(1, Math.ceil(coords.length / 60));
    const pts = coords.filter((_, i) => i % step === 0 || i === coords.length - 1);
    return pts.map(([lng, lat]) => `${lat.toFixed(6)},${lng.toFixed(6)}`).join(',');
  });
  const parts = polys
    .map((p) => `way["building"](around:${Math.round(radiusM)},${p});node["addr:housenumber"](around:${Math.round(radiusM)},${p});`)
    .join('\n');
  const els = await overpass(`[out:json][timeout:20];\n(\n${parts}\n);\nout tags geom;`, deadline);
  const seen = new Set();
  const out = [];
  els.forEach((e) => {
    const k = `${e.type}${e.id}`;
    if (seen.has(k)) return;
    seen.add(k);
    const t = e.tags || {};
    if (e.type === 'node') {
      if (Number.isFinite(e.lat)) out.push({ osmId: `n${e.id}`, center: [e.lon, e.lat], number: t['addr:housenumber'], street: t['addr:street'] || '', name: t.name || '' });
      return;
    }
    if (!Array.isArray(e.geometry) || e.geometry.length < 4) return;
    if (NON_HOUSE.has(t.building) || t.amenity || t.shop) {
      // Məkan / ev olmayan bina: nömrəsi varsa da ev siyahısına düşmür (axtarışda OSM idxalı onu gətirir)
      return;
    }
    const { area, center } = areaAndCenter(e.geometry);
    if (area < MIN_AREA_M2 && !t['addr:housenumber']) return;
    out.push({ osmId: `w${e.id}`, center, number: t['addr:housenumber'], street: t['addr:street'] || '', name: t.name || '' });
  });
  return out;
}

/** Kəndi / şəhəri KnownPlace-ə yazır (yoxdursa) — sonra evlərin alt sətri ("Zilban") düzgün çıxsın. */
async function savePlaces(places) {
  if (!places.length) return;
  const kindOf = (p) => (p.place === 'city' || p.place === 'town' ? 'city' : p.place === 'suburb' || p.place === 'neighbourhood' || p.place === 'quarter' ? 'district' : 'village');
  await KnownPlace.bulkWrite(
    places.map((p) => ({
      updateOne: {
        filter: { osmId: `n${p.id}` },
        update: {
          $setOnInsert: {
            osmId: `n${p.id}`,
            name: p.name.slice(0, 200),
            address: '',
            kind: kindOf(p),
            source: 'osm',
            active: true,
            rank: kindOf(p) === 'city' ? 50 : 10,
            location: { type: 'Point', coordinates: [p.lng, p.lat] },
            tokens: tokensOf(p.name),
            importedAt: new Date(),
          },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );
}

async function saveStreetLines(ways, address) {
  if (!ways.length) return;
  await StreetLine.bulkWrite(
    ways.map((w) => ({
      updateOne: {
        filter: { osmId: `w${w.id}` },
        update: {
          $set: {
            name: w.name.slice(0, 200),
            highway: w.highway,
            address: (address || '').slice(0, 300),
            geometry: { type: 'LineString', coordinates: w.coords },
            importedAt: new Date(),
          },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );
}

async function saveBuildings(buildings, streetName, address) {
  if (!buildings.length) return 0;
  const now = new Date();
  const ops = buildings.map((b) => {
    const real = b.number && String(b.number).trim();
    const street = (b.street || streetName).slice(0, 200);
    const name = real ? `${street} ${real}` : street;
    return {
      updateOne: {
        filter: { osmId: real ? `osm:${b.osmId}` : `auto:${b.osmId}` },
        update: {
          $setOnInsert: {
            osmId: real ? `osm:${b.osmId}` : `auto:${b.osmId}`,
            kind: 'address',
            category: 'house',
            name: name.slice(0, 200),
            address: (address || '').slice(0, 300),
            street,
            ...(real ? { houseNumber: String(real).slice(0, 200) } : {}),
            source: real ? 'osm' : 'auto',
            ...(real ? {} : { estimated: true }),
            active: true,
            rank: 1,
            location: { type: 'Point', coordinates: b.center },
            tokens: tokensOf(name, address, street).slice(0, 60),
            importedAt: now,
          },
        },
        upsert: true,
      },
    };
  });
  for (let i = 0; i < ops.length; i += 1000) {
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
  }
  return ops.length;
}

/**
 * Küçəni (və kəndi) OSM-dən tapıb bazaya yazır. Binalar küçələr tapılandan sonra ayrıca (importBuildingsAlong).
 * @returns {{ways: number, places: number}}
 */
async function importStreetFromOsm({ streetCore, areaCore, nameMatches, deadline = Date.now() + TOTAL_BUDGET_MS }) {
  const areaMatch = (name) => {
    const have = normalizeText(name).split(' ');
    return areaCore.every((w) => have.some((h) => h.startsWith(w) || w.startsWith(h)));
  };
  // 1) Yerli rayon faylları
  let places = areaCore.length ? await local.findPlaces(areaMatch) : [];
  let ways = await local.findStreetWays((name) => nameMatches(streetCore, name), places);
  let source = 'local';
  // 2) Yerli tapılmadı: Overpass (internet)
  if (!ways.length) {
    if (areaCore.length && !places.length) {
      places = await findPlaces(areaCore, deadline);
      if (!places.length) return { ways: 0, places: 0, placeNotFound: true };
    }
    ways = await findStreetWays(streetCore, places.filter((p) => !p.whole), deadline, nameMatches);
    source = 'overpass';
  }
  if (!ways.length) return { ways: 0, places: places.length };
  places = places.filter((p) => !p.whole);
  // Küçənin ünvanı: ən yaxın tapılmış kənd (yoxdursa boş)
  const near = (w) => {
    if (!places.length) return w.district || '';
    const [lng, lat] = w.coords[Math.floor(w.coords.length / 2)];
    let best = null;
    places.forEach((p) => {
      const d = Math.hypot((p.lng - lng) * 85000, (p.lat - lat) * 111000);
      if (!best || d < best.d) best = { d, p };
    });
    // Kənd + rayon: "Zilban, Zaqatala"
    return best ? [best.p.name, best.p.district].filter((v, i, a) => v && a.indexOf(v) === i).join(', ') : w.district || '';
  };
  await savePlaces(places);
  // Ünvan hər xətt üçün ayrıca: eyni adlı küçə iki kənddə ayrı qrup olsun
  const byAddr = new Map();
  ways.forEach((w) => {
    const a = near(w);
    if (!byAddr.has(a)) byAddr.set(a, []);
    byAddr.get(a).push(w);
  });
  for (const [addr, list] of byAddr) {
    // eslint-disable-next-line no-await-in-loop
    await saveStreetLines(list, addr);
  }
  return { ways: ways.length, places: places.length, source };
}

/** Küçə xətləri boyunca binaları OSM-dən yükləyib ev kimi yazır. @returns {number} yazılan / yoxlanan bina sayı */
async function importBuildingsAlong({ lines, radiusM, streetName, address, deadline = Date.now() + TOTAL_BUDGET_MS }) {
  // Əvvəl yerli fayllar (OSM + Microsoft binaları), boşdursa Overpass
  let buildings = await local.findBuildings(lines, radiusM).catch(() => []);
  if (!buildings.length) buildings = await findBuildings(lines, radiusM, deadline);
  return saveBuildings(buildings, streetName, address);
}

module.exports = { TOTAL_BUDGET_MS, importStreetFromOsm, importBuildingsAlong, opRegex, areaAndCenter, findBuildings, findStreetWays, findPlaces };
