#!/usr/bin/env node
/**
 * Avtomatik ev ünvanları (rayon üzrə): BÜTÜN binalar → kənd / küçə / ev nömrəsi → KnownPlace (kind: address).
 * Nömrələr xəritədə evlərin üstündə görünür və müştəri axtarışında tapılır (mövcud houseNumbersInTile / search).
 *
 * Mənbələr (açıq lisenziya — ODbL; tətbiqdə "© OpenStreetMap, Microsoft" göstərilməlidir):
 *   1) Microsoft Global ML Building Footprints — peyk şəkillərindən tapılmış binalar (skript özü yükləyir)
 *   2) scripts/data/regions/<rayon>.json — OSM: rayonun HƏQİQİ sərhədi, kəndlər, küçələr, binalar
 *      (77 rayon hazırdır; yeniləmək üçün scripts/data/export-region-osm.py)
 *
 * Qaydalar:
 *   - 30 m²-dən kiçik tikililər (tövlə, anbar, qaraj) və yaşayış məntəqəsindən kənar binalar atılır
 *   - kənd: ən yaxın yaşayış məntəqəsi; küçə: 60 m-ə qədər ən yaxın yol — o yolun ADI varsa. Ən yaxın yol adsızdırsa
 *     (həyət cığırı), adlı küçə ondan ən çox 25 m uzaqdırsa (--unnamed-slack) ev həmin küçəyə aid edilir
 *   - nömrə: küçə boyu, kənd mərkəzinə yaxın başdan; bir tərəf tək (1, 3, 5…), o biri cüt (2, 4, 6…);
 *     küçəsi tapılmayanda kənd üzrə ("Car kəndi, ev 17")
 *   - Nömrələr TƏXMİNİDİR (rəsmi deyil): source: 'auto', estimated: true
 *   - Admin paneldə düzəldilən ev (edited: true) və ya silinən ev (active: false) təkrar işə salanda DƏYİŞMİR
 *   - OSM-də real nömrəsi / adı olan binalar burada yazılmır (import-osm.js onları onsuz da gətirir)
 *
 * İstifadə (backend qovluğunda; MONGODB_URI .env-dən):
 *   node scripts/import-houses-auto.js --dry-run          → yalnız sayılar + scripts/data/zaqatala-houses.jsonl
 *   node scripts/import-houses-auto.js                    → bazaya yazır
 *   ... --ms-file binalar.csv.gz   Microsoft faylı internetsiz (əl ilə yüklənmiş) fayldan
 *   ... --from-jsonl scripts/data/zaqatala-houses.jsonl   --dry-run-ın hazırladığı faylı yükləmədən bazaya yazır
 *   Yüklənən Microsoft faylları scripts/data/ms-cache-də saxlanılır (təkrar işə salanda yenidən yüklənmir)
 *   ... --osm scripts/data/regions/qax.json   başqa rayon (yalnız sərhədin içindəki binalar götürülür)
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const readline = require('readline');

// ------------------------------------------------------------------ parametrlər
const args = process.argv.slice(2);
const arg = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const DRY = args.includes('--dry-run');
const FROM_JSONL = arg('--from-jsonl', null);
const OSM_FILE = arg('--osm', path.join(__dirname, 'data', 'regions', 'zaqatala.json'));
const MS_FILE = arg('--ms-file', null);
const MIN_AREA_M2 = Number(arg('--min-area', 30));
const STREET_MAX_M = Number(arg('--street-max', 60));
const MS_LINKS = 'https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv';

const osm = JSON.parse(fs.readFileSync(OSM_FILE, 'utf8'));
const [W, S, E, N] = osm.bbox;
// Rayonun adı və həqiqi sərhədi faylın özündədir (export-region-osm.py)
const DISTRICT = arg('--district', osm.district || 'Zaqatala');
const OUT_FILE = arg('--out', OSM_FILE.replace(/\.json$/, '') + '-houses.jsonl');

/** Nöqtə rayonun sərhədi içindədirmi (GeoJSON Polygon / MultiPolygon, deşiklər nəzərə alınır). */
const AREA = osm.area ? (osm.area.type === 'Polygon' ? [osm.area.coordinates] : osm.area.coordinates) : null;
function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inDistrict([lon, lat]) {
  if (!AREA) return true;
  return AREA.some(poly => inRing(lon, lat, poly[0]) && !poly.slice(1).some(h => inRing(lon, lat, h)));
}

