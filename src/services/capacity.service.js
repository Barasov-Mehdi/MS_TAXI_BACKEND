/**
 * Kapasite monitorinqi (admin panel → "Kapasite").
 *
 * Hər server prosesi (dyno × cluster prosesi) 5 san-dən bir öz göstəricilərini Redis-ə yazır:
 *   açıq soket sayı (sürücü / sərnişin / admin), CPU %, event loop gecikməsi (p95), yaddaş (RSS).
 * Admin sorğusu bütün canlı proseslərin qeydlərini oxuyur, cəmləyir və "nə vaxt böyütmək lazımdır" tövsiyəsi verir.
 * Redis yoxdursa yalnız bu prosesin göstəriciləri qaytarılır.
 *
 * Tutum hədləri yük testinə əsaslanır (14.12.2026, yeni tətbiq versiyaları):
 *   bir proses 2 000 sürücü + 2 000 sərnişini ~70% CPU ilə daşıdı → temkinli hesab: proses başına 3 000 tətbiq.
 *   CAPACITY_PER_PROCESS ilə dəyişdirilə bilər.
 */
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');
const mongoose = require('mongoose');
const redis = require('../utils/redis');
const instances = require('../utils/instances');

const KEY = `${process.env.LIVE_LOCATION_PREFIX || 'll'}:capacity`;
const SAMPLE_MS = 5000;
const STALE_MS = 20_000;
// Proses başına soket limiti: aşırı yük qoruması ilə eyni rəqəm (utils/overload, yaddaşdan hesablanır)
const PER_PROCESS = Number(process.env.CAPACITY_PER_PROCESS || require('../utils/overload').SOCKET_CAP);
const WARN = 0.6;
const CRITICAL = 0.8;

let ioRef = null;
let timer = null;
let last = null; // bu prosesin son ölçüsü
let prevCpu = null;
let prevAt = 0;
let prevWait = null;
let loop = null;

function redisReady() {
  if (!redis.enabled()) return false;
  const c = redis.getClient();
  return !!(c && c.isReady);
}

function countSockets() {
  const out = { DRIVER: 0, CUSTOMER: 0, ADMIN: 0, total: 0 };
  if (!ioRef) return out;
  for (const s of ioRef.of('/').sockets.values()) {
    const role = s.user && s.user.role;
    if (out[role] !== undefined) out[role] += 1;
    out.total += 1;
  }
  return out;
}

/** Əsas axının CPU növbəsində gözlədiyi vaxt (ns). Paylaşılan dyno-da qonşular CPU-nu tutanda artır; yalnız Linux. */
function cpuWaitNs() {
  try { return Number(require('fs').readFileSync('/proc/self/schedstat', 'utf8').split(' ')[1]); } catch (_) { return null; }
}

// Uzun donmalar (>= 1 san) səbəbi ilə: event loop p95 bir dəfəlik 10 san-lik donmanı göstərmir.
//   cpuMs  ≈ donma müddəti → prosesin öz işi (ağır kod / GC)
//   waitMs ≈ donma müddəti → CPU verilməyib (paylaşılan dyno-da qonşular)
//   ikisi də azdırsa       → proses dayandırılıb və ya disk / swap gözləyib
const FREEZE_MIN_MS = 1000;
const TICK_MS = 500;
const freezes = []; // son 20: { at, ms, cpuMs, waitMs }
let freezeTimer = null;
function watchFreezes() {
  let at = performance.now();
  let cpu = process.cpuUsage();
  let wait = cpuWaitNs();
  freezeTimer = setInterval(() => {
    const now = performance.now();
    const late = now - at - TICK_MS;
    const c = process.cpuUsage();
    const w = cpuWaitNs();
    if (late >= FREEZE_MIN_MS) {
      freezes.push({ at: Date.now(), ms: Math.round(late), cpuMs: Math.round((c.user + c.system - cpu.user - cpu.system) / 1000), waitMs: w != null && wait != null ? Math.round((w - wait) / 1e6) : null });
      if (freezes.length > 20) freezes.shift();
    }
    at = now; cpu = c; wait = w;
  }, TICK_MS);
  if (freezeTimer.unref) freezeTimer.unref();
}

