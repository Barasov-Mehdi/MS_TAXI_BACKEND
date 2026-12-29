#!/usr/bin/env node
/**
 * Xəritə nişanları testi: radar, piyada keçidi, svetofor, reklam lövhəsi, sponsorlu mağaza — telefonların endirdiyi kimi.
 *  1. Bazaya ~310 000 saxta nişan yazılır (yalnız test bazası).
 *  2. Pilləli yük: hər sorğu bir telefonun ətrafındakı 9 bölgədir. 85% — məlumat dəyişməyib (ETag), 15% — ilk açılış / yeni yer.
 *  3. Düzgünlük: cavabda telefonun ətrafındakı nişanlar həqiqətən var; admin radar əlavə edib siləndə neçə saniyəyə görünür.
 * Env: API, ACCESS_SECRET, STEPS ("50,100,200,400"), STEP_S. Adətən scripts/loadtest/yuk.js işə salır (YUK_TEST=isaret-1).
 */
const path = require('path');
const zlib = require('zlib');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const URI = process.env.MONGODB_URI || '';
if (!/(staging|stg|loadtest)/i.test(URI)) { console.error('Yalnız test bazasında işləyir'); process.exit(2); }
const API = String(process.env.API || '').replace(/\/+$/, '');
const SECRET = process.env.ACCESS_SECRET || process.env.JWT_ACCESS_SECRET;
const STEPS = String(process.env.STEPS || '50,100,200,400').split(',').map(Number).filter((n) => n > 0);
const STEP_S = Number(process.env.STEP_S || 45);
const SCALE = Number(process.env.SIGN_SCALE || 1);
const M = require(path.join(__dirname, '..', '..', 'src', 'models'));
const { tileOf } = require(path.join(__dirname, '..', '..', 'src', 'services', 'mapSigns.service'));

const CITIES = [[49.8671, 40.4093, 0.45, 0.09], [49.6686, 40.5897, 0.1, 0.04], [46.3606, 40.6828, 0.1, 0.04], [46.6433, 41.6297, 0.1, 0.02], [48.92, 38.75, 0.05, 0.03], [47.15, 40.62, 0.05, 0.03]];
const gauss = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-9)) * Math.cos(2 * Math.PI * Math.random());
function place() {
  let x = Math.random();
  for (const c of CITIES) { x -= c[2]; if (x < 0) return [c[0] + gauss() * c[3], c[1] + gauss() * c[3] * 0.8]; }
  return [45.2 + Math.random() * 4.5, 39.2 + Math.random() * 2.4];
}
const loc = () => ({ type: 'Point', coordinates: place().map((v) => Math.round(v * 1e6) / 1e6) });
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]); };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function seed() {
  const day = 86400000;
  const from = new Date(Date.now() - day);
  const till = () => new Date(Date.now() + day * (2 + Math.random() * 30));
  const plan = [
    ['TrafficLight', 40000, () => ({ location: loc(), source: 'admin', active: true })],
    ['RoadAlert', 200000, (i) => ({ kind: i % 4 ? 'crossing' : 'camera', location: loc(), limit: i % 4 ? 0 : 60, bearing: -1, signals: false, source: 'admin', active: true })],
    ['Billboard', 20000, (i) => ({ title: `R${i}`, text: 'Endirim', artUrl: `https://example.com/${i}.png`, artW: 480, photoUrl: `https://example.com/${i}.jpg`, format: 'wide', size: 'm', phone: '', linkUrl: '', location: loc(), showDrivers: true, startAt: from, endAt: till(), active: true })],
    ['SponsoredPlace', 50000, (i) => ({ name: `Magaza ${i}`, logoUrl: `https://example.com/l${i % 900}.png`, brandColor: '#E6194B', location: loc(), rotation: 0, heightBoost: 3, logoSizeM: 0, logoAspect: 1, tint: 'brand', wallSign: false, wallArt: '', address: `Küçə ${i}`, hours: '09-18', phone: '', priority: i % 100, startAt: from, endAt: till(), active: true })],
  ];
  for (const [name, n0, make] of plan) {
    const n = Math.round(n0 * SCALE);
    await M[name].deleteMany({});
    await M[name].createIndexes();
    for (let i = 0; i < n; i += 5000) await M[name].collection.insertMany(Array.from({ length: Math.min(5000, n - i) }, (_, k) => make(i + k)), { ordered: false });
    console.log(`   ${name}: ${n}`);
  }
}