// ------------------------------------------------------------------ həndəsə (lokal düz proyeksiya, metr)
const LAT0 = (S + N) / 2;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110540;
const toXY = ([lon, lat]) => [(lon - W) * KX, (lat - S) * KY];
const toLL = ([x, y]) => [+(x / KX + W).toFixed(6), +(y / KY + S).toFixed(6)];
const inBox = ([lon, lat]) => lon >= W && lon <= E && lat >= S && lat <= N;

function ringAreaCentroid(ring) {
  const p = ring.map(toXY);
  let a = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < p.length - 1; i++) {
    const [x1, y1] = p[i];
    const [x2, y2] = p[i + 1];
    const f = x1 * y2 - x2 * y1;
    a += f;
    cx += (x1 + x2) * f;
    cy += (y1 + y2) * f;
  }
  a /= 2;
  if (Math.abs(a) < 1e-9) {
    const m = p.reduce((s, q) => [s[0] + q[0], s[1] + q[1]], [0, 0]);
    return {area: 0, c: [m[0] / p.length, m[1] / p.length]};
  }
  return {area: Math.abs(a), c: [cx / (6 * a), cy / (6 * a)]};
}

// ------------------------------------------------------------------ küçələr: seqment indeksi (grid)
const CELL = 100;
const grid = new Map();
const key = (gx, gy) => gx + ':' + gy;
const streets = [];
// Adsız yollar da indeksə düşür: ev adsız döngənin üstündədirsə, 50 m aralıdakı ADLI küçənin adı ona VERİLMİR
const allRoads = [...osm.streets, ...(osm.unnamedRoads || []).map(line => ({name: null, lines: [line]}))];
allRoads.forEach(st => {
  st.lines.forEach(line => {
    const pts = line.map(toXY);
    const id = streets.length;
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    streets.push({name: st.name, pts, cum});
    for (let i = 0; i < pts.length - 1; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      const minx = Math.floor((Math.min(a[0], b[0]) - STREET_MAX_M) / CELL);
      const maxx = Math.floor((Math.max(a[0], b[0]) + STREET_MAX_M) / CELL);
      const miny = Math.floor((Math.min(a[1], b[1]) - STREET_MAX_M) / CELL);
      const maxy = Math.floor((Math.max(a[1], b[1]) + STREET_MAX_M) / CELL);
      for (let gx = minx; gx <= maxx; gx++)
        for (let gy = miny; gy <= maxy; gy++) {
          const k = key(gx, gy);
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push([id, i]);
        }
    }
  });
});

// Ən yaxın yol adsızdırsa (həyətə gedən cığır, servis yolu), amma ADLI küçə ondan ən çox bu qədər uzaqdırsa — ev
// adlı küçəyə aid edilir. Əvvəl belə ev küçəsiz qalırdı və "Zilban kəndi, ev 17" yazılırdı, halbuki qonşu ev
// düzgün "Aydın Muradov küçəsi" idi.
const UNNAMED_SLACK_M = Number(arg('--unnamed-slack', 25));