function sample() {
  const now = Date.now();
  const cpu = process.cpuUsage();
  let cpuPct = 0;
  if (prevCpu && now > prevAt) {
    const used = (cpu.user - prevCpu.user) + (cpu.system - prevCpu.system); // mikrosaniyə
    cpuPct = Math.round((used / ((now - prevAt) * 1000)) * 1000) / 10;
  }
  const wait = cpuWaitNs();
  const cpuWaitPct = wait != null && prevWait != null && now > prevAt ? Math.round((wait - prevWait) / ((now - prevAt) * 1e4)) : null;
  prevWait = wait;
  prevCpu = cpu;
  prevAt = now;
  let loopP95 = 0;
  if (loop) {
    loopP95 = Math.round(loop.percentile(95) / 1e5) / 10; // ns → ms (1 onluq)
    loop.reset();
  }
  const sockets = countSockets();
  last = {
    id: instances.ID,
    dyno: process.env.DYNO || os.hostname(),
    pid: process.pid,
    at: now,
    uptimeSec: Math.round(process.uptime()),
    cpuPct,
    cpuWaitPct,
    loopP95Ms: loopP95,
    freezes: freezes.slice(),
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    heapMb: Math.round(process.memoryUsage().heapUsed / 1048576),
    sockets,
    drops: { ...drops },
    overload: require('../utils/overload').stats(),
    dispatch: require('../utils/dispatchStats').take(),
  };
  return last;
}

// Soket qopmalarının səbəbi (proses açılandan bəri). Kütləvi qopma loglanır: "transport close" — şəbəkə / tətbiq,
// "ping timeout" — telefon və ya server cavab vermir. Yük testində 64 000 qopmanın səbəbi bilinmirdi.
const drops = {};
let dropsNow = 0;
function noteDrop(reason) {
  const r = String(reason || '?').slice(0, 40);
  drops[r] = (drops[r] || 0) + 1;
  dropsNow += 1;
}
const MASS_DROP = 200;
let dropLogAt = 0;
function logDrops() {
  if (Date.now() - dropLogAt < 60_000) return;
  if (dropsNow >= MASS_DROP) console.warn(`[ws] son dəqiqədə ${dropsNow} qopma; açılandan bəri: ${JSON.stringify(drops)}`);
  dropsNow = 0;
  dropLogAt = Date.now();
}

async function publish() {
  logDrops();
  const s = sample();
  if (!redisReady()) return;
  try {
    const c = redis.getClient();
    await c.sendCommand(['HSET', KEY, s.id, JSON.stringify(s)]);
    await c.sendCommand(['PEXPIRE', KEY, String(STALE_MS * 6)]);
  } catch (_) { /* Redis müvəqqəti əlçatmaz: növbəti ölçüdə */ }
}

function start(io) {
  ioRef = io;
  if (timer) return;
  try {
    loop = monitorEventLoopDelay({ resolution: 20 });
    loop.enable();
  } catch (_) { loop = null; }
  watchFreezes();
  sample();
  // Bütün Redis serverlərinə əmr bağlantısını əvvəlcədən aç (kapasite ekranı hər birini yoxlayır)
  redis.distinctTargets().forEach((t) => redis.getClient(t.purposes[0]));
  timer = setInterval(() => { publish().catch(() => {}); }, SAMPLE_MS);
  if (timer.unref) timer.unref();
}

async function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  if (freezeTimer) clearInterval(freezeTimer);
  freezeTimer = null;
  if (loop) loop.disable();
  if (redisReady() && last) {
    try { await redis.getClient().sendCommand(['HDEL', KEY, last.id]); } catch (_) { /* */ }
  }
}

async function readProcesses() {
  const now = Date.now();
  if (!redisReady()) return last ? [last] : [sample()];
  try {
    const raw = await redis.getClient().sendCommand(['HGETALL', KEY]);
    const list = [];
    const dead = [];
    for (let i = 0; i < raw.length; i += 2) {
      try {
        const p = JSON.parse(String(raw[i + 1]));
        if (now - p.at <= STALE_MS) list.push(p);
        else dead.push(String(raw[i]));
      } catch (_) { dead.push(String(raw[i])); }
    }
    if (dead.length) redis.getClient().sendCommand(['HDEL', KEY, ...dead]).catch(() => {});
    if (!list.length && last) list.push(last);
    return list.sort((a, b) => String(a.dyno).localeCompare(String(b.dyno)) || a.pid - b.pid);
  } catch (_) {
    return last ? [last] : [];
  }
}

async function mongoStats() {
  try {
    const st = await mongoose.connection.db.admin().command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0 });
    return { connections: st.connections ? { current: st.connections.current, available: st.connections.available } : null };
  } catch (e) {
    // Atlas istifadəçisinin serverStatus icazəsi olmaya bilər: göstərilmir (Atlas Metrics-ə baxın)
    return { connections: null, note: 'Atlas → Metrics bölməsinə baxın (serverStatus icazəsi yoxdur)' };
  }
}

