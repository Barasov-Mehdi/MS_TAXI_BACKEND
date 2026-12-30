/**
 * Serverdə marşrut: (1) qiymət hesabı üçün məsafə/vaxt (routeMetrics), (2) tətbiqlər üçün tam marşrut (directions).
 *
 * Mənbə sırası:
 *   1) OSRM_URL (öz OSRM serveriniz) — pulsuz, limitsiz. Əsas mənbə.
 *   2) MAPBOX_TOKEN (Mapbox Directions) — yalnız OSRM cavab vermədikdə. GÜNLÜK LİMİTLƏ
 *      (MAPBOX_FALLBACK_DAILY_MAX, default 3000 ≈ ayda 90k — Mapbox-un pulsuz 100k həddinin altında):
 *      OSRM uzun müddət dayansa belə Mapbox hesabı gözlənilmədən böyüməsin.
 *   3) Heç biri yoxdursa null → pricing.resolveTripMetrics (köhnə yoxlama) / tətbiq öz ehtiyat yoluna keçir.
 *
 * Tıxac: OSRM yol şəbəkəsinin sürət həddi ilə hesablayır, tıxacı bilmir (Bakıda vaxt real olduğundan az çıxır).
 * OSRM_DURATION_FACTOR (default 1.0) bütün OSRM vaxtlarına vurulur — məs. 1.4 → vaxt 40% artıq.
 * Tarifdə dəqiqə haqqı (perMinuteMinor) varsa, bu əmsalı Mapbox ilə müqayisə edib tənzimləyin.
 *
 * SERVER_ROUTING=false → server marşrutu tamamilə söndürülür.
 */
const { haversineMeters } = require('../utils/geo');
const MAPBOX_URL = 'https://api.mapbox.com/directions/v5/mapbox';
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 2000;
const DIR_CACHE_TTL_MS = () => Number(process.env.ROUTE_CACHE_MS || 5 * 60 * 1000);
const { ByteCache, mb } = require('../utils/byteCache');
const cache = new Map();
// Tam marşrut cavabı ~10–60 KB: say ilə yox, yaddaşla məhduddur
const dirCache = new ByteCache({ maxBytes: mb('ROUTE_CACHE_MB', 24) });

const mapboxToken = () => process.env.MAPBOX_TOKEN || process.env.MAPBOX_SERVER_TOKEN || '';
const osrmUrl = () => String(process.env.OSRM_URL || '').replace(/\/+$/, '');
const mapboxFallback = () => process.env.ROUTE_MAPBOX_FALLBACK !== 'false';
const enabled = () => process.env.SERVER_ROUTING !== 'false' && (!!osrmUrl() || (!!mapboxToken() && mapboxFallback()));
const timeoutMs = () => Number(process.env.ROUTE_TIMEOUT_MS || 4000);
const durationFactor = () => {
  const f = Number(process.env.OSRM_DURATION_FACTOR || 1);
  return Number.isFinite(f) && f >= 0.5 && f <= 3 ? f : 1;
};
const fallbackDailyMax = () => Math.max(0, Number(process.env.MAPBOX_FALLBACK_DAILY_MAX ?? 3000));

const stats = { osrm: 0, mapbox: 0, cacheHits: 0, failures: 0, budgetBlocked: 0 };

const r5 = (n) => Math.round(Number(n) * 1e5) / 1e5;
const keyOf = (points) => points.map((p) => `${r5(p.lat)},${r5(p.lng)}`).join('|');
const coordsOf = (points) => points.map((p) => `${r5(p.lng)},${r5(p.lat)}`).join(';');

/* ------------------------------------------------ Mapbox ehtiyat büdcəsi (gün üzrə, bütün instansiyalar) */
let memDay = '';
let memCount = 0;
const dayKey = () => new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(0, 10);
async function takeMapboxBudget() {
  const max = fallbackDailyMax();
  if (max <= 0) return false;
  const day = dayKey();
  try {
    const c = require('../utils/redis').getClient();
    if (c && c.isReady) {
      const k = `mbx:dir:${day}`;
      const n = await c.incr(k);
      if (n === 1) await c.expire(k, 2 * 86400);
      return n <= max;
    }
  } catch (_) { /* Redis yoxdur → instansiya üzrə sayğac */ }
  if (memDay !== day) {
    memDay = day;
    memCount = 0;
  }
  memCount += 1;
  return memCount <= max;
}

