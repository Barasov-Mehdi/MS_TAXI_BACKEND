/**
 * Serverdə marşrut məsafəsi (qiymət hesabı üçün).
 *
 * Problem: əvvəl qiymət yalnız müştəri tətbiqinin göndərdiyi km-ə və ya düz xəttə (× 1.25) görə hesablanırdı.
 * Dağ/çay olan bölgələrdə (Zaqatala, Qax, Balakən) yol düz xəttdən 3 dəfədən çox uzun ola bilir.
 *
 * Mənbə sırası:
 *   1) OSRM_URL (öz OSRM serveriniz) — pulsuz, limitsiz. Tövsiyə olunur.
 *   2) MAPBOX_TOKEN (Mapbox Directions) — OSRM yoxdursa və ya cavab vermirsə. ROUTE_MAPBOX_FALLBACK=false → söndürülür.
 *   3) Heç biri yoxdursa null → pricing.resolveTripMetrics (köhnə yoxlama) işləyir.
 * Tətbiqin göndərdiyi dəyər serverinkinə ±15% yaxındırsa ondan istifadə olunur (ekranda görünən km = qiymətin km-i).
 *
 * SERVER_ROUTING=false → server marşrutu tamamilə söndürülür.
 */
const MAPBOX_URL = 'https://api.mapbox.com/directions/v5/mapbox';
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 2000;
const cache = new Map();

const mapboxToken = () => process.env.MAPBOX_TOKEN || process.env.MAPBOX_SERVER_TOKEN || '';
const osrmUrl = () => String(process.env.OSRM_URL || '').replace(/\/+$/, '');
const mapboxFallback = () => process.env.ROUTE_MAPBOX_FALLBACK !== 'false';
const enabled = () => process.env.SERVER_ROUTING !== 'false' && (!!osrmUrl() || (!!mapboxToken() && mapboxFallback()));
const timeoutMs = () => Number(process.env.ROUTE_TIMEOUT_MS || 4000);

const r5 = (n) => Math.round(Number(n) * 1e5) / 1e5;
const keyOf = (points) => points.map((p) => `${r5(p.lat)},${r5(p.lng)}`).join('|');
const coordsOf = (points) => points.map((p) => `${r5(p.lng)},${r5(p.lat)}`).join(';');

async function fetchRoute(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs()) });
    if (!res.ok) return null;
    const json = await res.json();
    if (json && json.code && json.code !== 'Ok') return null;
    const r = json && json.routes && json.routes[0];
    if (!r || !Number.isFinite(r.distance)) return null;
    return { distanceMeters: Math.round(r.distance), durationMin: Math.round((r.duration / 60) * 10) / 10 };
  } catch (_) {
    return null;
  }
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
    value = await fetchRoute(`${osrmUrl()}/route/v1/driving/${coords}?overview=false&steps=false`);
    if (value) value.source = 'osrm';
  }
  if (!value && mapboxToken() && mapboxFallback()) {
    value = await fetchRoute(`${MAPBOX_URL}/driving/${coords}?overview=false&steps=false&access_token=${encodeURIComponent(mapboxToken())}`);
    if (value) value.source = 'mapbox';
  }
  if (!value) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { value, at: Date.now() });
  return value;
}

function clearCache() {
  cache.clear();
}

module.exports = { routeMetrics, enabled, clearCache };
