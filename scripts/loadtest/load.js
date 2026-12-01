// Baras taxi backend yük testi: real sürücü/müşteri davranışını təqlid edir.
//
// Sürücü: socket bağlantısı, konum (məşğul ~8 s, boş ~15 s), new_order → qəbul → çatdım → başla → bitir.
// Müştəri (tətbiqi açıq): socket bağlantısı, hər 8 s "subscribe_nearby".
// Sifariş: saniyədə ORDER_RATE sifariş REST ilə yaradılır.
//
// Env: API, ACCESS_SECRET, DRIVERS, OPEN_CUSTOMERS, ORDER_RATE (sifariş/s), DURATION (s), TRIP_S, RAMP_S
const path = require('path');
const fs = require('fs');
const { io } = require('socket.io-client');
const jwt = require('jsonwebtoken');

// Bir neçə server: API=http://host1,http://host2 → sürücülər və müştərilər növbə ilə bölünür (müştəri sürücüdən
// fərqli serverə düşür: serverlər arası soket mesajlaşması da yoxlanılır)
const APIS = (process.env.API || 'http://127.0.0.1:3000').split(',').map((x) => x.trim()).filter(Boolean);
const API = APIS[0];
const SECRET = process.env.ACCESS_SECRET;
const DRIVERS = Number(process.env.DRIVERS || 500);
const OPEN_CUSTOMERS = Number(process.env.OPEN_CUSTOMERS || 2000);
const ORDER_RATE = Number(process.env.ORDER_RATE || 1);
const DURATION = Number(process.env.DURATION || 120);
const TRIP_S = Number(process.env.TRIP_S || 20);
const RAMP_S = Number(process.env.RAMP_S || 20);
const LABEL = process.env.LABEL || 'run';
const SYNC_MODE = process.env.SYNC_MODE || 'new'; // old: köhnə sürücü tətbiqi (hər 5 san REST)

const acc = JSON.parse(fs.readFileSync(path.join(__dirname, 'accounts.json'), 'utf8'));
const CENTER = { lat: 40.4093, lng: 49.8671 };
const rnd = (r) => (Math.random() - 0.5) * 2 * r;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tok = (sub, role, sid) => jwt.sign(sid ? { sub, role, sid } : { sub, role }, SECRET, { expiresIn: '2h' });

// ---------- metrikalar ----------
const lat = {}; // ad -> [ms]
const errs = {}; // ad:kod -> say
const counters = { custSawDriverLocation: 0, custSawStatus: 0, ordersCreated: 0, offers: 0, accepted: 0, completed: 0, orderCreateFail: 0, noCustomer: 0, sockErr: 0, disconnects: 0 };
const rec = (name, ms) => (lat[name] || (lat[name] = [])).push(ms);
const err = (name, code) => { const k = `${name}:${code}`; errs[k] = (errs[k] || 0) + 1; };
const orderCreatedAt = new Map();
const offerSeenAt = new Map(); // təklif POST cavabından əvvəl gələ bilər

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

function connect(token, base = API) {
  return io(base, { auth: { token }, transports: ['websocket'], reconnection: true, reconnectionDelay: 2000, timeout: 20000 });
}