/**
 * OSRM serveri nginx arxasındadırsa (osrm/ qovluğu, Heroku) gizli açar başlıqda göndərilir: OSRM-in öz girişi
 * yoxdur, açıq URL-i başqaları pulsuz istifadə etməsin. Yalnız OSRM ünvanına gedən sorğulara əlavə olunur.
 */
const osrmHeaders = (url) => (process.env.OSRM_KEY && osrmUrl() && url.startsWith(osrmUrl()) ? { 'x-osrm-key': process.env.OSRM_KEY } : undefined);

/**
 * OSRM dövrə açarı (circuit breaker): server düşəndə hər marşrut sorğusu ROUTE_TIMEOUT_MS (4 san) gözləyib sonra
 * Mapbox-a keçirdi — tətbiqdə xətt 4+ san gec çəkilirdi və Node-da yüzlərlə asılı sorğu yığılırdı. İndi ardıcıl
 * OSRM_BREAKER_FAILS şəbəkə / 5xx xətasından sonra OSRM_BREAKER_OPEN_MS ərzində OSRM soruşulmur (birbaşa ehtiyat
 * yol); müddət bitəndə bir sorğu ilə yenidən yoxlanılır. "NoRoute" kimi cavablar xəta sayılmır (server sağlamdır).
 */
const BREAKER_FAILS = () => Math.max(1, Number(process.env.OSRM_BREAKER_FAILS || 3));
// Testlərdə və yerli inkişafda söndürmək üçün: OSRM_BREAKER_OPEN_MS=0
const BREAKER_OPEN_MS = () => Number(process.env.OSRM_BREAKER_OPEN_MS || 20_000);
const breaker = { fails: 0, openUntil: 0 };
const isOsrm = (url) => !!osrmUrl() && url.startsWith(osrmUrl());
const osrmAvailable = () => !(BREAKER_OPEN_MS() > 0) || Date.now() >= breaker.openUntil;
function noteOsrm(ok) {
  if (ok) {
    breaker.fails = 0;
    breaker.openUntil = 0;
    return;
  }
  breaker.fails += 1;
  if (breaker.fails >= BREAKER_FAILS()) {
    if (!breaker.openUntil || Date.now() >= breaker.openUntil) {
      console.warn(`[route] OSRM ardıcıl ${breaker.fails} dəfə cavab vermədi: ${Math.round(BREAKER_OPEN_MS() / 1000)} san ehtiyat yol`);
    }
    breaker.openUntil = Date.now() + BREAKER_OPEN_MS();
  }
}

const transient = (status) => status === 0 || status === 429 || status >= 500;

async function fetchOnce(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs()), headers: osrmHeaders(url) });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch (_) {
    return { status: 0, json: null };
  }
}

/**
 * Bir dəfə qısa təkrar: Heroku router / nginx-in təsadüfi 502-503-ü və ya qopan bağlantı marşrutu itirməsin.
 * Təkrar yalnız ümumi vaxt büdcəsinin yarısından tez bitən xətada edilir (timeout-dan sonra təkrar yoxdur —
 * tətbiq 8 san gözləyir, ikinci 4 san onu keçərdi).
 */
async function getJson(url) {
  const t0 = Date.now();
  let r = await fetchOnce(url);
  // Şəbəkə xətası (status 0) təkrar edilmir: server düşübsə ikinci cəhd yalnız gecikmə əlavə edir
  if ((r.status === 502 || r.status === 503 || r.status === 504) && Date.now() - t0 < timeoutMs() / 2) {
    await new Promise((res) => setTimeout(res, 150));
    r = await fetchOnce(url);
  }
  if (isOsrm(url)) noteOsrm(!transient(r.status));
  return r;
}

