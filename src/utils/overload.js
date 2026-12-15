/**
 * Aşırı yük qoruması (load shedding).
 *
 * Məqsəd: gözlənilməz pik (kampaniya, bayram gecəsi) zamanı server ÇÖKMƏSİN. Kapasitə dolanda:
 *  1. Yeni soket bağlantıları HTTP upgrade səviyyəsində rədd edilir (allowRequest). socket.io klienti bunu adi
 *     bağlantı xətası kimi görür və öz backoff-u ilə yenidən cəhd edir — köhnə tətbiq versiyaları da daxil.
 *     Prioritet: sürücülər və aktiv sifarişi olan müştərilər (`?p=1`) yumşaq limitdən sonra da qəbul olunur;
 *     sərt limitdə isə sadəcə xəritəyə baxan bir müştəri çıxarılıb yeri onlara verilir (evictOne). Beləliklə içəridəki səfərlər davam edir, yeni gələn "baxan" müştəri gözləyir.
 *  2. Event loop gecikib və ya eyni anda çox sorğu varsa, KRİTİK OLMAYAN GET sorğuları 503 SERVER_BUSY
 *     alır (xəbərlər, tarixçə, qazanc, yaxın sürücülər REST...). Sifariş, qəbul, səfər addımları, aktiv sifariş,
 *     təklif, giriş — həmişə işləyir. Kod SERVER_BUSY (TEMPORARILY_UNAVAILABLE deyil): tətbiqlər sonuncunu dərhal
 *     təkrarlayır, bu isə yükü artırardı; SERVER_BUSY təkrarlanmır, Retry-After-dan sonra növbəti dövrdə soruşulur.
 *
 * Soket limiti yaddaşa görə hesablanır (Heroku MEMORY_AVAILABLE, MB): staging ölçüsü (Dekabr 2026) ~0,14 MB/soket
 * + ~150 MB baza; ehtiyat üçün 0,16 MB və yaddaşın 85%-i götürülür. Standard-2X (1 GB, 1 proses) ≈ 4 300 soket.
 */
const { monitorEventLoopDelay } = require('perf_hooks');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const ENABLED = process.env.OVERLOAD_PROTECTION !== 'false';
const SHED_LAG_MS = num(process.env.SHED_LAG_MS, 300);
const MAX_INFLIGHT = num(process.env.MAX_INFLIGHT, 400);
const SOFT_RATIO = Math.min(1, num(process.env.SOCKET_SOFT_RATIO, 0.9));

function computeSocketCap() {
  if (process.env.SOCKET_MAX_PER_PROCESS) return num(process.env.SOCKET_MAX_PER_PROCESS, 4000);
  const memMb = num(process.env.MEMORY_AVAILABLE, 0);
  if (!memMb) return 4000;
  const workers = num(process.env.BARAS_WORKERS_EFFECTIVE || process.env.BARAS_WORKERS, 1);
  const perProc = memMb / workers;
  return Math.max(500, Math.min(20000, Math.floor((perProc * 0.85 - 150) / 0.16)));
}
const SOCKET_CAP = computeSocketCap();

let hist = null;
let timer = null;
let lagP95 = 0;
let inflight = 0;
const counters = { rejectedSockets: 0, evictedSockets: 0, shedHttp: 0 };

function start() {
  if (timer || !ENABLED) return;
  try {
    hist = monitorEventLoopDelay({ resolution: 20 });
    hist.enable();
  } catch (_) {
    hist = null;
  }
  timer = setInterval(() => {
    if (!hist) return;
    lagP95 = hist.percentile(95) / 1e6;
    hist.reset();
  }, 1000);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  if (hist) hist.disable();
  hist = null;
}

const isOverloaded = () => ENABLED && (lagP95 > SHED_LAG_MS || inflight > MAX_INFLIGHT);

// Yük altında da HƏMİŞƏ işləməli olan GET-lər (qalan bütün POST/PUT/PATCH/DELETE də kritikdir)
const CRITICAL_GET = [
  /^\/health/,
  /^\/customers\/orders\/active/,
  /^\/customers\/orders\/[0-9a-f]{24}(\/|$)/,
  /^\/drivers\/orders\/active/,
  /^\/drivers\/offers\/current/,
  /^\/drivers\/me$/,
  /^\/customers\/me$/,
  /^\/auth\//,
  /^\/app\/config/,
  /^\/admin\/capacity/,
];

function isCritical(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return true;
  const p = req.path || req.url || '';
  return CRITICAL_GET.some((re) => re.test(p));
}

function httpMiddleware(req, res, next) {
  if (isOverloaded() && !isCritical(req)) {
    counters.shedHttp += 1;
    res.set('Retry-After', String(5 + Math.floor(Math.random() * 10)));
    return res.status(503).json({
      success: false,
      data: null,
      error: { code: 'SERVER_BUSY', message: 'Server hazırda çox yüklənib. Bir neçə saniyədən sonra yenidən cəhd edin.' },
      meta: {},
    });
  }
  inflight += 1;
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    inflight -= 1;
  };
  res.on('finish', end);
  res.on('close', end);
  return next();
}

/** engine.io allowRequest: soket bağlantısı qəbul olunsunmu (prosesdə açıq bağlantı sayına görə). */
function allowSocket(req, openCount, evictOne) {
  if (!ENABLED) return true;
  let priority = false;
  try {
    const q = new URL(req.url, 'http://x').searchParams;
    priority = q.get('p') === '1';
  } catch (_) { /* */ }
  const limit = priority ? SOCKET_CAP : Math.floor(SOCKET_CAP * SOFT_RATIO);
  if (openCount < limit) return true;
  // Prioritetli (sürücü / aktiv sifariş) və yer yoxdur: sadəcə baxan bir müştəri çıxarılır, yeri bu bağlantıya verilir
  if (priority && typeof evictOne === 'function' && evictOne()) {
    counters.evictedSockets += 1;
    return true;
  }
  counters.rejectedSockets += 1;
  return false;
}

function stats() {
  return {
    overloaded: isOverloaded(),
    lagP95Ms: Math.round(lagP95 * 10) / 10,
    inflight,
    socketCap: SOCKET_CAP,
    rejectedSockets: counters.rejectedSockets,
    evictedSockets: counters.evictedSockets,
    shedHttp: counters.shedHttp,
  };
}

module.exports = {
  start,
  stop,
  isOverloaded,
  isCritical,
  httpMiddleware,
  allowSocket,
  stats,
  SOCKET_CAP,
  _test: { computeSocketCap, setLag: (ms) => { lagP95 = ms; }, reset: () => { counters.rejectedSockets = 0; counters.evictedSockets = 0; counters.shedHttp = 0; inflight = 0; lagP95 = 0; } },
};