function nearestStreet(c) {
  const cand = grid.get(key(Math.floor(c[0] / CELL), Math.floor(c[1] / CELL))) || [];
  let best = null;
  let bestNamed = null;
  for (const [id, i] of cand) {
    const {pts, cum} = streets[id];
    const a = pts[i];
    const b = pts[i + 1];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const len2 = vx * vx + vy * vy;
    let t = len2 ? ((c[0] - a[0]) * vx + (c[1] - a[1]) * vy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = a[0] + t * vx;
    const qy = a[1] + t * vy;
    const d = Math.hypot(c[0] - qx, c[1] - qy);
    if (d > STREET_MAX_M) continue;
    const better = cur => !cur || d < cur.d - 0.01;
    if (better(best) || (streets[id].name && better(bestNamed))) {
      const cross = vx * (c[1] - a[1]) - vy * (c[0] - a[0]);
      const hit = {d, name: streets[id].name, line: id, along: cum[i] + t * Math.sqrt(len2), side: cross > 0 ? 'L' : 'R'};
      if (better(best)) best = hit;
      if (hit.name && better(bestNamed)) bestNamed = hit;
    }
  }
  if (best && best.name) return best;
  // Ən yaxın yol adsızdır: adlı küçə də yaxındırsa onun adı verilir; yoxdursa ev kənd üzrə nömrələnir
  return bestNamed && best && bestNamed.d <= best.d + UNNAMED_SLACK_M ? bestNamed : null;
}

// ------------------------------------------------------------------ kəndlər
const RADIUS = {city: 15000, town: 5000, suburb: 2500, village: 2500, neighbourhood: 1200, hamlet: 1200, isolated_dwelling: 500};
const places = osm.places.map(p => ({...p, xy: toXY([p.lon, p.lat])}));
function placeFor(c) {
  let best = null;
  for (const p of places) {
    const d = Math.hypot(c[0] - p.xy[0], c[1] - p.xy[1]);
    const r = RADIUS[p.type] || 1500;
    const score = d / r; // radiusa nisbətən ən yaxın (şəhər böyük, kiçik kənd kiçik)
    if (d <= r && (!best || score < best.score)) best = {score, p};
  }
  return best ? best.p : null;
}
const placeLabel = p => (p.type === 'town' ? p.name : p.name.endsWith(' kəndi') ? p.name : `${p.name} kəndi`);

// ------------------------------------------------------------------ axtarış tokenləri (backend-in öz funksiyası)
const {tokensOf} = require('../src/utils/placeText');
const tokens = (...parts) => tokensOf(...parts.filter(Boolean)).slice(0, 60);

// ------------------------------------------------------------------ Microsoft binaları
/** HTTPS GET: 30 san cavab gəlməsə / ötürmə 60 san dayanarsa xəta (əvvəl sonsuz gözləyirdi). */
function get(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {timeout: 30000}, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(get(res.headers.location));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`${url} → HTTP ${res.statusCode}`));
      }
      res.setTimeout(60000, () => res.destroy(new Error('yükləmə dayandı (60 san məlumat gəlmədi)')));
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('server 30 san cavab vermədi')));
    req.on('error', reject);
  });
}

/** Faylı diskə yükləyir (3 cəhd). Artıq yüklənibsə yenidən yükləmir. */
const CACHE_DIR = path.join(__dirname, 'data', 'ms-cache');
async function download(url, file) {
  if (fs.existsSync(file) && fs.statSync(file).size > 0) {
    console.log('  ✓ keşdən:', path.basename(file));
    return file;
  }
  fs.mkdirSync(CACHE_DIR, {recursive: true});
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tmp = `${file}.part`;
    try {
      const res = await get(url);
      let got = 0;
      let lastLog = Date.now();
      res.on('data', ch => {
        got += ch.length;
        if (Date.now() - lastLog > 3000) {
          lastLog = Date.now();
          process.stdout.write(`    ${(got / 1048576).toFixed(1)} MB…\r`);
        }
      });
      await require('stream/promises').pipeline(res, fs.createWriteStream(tmp));
      fs.renameSync(tmp, file);
      console.log(`  ✓ yükləndi: ${path.basename(file)} (${(got / 1048576).toFixed(1)} MB)`);
      return file;
    } catch (e) {
      fs.rmSync(tmp, {force: true});
      console.warn(`  ✗ cəhd ${attempt}/3: ${e.message}`);
      if (attempt === 3) throw e;
      await new Promise(r => setTimeout(r, 3000 * attempt));
    }
  }
  return file;
}

function quadkeyBounds(qk) {
  let x = 0;
  let y = 0;
  const z = qk.length;
  for (let i = 0; i < z; i++) {
    const m = 1 << (z - i - 1);
    const d = Number(qk[i]);
    if (d & 1) x |= m;
    if (d & 2) y |= m;
  }
  const n = 2 ** z;
  const lon = v => (v / n) * 360 - 180;
  const lat = v => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
  return {w: lon(x), e: lon(x + 1), n: lat(y), s: lat(y + 1)};
}