/** OSRM vaxtlarına tıxac əmsalı (marşrut, ayaqlar, addımlar, annotasiya). Mapbox cavabına toxunulmur. */
function applyFactor(route, f) {
  if (f === 1 || !route) return route;
  const m = (x) => (Number.isFinite(x) ? x * f : x);
  route.duration = m(route.duration);
  for (const leg of route.legs || []) {
    leg.duration = m(leg.duration);
    for (const st of leg.steps || []) st.duration = m(st.duration);
    if (leg.annotation && Array.isArray(leg.annotation.duration)) leg.annotation.duration = leg.annotation.duration.map(m);
  }
  return route;
}

/* ------------------------------------------------ qiymət üçün məsafə / vaxt */
async function fetchMetrics(url) {
  const { status, json } = await getJson(url);
  if (status !== 200 || !json || (json.code && json.code !== 'Ok')) return null;
  const r = json.routes && json.routes[0];
  if (!r || !Number.isFinite(r.distance)) return null;
  return { distanceMeters: Math.round(r.distance), durationMin: Math.round((r.duration / 60) * 10) / 10 };
}

/**
 * @param {Array<{lat:number,lng:number}>} points ən azı 2, ən çox 25 nöqtə
 * @returns {Promise<{distanceMeters:number,durationMin:number,source?:string}|null>} null - hesablana bilmədi
 */
async function routeMetrics(points) {
  if (!enabled() || !Array.isArray(points) || points.length < 2 || points.length > 25) return null;
  const key = keyOf(points);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const coords = coordsOf(points);
  let value = null;
  if (osrmUrl() && osrmAvailable()) {
    value = await fetchMetrics(`${osrmUrl()}/route/v1/driving/${coords}?overview=false&steps=false`);
    if (value) {
      value.durationMin = Math.round(value.durationMin * durationFactor() * 10) / 10;
      value.source = 'osrm';
    }
  }
  if (!value && mapboxToken() && mapboxFallback() && (await takeMapboxBudget())) {
    value = await fetchMetrics(`${MAPBOX_URL}/driving/${coords}?overview=false&steps=false&access_token=${encodeURIComponent(mapboxToken())}`);
    if (value) value.source = 'mapbox';
  }
  if (!value) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { value, at: Date.now() });
  return value;
}

/* ------------------------------------------------ ünvan axtarışında yol məsafəsi */
/**
 * Bir başlanğıcdan bir neçə ünvana YOL məsafəsi (OSRM /table, bir sorğu). Müştəri tətbiqi ünvan axtarışında
 * nəticələrin yanında real yol km-ni göstərir. Əvvəl bunu birbaşa Mapbox Matrix API ilə (pullu, hər axtarışda
 * 24-ə qədər element) edirdi — istifadəçi artanda pulsuz limit tez bitirdi. Mapbox ehtiyat yolu YOXDUR:
 * OSRM cavab verməsə tətbiq düz xətt məsafəsini "≈" ilə göstərir.
 *
 * @param {{lat:number,lng:number}} origin
 * @param {Array<{lat:number,lng:number}>} points 1–24
 * @returns {Promise<Array<{distanceM:number,durationMin:number}|null>|null>} null — server əlçatan deyil
 */
const DIST_TTL_MS = 10 * 60 * 1000;
const DIST_MAX = 5000;
const distCache = new Map();
const distKey = (o, p) => `${Number(o.lat).toFixed(4)},${Number(o.lng).toFixed(4)}>${r5(p.lat)},${r5(p.lng)}`;

