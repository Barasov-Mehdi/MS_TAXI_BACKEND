/**
 * Yerli OSM məlumatı — backend-in içindəki rayon faylları (scripts/data/regions/*.json, export-region-osm.py ilə
 * hazırlanıb: 77 rayon). İnternetə (Overpass) getmədən küçə, kənd və binaları tapır:
 *
 *   <rayon>.json          { district, bbox, places[], streets[{name, lines}], buildings[{osmId, ring, type, housenumber}] }
 *   <rayon>-houses.jsonl  (varsa) bütün binalar — OSM + Microsoft bina konturları (import-houses-auto.js çıxışı)
 *
 * İlk çağırışda yalnız YÜNGÜL indeks qurulur (kəndlər + küçə adları + çərçivələr); küçə xətləri və binalar yalnız
 * lazım olan rayonun faylından oxunur. Qovluq yoxdursa (məs. deploy-a düşməyib) heç nə tapılmır — Overpass işləyir.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const REGION_DIR = process.env.REGION_DATA_DIR || path.join(__dirname, '..', '..', 'scripts', 'data', 'regions');
const MIN_AREA_M2 = 30;
const NON_HOUSE = new Set([
  'school', 'manufacture', 'warehouse', 'industrial', 'cowshed', 'barn', 'garage', 'garages', 'shed', 'hospital',
  'kindergarten', 'mosque', 'church', 'retail', 'commercial', 'roof', 'greenhouse', 'service', 'stable',
  'farm_auxiliary', 'ruins', 'construction',
]);
const PLACE_RADIUS_M = { city: 15000, town: 7000, village: 4000, suburb: 3000, hamlet: 2500, neighbourhood: 2000, quarter: 2000, isolated_dwelling: 800 };

let indexPromise = null;

function lineBbox(lines) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  lines.forEach((line) =>
    line.forEach(([lng, lat]) => {
      if (lng < w) w = lng;
      if (lng > e) e = lng;
      if (lat < s) s = lat;
      if (lat > n) n = lat;
    })
  );
  return [w, s, e, n];
}

/** Yüngül indeks: hər rayon üçün kəndlər və küçə adları (xətlər yaddaşda saxlanılmır). */
function loadIndex() {
  if (!indexPromise) {
    indexPromise = (async () => {
      let files = [];
      try {
        files = (await fs.promises.readdir(REGION_DIR)).filter((f) => f.endsWith('.json'));
      } catch (_) {
        return [];
      }
      const out = [];
      for (const f of files) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const d = JSON.parse(await fs.promises.readFile(path.join(REGION_DIR, f), 'utf8'));
          if (!Array.isArray(d.streets) || !Array.isArray(d.places)) continue;
          out.push({
            file: f,
            district: d.district || f.replace(/\.json$/, ''),
            bbox: d.bbox,
            places: d.places.map((p) => ({ name: p.name, type: p.type, lat: p.lat, lng: p.lon })),
            streets: d.streets.map((st, i) => ({ i, name: st.name, bbox: lineBbox(st.lines || []) })),
            housesFile: fs.existsSync(path.join(REGION_DIR, f.replace(/\.json$/, '-houses.jsonl')))
              ? path.join(REGION_DIR, f.replace(/\.json$/, '-houses.jsonl'))
              : null,
          });
        } catch (_) {
          // zədələnmiş fayl — keçilir
        }
      }
      return out;
    })();
  }
  return indexPromise;
}

const metersBetween = ([lng1, lat1], [lng2, lat2]) => {
  const kx = 111320 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lng1 - lng2) * kx, (lat1 - lat2) * 110540);
};

