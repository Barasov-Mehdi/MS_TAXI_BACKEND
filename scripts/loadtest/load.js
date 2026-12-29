// Baras taxi backend yük testi (v2): real sürücü/müştəri davranışını təqlid edir.
//
// Sürücü: socket, konum (məşğul ~8 s, boş ~15 s), REST ehtiyat sinxronizasiyası, new_order → qəbul / RƏDD / CAVABSIZ,
//         qəbul → yola çıxır (PICKUP_S) → çatdım → başla → səfər (TRIP_S) → bitir.
// Açıq müştəri tətbiqi: socket, hər ~8 s "subscribe_nearby", vaxtaşırı müştəri konumu.
// Sifariş verən müştəri: qiymət sorğusu (quote) → sifariş → aktiv sifariş yoxlaması → canlı izləmə;
//         CANCEL_PCT% hallarda axtarış zamanı ləğv edir.
// Ölçmə: hər hadisə üçün p50/p95/p99, xəta kodları, sifariş tamamlanma faizi, hər TIMELINE_S saniyədə zaman xətti
//         (uzun 30–60 dəq testlərdə sabitliyi / yaddaş sızmasını görmək üçün), istəyə bağlı Redis/Mongo metrikaları.
//
// Env: API, ACCESS_SECRET, DRIVERS, OPEN_CUSTOMERS, ORDER_RATE, DURATION, TRIP_S, PICKUP_S, RAMP_S, LABEL,
//      REJECT_PCT (15), IGNORE_PCT (10), CANCEL_PCT (5), SYNC_MODE (new|old), TIMELINE_S (10),
//      MONITOR_REDIS_URL, MONITOR_MONGODB_URI (staging metrikaları), LOADTEST_TARGET=staging (lokal olmayan ünvan üçün MƏCBURİ)
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const jwt = require('jsonwebtoken');

const APIS = (process.env.API || 'http://127.0.0.1:3000').split(',').map((x) => x.trim()).filter(Boolean);
const API = APIS[0];

// ---------- TƏHLÜKƏSİZLİK: production-a təsadüfən yük göndərilməsin ----------
const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u);
if (!APIS.every(isLocal) && process.env.LOADTEST_TARGET !== 'staging') {
  console.error('[loadtest] Lokal olmayan ünvan. Bu STAGING-dirsə LOADTEST_TARGET=staging təyin edin. Production-a yük göndərməyin!');
  process.exit(1);
}
if (/prod/i.test(APIS.join(',')) && process.env.LOADTEST_I_KNOW_THIS_IS_NOT_PROD !== 'true') {
  console.error('[loadtest] Ünvanda "prod" var. Dayandırıldı.');
  process.exit(1);
}

const SECRET = process.env.ACCESS_SECRET;
if (!SECRET) { console.error('[loadtest] ACCESS_SECRET yoxdur'); process.exit(1); }
const DRIVERS = Number(process.env.DRIVERS || 500);
const OPEN_CUSTOMERS = Number(process.env.OPEN_CUSTOMERS || 2000);
const ORDER_RATE = Number(process.env.ORDER_RATE || 1);
const DURATION = Number(process.env.DURATION || 120);
const TRIP_S = Number(process.env.TRIP_S || 20);
const PICKUP_S = Number(process.env.PICKUP_S || 3);
const RAMP_S = Number(process.env.RAMP_S || 20);
// Pilləli yük: "10:1800,20:1800" = 1800 san 10/s, sonra 1800 san 20/s (bu generatorun payı). Boşdursa sabit ORDER_RATE.
const RATE_PLAN = String(process.env.RATE_PLAN || '').split(',').filter(Boolean).map((x) => { const [r, s] = x.split(':').map(Number); return { rate: r, sec: s }; });
const rateAt = (sec) => { let a = 0; for (const p of RATE_PLAN) { a += p.sec; if (sec < a) return p.rate; } return RATE_PLAN[RATE_PLAN.length - 1].rate; };
const LABEL = process.env.LABEL || 'run';
const SYNC_MODE = process.env.SYNC_MODE || 'new';
// CLIENT=v1: köhnə tətbiq davranışı (sürücü: təklif 15 s, profil 60 s, soket qopanda 5 s-dən bir; müştəri: 8 s-dən bir
// "yaxınlıqdakı sürücülər"). CLIENT=v2: yeni tətbiqlər (sürücü: 60 s / 120 s, qopanda 5→30 s backoff + jitter;
// müştəri: push rejimi, 60 s ehtiyat sorğusu; yenidən qoşulma 15 s-ə qədər jitter ilə).
const CLIENT = process.env.CLIENT || 'v1';
const V2 = CLIENT === 'v2';
const REJECT_PCT = Number(process.env.REJECT_PCT ?? 15);
const IGNORE_PCT = Number(process.env.IGNORE_PCT ?? 10);
const CANCEL_PCT = Number(process.env.CANCEL_PCT ?? 5);
const TIMELINE_S = Number(process.env.TIMELINE_S || 10);
const RESULTS_DIR = path.join(__dirname, 'results');