async function roadDistances(origin, points) {
  if (!origin || !Array.isArray(points) || !points.length || points.length > 24) return null;
  const out = points.map((p) => {
    const hit = distCache.get(distKey(origin, p));
    return hit && Date.now() - hit.at < DIST_TTL_MS ? hit.value : undefined;
  });
  const missing = out.map((v, i) => (v === undefined ? i : -1)).filter((i) => i >= 0);
  if (!missing.length) return out;
  if (!osrmUrl() || !osrmAvailable()) return null;
  const coords = [origin, ...missing.map((i) => points[i])].map((p) => `${Number(p.lng).toFixed(6)},${Number(p.lat).toFixed(6)}`).join(';');
  const dest = missing.map((_, k) => k + 1).join(';');
  const { status, json } = await getJson(`${osrmUrl()}/table/v1/driving/${coords}?sources=0&destinations=${dest}&annotations=distance,duration`);
  if (status !== 200 || !json || json.code !== 'Ok') return null;
  const dist = (json.distances && json.distances[0]) || [];
  const dur = (json.durations && json.durations[0]) || [];
  missing.forEach((i, k) => {
    const d = dist[k];
    const value = typeof d === 'number'
      ? { distanceM: Math.round(d), durationMin: typeof dur[k] === 'number' ? Math.round((dur[k] / 60) * durationFactor() * 10) / 10 : null }
      : null;
    out[i] = value;
    if (distCache.size >= DIST_MAX) distCache.delete(distCache.keys().next().value);
    distCache.set(distKey(origin, points[i]), { value, at: Date.now() });
  });
  return out;
}

/* ------------------------------------------------ tətbiqlər üçün tam marşrut */
/**
 * Tətbiqlərin marşrutu (xəttin çəkilməsi, naviqasiya addımları). Cavab Mapbox Directions formatındadır
 * (OSRM eyni formatı verir), ona görə tətbiqlərin mövcud parseri dəyişmir.
 *
 * @param {Array<{lat:number,lng:number}>} points 2–25 nöqtə
 * @param {{steps?:boolean, heading?:number|null, curb?:boolean}} opts
 *   curb: ünvan mütləq yolun SAĞINDA qalsın (approaches=curb). Yalnız açıq istənəndə (true). Əvvəl həmişə işləyirdi:
 *   ünvan solda olanda sürücünü yan küçələrlə dolandırırdı (Zaqatala, Yuxarı Tala: ünvana 100 m qalmış 700 evin
 *   30 %-də 150 m-dən çox, ən pisi 1 km artıq yol). Ayrıcı zolaqlı yolda OSRM onsuz da yaxın zolağı seçir.
 * @returns {Promise<{code:'Ok', routes:Array, source:'osrm'|'mapbox', cached?:boolean}|null>}
 */
/**
 * Eyni marşrut eyni anda bir neçə dəfə soruşulanda (müştəri + sürücü tətbiqi, ekran yenilənməsi, iki instansiya
 * deyil — bir instansiya daxilində) OSRM-ə BİR sorğu gedir, qalanları onun nəticəsini gözləyir.
 */
const inflight = new Map(); // key -> Promise