/** Bölgə adına uyğun kəndlər / şəhərlər (bütün rayonlardan). match(name) → bool */
async function findPlaces(match) {
  const idx = await loadIndex();
  const out = [];
  idx.forEach((r) =>
    r.places.forEach((p) => {
      if (p.name && Number.isFinite(p.lat) && match(p.name)) out.push({ ...p, id: `${r.file}:${p.name}`, place: p.type, region: r.file, district: r.district });
    })
  );
  // Rayonun özü ("Zaqatala" yazılıb): bütün rayon axtarılır (şəhər adı ilə eyni olsa da — kəndlər də daxil)
  idx.forEach((r) => {
    if (r.district && match(r.district)) {
      const [w, s, e, n] = r.bbox;
      out.push({ id: `${r.file}:*`, name: r.district, place: 'district-all', lat: (s + n) / 2, lng: (w + e) / 2, region: r.file, district: r.district, whole: true });
    }
  });
  return out;
}

const bboxNear = (bbox, [lng, lat], m) => {
  const dLat = m / 110540;
  const dLng = m / (111320 * Math.cos((lat * Math.PI) / 180));
  return !(bbox[2] < lng - dLng || bbox[0] > lng + dLng || bbox[3] < lat - dLat || bbox[1] > lat + dLat);
};

/**
 * Adı uyğun gələn küçələr (xətləri ilə). places verilibsə yalnız onların ətrafında.
 * @returns [{id, name, highway, coords, region, district}]
 */
async function findStreetWays(nameMatch, places) {
  const idx = await loadIndex();
  const wanted = new Map(); // file → Set(street index)
  idx.forEach((r) => {
    const near = places && places.length ? places.filter((p) => p.region === r.file) : null;
    if (places && places.length && !near.length) return;
    r.streets.forEach((st) => {
      if (!nameMatch(st.name)) return;
      if (near && !near.some((p) => p.whole || bboxNear(st.bbox, [p.lng, p.lat], PLACE_RADIUS_M[p.place] || 4000))) return;
      if (!wanted.has(r.file)) wanted.set(r.file, new Set());
      wanted.get(r.file).add(st.i);
    });
  });
  const out = [];
  for (const [file, set] of wanted) {
    // eslint-disable-next-line no-await-in-loop
    const d = JSON.parse(await fs.promises.readFile(path.join(REGION_DIR, file), 'utf8'));
    const district = d.district || file.replace(/\.json$/, '');
    set.forEach((i) => {
      const st = d.streets[i];
      (st.lines || []).forEach((line, j) => {
        if (Array.isArray(line) && line.length >= 2) {
          out.push({ id: `loc:${file.replace(/\.json$/, '')}:${i}:${j}`, name: st.name, highway: '', coords: line, region: file, district });
        }
      });
    });
  }
  return out;
}

function projector(lat0) {
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return ([lng, lat]) => [lng * kx, lat * 110540];
}

function segDist(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  let t = len2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

/** Nöqtə xətlərdən radiusM-ə qədər uzaqdadırmı (lokal düz proyeksiya). */
function nearLinesFn(lines, radiusM) {
  const all = lines.flat();
  const lat0 = all.reduce((s, c) => s + c[1], 0) / all.length;
  const P = projector(lat0);
  const segs = [];
  lines.forEach((line) => {
    const pts = line.map(P);
    for (let i = 0; i < pts.length - 1; i++) segs.push([pts[i], pts[i + 1]]);
  });
  const [w, s, e, n] = lineBbox(lines);
  const padLat = radiusM / 110540;
  const padLng = radiusM / (111320 * Math.cos((lat0 * Math.PI) / 180));
  return ([lng, lat]) => {
    if (lng < w - padLng || lng > e + padLng || lat < s - padLat || lat > n + padLat) return false;
    const p = P([lng, lat]);
    return segs.some(([a, b]) => segDist(p, a, b) <= radiusM);
  };
}

function ringAreaCenter(ring) {
  const lat0 = ring[0][1];
  const P = projector(lat0);
  const p = ring.map(P);
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < p.length - 1; i++) {
    const f = p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1];
    a += f;
    cx += (p[i][0] + p[i + 1][0]) * f;
    cy += (p[i][1] + p[i + 1][1]) * f;
  }
  a /= 2;
  if (Math.abs(a) < 1e-6) {
    const m = ring.reduce((acc, c) => [acc[0] + c[0], acc[1] + c[1]], [0, 0]);
    return { area: 0, center: [m[0] / ring.length, m[1] / ring.length] };
  }
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return { area: Math.abs(a), center: [+(cx / (6 * a) / kx).toFixed(7), +(cy / (6 * a) / 110540).toFixed(7)] };
}