const accAll = JSON.parse(fs.readFileSync(path.join(__dirname, 'accounts.json'), 'utf8'));
// Paylanmış (distributed) test: GEN_COUNT maşın / proses, hər biri GEN_INDEX (0..GEN_COUNT-1) ilə öz hesab dilimini
// işlədir — eyni hesab iki generatorda istifadə olunmur. DRIVERS / OPEN_CUSTOMERS / ORDER_RATE hər generator üçündür.
const GEN_COUNT = Math.max(1, Number(process.env.GEN_COUNT || 1));
const GEN_INDEX = Math.min(GEN_COUNT - 1, Math.max(0, Number(process.env.GEN_INDEX || 0)));
const slice = (arr) => (GEN_COUNT > 1 ? arr.filter((_, i) => i % GEN_COUNT === GEN_INDEX) : arr);
const acc = { ...accAll, drivers: slice(accAll.drivers), customers: slice(accAll.customers) };
if (acc.drivers.length < DRIVERS) { console.error(`[loadtest] accounts.json-da ${acc.drivers.length} sürücü var, ${DRIVERS} lazımdır (npm run loadtest:seed -- <sürücü> <müştəri>)`); process.exit(1); }
const orderCustomersNeeded = Math.ceil(ORDER_RATE * (TRIP_S + PICKUP_S + 260)) + 50;
if (acc.customers.length < OPEN_CUSTOMERS + orderCustomersNeeded) {
  console.error(`[loadtest] accounts.json-da ${acc.customers.length} müştəri var, ~${OPEN_CUSTOMERS + orderCustomersNeeded} lazımdır`);
  process.exit(1);
}
const CENTER = { lat: 40.4093, lng: 49.8671 };
const rnd = (r) => (Math.random() - 0.5) * 2 * r;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = (sub, role, sid) => jwt.sign(sid ? { sub, role, sid } : { sub, role }, SECRET, { expiresIn: '6h' });

// ---------- metrikalar (yaddaş məhdud: rezervuar seçməsi) ----------
const RESERVOIR = 200_000;
const lat = {}; // ad -> { n, arr }
const errs = {};
const counters = {
  custSawDriverLocation: 0, custSawStatus: 0, quotes: 0, quoteFail: 0, ordersCreated: 0, offers: 0, accepted: 0,
  rejected: 0, ignored: 0, wentOnline: 0, onlineFail: 0, sweptOffline: 0, cancelledByCustomer: 0, completed: 0, orderCreateFail: 0, noCustomer: 0, sockErr: 0, disconnects: 0,
};
let tripsNow = 0; // hazırda davam edən səfər (qəbul → bitir)
let tripsMax = 0;
let window = { reqs: 0, errors: 0, completed: 0, created: 0 };
// Birləşdirilə bilən histoqram (addım 5%): bütün generatorların HƏQİQİ ümumi p95-i hesablana bilsin
const hist = {};
const slowAt = {}; // 5 san-dən uzun sorğular: vaxt (10 san-lik pəncərə) -> say
// 10 san-lik pəncərələr: hər pillə ayrıca qiymətləndirilə bilsin (merge.js)
const BUCKET_S = 10;
let measureT0 = 0;
const buckets = {};
const SHORT = { 'POST /customers/orders': 'order', 'POST /drivers/orders/:id/accept': 'accept', 'GET /health (event loop)': 'health', 'ws location ack': 'loc' };
const bucket = () => { const b = measureT0 ? Math.floor((Date.now() - measureT0) / (BUCKET_S * 1000)) : -1; return buckets[b] || (buckets[b] = { c: 0, f: 0, x: 0, d: 0, e: 0, q: 0, h: {} }); };
const rec = (name, ms) => {
  const bk = bucket(); bk.q += 1;
  if (SHORT[name]) { const g = bk.h[SHORT[name]] || (bk.h[SHORT[name]] = {}); const i = Math.floor(Math.log(Math.max(0, ms) + 1) / Math.log(1.05)); g[i] = (g[i] || 0) + 1; }
  const hb = Math.floor(Math.log(Math.max(0, ms) + 1) / Math.log(1.05));
  const hh = hist[name] || (hist[name] = {});
  hh[hb] = (hh[hb] || 0) + 1;
  if (ms > 5000 && !name.startsWith('sifariş →')) { const w = Math.floor(Date.now() / 10000); slowAt[w] = (slowAt[w] || 0) + 1; }
  const m = lat[name] || (lat[name] = { n: 0, arr: [] });
  m.n += 1;
  if (m.arr.length < RESERVOIR) m.arr.push(ms);
  else { const j = Math.floor(Math.random() * m.n); if (j < RESERVOIR) m.arr[j] = ms; }
  window.reqs += 1;
};
const err = (name, code) => { const k = `${name}:${code}`; errs[k] = (errs[k] || 0) + 1; window.errors += 1; if (/^(5\d\d|TIMEOUT|NETWORK|SERVER_BUSY|Unexpected server response)/.test(String(code))) bucket().e += 1; };
const orderCreatedAt = new Map();
const offerSeenAt = new Map();