/** Hər fərqli Redis serveri üçün yaddaş və bağlantılar (Redis bölünübsə bir neçə qeyd). */
async function redisStats() {
  if (!redisReady()) return [];
  const out = [];
  for (const t of redis.distinctTargets()) {
    const c = redis.getClient(t.purposes[0]);
    // Klient yeni açılıbsa (məs. socket Redis-ə əmr bağlantısı ilk dəfə) qısa müddət gözlə: yalançı "cavab vermir" olmasın
    for (let i = 0; c && !c.isReady && i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!c || !c.isReady) {
      out.push({ purposes: t.purposes, down: true });
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const info = String(await c.sendCommand(['INFO']));
      const pick = (k) => { const m = new RegExp(`^${k}:(.*)$`, 'm').exec(info); return m ? m[1].trim() : null; };
      let maxClients = null;
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await c.sendCommand(['CONFIG', 'GET', 'maxclients']);
        maxClients = r && r[1] ? Number(r[1]) : null;
      } catch (_) { /* idarə olunan Redis CONFIG-ə icazə verməyə bilər */ }
      out.push({
        purposes: t.purposes,
        usedMemoryMb: pick('used_memory') ? Math.round(Number(pick('used_memory')) / 1048576 * 10) / 10 : null,
        maxMemoryMb: Number(pick('maxmemory')) ? Math.round(Number(pick('maxmemory')) / 1048576) : null,
        clients: pick('connected_clients') ? Number(pick('connected_clients')) : null,
        maxClients,
        opsPerSec: pick('instantaneous_ops_per_sec') ? Number(pick('instantaneous_ops_per_sec')) : null,
      });
    } catch (_) {
      out.push({ purposes: t.purposes, down: true });
    }
  }
  return out;
}

function levelOf(ratio) {
  if (ratio >= CRITICAL) return 'critical';
  if (ratio >= WARN) return 'warn';
  return 'ok';
}

