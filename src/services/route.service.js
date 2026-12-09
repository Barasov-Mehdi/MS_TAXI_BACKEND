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
const MAPBOX_URL = 'https://api.mapbox.com/directions/v5/mapbox';
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 2000;
const DIR_CACHE_TTL_MS = () => Number(process.env.ROUTE_CACHE_MS || 5 * 60 * 1000);
const DIR_CACHE_MAX = 1500;
const cache = new Map();
const dirCache = new Map();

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

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs()), headers: osrmHeaders(url) });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch (_) {
    return { status: 0, json: null };
  }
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
  if (osrmUrl()) {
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

/* ------------------------------------------------ tətbiqlər üçün tam marşrut */
/**
 * Tətbiqlərin marşrutu (xəttin çəkilməsi, naviqasiya addımları). Cavab Mapbox Directions formatındadır
 * (OSRM eyni formatı verir), ona görə tətbiqlərin mövcud parseri dəyişmir.
 *
 * @param {Array<{lat:number,lng:number}>} points 2–25 nöqtə
 * @param {{steps?:boolean, heading?:number|null, curb?:boolean}} opts
 * @returns {Promise<{code:'Ok', routes:Array, source:'osrm'|'mapbox', cached?:boolean}|null>}
 */
async function directions(points, opts = {}) {
  if (!Array.isArray(points) || points.length < 2 || points.length > 25) return null;
  const steps = !!opts.steps;
  const heading = Number.isFinite(opts.heading) && opts.heading >= 0 ? Math.round(opts.heading) % 360 : null;
  const curb = opts.curb !== false;
  // Keş açarı ~11 m dəqiqliklə: eyni nöqtədən təkrar sorğular (ekran yenilənməsi, iki tətbiq) bir dəfə hesablanır
  const k4 = points.map((p) => `${Math.round(p.lat * 1e4)},${Math.round(p.lng * 1e4)}`).join('|');
  const key = `${steps ? 's' : 'n'}:${heading == null ? '-' : Math.round(heading / 30)}:${curb ? 'c' : 'u'}:${k4}`;
  const hit = dirCache.get(key);
  if (hit && Date.now() - hit.at < DIR_CACHE_TTL_MS()) {
    stats.cacheHits += 1;
    return { ...hit.value, cached: true };
  }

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
  if (osrmUrl()) {
    const json = await tryProvider(`${osrmUrl()}/route/v1/driving`, '', true);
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
  if (dirCache.size >= DIR_CACHE_MAX) dirCache.delete(dirCache.keys().next().value);
  dirCache.set(key, { value, at: Date.now() });
  return value;
}

function clearCache() {
  cache.clear();
  dirCache.clear();
}
const getStats = () => ({ ...stats, cacheSize: dirCache.size, provider: osrmUrl() ? 'osrm' : mapboxToken() ? 'mapbox' : null });

function _resetBudget() {
  memDay = '';
  memCount = 0;
}

module.exports = { routeMetrics, directions, enabled, clearCache, getStats, _resetBudget };