async function api(name, method, url, token, body, base = API) {
  const t = performance.now();
  try {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    rec(name, performance.now() - t);
    if (!res.ok) err(name, (json.error && json.error.code) || res.status);
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    rec(name, performance.now() - t);
    err(name, e.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK');
    return { ok: false, status: 0, json: {} };
  }
}

// priority: tətbiqlərdəki kimi — sürücü və aktiv sifarişli müştəri `?p=1` göndərir (server aşırı yük qoruması, utils/overload)
// Generatorun öz CPU-su: 100%-ə yaxındırsa ölçülən gecikmələr generatorun özündəndir (nəticə etibarsız)
let genCpuPrev = process.cpuUsage();
let genCpuAt = Date.now();
function genCpu() {
  const now = Date.now();
  const cur = process.cpuUsage();
  const used = (cur.user - genCpuPrev.user) + (cur.system - genCpuPrev.system);
  const pct = now > genCpuAt ? Math.round((used / ((now - genCpuAt) * 1000)) * 100) : 0;
  genCpuPrev = cur;
  genCpuAt = now;
  return pct;
}

// Generator prosesinin donması (yaddaş dolub swap-a düşəndə): taymer nə qədər gecikdi. Sorğular 15 san-də kəsilir —
// donma varsa ölçülən gecikmə serverin deyil, yük maşınınındır.
let freezeMaxMs = 0;
let freezeTotalMs = 0;
let freezeAt = Date.now();
setInterval(() => {
  const now = Date.now();
  const late = now - freezeAt - 500;
  freezeAt = now;
  if (late > 1000) { freezeMaxMs = Math.max(freezeMaxMs, late); freezeTotalMs += late; }
}, 500).unref();

function connect(token, base = API, priority = false) {
  const query = { p: priority ? '1' : '0' };
  return V2
    ? io(base, { auth: { token }, query, transports: ['websocket'], reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 15000, randomizationFactor: 0.5, timeout: 20000 })
    : io(base, { auth: { token }, transports: ['websocket'], reconnection: true, reconnectionDelay: 2000, reconnectionDelayMax: 10000, timeout: 20000 });
}

let stopping = false;

// ---------- sürücülər ----------
class SimDriver {
  constructor(a, i) {
    this.token = tok(a.id, 'DRIVER', a.sid);
    this.lat = CENTER.lat + rnd(0.06);
    this.lng = CENTER.lng + rnd(0.08);
    this.busy = false;
    this.base = APIS[i % APIS.length];
  }
  start() {
    this.s = connect(this.token, this.base, true);
    this.s.on('connect_error', (e) => { counters.sockErr++; err('ws connect', String((e && (e.description && e.description.message) || e.message) || 'x').slice(0, 60)); });
    this.s.on('disconnect', () => { if (!stopping) counters.disconnects++; });
    this.s.on('new_order', (p) => this.onOffer(p));
    // Real tətbiq kimi: qoşulur → konum göndərir → "Onlayn" olur. Əvvəl sürücülər yalnız prep.js ilə bazada onlayn
    // edilirdi; uzun ramp zamanı hələ qoşulmamış sürücüləri server (konumu köhnəlib) offline edirdi və onlar testin
    // sonuna qədər sifariş almırdı — yük testi əslində ~yüzlərlə sürücü ilə gedirdi.
    this.s.on('connect', () => { this.sendLocation(); this.goOnline(); });
    this.s.on('driver_offline', () => {
      counters.sweptOffline++;
      if (!stopping) setTimeout(() => { this.sendLocation(); this.goOnline(); }, 3000 + Math.random() * 4000);
    });
    (async () => {
      while (!stopping) {
        await sleep((this.busy ? 8000 : 15000) * (0.8 + Math.random() * 0.4));
        if (stopping) break;
        this.sendLocation();
      }
    })();
    this.syncLoop();
  }
  async goOnline() {
    if (this.onlineBusy || stopping) return;
    this.onlineBusy = true;
    try {
      await sleep(500 + Math.random() * 1000); // konum serverə çatsın
      const r = await api('POST /drivers/online', 'POST', '/drivers/online', this.token, {}, this.base);
      if (r.ok) counters.wentOnline++; else counters.onlineFail++;
    } finally { this.onlineBusy = false; }
  }
  async syncLoop() {
    let lastMe = 0;
    let lastOffer = 0;
    const ME_MS = V2 ? 120000 : 60000;
    const OFFER_MS = V2 ? 60000 : 15000;
    let offDelay = 5000;
    let nextOff = 0;
    await sleep(Math.random() * 5000);
    while (!stopping) {
      const now = Date.now();
      const liveSock = this.s.connected && SYNC_MODE !== 'old';
      let skip = false;
      if (V2) {
        if (liveSock) { offDelay = 5000; nextOff = 0; } else if (now < nextOff) skip = true;
        else { nextOff = now + offDelay * (0.75 + Math.random() * 0.5); offDelay = Math.min(30000, offDelay * 2); }
      }
      if (!skip) {
        if (!liveSock || now - lastMe >= ME_MS) { lastMe = now; await api('GET /drivers/me', 'GET', '/drivers/me', this.token, null, this.base); }
        if (!liveSock || now - lastOffer >= OFFER_MS) { lastOffer = now; await api('GET /drivers/offers/current', 'GET', '/drivers/offers/current', this.token, null, this.base); }
      }
      await sleep(5000);
    }
  }
  sendLocation() {
    if (!this.s.connected) return;
    this.lat += rnd(0.0007); this.lng += rnd(0.0007);
    const t = performance.now();
    this.s.timeout(15000).emit('driver_location_update',
      { latitude: this.lat, longitude: this.lng, accuracy: 8, heading: 90, speed: 8, timestamp: new Date().toISOString(), fixAgeMs: 200 },
      (e, r) => { rec('ws location ack', performance.now() - t); if (e) err('ws location', 'TIMEOUT'); else if (r && r.error) err('ws location', r.error); });
  }
  async onOffer(p) {
    counters.offers++;
    const id = String(p.orderId);
    const c0 = orderCreatedAt.get(id);
    if (c0) rec('sifariş → sürücüyə təklif', performance.now() - c0);
    else offerSeenAt.set(id, performance.now());
    if (this.busy) return;
    const roll = Math.random() * 100;
    if (roll < IGNORE_PCT) { counters.ignored++; return; } // təklif vaxtı bitir → dispatch növbəti sürücüyə
    if (roll < IGNORE_PCT + REJECT_PCT) {
      await sleep(1000 + Math.random() * 3000);
      const r = await api('POST /drivers/orders/:id/reject', 'POST', `/drivers/orders/${id}/reject`, this.token, {}, this.base);
      if (r.ok) counters.rejected++;
      return;
    }
    this.busy = true;
    let onTrip = false;
    try {
      await sleep(1000 + Math.random() * 1500);
      const a = await api('POST /drivers/orders/:id/accept', 'POST', `/drivers/orders/${id}/accept`, this.token, {}, this.base);
      if (!a.ok) return;
      counters.accepted++;
      onTrip = true; tripsNow += 1; tripsMax = Math.max(tripsMax, tripsNow);
      if (c0) rec('sifariş → qəbul', performance.now() - c0);
      await sleep(PICKUP_S * 1000);
      const ar = await api('POST /drivers/orders/:id/arrive', 'POST', `/drivers/orders/${id}/arrive`, this.token, {}, this.base);
      if (!ar.ok) return; // müştəri ləğv edib
      await sleep(2000);
      const st = await api('POST /drivers/orders/:id/start', 'POST', `/drivers/orders/${id}/start`, this.token, {}, this.base);
      if (!st.ok) return;
      await sleep(TRIP_S * 1000);
      const c = await api('POST /drivers/orders/:id/complete', 'POST', `/drivers/orders/${id}/complete`, this.token, {}, this.base);
      if (c.ok) { counters.completed++; window.completed++; bucket().d += 1; if (c0) rec('sifariş → tamamlandı (s)', (performance.now() - c0) / 1000); }
    } finally {
      orderCreatedAt.delete(id);
      this.busy = false;
      if (onTrip) tripsNow -= 1;
    }
  }
}

// ---------- müştərilər ----------
const freeCustomers = [];
const openSockets = [];
function openCustomer(c, i) {
  const s = connect(c.token, APIS[(i + 1) % APIS.length]);
  s.on('connect_error', (e) => { counters.sockErr++; err('ws connect', String((e && (e.description && e.description.message) || e.message) || 'x').slice(0, 60)); });
  s.on('disconnect', () => { if (!stopping) counters.disconnects++; });
  const center = { latitude: CENTER.lat + rnd(0.05), longitude: CENTER.lng + rnd(0.07) };
  let t0 = 0;
  s.on('nearby_drivers', () => { if (t0) rec('ws nearby_drivers cavabı', performance.now() - t0); t0 = 0; });
  const ask = () => { if (s.connected) { t0 = performance.now(); s.emit('subscribe_nearby', { ...center, radiusM: 3000, includeBusy: true, ...(V2 ? { push: true } : {}) }); } };
  s.on('connect', ask);
  if (V2) s.on('nearby_drivers', (p) => { if (p && p.push) counters.nearbyPushes = (counters.nearbyPushes || 0) + 1; });
  const iv = setInterval(ask, (V2 ? 60000 : 8000) * (0.9 + Math.random() * 0.2));
  // Açıq tətbiq vaxtaşırı öz konumunu göndərir (~30 s)
  const iv2 = setInterval(() => { if (s.connected) s.emit('customer_location_update', { latitude: center.latitude + rnd(0.0003), longitude: center.longitude + rnd(0.0003) }); }, 30000 * (0.8 + Math.random() * 0.4));
  openSockets.push({ s, iv, iv2 });
}

async function createOrder() {
  const c = freeCustomers.shift();
  if (!c) { counters.noCustomer++; return; }
  const plat = CENTER.lat + rnd(0.05); const plng = CENTER.lng + rnd(0.07);
  const trip = { pickup: { lat: plat, lng: plng }, dropoff: { lat: plat + rnd(0.02), lng: plng + rnd(0.02) }, distanceMeters: 4000, durationMin: 10 };
  const cs = connect(c.token, c.base, true);
  let sawLoc = false; let sawStatus = false;
  cs.on('driver_location_updated', () => { if (!sawLoc) { sawLoc = true; counters.custSawDriverLocation++; } });
  cs.on('order_status_changed', () => { if (!sawStatus) { sawStatus = true; counters.custSawStatus++; } });
  setTimeout(() => cs.close(), (TRIP_S + PICKUP_S + 60) * 1000);
  await new Promise((r) => { if (cs.connected) r(); else { cs.once('connect', r); setTimeout(r, 3000); } });
  // Tətbiq əvvəl qiymət göstərir
  const q = await api('POST /customers/orders/quote', 'POST', '/customers/orders/quote', c.token, trip, c.base);
  if (q.ok) counters.quotes++; else counters.quoteFail++;
  await sleep(1000 + Math.random() * 3000); // istifadəçi qiyməti oxuyur
  const t = performance.now();
  const r = await api('POST /customers/orders', 'POST', '/customers/orders', c.token, { ...trip, vehicleType: 'basic', paymentMethod: 'CASH' }, c.base);
  if (r.ok && r.json.data && r.json.data.order) {
    counters.ordersCreated++; window.created++; bucket().c += 1;
    const id = String(r.json.data.order.id || r.json.data.order._id);
    orderCreatedAt.set(id, t);
    if (offerSeenAt.has(id)) { rec('sifariş → sürücüyə təklif', offerSeenAt.get(id) - t); offerSeenAt.delete(id); }
    api('GET /customers/orders/active', 'GET', '/customers/orders/active', c.token, undefined, c.base);
    if (Math.random() * 100 < CANCEL_PCT) {
      await sleep(5000 + Math.random() * 15000);
      const cx = await api('POST /customers/orders/:id/cancel', 'POST', `/customers/orders/${id}/cancel`, c.token, { reason: 'loadtest' }, c.base);
      if (cx.ok) { counters.cancelledByCustomer++; bucket().x += 1; }
    }
  } else { counters.orderCreateFail++; bucket().f += 1; }
  setTimeout(() => freeCustomers.push(c), (TRIP_S + PICKUP_S + 240) * 1000);
}

// ---------- server tərəfi ----------
async function healthProbe() {
  while (!stopping) {
    const t = performance.now();
    try { await Promise.all(APIS.map((b) => fetch(b + '/health', { signal: AbortSignal.timeout(10000) }))); rec('GET /health (event loop)', performance.now() - t); } catch (_) { rec('GET /health (event loop)', performance.now() - t); err('GET /health', 'TIMEOUT'); }
    await sleep(1000);
  }
}

// İstəyə bağlı: staging Redis / Mongo metrikaları (yalnız oxuma əmrləri: INFO, serverStatus)
async function makeMonitors() {
  const mons = [];
  if (process.env.MONITOR_REDIS_URL) {
    try {
      const { createClient } = require('redis');
      const rc = createClient({ url: process.env.MONITOR_REDIS_URL, socket: { tls: process.env.MONITOR_REDIS_URL.startsWith('rediss://'), rejectUnauthorized: false } });
      rc.on('error', () => {});
      await rc.connect();
      mons.push(async () => {
        const info = String(await rc.sendCommand(['INFO']));
        const g = (k) => { const m = new RegExp(`^${k}:(.*)$`, 'm').exec(info); return m ? m[1].trim() : null; };
        return { redis: { usedMemoryMB: Math.round(Number(g('used_memory')) / 1e6), opsPerSec: Number(g('instantaneous_ops_per_sec')), clients: Number(g('connected_clients')), cpuSys: Number(g('used_cpu_sys')), cpuUser: Number(g('used_cpu_user')), evicted: Number(g('evicted_keys')) } };
      });
      mons.close = () => rc.quit().catch(() => {});
    } catch (e) { console.error('[loadtest] Redis monitor qoşulmadı:', e.message); }
  }
  if (process.env.MONITOR_MONGODB_URI) {
    try {
      const { MongoClient } = require('mongodb');
      const mc = await MongoClient.connect(process.env.MONITOR_MONGODB_URI, { maxPoolSize: 1 });
      mons.push(async () => {
        const s = await mc.db('admin').command({ serverStatus: 1 });
        return { mongo: { connections: s.connections && s.connections.current, opcounters: s.opcounters, residentMB: s.mem && s.mem.resident, queued: s.globalLock && s.globalLock.currentQueue } };
      });
    } catch (e) { console.error('[loadtest] Mongo monitor qoşulmadı:', e.message); }
  }
  return mons;
}

function pct(a, p) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; }