/**
 * Xətlərin yanındakı binalar. Rayonun "-houses.jsonl" faylı varsa (OSM + Microsoft — ən dolğun) oradan,
 * yoxdursa rayonun OSM binalarından. @returns [{osmId, center, number}]
 */
async function findBuildings(lines, radiusM) {
  const idx = await loadIndex();
  if (!idx.length || !lines.length) return [];
  const bb = lineBbox(lines);
  const regions = idx.filter((r) => r.bbox && !(r.bbox[2] < bb[0] || r.bbox[0] > bb[2] || r.bbox[3] < bb[1] || r.bbox[1] > bb[3]));
  const near = nearLinesFn(lines, radiusM);
  const out = new Map();
  for (const r of regions) {
    // 1) OSM binaları (real nömrə burada olur)
    // eslint-disable-next-line no-await-in-loop
    const d = JSON.parse(await fs.promises.readFile(path.join(REGION_DIR, r.file), 'utf8'));
    (d.buildings || []).forEach((b) => {
      if (!Array.isArray(b.ring) || b.ring.length < 4) return;
      if (b.type && NON_HOUSE.has(b.type)) return;
      const { area, center } = ringAreaCenter(b.ring);
      if (area < MIN_AREA_M2 && !b.housenumber) return;
      if (!near(center)) return;
      out.set(b.osmId, { osmId: b.osmId, center, number: b.housenumber || null, name: b.name || '' });
    });
    // 2) Bütün binalar (Microsoft konturları daxil): nömrələr təxminidir — yalnız yeri götürülür
    if (r.housesFile) {
      const rl = readline.createInterface({ input: fs.createReadStream(r.housesFile) });
      // eslint-disable-next-line no-await-in-loop
      for await (const lineText of rl) {
        if (!lineText) continue;
        let h;
        try {
          h = JSON.parse(lineText);
        } catch (_) {
          continue;
        }
        const c = h.location && h.location.coordinates;
        if (!Array.isArray(c) || !near(c)) continue;
        const id = String(h.osmId || '').replace(/^auto:/, '');
        if (id && !out.has(id)) out.set(id, { osmId: id, center: c, number: null, name: '' });
      }
    }
  }
  return [...out.values()];
}

/**
 * Nöqtənin kəndi və rayonu (yerli rayon fayllarından): { village, city, villages[] }.
 *  village  — ən yaxın kənd / qəsəbə / şəhər (radiusu daxilində)
 *  city     — rayonun adı ("Zaqatala")
 *  villages — yaxındakı yaşayış məntəqələri (panelin təklif siyahısı üçün, ən yaxın əvvəl)
 */
async function nearestArea(pt) {
  const idx = await loadIndex();
  const p = [pt.lng, pt.lat];
  const regions = idx.filter((r) => r.bbox && p[0] >= r.bbox[0] && p[0] <= r.bbox[2] && p[1] >= r.bbox[1] && p[1] <= r.bbox[3]);
  if (!regions.length) return { village: '', city: '', villages: [] };
  const near = [];
  regions.forEach((r) =>
    r.places.forEach((pl) => {
      if (!pl.name || !Number.isFinite(pl.lat)) return;
      const d = metersBetween(p, [pl.lng, pl.lat]);
      if (d <= 8000) near.push({ name: pl.name, type: pl.type, d, district: r.district, inRadius: d <= (PLACE_RADIUS_M[pl.type] || 3000) });
    })
  );
  near.sort((a, b) => a.d - b.d);
  const own = near.find((x) => x.inRadius);
  // Nöqtə bir neçə rayonun çərçivəsindədirsə — kəndin aid olduğu rayon
  const city = own ? own.district : regions[0].district;
  const villages = [...new Set(near.map((x) => x.name))].slice(0, 12);
  return { village: own ? own.name : '', city, villages };
}