async function* msFeatures() {
  if (MS_FILE) {
    const stream = MS_FILE.endsWith('.gz') ? fs.createReadStream(MS_FILE).pipe(zlib.createGunzip()) : fs.createReadStream(MS_FILE);
    for await (const line of readline.createInterface({input: stream})) yield line;
    return;
  }
  console.log('Microsoft siyahısı yüklənir…');
  // Siyahı böyükdür (~30 min sətir) və nadir dəyişir: 7 gün keşdə saxlanılır
  const listFile = path.join(CACHE_DIR, 'dataset-links.csv');
  if (fs.existsSync(listFile) && Date.now() - fs.statSync(listFile).mtimeMs > 7 * 864e5) fs.rmSync(listFile);
  await download(MS_LINKS, listFile);
  const csv = fs.readFileSync(listFile, 'utf8');
  const rows = csv
    .split(/\r?\n/)
    .slice(1)
    .map(l => l.split(','))
    .filter(r => r.length >= 3 && /azerbaijan/i.test(r[0]))
    .filter(r => {
      const b = quadkeyBounds(r[1]);
      return !(b.e < W || b.w > E || b.n < S || b.s > N);
    });
  if (!rows.length) throw new Error('Microsoft siyahısında bu ərazi üçün Azərbaycan faylı tapılmadı');
  console.log(`${rows.length} fayl lazımdır`);
  const files = [];
  for (const r of rows) files.push(await download(r[2], path.join(CACHE_DIR, `${r[1]}.csv.gz`)));
  for (const f of files) {
    const input = fs.createReadStream(f).pipe(zlib.createGunzip());
    for await (const line of readline.createInterface({input})) yield line;
  }
}

function polygonRing(line) {
  let g;
  try {
    g = JSON.parse(line);
  } catch {
    return null;
  }
  g = g.geometry || g;
  if (!g || !g.coordinates) return null;
  if (g.type === 'Polygon') return g.coordinates[0];
  if (g.type === 'MultiPolygon') return g.coordinates[0][0];
  return null;
}

// ------------------------------------------------------------------ bazaya yazmaq
async function writeDocs(docs) {
  if (!docs.length) throw new Error('Yazılacaq ev yoxdur');
  const now = new Date();
  const mongoose = require('mongoose');
  const config = require('../src/config');
  const {KnownPlace} = require('../src/models');
  console.log('Bazaya qoşulur…');
  await mongoose.connect(config.mongoUri, {serverSelectionTimeoutMS: 20000});
  // Admin düzəltdiyi / sildiyi evlər toxunulmaz qalır
  const locked = new Set(
    (await KnownPlace.find({source: 'auto', $or: [{edited: true}, {active: false}]}).select('osmId').lean()).map(d => d.osmId),
  );
  const todo = docs.filter(d => !locked.has(d.osmId));
  let done = 0;
  for (let i = 0; i < todo.length; i += 1000) {
    const ops = todo.slice(i, i + 1000).map(d => ({
      updateOne: {
        filter: {osmId: d.osmId},
        update: {$set: {...d, source: 'auto', importedAt: now}, $setOnInsert: {active: true}},
        upsert: true,
      },
    }));
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops, {ordered: false});
    done += ops.length;
    console.log(`  yazıldı: ${done}/${todo.length}`);
  }
  // Bu rayonda əvvəlki işə salmadan qalıb indi gəlməyən avtomatik evlər (bina silinib / qaydalar dəyişib).
  // Sahə YAZILAN EVLƏRİN özündən hesablanır (--osm faylından yox): başqa rayonun faylı yazılanda
  // səhvən Zaqatalanın evləri silinməsin.
  const lons = docs.map(d => d.location.coordinates[0]);
  const lats = docs.map(d => d.location.coordinates[1]);
  const [W, S, E, N] = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const removed = await KnownPlace.deleteMany({
    source: 'auto',
    edited: {$ne: true},
    active: {$ne: false},
    importedAt: {$lt: now},
    location: {$geoWithin: {$geometry: {type: 'Polygon', coordinates: [[[W, S], [E, S], [E, N], [W, N], [W, S]]]}}},
  });
  console.log(`Bazaya yazıldı: ${done} ev, ${removed.deletedCount || 0} köhnə avtomatik ev silindi, ${locked.size} admin düzəlişi saxlanıldı`);
  await mongoose.disconnect();
}