(async () => {
  console.error(`[${LABEL}] sürücü=${DRIVERS} açıq müştəri=${OPEN_CUSTOMERS} sifariş/s=${ORDER_RATE} müddət=${DURATION}s rədd=${REJECT_PCT}% cavabsız=${IGNORE_PCT}% ləğv=${CANCEL_PCT}%`);
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const timelineFile = path.join(RESULTS_DIR, `${LABEL}.timeline.jsonl`);
  fs.writeFileSync(timelineFile, '');
  const drivers = acc.drivers.slice(0, DRIVERS).map((a, i) => new SimDriver(a, i));
  const openCust = acc.customers.slice(acc.customers.length - OPEN_CUSTOMERS).map((c) => ({ token: tok(c.id, 'CUSTOMER') }));
  acc.customers.slice(0, acc.customers.length - OPEN_CUSTOMERS).forEach((c, i) => freeCustomers.push({ id: c.id, token: tok(c.id, 'CUSTOMER'), base: APIS[(i + 1) % APIS.length] }));
  const total = drivers.length + openCust.length;
  const gap = (RAMP_S * 1000) / Math.max(total, 1);
  let di = 0; let ci = 0;
  for (let k = 0; k < total; k++) {
    if (di < drivers.length && (k % 2 === 0 || ci >= openCust.length)) drivers[di++].start();
    else if (ci < openCust.length) { openCustomer(openCust[ci], ci); ci++; }
    if (gap >= 1) await sleep(gap); else if (k % Math.ceil(1 / gap) === 0) await sleep(1);
  }
  healthProbe();
  const monitors = await makeMonitors();
  for (const k of Object.keys(lat)) { delete lat[k]; delete hist[k]; }
  for (const k of Object.keys(slowAt)) delete slowAt[k];
  freezeMaxMs = 0; freezeTotalMs = 0;
  const t0 = Date.now();
  measureT0 = t0;
  // Zaman xətti: uzun testdə sabitlik (gecikmə / xəta / tamamlanma trendləri, yük generatorunun yaddaşı)
  const tl = setInterval(async () => {
    const row = { t: Math.round((Date.now() - t0) / 1000), rps: +(window.reqs / TIMELINE_S).toFixed(1), errPerSec: +(window.errors / TIMELINE_S).toFixed(2), created: window.created, completed: window.completed, connectedDrivers: drivers.filter((d) => d.s && d.s.connected).length, genHeapMB: Math.round(process.memoryUsage().heapUsed / 1e6), genRssMB: Math.round(process.memoryUsage().rss / 1e6), genFreezeMaxMs: freezeMaxMs, genCpuPct: genCpu() };
    const h = lat['GET /health (event loop)'];
    if (h && h.arr.length) row.healthP95 = Math.round(pct(h.arr.slice(-60), 95));
    window = { reqs: 0, errors: 0, completed: 0, created: 0 };
    for (const m of monitors) { try { Object.assign(row, await m()); } catch (_) { /* yox */ } }
    fs.appendFileSync(timelineFile, `${JSON.stringify(row)}\n`);
    console.error(`[${LABEL}] ${JSON.stringify(row)}`);
  }, TIMELINE_S * 1000);
  let next = Date.now();
  while (Date.now() - t0 < DURATION * 1000) {
    if (ORDER_RATE > 0) createOrder();
    const rateNow = RATE_PLAN.length ? rateAt((Date.now() - t0) / 1000) : ORDER_RATE;
    next += rateNow > 0 ? 1000 / rateNow : 1000;
    await sleep(Math.max(0, next - Date.now()));
  }
  await sleep((TRIP_S + PICKUP_S + 15) * 1000);
  stopping = true;
  clearInterval(tl);
  if (monitors.close) monitors.close();

  const summary = {};
  for (const [k, m] of Object.entries(lat)) {
    const a = m.arr;
    summary[k] = { n: m.n, p50: Math.round(pct(a, 50)), p95: Math.round(pct(a, 95)), p99: Math.round(pct(a, 99)), max: Math.round(a.reduce((x, y) => (y > x ? y : x), 0)) };
  }
  const expectedToComplete = counters.ordersCreated - counters.cancelledByCustomer;
  counters.tripsMax = tripsMax;
  const result = {
    label: LABEL,
    config: { CLIENT, SERVERS: APIS.length, DRIVERS, OPEN_CUSTOMERS, ORDER_RATE, DURATION, TRIP_S, PICKUP_S, REJECT_PCT, IGNORE_PCT, CANCEL_PCT, RATE_PLAN },
    t0, bucketS: BUCKET_S, buckets,
    counters,
    completionRatePct: expectedToComplete > 0 ? +((100 * counters.completed) / expectedToComplete).toFixed(1) : null,
    errorRatePct: +((100 * Object.values(errs).reduce((x, y) => x + y, 0)) / Math.max(1, Object.values(lat).reduce((x, m) => x + m.n, 0))).toFixed(2),
    errors: errs,
    latencyMs: summary,
    hist,
    slowAt,
    generator: { freezeMaxMs, freezeTotalMs, rssMb: Math.round(process.memoryUsage().rss / 1e6) },
  };
  console.log(JSON.stringify(result));
  for (const d of drivers) d.s && d.s.close();
  for (const o of openSockets) { clearInterval(o.iv); clearInterval(o.iv2); o.s.close(); }
  process.exit(0);
})();
