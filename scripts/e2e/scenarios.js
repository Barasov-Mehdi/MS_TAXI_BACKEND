#!/usr/bin/env node
/**
 * BARAS — tam ssenari testi (E2E), STAGING üzərində. Yük testi deyil: real Mongo + Redis + soketlər + OSRM +
 * öz xəritə serverimiz (MapLibre) ilə bir neçə virtual sürücü və müştəri addım-addım real istifadəni təkrarlayır.
 *
 *   heroku run:detached -s standard-2x -a baras-staging-us -- node scripts/e2e/scenarios.js https://<staging>.herokuapp.com
 *   heroku logs --tail -a baras-staging-us --dyno run.XXXX
 *
 * Yoxlanılanlar:
 *   A. Xəritə: admin MapLibre ↔ Mapbox keçidi, tətbiqlərə soket bildirişi, stil / şrift / sprite / karolar
 *      (Zaqatala + Bakı), OSRM marşrutu (yol üzrə, dönmə addımları), keş. Mapbox-dan heç bir resurs YÜKLƏNMİR
 *      (pulsuz limit xərclənməsin) — Mapbox yalnız konfiqurasiya səviyyəsində yoxlanılır.
 *   B. Canlı izləmə: sifariş → təklif → qəbul → müştəriyə konum (heading / speed / accuracy / status / timestamp),
 *      köhnə ölçmə və GPS sıçrayışı müştəriyə getmir, yenidən qoşulanda son konum dərhal gəlir.
 *   C. Növbəli sifariş (500 m): təyinata 1.2 km qalanda təklif yoxdur, 500 m-dən yaxında var → QUEUED →
 *      cari səfər bitəndə avtomatik başlayır; boş sürücü məşğuldan əvvəl seçilir.
 *   D. "Evə gedirəm": evdən uzaqlaşdıran sifariş gəlmir, yaxınlaşdıran gəlir; GPS ilə evə çatanda (ARRIVED) və
 *      vaxt limiti bitəndə (EXPIRED) avtomatik sönür.
 *
 * Təhlükəsizlik: yalnız ünvanında staging/stg/loadtest olan bazada işləyir (production-a toxunmur). Yalnız öz
 * test hesablarını (+99491555...) yaradır və sonda silir. Dəyişdirdiyi ayarları (xəritə mənbəyi, vaxt limiti)
 * sonda əvvəlki dəyərə qaytarır.
 */
const path = require('path');
const { execSync } = require('child_process');