const bboxHit = (a, b) => !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3]);

/**
 * Sahədəki (bbox: [w, s, e, n]) bütün adlı küçələr, binalar və yaşayış məntəqələri — "kəndi bir kliklə nömrələ" üçün.
 * Binalar: rayonun OSM binaları (real nömrə burada) + "-houses.jsonl" (OSM + Microsoft konturları).
 * @returns {{streets: [{name, lines}], buildings: [{osmId, center, number}], places: [{name, type, lat, lng, district}]}}
 */
async function areaData(bbox) {
  const idx = await loadIndex();
  const regions = idx.filter((r) => r.bbox && bboxHit(r.bbox, bbox));
  const inBox = ([lng, lat]) => lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
  const streets = new Map();
  const buildings = new Map();
  const places = [];
  for (const r of regions) {
    r.places.forEach((pl) => {
      if (pl.name && Number.isFinite(pl.lat) && inBox([pl.lng, pl.lat])) places.push({ ...pl, district: r.district });
    });
    // eslint-disable-next-line no-await-in-loop
    const d = JSON.parse(await fs.promises.readFile(path.join(REGION_DIR, r.file), 'utf8'));
    (d.streets || []).forEach((st) => {
      if (!st.name) return;
      const lines = (st.lines || []).filter((l) => Array.isArray(l) && l.length >= 2 && bboxHit(lineBbox([l]), bbox));
      if (!lines.length) return;
      if (!streets.has(st.name)) streets.set(st.name, []);
      streets.get(st.name).push(...lines);
    });
    (d.buildings || []).forEach((b) => {
      if (!Array.isArray(b.ring) || b.ring.length < 4) return;
      if (b.type && NON_HOUSE.has(b.type)) return;
      const { area, center } = ringAreaCenter(b.ring);
      if (area < MIN_AREA_M2 && !b.housenumber) return;
      if (!inBox(center)) return;
      // AUDIT FIX: sahə əvvəl nəticəyə yazılmırdı → yardSmall() heç bir kiçik həyət tikilisini (köşk, tövlə) tanımırdı
      // və onlar da ev nömrəsi alırdı.
      buildings.set(b.osmId, { osmId: b.osmId, center, area: Math.round(area), number: b.housenumber || null, street: b.street || '' });
    });
    if (r.housesFile) {
      const rl = readline.createInterface({ input: fs.createReadStream(r.housesFile) });
      // eslint-disable-next-line no-await-in-loop
      for await (const lineText of rl) {
        if (!lineText) continue;
        let h;
        try {
          h = JSON.parse(lineText);
        } catch (_) {
          continue;
        }
        const c = h.location && h.location.coordinates;
        if (!Array.isArray(c) || !inBox(c)) continue;
        const id = String(h.osmId || '').replace(/^auto:/, '');
        if (id && !buildings.has(id)) buildings.set(id, { osmId: id, center: c, area: Number(h.area) || 0, number: null, street: '' });
      }
    }
  }
  return { streets: [...streets.entries()].map(([name, lines]) => ({ name, lines })), buildings: [...buildings.values()], places };
}

/** Testlər üçün: indeksi sıfırla. */
function _reset() {
  indexPromise = null;
}

module.exports = { REGION_DIR, loadIndex, nearestArea, areaData, PLACE_RADIUS_M, findPlaces, findStreetWays, findBuildings, metersBetween, _reset };