/** Admin üçün xülasə + tövsiyə. */
async function overview() {
  const procs = await readProcesses();
  const totals = procs.reduce((t, p) => ({
    DRIVER: t.DRIVER + (p.sockets.DRIVER || 0),
    CUSTOMER: t.CUSTOMER + (p.sockets.CUSTOMER || 0),
    ADMIN: t.ADMIN + (p.sockets.ADMIN || 0),
    total: t.total + (p.sockets.total || 0),
  }), { DRIVER: 0, CUSTOMER: 0, ADMIN: 0, total: 0 });
  const dynos = new Set(procs.map((p) => p.dyno)).size;
  const capacity = Math.max(1, procs.length) * PER_PROCESS;
  const load = totals.total / capacity;
  const avgCpu = procs.length ? procs.reduce((a, p) => a + (p.cpuPct || 0), 0) / procs.length : 0;
  const maxLoop = procs.reduce((a, p) => Math.max(a, p.loopP95Ms || 0), 0);
  const [mongo, redisInfo] = await Promise.all([mongoStats(), redisStats()]);
  // Aşırı yük qoruması: rədd edilən bağlantılar / ertələnən sorğular (proses başladıqdan bəri, cəm)
  const protection = procs.reduce((t, p) => {
    const o = p.overload || {};
    return {
      active: t.active || Boolean(o.overloaded),
      rejectedSockets: t.rejectedSockets + (o.rejectedSockets || 0),
      evictedSockets: t.evictedSockets + (o.evictedSockets || 0),
      shedHttp: t.shedHttp + (o.shedHttp || 0),
    };
  }, { active: false, rejectedSockets: 0, evictedSockets: 0, shedHttp: 0 });

  // Ən pis göstərici həlledicidir: soket yükü, CPU, event loop gecikməsi
  const ratios = [load, avgCpu / 100, maxLoop / 500];
  redisInfo.forEach((r) => {
    if (r.maxClients) ratios.push(r.clients / r.maxClients);
    if (r.maxMemoryMb) ratios.push(r.usedMemoryMb / r.maxMemoryMb);
    if (r.down) ratios.push(1);
  });
  if (mongo.connections && mongo.connections.available != null) {
    const cur = mongo.connections.current;
    ratios.push(cur / Math.max(1, cur + mongo.connections.available));
  }
  if (protection.active) ratios.push(1);
  const worst = Math.max(...ratios);
  const level = levelOf(worst);

  const advice = [];
  if (load >= WARN || avgCpu >= WARN * 100) {
    const need = Math.ceil(totals.total / (PER_PROCESS * 0.6));
    advice.push(`Server prosesləri ${Math.round(Math.max(load, avgCpu / 100) * 100)}% yüklüdür. Yeni dyno əlavə edin (təxminən ${need} proses lazımdır; Performance-M = 2 proses).`);
  }
  if (maxLoop >= 200) advice.push(`Event loop gecikməsi ${maxLoop} ms-dir: istifadəçilər gecikmə hiss edir. Dyno sayını artırın.`);
  redisInfo.forEach((r) => {
    const name = `Redis (${r.purposes.join(', ')})`;
    if (r.down) advice.push(`${name} cavab vermir.`);
    if (r.maxClients && r.clients / r.maxClients >= WARN) advice.push(`${name} bağlantıları ${r.clients}/${r.maxClients}: planı böyüdün.`);
    if (r.maxMemoryMb && r.usedMemoryMb / r.maxMemoryMb >= WARN) advice.push(`${name} yaddaşı ${r.usedMemoryMb}/${r.maxMemoryMb} MB: planı böyüdün.`);
  });
  // Redis bölünməyibsə və yük böyükdürsə: SCALING.md → addım 2
  if (redisInfo.length === 1 && totals.total >= 15000) {
    advice.push('15 000-dən çox tətbiq: Redis-i bölmək vaxtıdır (REDIS_SOCKET_URL və REDIS_LIVE_URL — bax SCALING.md).');
  }
  if (mongo.connections && mongo.connections.available != null
    && mongo.connections.current / (mongo.connections.current + mongo.connections.available) >= WARN) {
    advice.push('MongoDB bağlantıları limitə yaxındır: Atlas planını böyüdün və ya MONGO_POOL_SIZE-ı azaldın.');
  }
  if (totals.total >= 30000) advice.push('30 000-dən çox eyni vaxtlı tətbiq: SCALING.md-dəki növbəti addımlara keçin (konumların toplu yazılması, Atlas, CDN).');
  if (protection.active) {
    advice.unshift('Aşırı yük qoruması İŞLƏYİR: yeni gələnlərin bir hissəsi gözlədilir. Dərhal dyno əlavə edin.');
  } else if (protection.rejectedSockets || protection.shedHttp) {
    advice.push(`Qoruma bu yaxınlarda işə düşüb (rədd: ${protection.rejectedSockets} bağlantı, ${protection.shedHttp} sorğu). Pik saatlar üçün dyno sayını artırın.`);
  }
  if (!advice.length) advice.push('Hər şey normal həddədir. Böyütməyə ehtiyac yoxdur.');

  // Dispatch: bütün proseslərin son nümunəsi (hər nümunə ~SAMPLE_MS dövrünü əhatə edir)
  const dispatch = procs.reduce((a, p) => {
    const d = p.dispatch;
    if (!d) return a;
    a.advances += d.advances; a.offered += d.offered; a.noDriver += d.noDriver; a.expired += d.expired; a.lostRace += d.lostRace;
    Object.entries(d.ms || {}).forEach(([k, v]) => { a.ms[k] = (a.ms[k] || 0) + v; });
    a.maxMs = Math.max(a.maxMs, d.maxMs || 0);
    a.tickMaxMs = Math.max(a.tickMaxMs, d.tickMaxMs || 0);
    a.dueMax = Math.max(a.dueMax, d.dueMax || 0);
    Object.entries(d.skip || {}).forEach(([k, v]) => { a.skip[k] = (a.skip[k] || 0) + v; });
    return a;
  }, { advances: 0, offered: 0, noDriver: 0, expired: 0, lostRace: 0, ms: {}, maxMs: 0, tickMaxMs: 0, dueMax: 0, skip: {} });
  let searching = null;
  try {
    searching = await mongoose.model('Order').countDocuments({ status: 'SEARCHING_DRIVER' }).maxTimeMS(2000);
  } catch (_) { searching = null; }
  dispatch.searching = searching;

  return {
    at: new Date(),
    level,
    dispatch,
    loadPct: Math.round(load * 100),
    perProcess: PER_PROCESS,
    capacity,
    dynos,
    processes: procs.length,
    totals,
    avgCpuPct: Math.round(avgCpu),
    maxLoopP95Ms: maxLoop,
    protection,
    mongo,
    redis: redisInfo,
    advice,
    list: procs,
  };
}

module.exports = {
  noteDrop, start, stop, overview, sample, levelOf, _setIo: (io) => { ioRef = io; } };