const APP = path.join(__dirname, '..', '..');
const API = String(process.argv[2] || process.env.API || '').replace(/\/+$/, '');
const die = (m) => { console.error(`XƏTA: ${m}`); process.exit(1); };
if (!/^https?:\/\//.test(API)) die('API ünvanı verilməyib (1-ci arqument)');
if (/prod/i.test(API)) die('API ünvanında "prod" var — dayandırıldı');
const URI = process.env.MONGODB_URI || '';
if (!/(staging|stg|loadtest)/i.test(URI)) die('MONGODB_URI staging kimi tanınmadı (ünvanda staging/stg/loadtest yoxdur). Production-da işlətməyin!');
if (!process.env.JWT_ACCESS_SECRET) die('JWT_ACCESS_SECRET yoxdur');

// socket.io-client production slug-da yoxdur (devDependency)
let io;
try { io = require('socket.io-client').io; } catch (_) {
  console.log('== socket.io-client qurulur...');
  execSync('npm install --prefix /tmp/sio --no-audit --no-fund --loglevel=error socket.io-client@^4.8.4', { stdio: 'inherit' });
  io = require('/tmp/sio/node_modules/socket.io-client').io;
}
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { User, Driver, Customer, Order } = require(path.join(APP, 'src/models'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

// ---------------------------------------------------------------- Redis: yükü gözləmə + nəticəni saxlama
let rcli = null;
async function redis() {
  if (rcli || !process.env.REDIS_URL) return rcli;
  const { createClient } = require('redis');
  const url = process.env.REDIS_URL;
  rcli = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
  rcli.on('error', () => {});
  await rcli.connect();
  return rcli;
}
/**
 * Yük testi ilə birgə: WAIT_LOAD_RUN_ID verilibsə, yük testinin kademəsi başlayana qədər gözlənilir
 * (yük testi başlanğıcda BÜTÜN sürücü hesablarını silir — E2E hesabları ondan sonra yaradılmalıdır).
 */
async function waitForLoad() {
  const id = process.env.WAIT_LOAD_RUN_ID;
  if (!id) return;
  const c = await redis();
  if (!c) { console.log('!! REDIS_URL yoxdur — yük gözlənilmədən başlanır'); return; }
  console.log(`== Yük testinin başlaması gözlənilir (RUN_ID=${id})...`);
  const until = now() + 30 * 60 * 1000;
  while (now() < until) {
    const keys = await c.keys(`lt:${id}:go:*`);
    if (keys.length) {
      const startAt = Number(await c.get(keys[0])) || now();
      const wait = Math.max(0, startAt - now()) + Number(process.env.WAIT_AFTER_LOAD_MS || 90000);
      console.log(`== Yük başladı. ${Math.round(wait / 1000)} san sonra (bütün telefonlar qoşulsun) ssenarilər başlayır`);
      await sleep(wait);
      return;
    }
    await sleep(5000);
  }
  console.log('!! Yük testi 30 dəqiqədə başlamadı — ssenarilər yüksüz işləyir');
}
async function saveResults(summary) {
  try {
    const c = await redis();
    if (!c) return;
    const doc = JSON.stringify({ kind: 'e2e', api: API, underLoad: process.env.WAIT_LOAD_RUN_ID || null, finishedAt: new Date().toISOString(), ...summary });
    await c.set('results:e2e:last', doc, { EX: 7 * 24 * 3600 });
    console.log('== Nəticə Redis-ə yazıldı (results:e2e:last)');
  } catch (e) {
    console.log(`!! Nəticə Redis-ə yazılmadı: ${e && e.message}`);
  }
}

// ---------------------------------------------------------------- geo
const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;
function dist(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const offset = (p, north, east = 0) => ({ lat: p.lat + north / 111320, lng: p.lng + east / (111320 * Math.cos(toRad(p.lat))) });
function bearing(a, b) {
  const y = Math.sin(toRad(b.lng - a.lng)) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(toRad(b.lng - a.lng));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function tileOf(p, z) {
  const n = 2 ** z;
  const x = Math.floor(((p.lng + 180) / 360) * n);
  const lr = toRad(p.lat);
  const y = Math.floor(((1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2) * n);
  return { z, x, y };
}

// Zaqatala (OSRM / karolar Azərbaycan üçündür). Real yollar ətrafında nöqtələr.
const ZQ = { lat: 41.6316, lng: 46.6433 };
const BAKU = { lat: 40.4093, lng: 49.8671 };

// ---------------------------------------------------------------- nəticələr
const results = [];
let section = '';
function check(name, okv, detail = '') {
  const r = { section, name, ok: !!okv, detail: String(detail || '') };
  results.push(r);
  console.log(`${r.ok ? '  ✅' : '  ❌'} ${name}${r.detail ? ` — ${r.detail}` : ''}`);
  return r.ok;
}
const info = (m) => console.log(`  · ${m}`);
function begin(s) { section = s; console.log(`\n=== ${s} ===`); }

// ---------------------------------------------------------------- HTTP
async function api(method, url, token, body) {
  const t0 = now();
  try {
    const res = await fetch(API + url, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json, data: json.data || json, ms: now() - t0, code: json.error && json.error.code };
  } catch (e) {
    return { ok: false, status: 0, json: {}, data: {}, ms: now() - t0, code: e.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK' };
  }
}
async function getRaw(url) {
  const t0 = now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: res.ok, status: res.status, size: buf.length, buf, ms: now() - t0, type: res.headers.get('content-type') || '' };
  } catch (e) {
    return { ok: false, status: 0, size: 0, ms: now() - t0, err: e.message };
  }
}

// ---------------------------------------------------------------- soketlər
function sock(token, label) {
  const s = io(API, { auth: { token }, query: { p: '1' }, transports: ['websocket'], reconnection: true, timeout: 20000 });
  s.label = label;
  s.events = [];
  s.onAny((ev, payload) => s.events.push({ ev, payload, at: now() }));
  return s;
}
function connected(s, ms = 15000) {
  return new Promise((res) => {
    if (s.connected) return res(true);
    const t = setTimeout(() => res(false), ms);
    s.once('connect', () => { clearTimeout(t); res(true); });
  });
}
/** Hadisəni gözləyir (since: bu andan sonra gələnlər). Tapmasa null. */
async function waitFor(s, ev, pred = () => true, ms = 15000, since = 0) {
  const until = now() + ms;
  while (now() < until) {
    const hit = s.events.find((e) => e.ev === ev && e.at >= since && pred(e.payload || {}));
    if (hit) return hit;
    await sleep(150);
  }
  return null;
}
const emitAck = (s, ev, payload, ms = 8000) => new Promise((res) => {
  s.timeout(ms).emit(ev, payload, (err, r) => res(err ? { error: 'TIMEOUT' } : r || {}));
});

// ---------------------------------------------------------------- virtual sürücü
class SimDriver {
  constructor(label, user, token, pos) {
    this.label = label;
    this.user = user;
    this.token = token;
    this.pos = pos;
    this.head = 0;
    this.sp = 0;
    this.s = sock(token, label);
    this.timer = null;
  }
  async fix(extra = {}) {
    return emitAck(this.s, 'driver_location_update', {
      latitude: this.pos.lat, longitude: this.pos.lng, accuracy: 6, heading: this.head, speed: this.sp,
      timestamp: new Date().toISOString(), fixAgeMs: 100, ...extra,
    });
  }
  /** Hər 2 san konum (dispatch "təzə konum" tələb edir). */
  startHeartbeat() {
    this.timer = setInterval(() => { if (this.s.connected) this.fix().catch(() => {}); }, 2000);
  }
  /** Real kimi sürmək: ≤ 140 m addımlarla (server sıçrayış süzgəcinə düşməsin), hər ~1 san. */
  async driveTo(target, stepM = 140) {
    for (let guard = 0; guard < 400; guard++) {
      const d = dist(this.pos, target);
      if (d < 5) break;
      const k = Math.min(1, stepM / d);
      const next = { lat: this.pos.lat + (target.lat - this.pos.lat) * k, lng: this.pos.lng + (target.lng - this.pos.lng) * k };
      this.head = bearing(this.pos, next);
      this.sp = 12;
      this.pos = next;
      await this.fix();
      await sleep(1000);
    }
    this.sp = 0;
    await this.fix();
  }
  /**
   * Uzaq yerə dərhal keçid (test hazırlığı). Server sıçrayış süzgəci ilk 2 ölçməni rədd edir, 3-cü ardıcıl
   * ölçmədə yeni yeri qəbul edir (GPS bərpası kimi) — buna görə 3 dəfə göndərilir.
   */
  async teleport(target) {
    this.pos = target;
    this.sp = 0;
    for (let i = 0; i < 4; i++) { await this.fix(); await sleep(500); }
  }
  close() { clearInterval(this.timer); this.s.close(); }
}

// ---------------------------------------------------------------- test hesabları
const PHONE = (i) => `+99491555${String(i).padStart(4, '0')}`;
const SECRET = process.env.JWT_ACCESS_SECRET;
const tok = (sub, role, sid) => jwt.sign(sid ? { sub, role, sid } : { sub, role }, SECRET, { expiresIn: '2h' });

async function cleanup() {
  const users = await User.find({ phone: /^\+99491555/ }).select('_id role').lean();
  const uids = users.map((u) => u._id);
  const drivers = await Driver.find({ userId: { $in: uids } }).select('_id').lean();
  const custs = await Customer.find({ userId: { $in: uids } }).select('_id').lean();
  const dIds = drivers.map((d) => d._id);
  const cIds = custs.map((c) => c._id);
  if (dIds.length || cIds.length) await Order.deleteMany({ $or: [{ driverId: { $in: dIds } }, { customerId: { $in: cIds } }] });
  await Driver.deleteMany({ userId: { $in: uids } });
  await Customer.deleteMany({ userId: { $in: uids } });
  await User.deleteMany({ _id: { $in: uids } });
}

async function makeAccounts() {
  const admin = await User.create({ role: 'ADMIN', phone: PHONE(0), phoneVerified: true, firstName: 'E2E', lastName: 'Admin', isActive: true });
  const mk = async (i, role, extra = {}) => User.create({
    role, phone: PHONE(i), phoneVerified: true, firstName: 'E2E', lastName: `${role[0]}${i}`, isActive: true,
    ...(role === 'DRIVER' ? { activeSessionId: `e2e-d-${i}` } : { username: `e2e_c_${i}`, usernameLower: `e2e_c_${i}` }),
    ...extra,
  });
  const nowD = new Date();
  const drivers = [];
  for (let i = 1; i <= 3; i++) {
    const u = await mk(i, 'DRIVER');
    const far = offset(ZQ, 60000 + i * 1000); // əvvəlcə uzaqda; ssenari yerləşdirir
    const d = await Driver.create({
      userId: u._id, isOnline: true, isVerified: true, isActive: true, onlineSince: nowD,
      walletBalanceMinor: 1_000_000, ratingAvg: 4.9, ratingCount: 50, radiusMeters: 3000,
      location: { type: 'Point', coordinates: [far.lng, far.lat] },
      locationMeta: { accuracy: 6, heading: 0, speed: 0, timestamp: nowD }, locationUpdatedAt: nowD, locationFixAt: nowD,
      destinationFilterUses: { day: null, count: 0 },
    });
    drivers.push({ user: u, driver: d, token: tok(String(u._id), 'DRIVER', `e2e-d-${i}`), pos: far });
  }
  const customers = [];
  for (let i = 11; i <= 16; i++) {
    const u = await mk(i, 'CUSTOMER');
    const c = await Customer.create({ userId: u._id });
    customers.push({ user: u, customer: c, token: tok(String(u._id), 'CUSTOMER') });
  }
  return { adminToken: tok(String(admin._id), 'ADMIN'), drivers, customers };
}

// ---------------------------------------------------------------- sifariş köməkçiləri
async function createOrder(c, pickup, dropoff) {
  const trip = { pickup, dropoff, vehicleType: 'basic', paymentMethod: 'CASH' };
  const r = await api('POST', '/customers/orders', c.token, trip);
  const o = r.data && r.data.order;
  return { r, id: o ? String(o.id || o._id) : null };
}
async function startTrip(d, orderId) {
  let r = await api('POST', `/drivers/orders/${orderId}/start`, d.token, {});
  if (!r.ok && /PIN/i.test(String(r.code))) {
    const o = await Order.findById(orderId).select('+startPin').lean();
    r = await api('POST', `/drivers/orders/${orderId}/start`, d.token, { pin: o && o.startPin });
  }
  return r;
}
const orderStatus = async (id) => ((await Order.findById(id).select('status').lean()) || {}).status;

// ================================================================= MAIN
(async () => {
  console.log(`== BARAS E2E ssenari testi: ${API}`);
  console.log(`== Konfiqurasiya: MAP_SERVER_URL=${process.env.MAP_SERVER_URL ? 'var' : 'YOX'}, OSRM_URL=${process.env.OSRM_URL ? 'var' : 'YOX'}, REDIS_URL=${process.env.REDIS_URL ? 'var' : 'YOX'}, ROUTE_MAPBOX_FALLBACK=${process.env.ROUTE_MAPBOX_FALLBACK || '(default: açıq)'}`);
  await waitForLoad();
  await mongoose.connect(URI);
  await cleanup();
  const acc = await makeAccounts();
  const A = acc.adminToken;
  const [D1, D2, D3] = acc.drivers.map((x, i) => new SimDriver(`D${i + 1}`, x.user, x.token, x.pos));
  const [C1, C2, C3, C4, C5, C6] = acc.customers.map((c) => ({ ...c, s: sock(c.token, 'C') }));
  const all = [D1, D2, D3];
  const restore = {};

  try {
    for (const d of all) { await connected(d.s); await d.fix(); d.startHeartbeat(); }
    for (const c of [C1, C2, C3, C4, C5, C6]) await connected(c.s);

    // ============================================================ 0. Sağlamlıq
    begin('0. Sağlamlıq və ayarlar');
    const h = await api('GET', '/health');
    check('Server /health', h.ok, `${h.status}, ${h.ms} ms`);
    check('Bütün test soketləri qoşuldu', all.every((d) => d.s.connected) && [C1, C2, C3, C4, C5, C6].every((c) => c.s.connected));
    const st0 = await api('GET', '/admin/settings', A);
    const settings0 = (st0.data && st0.data.settings) || {};
    restore.maxHours = settings0.destinationFilterMaxHours;
    check('Növbə məsafəsi = 500 m (miqrasiya tətbiq olunub)', Number(settings0.orderQueueActivationDistance) === 500, `indi: ${settings0.orderQueueActivationDistance}`);
    if (Number(settings0.orderQueueActivationDistance) !== 500) {
      restore.queueDist = settings0.orderQueueActivationDistance;
      await api('PATCH', '/admin/settings', A, { orderQueueActivationDistance: 500 });
      info('test üçün müvəqqəti 500 m qoyuldu');
    }
    check('"Evə gedirəm" yeni ayarları mövcuddur', settings0.destinationFilterMaxHours != null && settings0.destinationFilterArriveMeters != null,
      `maxHours=${settings0.destinationFilterMaxHours}, arriveM=${settings0.destinationFilterArriveMeters}`);

    // ============================================================ A. Xəritə
    begin('A. Xəritə (MapLibre / Mapbox / OSRM)');
    const m0 = await api('GET', '/admin/map?check=1', A);
    restore.provider = m0.data && (m0.data.selected || m0.data.provider);
    const chk = m0.data && m0.data.check;
    check('Xəritə serveri yoxlaması (stil + karo)', chk && chk.ok, chk ? (chk.ok ? 'OK' : chk.reason) : `HTTP ${m0.status}`);

    let since = now();
    const toMl = await api('PUT', '/admin/map', A, { provider: 'maplibre' });
    check('Admin: MapLibre seçildi', toMl.ok, toMl.ok ? '' : `${toMl.status} ${toMl.code || ''}`);
    await sleep(1500); // dəyişiklik axını bütün serverlərə çatsın (adətən < 1 san)
    // Bir neçə dəfə soruşulur: çox dynoda hər sorğu başqa serverə düşə bilər — HAMISI yeni dəyəri qaytarmalıdır
    let stMl = null;
    let stale = 0;
    for (let i = 0; i < 8; i++) {
      stMl = await api('GET', '/app/status');
      if (!(stMl.data && stMl.data.map && stMl.data.map.provider === 'maplibre')) stale += 1;
    }
    check('Bütün serverlər yeni mənbəni qaytarır (8 sorğu)', stale === 0, `köhnə cavab: ${stale}/8`);
    const map = stMl.data && stMl.data.map;
    check('Tətbiq konfiqi: provider = maplibre', map && map.provider === 'maplibre', JSON.stringify(map && { provider: map.provider }));
    const evC = await waitFor(C1.s, 'map_provider_changed', (p) => p.provider === 'maplibre', 8000, since);
    const evD = await waitFor(D1.s, 'map_provider_changed', (p) => p.provider === 'maplibre', 8000, since);
    check('Müştəri tətbiqinə soket bildirişi (map_provider_changed)', !!evC, evC ? `${evC.at - since} ms` : 'gəlmədi');
    check('Sürücü tətbiqinə soket bildirişi (map_provider_changed)', !!evD, evD ? `${evD.at - since} ms` : 'gəlmədi');

    if (map && map.styles) {
      for (const [name, url] of Object.entries(map.styles)) {
        const r = await getRaw(url);
        let style = null;
        try { style = JSON.parse(r.buf.toString('utf8')); } catch (_) { /* */ }
        check(`Stil (${name}) açılır`, r.ok && style && style.layers, `${r.status}, ${style ? style.layers.length : 0} qat, ${r.ms} ms`);
        if (!style) continue;
        if (style.glyphs) {
          const g = await getRaw(style.glyphs.replace('{fontstack}', encodeURIComponent((style.layers.find((l) => l.layout && l.layout['text-font']) || { layout: { 'text-font': ['Noto Sans Regular'] } }).layout['text-font'][0])).replace('{range}', '0-255'));
          check(`Şriftlər (${name})`, g.ok && g.size > 0, `${g.status}, ${g.size} bayt`);
        }
        if (style.sprite) {
          const sp = await getRaw(`${typeof style.sprite === 'string' ? style.sprite : style.sprite[0].url}.json`);
          check(`Sprite/ikonlar (${name})`, sp.ok, `${sp.status}`);
        }
        if (name !== 'day') continue;
        // Vektor karolar: Zaqatala (z12, z14, z16) və Bakı (z14)
        const src = Object.values(style.sources || {}).find((s) => s.type === 'vector');
        let tmpl = src && src.tiles && src.tiles[0];
        let maxz = src && src.maxzoom;
        if (!tmpl && src && src.url) {
          const tj = await getRaw(src.url);
          try { const j = JSON.parse(tj.buf.toString('utf8')); tmpl = j.tiles[0]; if (maxz == null) maxz = j.maxzoom; } catch (_) { /* */ }
        }
        check('Vektor karo ünvanı tapıldı', !!tmpl, tmpl ? '' : 'stil-də vektor mənbə yoxdur');
        // Karolar z14-ə qədər hazırlanır; z15+ xəritə z14 karosunu böyüdür (overzoom). Stil maxzoom-u bunu
        // bildirməlidir, yoxsa yaxın zoomda xəritə boş qalar. Serverin z16-ya 204 qaytarması normaldır.
        check('Stil maxzoom bildirir (yaxın zoomda xəritə boş qalmır)', maxz != null && maxz <= 14, `maxzoom=${maxz}`);
        const dataZ = Math.min(16, maxz != null ? maxz : 14);
        if (tmpl) {
          for (const [lbl, p, z] of [['Zaqatala', ZQ, 12], ['Zaqatala', ZQ, 14], ['Zaqatala (yaxın zoom)', ZQ, dataZ], ['Bakı', BAKU, 14]]) {
            const t = tileOf(p, z);
            const r2 = await getRaw(tmpl.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y));
            check(`Karo ${lbl} z${z}`, r2.ok && r2.size > 500, `${r2.status}, ${r2.size} bayt, ${r2.ms} ms`);
          }
        }
      }
    }

    since = now();
    const toMb = await api('PUT', '/admin/map', A, { provider: 'mapbox' });
    const stMb = await api('GET', '/app/status');
    check('Admin: Mapbox seçildi → konfiq provider = mapbox, stil yoxdur', toMb.ok && stMb.data.map && stMb.data.map.provider === 'mapbox' && !stMb.data.map.styles);
    const evMb = await waitFor(C1.s, 'map_provider_changed', (p) => p.provider === 'mapbox', 8000, since);
    check('Mapbox-a keçid bildirişi tətbiqlərə çatdı', !!evMb);
    info('Mapbox karoları/stili bilərəkdən yüklənmir (pulsuz limit)');
    await api('PUT', '/admin/map', A, { provider: 'maplibre' }); // qalan ssenarilər MapLibre ilə

    // OSRM marşrutu
    const ra = ZQ; const rb = offset(ZQ, 1800, 900);
    const r1 = await api('POST', '/geo/route', D1.token, { points: [ra, rb], steps: true });
    const route = r1.data && r1.data.routes && r1.data.routes[0];
    check('Marşrut hesablandı', r1.ok && route, `${r1.status} ${r1.code || ''}, ${r1.ms} ms`);
    if (route) {
      check('Mənbə: öz OSRM serverimiz', r1.data.source === 'osrm', `source=${r1.data.source}`);
      const straight = dist(ra, rb);
      check('Yol üzrə məsafə məntiqlidir (düz xətdən 1.0–3.0 dəfə)', route.distance >= straight * 0.98 && route.distance <= straight * 3, `yol ${Math.round(route.distance)} m / düz ${Math.round(straight)} m`);
      const coords = route.geometry && route.geometry.coordinates;
      check('Marşrut xətti yollarla gedir (çoxlu nöqtə)', Array.isArray(coords) && coords.length > 5, `${coords ? coords.length : 0} nöqtə`);
      check('Koordinat formatı [lng, lat]', coords && Math.abs(coords[0][0] - ra.lng) < 0.02 && Math.abs(coords[0][1] - ra.lat) < 0.02);
      check('ETA (müddət) var', route.duration > 0, `${Math.round(route.duration)} san`);
      const steps = route.legs && route.legs[0] && route.legs[0].steps;
      check('Naviqasiya dönmə addımları', Array.isArray(steps) && steps.length > 1, `${steps ? steps.length : 0} addım`);
    }
    const r2 = await api('POST', '/geo/route', D1.token, { points: [ra, rb], steps: true });
    check('Eyni marşrut təkrar: keşdən (sürətli)', r2.ok && r2.ms <= Math.max(400, r1.ms), `${r2.ms} ms (ilk: ${r1.ms} ms)`);
    const bad = await api('POST', '/geo/route', D1.token, { points: [{ lat: 999, lng: 1 }, rb] });
    check('Səhv koordinat → 400 (server çökmür)', bad.status === 400, `${bad.status}`);

    // ============================================================ B. Canlı izləmə
    begin('B. Sifariş və canlı izləmə');
    const P1 = offset(ZQ, -300, 0);
    const X1 = offset(ZQ, 2200, 300); // təyinat ~2.2 km
    await D1.teleport(offset(P1, -900, 0)); // pickup-dan ~900 m
    await D2.teleport(offset(ZQ, -9000, 0)); // D2 radiusdan kənar
    await D3.teleport(offset(ZQ, 0, 12000)); // D3 hələ uzaqda (D bölməsi üçün)
    since = now();
    const o1 = await createOrder(C1, P1, X1);
    check('Müştəri sifariş yaratdı', !!o1.id, o1.id ? `${o1.r.ms} ms` : `${o1.r.status} ${o1.r.code}`);
    const off1 = o1.id && await waitFor(D1.s, 'new_order', (p) => String(p.orderId) === o1.id, 20000, since);
    check('Ən yaxın sürücüyə (D1) təklif gəldi', !!off1, off1 ? `${off1.at - since} ms` : 'gəlmədi');
    since = now();
    const acc1 = await api('POST', `/drivers/orders/${o1.id}/accept`, D1.token, {});
    check('D1 qəbul etdi', acc1.ok, acc1.ok ? '' : `${acc1.status} ${acc1.code}`);
    const stEv = await waitFor(C1.s, 'order_status_changed', () => true, 8000, since);
    check('Müştəriyə status bildirişi', !!stEv, stEv ? `${stEv.payload.status}, ${stEv.at - since} ms` : 'gəlmədi');
    C1.s.emit('join_order', o1.id, () => {});

    // Hərəkət: müştəri konumları alır
    since = now();
    await D1.driveTo(offset(P1, -300, 0));
    const locs = C1.s.events.filter((e) => e.ev === 'driver_location_updated' && e.at >= since && String(e.payload.orderId) === o1.id);
    check('Müştəri sürücünün hərəkətini real vaxtda alır', locs.length >= 3, `${locs.length} konum`);
    const lp = locs.length ? locs[locs.length - 1].payload : {};
    check('Konumda heading, speed, accuracy, status, timestamp var', lp.heading != null && lp.speed != null && lp.accuracy != null && !!lp.status && !!lp.timestamp,
      JSON.stringify({ heading: lp.heading, speed: lp.speed, accuracy: lp.accuracy, status: lp.status }));
    const lags = locs.map((e) => e.at - new Date(e.payload.timestamp).getTime()).filter((x) => x >= 0);
    if (lags.length) {
      lags.sort((a, b) => a - b);
      check('Sürücü → müştəri gecikməsi p95 < 1500 ms', lags[Math.floor(lags.length * 0.95)] < 1500, `p50 ${lags[Math.floor(lags.length / 2)]} ms, p95 ${lags[Math.floor(lags.length * 0.95)]} ms`);
    }

    // Köhnə ölçmə müştəriyə getməməlidir
    await sleep(500);
    since = now();
    const oldTs = new Date(now() - 60000).toISOString();
    const fakeOld = offset(D1.pos, 80, 0);
    await emitAck(D1.s, 'driver_location_update', { latitude: fakeOld.lat, longitude: fakeOld.lng, accuracy: 6, heading: 0, speed: 5, timestamp: oldTs, fixAgeMs: 100 });
    await sleep(2500);
    const gotOld = C1.s.events.some((e) => e.ev === 'driver_location_updated' && e.at >= since && Math.abs(e.payload.latitude - fakeOld.lat) < 1e-6);
    check('Köhnə (gecikmiş) GPS ölçməsi müştəriyə getmir', !gotOld);

    // GPS sıçrayışı (2 san-də 5 km)
    await sleep(500);
    since = now();
    const jump = offset(D1.pos, 5000, 0);
    await emitAck(D1.s, 'driver_location_update', { latitude: jump.lat, longitude: jump.lng, accuracy: 6, heading: 0, speed: 10, timestamp: new Date().toISOString(), fixAgeMs: 100 });
    await sleep(2500);
    const gotJump = C1.s.events.some((e) => e.ev === 'driver_location_updated' && e.at >= since && Math.abs(e.payload.latitude - jump.lat) < 1e-6);
    check('GPS sıçrayışı (5 km / 2 san) süzülür', !gotJump);
    since = now();
    await D1.fix();
    const afterJump = await waitFor(C1.s, 'driver_location_updated', (p) => Math.abs(p.latitude - D1.pos.lat) < 1e-6, 5000, since);
    check('Sıçrayışdan sonra normal konum yenə gəlir', !!afterJump);

    // Yenidən qoşulma: son konum dərhal
    C1.s.close();
    await sleep(1000);
    C1.s = sock(C1.token, 'C1b');
    await connected(C1.s);
    since = now();
    C1.s.emit('join_order', o1.id, () => {});
    const snap = await waitFor(C1.s, 'driver_location_updated', (p) => String(p.orderId) === o1.id, 4000, since);
    check('Yenidən qoşulanda son konum dərhal gəlir', !!snap, snap ? `${snap.at - since} ms${snap.payload.snapshot ? ' (snapshot)' : ''}` : 'gəlmədi');

    await D1.driveTo(P1);
    const ar = await api('POST', `/drivers/orders/${o1.id}/arrive`, D1.token, {});
    check('Sürücü "Çatdım"', ar.ok, ar.ok ? '' : `${ar.status} ${ar.code}`);
    const s1 = await startTrip(D1, o1.id);
    check('Səfər başladı', s1.ok, s1.ok ? '' : `${s1.status} ${s1.code}`);

    // ============================================================ C. Növbəli sifariş (500 m)
    begin('C. Növbəli sifariş — təyinata 500 m qalanda');
    await D1.driveTo(offset(X1, -1200, 0)); // təyinata ~1.2 km
    const P2 = offset(X1, 150, 0);
    const X2 = offset(X1, 1500, -500);
    since = now();
    const o2 = await createOrder(C2, P2, X2);
    check('Yeni sifariş (təyinatın yanında)', !!o2.id);
    const early = await waitFor(D1.s, 'new_order', (p) => String(p.orderId) === o2.id, 12000, since);
    check('Təyinata 1.2 km qalanda məşğul sürücüyə təklif GƏLMİR', !early);
    since = now();
    await D1.driveTo(offset(X1, -400, 0)); // 400 m qaldı
    const qw = await waitFor(D1.s, 'queue_window_open', () => true, 6000, since);
    check('Sürücüyə "növbə pəncərəsi açıldı" bildirişi', !!qw, qw ? `${Math.round(qw.payload.distanceToDestinationMeters)} m` : 'gəlmədi');
    const off2 = await waitFor(D1.s, 'new_order', (p) => String(p.orderId) === o2.id, 20000, since);
    check('500 m-dən yaxında növbəli təklif GƏLİR', !!off2, off2 ? `${off2.at - since} ms` : 'gəlmədi');
    if (off2) {
      const acc2 = await api('POST', `/drivers/orders/${o2.id}/accept`, D1.token, {});
      check('D1 növbəli sifarişi qəbul etdi', acc2.ok, acc2.ok ? '' : `${acc2.status} ${acc2.code}`);
      check('Sifariş statusu QUEUED', (await orderStatus(o2.id)) === 'QUEUED', await orderStatus(o2.id));
      const dDoc = await Driver.findById(acc.drivers[0].driver._id).select('queuedOrderIds currentOrderId').lean();
      check('Sürücünün növbəsində 1 sifariş', (dDoc.queuedOrderIds || []).length === 1);
    }
    await D1.driveTo(X1);
    since = now();
    const done1 = await api('POST', `/drivers/orders/${o1.id}/complete`, D1.token, {});
    check('Birinci səfər bitdi', done1.ok, done1.ok ? '' : `${done1.status} ${done1.code}`);
    if (off2) {
      const act = await waitFor(C2.s, 'queued_order_activated', () => true, 8000, since)
        || await waitFor(C2.s, 'order_status_changed', (p) => String(p.orderId) === o2.id, 2000, since);
      check('Növbəli sifariş avtomatik başladı → müştəriyə bildiriş', !!act, act ? `${act.at - since} ms` : 'gəlmədi');
      const s2 = await orderStatus(o2.id);
      check('Növbəli sifarişin statusu: sürücü müştəriyə gedir', ['DRIVER_HEADING_TO_CUSTOMER', 'DRIVER_ON_THE_WAY'].includes(s2), s2);
      const dDoc2 = await Driver.findById(acc.drivers[0].driver._id).select('queuedOrderIds currentOrderId').lean();
      check('Sürücünün cari sifarişi = növbəli sifariş', String(dDoc2.currentOrderId) === o2.id);
    }

    // Boş sürücü məşğul sürücüdən əvvəl seçilir
    if (off2) {
      await D1.driveTo(P2);
      await api('POST', `/drivers/orders/${o2.id}/arrive`, D1.token, {});
      await startTrip(D1, o2.id);
      await D1.driveTo(offset(X2, -300, 0)); // D1 məşğul, təyinata 300 m
      await D2.teleport(offset(X2, -1100, 200)); // D2 boş, ~1 km
      const P3 = offset(X2, 100, 0);
      since = now();
      const o3 = await createOrder(C3, P3, offset(P3, 2000, 0));
      const toD2 = await waitFor(D2.s, 'new_order', (p) => String(p.orderId) === o3.id, 15000, since);
      const toD1 = D1.s.events.some((e) => e.ev === 'new_order' && e.at >= since && String(e.payload.orderId) === o3.id);
      check('Boş sürücü (D2) məşğul sürücüdən (D1) əvvəl seçilir', !!toD2 && (!toD1 || (toD2 && D1.s.events.find((e) => e.ev === 'new_order' && String(e.payload.orderId) === o3.id).at > toD2.at)));
      if (o3.id) await api('POST', `/customers/orders/${o3.id}/cancel`, C3.token, { reason: 'e2e' });
      await D1.driveTo(X2);
      await api('POST', `/drivers/orders/${o2.id}/complete`, D1.token, {});
    }

    // ============================================================ D. Evə gedirəm
    begin('D. "Evə gedirəm"');
    // Rəqib sürücülər uzaqlaşdırılır (offline)
    await api('POST', '/drivers/offline', D1.token, {});
    await api('POST', '/drivers/offline', D2.token, {});
    const startD3 = ZQ;
    await D3.teleport(startD3);
    const HOME = offset(ZQ, 3000, 0);
    since = now();
    const set1 = await api('PUT', '/drivers/me/destination', D3.token, { lat: HOME.lat, lng: HOME.lng, address: 'E2E ev' });
    check('Evə gedirəm aktivləşdi', set1.ok, set1.ok ? `qalan: ${set1.data.usesLeft}` : `${set1.status} ${set1.code}`);
    if (set1.ok) {
      const exp = new Date(set1.data.expiresAt).getTime() - now();
      check('Vaxt limiti cavabda (≈ ayar)', exp > 0 && Math.abs(exp - Number(settings0.destinationFilterMaxHours || 3) * 3600000) < 120000, `${Math.round(exp / 60000)} dəq`);
    }
    const me3 = await api('GET', '/drivers/me', D3.token);
    const lim = me3.data && me3.data.limits;
    check('Tətbiq izah üçün ayarları alır (faiz, saat, metr)', lim && lim.destinationFilterMinProgressPct != null && lim.destinationFilterMaxHours != null && lim.destinationFilterArriveMeters != null,
      lim ? `${lim.destinationFilterMinProgressPct}% / ${lim.destinationFilterMaxHours} saat / ${lim.destinationFilterArriveMeters} m` : '');

    const Pd = offset(startD3, 200, 0);
    since = now();
    const oAway = await createOrder(C4, Pd, offset(startD3, -2500, 0)); // evdən uzaqlaşdırır
    const gotAway = await waitFor(D3.s, 'new_order', (p) => String(p.orderId) === oAway.id, 12000, since);
    check('Evdən UZAQLAŞDIRAN sifariş gəlmir', !gotAway);
    if (oAway.id) await api('POST', `/customers/orders/${oAway.id}/cancel`, C4.token, { reason: 'e2e' });
    since = now();
    const oHome = await createOrder(C5, Pd, offset(HOME, -400, 0)); // evə 3 km → 0.4 km
    const gotHome = await waitFor(D3.s, 'new_order', (p) => String(p.orderId) === oHome.id, 15000, since);
    check('Evə YAXINLAŞDIRAN sifariş gəlir', !!gotHome);
    if (gotHome) await api('POST', `/drivers/orders/${oHome.id}/reject`, D3.token, {});
    if (oHome.id) await api('POST', `/customers/orders/${oHome.id}/cancel`, C5.token, { reason: 'e2e' });

    // GPS ilə evə çatma (sifarişsiz)
    await D3.driveTo(offset(HOME, -250, 0));
    since = now();
    const arrived = await waitFor(D3.s, 'destination_filter_changed', (p) => p.reason === 'ARRIVED', 100000, since - 30000);
    check('Sifarişsiz evə çatanda avtomatik söndü (ARRIVED)', !!arrived, arrived ? `${Math.round((arrived.at - since) / 1000)} san` : '100 san-də gəlmədi');

    // Vaxt limiti (test üçün 0.01 saat ≈ 36 san)
    await api('PATCH', '/admin/settings', A, { destinationFilterMaxHours: 0.01 });
    const FAR_HOME = offset(ZQ, -8000, 0);
    const set2 = await api('PUT', '/drivers/me/destination', D3.token, { lat: FAR_HOME.lat, lng: FAR_HOME.lng, address: 'E2E uzaq' });
    check('İkinci dəfə aktivləşdi (gündəlik limit sayır)', set2.ok, set2.ok ? `qalan: ${set2.data.usesLeft}` : `${set2.status} ${set2.code}`);
    since = now();
    const expired = set2.ok && await waitFor(D3.s, 'destination_filter_changed', (p) => p.reason === 'EXPIRED', 130000, since);
    check('Vaxt limiti bitəndə avtomatik söndü (EXPIRED)', !!expired, expired ? `${Math.round((expired.at - since) / 1000)} san` : '130 san-də gəlmədi');
    const set3 = await api('PUT', '/drivers/me/destination', D3.token, { lat: HOME.lat, lng: HOME.lng });
    check('Gündəlik limit (2) dolanda 3-cü dəfə rədd olunur', !set3.ok && set3.code === 'DESTINATION_FILTER_LIMIT', `${set3.status} ${set3.code || ''}`);
  } catch (e) {
    check('Gözlənilməz xəta', false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
  } finally {
    // ---- ayarları qaytar, hesabları sil
    begin('Təmizlik');
    try {
      if (restore.maxHours != null) await api('PATCH', '/admin/settings', A, { destinationFilterMaxHours: restore.maxHours });
      else await api('PATCH', '/admin/settings', A, { destinationFilterMaxHours: 3 });
      if (restore.queueDist != null) await api('PATCH', '/admin/settings', A, { orderQueueActivationDistance: restore.queueDist });
      if (restore.provider) await api('PUT', '/admin/map', A, { provider: restore.provider });
      info(`ayarlar qaytarıldı (xəritə: ${restore.provider || '-'}, vaxt limiti: ${restore.maxHours ?? 3} saat)`);
    } catch (_) { info('ayarları qaytarmaq alınmadı — admin paneldən yoxlayın'); }
    for (const d of all) d.close();
    for (const c of [C1, C2, C3, C4, C5, C6]) c.s.close();
    await cleanup().catch(() => {});
    info('test hesabları silindi');

    const fails = results.filter((r) => !r.ok);
    console.log('\n==== ÜMUMİ NƏTİCƏ ====');
    const bySec = {};
    for (const r of results) { bySec[r.section] = bySec[r.section] || { ok: 0, fail: 0 }; bySec[r.section][r.ok ? 'ok' : 'fail'] += 1; }
    console.table(Object.entries(bySec).map(([s, v]) => ({ Bolme: s, Kecdi: v.ok, Kecmedi: v.fail })));
    console.log(`CƏMİ: ${results.length - fails.length}/${results.length} keçdi${fails.length ? ` — KEÇMƏYƏNLƏR: ${fails.map((f) => f.name).join('; ')}` : ''}`);
    console.log(`E2E_JSON ${JSON.stringify({ passed: results.length - fails.length, total: results.length, fails })}`);
    await saveResults({ passed: results.length - fails.length, total: results.length, results });
    if (rcli) await rcli.quit().catch(() => {});
    await mongoose.disconnect().catch(() => {});
    process.exit(fails.length ? 1 : 0);
  }
})();