// ------------------------------------------------------------------ əsas
(async () => {
  if (FROM_JSONL) {
    const docs = fs
      .readFileSync(FROM_JSONL, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map(l => JSON.parse(l))
      .map(({area, ...d}) => d); // bina sahəsi yalnız faylda qalır, bazaya yazılmır
    console.log(`${FROM_JSONL}: ${docs.length} ev`);
    if (!DRY) await writeDocs(docs);
    return;
  }
  const buildings = [];
  // 1) OSM binaları (adı / nömrəsi varsa saxlanılır)
  osm.buildings.forEach(b => {
    const {area, c} = ringAreaCentroid(b.ring);
    buildings.push({id: b.osmId, src: 'osm', area, c, osmName: b.name, osmNum: b.housenumber, osmStreet: b.street, type: b.type});
  });
  const osmGrid = new Map();
  buildings.forEach(b => {
    const k = key(Math.floor(b.c[0] / 20), Math.floor(b.c[1] / 20));
    if (!osmGrid.has(k)) osmGrid.set(k, []);
    osmGrid.get(k).push(b);
  });
  const dupOfOsm = c => {
    const gx = Math.floor(c[0] / 20);
    const gy = Math.floor(c[1] / 20);
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const b of osmGrid.get(key(gx + dx, gy + dy)) || []) if (Math.hypot(b.c[0] - c[0], b.c[1] - c[1]) < 8) return true;
    return false;
  };

  // 2) Microsoft binaları
  let ms = 0;
  try {
    for await (const line of msFeatures()) {
      const ring = polygonRing(line);
      if (!ring || ring.length < 4 || !inBox(ring[0])) continue;
      const {area, c} = ringAreaCentroid(ring);
      if (!inDistrict(toLL(c))) continue; // qonşu rayonun binası
      if (dupOfOsm(c)) continue;
      const ll = toLL(c);
      buildings.push({id: `ms-${ll[0].toFixed(5)}_${ll[1].toFixed(5)}`, src: 'ms-buildings', area, c});
      ms++;
    }
  } catch (e) {
    // Yarımçıq məlumatla bazaya yazmaq olmaz: köhnə avtomatik evlər "artıq yoxdur" sayılıb silinərdi
    if (!DRY) throw new Error(`Microsoft binaları yüklənmədi (${e.message}). Bazaya heç nə yazılmadı — yenidən cəhd edin.`);
    console.warn('Microsoft binaları yüklənmədi:', e.message, '→ yoxlama yalnız OSM binaları ilə');
  }
  console.log(`Binalar: OSM ${osm.buildings.length}, Microsoft ${ms}`);

  // 3) Filtr + kənd + küçə
  const NON_HOUSE = new Set(['school', 'manufacture', 'warehouse', 'industrial', 'cowshed', 'barn', 'garage', 'garages', 'shed', 'hospital', 'kindergarten', 'mosque', 'church', 'retail', 'commercial', 'roof', 'greenhouse', 'service', 'stable', 'farm_auxiliary', 'ruins', 'construction']);
  const items = [];
  for (const b of buildings) {
    if (b.area && b.area < MIN_AREA_M2) continue;
    const p = placeFor(b.c);
    if (!p) continue; // yaşayış məntəqəsindən kənar (sahə, zavod ərazisi)
    const st = nearestStreet(b.c);
    items.push({...b, place: p, st});
  }

  // 4) Nömrələmə: küçə boyu tək / cüt; küçəsiz — kənd üzrə
  const byStreet = new Map();
  const byPlace = new Map();
  for (const it of items) {
    if (it.osmNum || it.osmName || (it.type && NON_HOUSE.has(it.type))) continue;
    if (it.st) {
      const k = `${placeLabel(it.place)}|${it.st.name}`;
      if (!byStreet.has(k)) byStreet.set(k, []);
      byStreet.get(k).push(it);
    } else {
      const k = placeLabel(it.place);
      if (!byPlace.has(k)) byPlace.set(k, []);
      byPlace.get(k).push(it);
    }
  }
  for (const list of byStreet.values()) {
    // Küçə OSM-də bir neçə parçadan ibarət ola bilər (parçaların sırası təsadüfidir): binalar küçənin ümumi
    // istiqamətinə (əsas ox) proyeksiya ilə düzülür — nömrələr küçənin bir başından o biri başına artır
    const mx = list.reduce((s, it) => s + it.c[0], 0) / list.length;
    const my = list.reduce((s, it) => s + it.c[1], 0) / list.length;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    list.forEach(it => {
      const dx = it.c[0] - mx;
      const dy = it.c[1] - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    });
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ux = Math.cos(ang);
    let uy = Math.sin(ang);
    // Nömrələmə kəndin mərkəzinə yaxın başdan başlasın
    const pc = list[0].place.xy;
    if ((pc[0] - mx) * ux + (pc[1] - my) * uy > 0) {
      ux = -ux;
      uy = -uy;
    }
    list.forEach(it => {
      it.proj = (it.c[0] - mx) * ux + (it.c[1] - my) * uy;
    });
    list.sort((a, b) => a.proj - b.proj);
    let odd = 1;
    let even = 2;
    for (const it of list) {
      if (it.st.side === 'L') {
        it.num = odd;
        odd += 2;
      } else {
        it.num = even;
        even += 2;
      }
    }
  }
  for (const list of byPlace.values()) {
    const center = list[0].place.xy;
    list.sort((a, b) => Math.hypot(a.c[0] - center[0], a.c[1] - center[1]) - Math.hypot(b.c[0] - center[0], b.c[1] - center[1]));
    list.forEach((it, i) => {
      it.num = i + 1;
    });
  }

  // 5) KnownPlace sənədləri
  const now = new Date();
  const docs = [];
  // Bina sahəsi (m²) yalnız JSONL faylına yazılır: "kəndi bir kliklə nömrələ" həyətdəki kiçik tikililəri
  // (köşk, tövlə) onunla ayırır. Bazadakı KnownPlace sənədinə düşmür.
  const areas = [];
  for (const it of items) {
    if (!it.num) continue;
    areas.push(Math.round(it.area || 0));
    const village = placeLabel(it.place);
    const street = it.st ? it.st.name : null;
    const name = street ? `${street} ${it.num}` : `${village}, ev ${it.num}`;
    const address = street ? `${street}, ${village === DISTRICT ? DISTRICT : `${village}, ${DISTRICT}`}` : village === DISTRICT ? DISTRICT : `${village}, ${DISTRICT}`;
    const [lon, lat] = toLL(it.c);
    docs.push({
      osmId: `auto:${it.id}`,
      kind: 'address',
      category: 'house',
      name: name.slice(0, 200),
      address: address.slice(0, 300),
      location: {type: 'Point', coordinates: [lon, lat]},
      houseNumber: String(it.num),
      street: (street || `${village}`).slice(0, 200),
      estimated: true,
      tokens: tokens(name, address, street, village),
      rank: 1,
    });
  }

  fs.writeFileSync(OUT_FILE, docs.map((d, i) => JSON.stringify(areas[i] ? {...d, area: areas[i]} : d)).join('\n') + '\n');
  const withStreet = items.filter(it => it.num && it.st).length;
  console.log(`Hazırdır: ${docs.length} ev (${withStreet} küçə adı ilə, ${docs.length - withStreet} kənd üzrə) → ${OUT_FILE}`);

  if (DRY) {
    console.log('--dry-run: bazaya yazılmadı');
    return;
  }
  await writeDocs(docs);
})().catch(e => {
  console.error('XƏTA:', e.message);
  process.exit(1);
});