// ---------- sürücülər ----------
class SimDriver {
  constructor(a, i) {
    this.token = tok(a.id, 'DRIVER', a.sid);
    this.lat = CENTER.lat + rnd(0.06);
    this.lng = CENTER.lng + rnd(0.08);
    this.busy = false;
    this.i = i;
    this.base = APIS[i % APIS.length];
  }
  start() {
    this.s = connect(this.token, this.base);
    this.s.on('connect_error', () => counters.sockErr++);
    this.s.on('disconnect', (r) => { if (!stopping) counters.disconnects++; });
    this.s.on('new_order', (p) => this.onOffer(p));
    const loop = async () => {
      while (!stopping) {
        await sleep((this.busy ? 8000 : 15000) * (0.8 + Math.random() * 0.4));
        if (stopping) break;
        this.sendLocation();
      }
    };
    this.s.on('connect', () => this.sendLocation());
    loop();
    this.syncLoop();
  }
  // Tətbiqin REST ehtiyat sinxronizasiyası (DriverContext): SYNC_MODE=old → köhnə versiyalar (hər 5 san /me +
  // /offers/current), standart → yeni versiya (soket bağlıdırsa /offers/current 15 san, /me 60 san).
  async syncLoop() {
    let lastMe = 0;
    let lastOffer = 0;
    await sleep(Math.random() * 5000);
    while (!stopping) {
      const now = Date.now();
      const live = this.s.connected && SYNC_MODE !== 'old';
      if (!live || now - lastMe >= 60000) {
        lastMe = now;
        await api('GET /drivers/me', 'GET', '/drivers/me', this.token, null, this.base);
      }
      if (!live || now - lastOffer >= 15000) {
        lastOffer = now;
        await api('GET /drivers/offers/current', 'GET', '/drivers/offers/current', this.token, null, this.base);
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
    this.busy = true;
    await sleep(1000 + Math.random() * 1500);
    const a = await api('POST /drivers/orders/:id/accept', 'POST', `/drivers/orders/${id}/accept`, this.token, {}, this.base);
    if (!a.ok) { this.busy = false; return; }
    counters.accepted++;
    if (c0) rec('sifariş → qəbul', performance.now() - c0);
    await sleep(3000);
    await api('POST /drivers/orders/:id/arrive', 'POST', `/drivers/orders/${id}/arrive`, this.token, {}, this.base);
    await sleep(2000);
    await api('POST /drivers/orders/:id/start', 'POST', `/drivers/orders/${id}/start`, this.token, {}, this.base);
    await sleep(TRIP_S * 1000);
    const c = await api('POST /drivers/orders/:id/complete', 'POST', `/drivers/orders/${id}/complete`, this.token, {}, this.base);
    if (c.ok) counters.completed++;
    orderCreatedAt.delete(id);
    this.busy = false;
  }
}

// ---------- müştərilər ----------
const freeCustomers = acc.customers.map((c, i) => ({ id: c.id, token: tok(c.id, 'CUSTOMER'), base: APIS[(i + 1) % APIS.length] }));
const openSockets = [];
function openCustomer(c, i) {
  const s = connect(c.token, APIS[(i + 1) % APIS.length]);
  s.on('connect_error', () => counters.sockErr++);
  const center = { latitude: CENTER.lat + rnd(0.05), longitude: CENTER.lng + rnd(0.07) };
  let t0 = 0;
  s.on('nearby_drivers', () => { if (t0) rec('ws nearby_drivers cavabı', performance.now() - t0); t0 = 0; });
  const ask = () => { if (s.connected) { t0 = performance.now(); s.emit('subscribe_nearby', { ...center, radiusM: 3000, includeBusy: true }); } };
  s.on('connect', ask);
  const iv = setInterval(ask, 8000 * (0.9 + Math.random() * 0.2));
  openSockets.push({ s, iv });
}

async function createOrder() {
  const c = freeCustomers.shift();
  if (!c) { counters.noCustomer++; return; }
  const plat = CENTER.lat + rnd(0.05), plng = CENTER.lng + rnd(0.07);
  const body = {
    pickup: { lat: plat, lng: plng },
    dropoff: { lat: plat + rnd(0.02), lng: plng + rnd(0.02) },
    distanceMeters: 4000, durationMin: 10, vehicleType: 'basic', paymentMethod: 'CASH',
  };
  // Sifariş verən müştərinin tətbiqi açıqdır: sürücünün canlı konumu və status hadisələri ona çatmalıdır
  const cs = connect(c.token, c.base);
  let sawLoc = false; let sawStatus = false;
  cs.on('driver_location_updated', () => { if (!sawLoc) { sawLoc = true; counters.custSawDriverLocation++; } });
  cs.on('order_status_changed', () => { if (!sawStatus) { sawStatus = true; counters.custSawStatus++; } });
  setTimeout(() => cs.close(), (TRIP_S + 40) * 1000);
  await new Promise((r) => { if (cs.connected) r(); else { cs.once('connect', r); setTimeout(r, 3000); } });
  const t = performance.now();
  const r = await api('POST /customers/orders', 'POST', '/customers/orders', c.token, body, c.base);
  if (r.ok && r.json.data && r.json.data.order) {
    counters.ordersCreated++;
    const id = String(r.json.data.order.id || r.json.data.order._id);
    orderCreatedAt.set(id, t);
    if (offerSeenAt.has(id)) { rec('sifariş → sürücüyə təklif', offerSeenAt.get(id) - t); offerSeenAt.delete(id); }
    // müştəri sifariş ekranında aktiv sifarişi yoxlayır (tətbiq davranışı)
    api('GET /customers/orders/active', 'GET', '/customers/orders/active', c.token, undefined, c.base);
  } else counters.orderCreateFail++;
  // müştəri sonra yenidən sifariş verə bilsin (sifariş bitəndən / ləğvdən sonra)
  setTimeout(() => freeCustomers.push(c), (TRIP_S + 200) * 1000);
}

// ---------- server tərəfi: /health gecikməsi (event loop lag göstəricisi) ----------
async function healthProbe() {
  while (!stopping) {
    const t = performance.now();
    try { await Promise.all(APIS.map((b) => fetch(b + '/health', { signal: AbortSignal.timeout(10000) }))); rec('GET /health (event loop)', performance.now() - t); }
    catch (_) { err('GET /health', 'TIMEOUT'); }
    await sleep(1000);
  }
}

function pct(a, p) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; }

let stopping = false;
(async () => {
  console.error(`[${LABEL}] sürücü=${DRIVERS} açıq müştəri=${OPEN_CUSTOMERS} sifariş/s=${ORDER_RATE} müddət=${DURATION}s`);
  const drivers = acc.drivers.slice(0, DRIVERS).map((a, i) => new SimDriver(a, i));
  // Bağlantılar RAMP_S ərzində yayılır (real tətbiqlər eyni anda qoşulmur)
  const total = drivers.length + OPEN_CUSTOMERS;
  const gap = (RAMP_S * 1000) / Math.max(total, 1);
  const custForSockets = acc.customers.slice(acc.customers.length - OPEN_CUSTOMERS).map((c) => ({ token: tok(c.id, 'CUSTOMER') }));
  // bu müştərilər sifariş üçün istifadə olunmasın
  freeCustomers.splice(freeCustomers.length - OPEN_CUSTOMERS, OPEN_CUSTOMERS);
  let di = 0, ci = 0;
  for (let k = 0; k < total; k++) {
    if (di < drivers.length && (k % 2 === 0 || ci >= custForSockets.length)) drivers[di++].start();
    else if (ci < custForSockets.length) { openCustomer(custForSockets[ci], ci); ci++; }
    if (gap >= 1) await sleep(gap); else if (k % Math.ceil(1 / gap) === 0) await sleep(1);
  }
  healthProbe();
  // ölçmə yalnız ramp-dan sonra
  for (const k of Object.keys(lat)) lat[k] = [];
  const t0 = Date.now();
  const interval = 1000 / ORDER_RATE;
  let next = Date.now();
  while (Date.now() - t0 < DURATION * 1000) {
    if (ORDER_RATE > 0) createOrder();
    next += interval;
    await sleep(Math.max(0, next - Date.now()));
  }
  // qalan səfərlərin bitməsini gözlə
  await sleep((TRIP_S + 12) * 1000);
  stopping = true;

  const summary = {};
  for (const [k, a] of Object.entries(lat)) {
    summary[k] = { n: a.length, p50: Math.round(pct(a, 50)), p95: Math.round(pct(a, 95)), p99: Math.round(pct(a, 99)), max: Math.round(Math.max(...a)) };
  }
  const result = { label: LABEL, config: { SERVERS: APIS.length, DRIVERS, OPEN_CUSTOMERS, ORDER_RATE, DURATION, TRIP_S }, counters, errors: errs, latencyMs: summary };
  console.log(JSON.stringify(result));
  for (const d of drivers) d.s && d.s.close();
  for (const o of openSockets) { clearInterval(o.iv); o.s.close(); }
  process.exit(0);
})();