let tokens = [];
async function get(pathName, token) {
  const t = performance.now();
  // fetch gzip-i özü açır; ölçü üçün sıxılmış uzunluq lazım deyil
  const r = await fetch(API + pathName, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
  const text = await r.text();
  return { ms: performance.now() - t, status: r.status, text };
}
const ring = (lng, lat) => {
  const [x, y] = tileOf(lng, lat).split('-').map(Number);
  const out = [];
  for (let i = -1; i <= 1; i += 1) for (let j = -1; j <= 1; j += 1) out.push(`${x + i}-${y + j}`);
  return out;
};

async function step(rps, tags, name = '') {
  const lat = { yeni: [], degismedi: [] };
  const errors = {};
  let n = 0; let gz = 0; let gzN = 0; let inflight = 0; let dropped = 0;
  const jobs = new Set();
  const t0 = Date.now();
  let next = t0;
  while (Date.now() - t0 < STEP_S * 1000) {
    while (next <= Date.now()) {
      next += 1000 / rps;
      if (inflight >= 2000) { dropped += 1; continue; }
      inflight += 1; n += 1;
      const [lng, la] = place();
      const keys = ring(lng, la);
      const fresh = Math.random() < 0.15 || !keys.every((k) => tags.has(k));
      const q = keys.map((k) => (fresh ? k : `${k}.${tags.get(k)}`)).join(',');
      const p = get(`/customers/map-signs?t=${q}`, tokens[n % tokens.length]).then((r) => {
        if (r.status !== 200) { errors[`HTTP ${r.status}`] = (errors[`HTTP ${r.status}`] || 0) + 1; return; }
        lat[fresh ? 'yeni' : 'degismedi'].push(r.ms);
        if (fresh) {
          const { tiles } = JSON.parse(r.text).data;
          for (const k of keys) if (tiles[k] && tiles[k].e) tags.set(k, tiles[k].e);
          if (gzN < 200) { gz += zlib.gzipSync(r.text).length; gzN += 1; }
        }
      }).catch((e) => { const c = e && e.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK'; errors[c] = (errors[c] || 0) + 1; })
        .finally(() => { inflight -= 1; jobs.delete(p); });
      jobs.add(p);
    }
    await sleep(10);
  }
  await Promise.allSettled([...jobs]);
  const all = [...lat.yeni, ...lat.degismedi];
  const err = Object.values(errors).reduce((a, b) => a + b, 0) + dropped;
  const errPct = Math.round((10000 * err) / Math.max(1, n + dropped)) / 100;
  const pass = errPct <= 1 && pct(all, 0.95) <= 1500;
  console.log(`${pass ? 'OK ' : 'XX '} ${name}${rps}/san | sorğu ${n} | xəta ${errPct}% | ilk açılış p50/p95 ${pct(lat.yeni, 0.5)}/${pct(lat.yeni, 0.95)} ms | dəyişməyib p50/p95 ${pct(lat.degismedi, 0.5)}/${pct(lat.degismedi, 0.95)} ms | ilk açılış orta ${gzN ? Math.round(gz / gzN / 1024) : '?'} KB${err ? ` | ${JSON.stringify(errors)}` : ''}`);
  return pass;
}

/** Cavab həqiqətən bazadakı nişanları qaytarır + admin dəyişikliyi neçə saniyəyə görünür. */
async function correctness(admin) {
  const at = [46.6433, 41.6297]; // Zaqatala
  const key = tileOf(at[0], at[1]);
  const tile = async () => JSON.parse((await get(`/drivers/map-signs?t=${key}`, admin.driver)).text).data.tiles[key];
  const before = await tile();
  const items = (v) => ['l', 'c', 'r', 'b', 's'].reduce((a, k) => a + ((v && v[k] && v[k].length) || 0), 0);
  console.log(`   Zaqatala mərkəzi: cavabda məlumat ${items(before) > 0 ? 'VAR' : 'YOXDUR'}`);
  const call = (method, p, body) => fetch(API + p, { method, headers: { Authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const until = async (test) => { const t = Date.now(); while (Date.now() - t < 60000) { if (test(await tile())) return Math.round((Date.now() - t) / 100) / 10; await sleep(500); } return null; };
  const r = await call('POST', '/admin/road-alerts', { kind: 'camera', lat: at[1] + Math.random() * 0.004, lng: at[0] + Math.random() * 0.004, limit: 60 });
  const j = await r.json();
  if (r.status !== 201) { console.log(`   Admin radar əlavə edə bilmədi: HTTP ${r.status} ${(j.error && j.error.message) || ''}`); return false; }
  const added = await until((v) => v && v.e !== before.e);
  await call('DELETE', `/admin/road-alerts/${j.data.item._id}`);
  const removed = await until((v) => v && v.e === before.e);
  console.log(`   Admin radar əlavə etdi → ${added == null ? 'GÖRÜNMƏDİ' : `${added} san-yə göründü`}; sildi → ${removed == null ? 'QALDI' : `${removed} san-yə itdi`}`);
  return items(before) > 0 && added != null && removed != null;
}

(async () => {
  await mongoose.connect(URI);
  console.log('== Saxta nişanlar bazaya yazılır');
  await seed();
  const sign = (u, role, sid) => jwt.sign(sid ? { sub: String(u), role, sid } : { sub: String(u), role }, SECRET, { expiresIn: '6h' });
  const cs = await M.User.find({ role: 'CUSTOMER', phone: /^\+99490/ }).select('_id').limit(5000).lean();
  const d = await M.User.findOne({ role: 'DRIVER', phone: /^\+99490/ }).select('activeSessionId').lean();
  const a = await M.User.findOne({ role: 'ADMIN', isActive: { $ne: false }, adminCityId: null }).select('_id').lean();
  if (!cs.length || !d || !a) throw new Error('saxta hesab yoxdur (seed)');
  tokens = cs.map((u) => sign(u._id, 'CUSTOMER'));
  // Keşdə əvvəlki testin bölgələri qala bilər: bütün versiyaları artır
  const redis = require(path.join(__dirname, '..', '..', 'src', 'utils', 'redis'));
  redis.getClient();
  for (let i = 0; i < 30 && !redis.isReady(); i += 1) await sleep(500);
  await require(path.join(__dirname, '..', '..', 'src', 'services', 'mapSigns.service')).touch(null);
  await sleep(25000);
  console.log(`===== XƏRİTƏ NİŞANLARI: ${Math.round(310 * SCALE)} min nöqtə, pillə ${STEP_S} san =====`);
  const okData = await correctness({ token: sign(a._id, 'ADMIN'), driver: sign(d._id, 'DRIVER', d.activeSessionId) });
  const tags = new Map();
  let best = 0;
  // Server yenidən başlayanda yaddaş boşdur: hər bölgə bazadan bir dəfə qurulur. Ayrıca ölçülür, nəticəni dayandırmır.
  const cold = await step(STEPS[0], tags, 'yaddaş boş ikən ');
  console.log(cold ? '   → soyuq başlanğıc problemsiz' : '   → soyuq başlanğıcda nişanlar bir müddət gecikir; tətbiq 15-120 san sonra özü təkrar edir, telefondakı köhnə nişanlar qalır');
  await step(STEPS[0], tags, 'isinmə ');
  for (const rps of STEPS) {
    if (!(await step(rps, tags))) break;
    best = rps;
    await sleep(3000);
  }
  console.log(`NƏTİCƏ: məlumat ${okData ? 'DÜZGÜN' : 'SƏHV'}, problemsiz ən yüksək pillə (yaddaş dolu) ${best} sorğu/san, soyuq başlanğıc ${STEPS[0]}/san: ${cold ? 'keçdi' : 'KEÇMƏDİ'}`);
  process.exit(0);
})().catch((e) => { console.error(`XƏTA: ${e && e.message}`); process.exit(1); });