async function directions(points, opts = {}) {
  if (!Array.isArray(points) || points.length < 2 || points.length > 25) return null;
  if (points.some((p) => !p || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lng))
    || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180)) return null;
  const steps = !!opts.steps;
  const heading = Number.isFinite(opts.heading) && opts.heading >= 0 ? Math.round(opts.heading) % 360 : null;
  const curb = opts.curb === true;
  // Keş açarı ~11 m dəqiqliklə: eyni nöqtədən təkrar sorğular (ekran yenilənməsi, iki tətbiq) bir dəfə hesablanır
  const k4 = points.map((p) => `${Math.round(p.lat * 1e4)},${Math.round(p.lng * 1e4)}`).join('|');
  const key = `${steps ? 's' : 'n'}:${heading == null ? '-' : Math.round(heading / 30)}:${curb ? 'c' : 'u'}:${k4}`;
  const hit = dirCache.get(key);
  if (hit) {
    stats.cacheHits += 1;
    return { ...hit, cached: true };
  }

  const pending = inflight.get(key);
  if (pending) {
    stats.cacheHits += 1;
    return pending;
  }
  const p = computeDirections(points, { steps, heading, curb, key }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

const DETOUR_NEAR_M = 300;
const DETOUR_MIN_SAVE_M = 100;
/** Cari hədəfə qədər (birinci ayaq) yol məsafəsi, m. */
const legDistance = (r) => Number(r && r.legs && r.legs[0] ? r.legs[0].distance : r && r.distance) || 0;
/** Cari hədəf çox yaxındır, yol isə ondan ən azı iki dəfə uzundur. */
function isShortDetour(points, route) {
  const air = haversineMeters(Number(points[0].lat), Number(points[0].lng), Number(points[1].lat), Number(points[1].lng));
  return air <= DETOUR_NEAR_M && legDistance(route) > air * 2 + DETOUR_MIN_SAVE_M;
}

async function computeDirections(points, { steps, heading, curb, key }) {
  const coords = coordsOf(points);
  const q = ['alternatives=false', 'geometries=geojson', 'overview=full', `steps=${steps}`];
  if (steps) q.push('annotations=distance,duration');
  const bearings = heading != null ? `${heading},60${';'.repeat(points.length - 1)}` : null;
  const approaches = curb ? `unrestricted${';curb'.repeat(points.length - 1)}` : null;

  const tryProvider = async (base, extra, withBearings) => {
    const qs = [...q];
    if (withBearings && bearings) qs.push(`bearings=${bearings}`);
    if (approaches) qs.push(`approaches=${approaches}`);
    const { status, json } = await getJson(`${base}/${coords}?${qs.join('&')}${extra}`);
    if (status === 200 && json && json.code === 'Ok' && Array.isArray(json.routes) && json.routes.length) return json;
    // İstiqamət (bearings) ilə yol tapılmadısa (dar küçə, maşın tərs dayanıb) — istiqamətsiz yenidən
    if (withBearings && bearings && json && (json.code === 'NoRoute' || json.code === 'NoSegment')) return tryProvider(base, extra, false);
    return null;
  };

  let value = null;
  if (osrmUrl() && osrmAvailable()) {
    let json = await tryProvider(`${osrmUrl()}/route/v1/driving`, '', true);
    // Ünvanın yanından bir az keçib: istiqamət şərti geri dönmək əvəzinə məhəlləni dolandırır → istiqamətsiz yoxla
    if (json && bearings && isShortDetour(points, json.routes[0])) {
      const direct = await tryProvider(`${osrmUrl()}/route/v1/driving`, '', false);
      if (direct && legDistance(direct.routes[0]) + DETOUR_MIN_SAVE_M < legDistance(json.routes[0])) json = direct;
    }
    if (json) {
      applyFactor(json.routes[0], durationFactor());
      value = { code: 'Ok', routes: [json.routes[0]], source: 'osrm' };
      stats.osrm += 1;
    }
  }
  if (!value && mapboxToken() && mapboxFallback()) {
    if (await takeMapboxBudget()) {
      const extra = `${steps ? '&language=az' : ''}&access_token=${encodeURIComponent(mapboxToken())}`;
      const json = await tryProvider(`${MAPBOX_URL}/driving`, extra, true);
      if (json) {
        value = { code: 'Ok', routes: [json.routes[0]], source: 'mapbox' };
        stats.mapbox += 1;
      }
    } else {
      stats.budgetBlocked += 1;
    }
  }
  if (!value) {
    stats.failures += 1;
    return null;
  }
  if (DIR_CACHE_TTL_MS() > 0) dirCache.set(key, value, { ttlMs: DIR_CACHE_TTL_MS() });
  return value;
}

function clearCache() {
  cache.clear();
  dirCache.clear();
  distCache.clear();
  inflight.clear();
  breaker.fails = 0;
  breaker.openUntil = 0;
}
const getStats = () => ({ ...stats, cacheSize: dirCache.size, osrmBreakerOpen: !osrmAvailable(), provider: osrmUrl() ? 'osrm' : mapboxToken() ? 'mapbox' : null });

function _resetBudget() {
  memDay = '';
  memCount = 0;
}

module.exports = { routeMetrics, roadDistances, directions, enabled, clearCache, getStats, _resetBudget };
