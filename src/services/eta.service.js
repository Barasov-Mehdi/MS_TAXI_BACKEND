/**
 * Yol üzrə gəlmə vaxtı (ETA): sürücülərdən götürmə nöqtəsinə.
 *
 * Niyə: əvvəl sifariş kuş uçuşu ən yaxın sürücüyə gedirdi. Dağ / çay / körpü olan bölgələrdə (Zaqatala, Qax, Balakən)
 * kuş uçuşu 800 m olan sürücü yolla 6 km uzaqda ola bilər. İndi ən yaxın N sürücü üçün yol vaxtı bir sorğu ilə
 * (matris: N mənbə → 1 təyinat) hesablanır və təklif ən TEZ çata bilən sürücüyə gedir.
 *
 * Provayder (ETA_PROVIDER):
 *   osrm   — öz OSRM serveriniz (OSRM_URL, məs. http://10.0.0.5:5000). Pulsuz, limitsiz. TÖVSİYƏ OLUNUR.
 *   mapbox — Mapbox Matrix API (MAPBOX_TOKEN). Hər element ödənişlidir: yalnız OSRM yoxdursa istifadə edin.
 *   off    — söndürülüb (kuş uçuşu ilə köhnə davranış).
 *   (boş)  — OSRM_URL varsa osrm, yoxdursa off.
 *
 * Etibarlılıq: provayder cavab vermirsə / gecikirsə (ETA_TIMEOUT_MS, default 1500) dispatch GÖZLƏMİR, köhnə sıralama
 * ilə davam edir. Ardıcıl 3 xətadan sonra 30 san ərzində heç sorğu atılmır (circuit breaker).
 * Keş: (sürücü nöqtəsi ~11 m, götürmə nöqtəsi ~11 m) cütü 30 san yaddaşda saxlanılır.
 */
const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

const osrmUrl = () => String(process.env.OSRM_URL || '').replace(/\/+$/, '');
const mapboxToken = () => process.env.MAPBOX_TOKEN || process.env.MAPBOX_SERVER_TOKEN || '';
const timeoutMs = () => num(process.env.ETA_TIMEOUT_MS, 1500);
const CACHE_TTL_MS = () => num(process.env.ETA_CACHE_MS, 30_000);
const CACHE_MAX = 5000;
const BREAKER_FAILS = 3;
const BREAKER_OPEN_MS = 30_000;

/** @returns {'osrm'|'mapbox'|null} */
function provider() {
  const p = String(process.env.ETA_PROVIDER || '').trim().toLowerCase();
  if (p === 'off' || p === 'none' || p === 'false') return null;
  if (p === 'mapbox') return mapboxToken() ? 'mapbox' : null;
  if (p === 'osrm' || p === '') return osrmUrl() ? 'osrm' : null;
  return null;
}

const enabled = () => provider() !== null;

// ---------------------------------------------------------------- keş və circuit breaker
const cache = new Map(); // key -> { at, value: {durationSec, distanceM} | null }
let fails = 0;
let openUntil = 0;
const stats = { requests: 0, failures: 0, cacheHits: 0, skippedOpen: 0 };

const r4 = (n) => Math.round(Number(n) * 1e4) / 1e4;
const pairKey = (o, p) => `${r4(o.lat)},${r4(o.lng)}>${r4(p.lat)},${r4(p.lng)}`;

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) {
    // Ən köhnə qeydlər (Map daxiletmə sırası) silinir
    let n = Math.ceil(CACHE_MAX / 10);
    for (const k of cache.keys()) {
      cache.delete(k);
      n -= 1;
      if (n <= 0) break;
    }
  }
  cache.set(key, { at: Date.now(), value });
}

function onSuccess() {
  fails = 0;
}

function onFailure(reason) {
  stats.failures += 1;
  fails += 1;
  if (fails >= BREAKER_FAILS) {
    openUntil = Date.now() + BREAKER_OPEN_MS;
    fails = 0;
    console.warn(`[eta] ${provider()} cavab vermir (${reason}): ${BREAKER_OPEN_MS / 1000} san kuş uçuşu ilə davam edilir`);
  }
}

// ---------------------------------------------------------------- provayder sorğusu
function buildUrl(p, coords, sourceCount) {
  const sources = Array.from({ length: sourceCount }, (_, i) => i + 1).join(';');
  const path = coords.map((c) => `${c.lng.toFixed(6)},${c.lat.toFixed(6)}`).join(';');
  const qs = `sources=${sources}&destinations=0&annotations=duration,distance`;
  if (p === 'osrm') return `${osrmUrl()}/table/v1/driving/${path}?${qs}`;
  return `https://api.mapbox.com/directions-matrix/v1/mapbox/driving/${path}?${qs}&access_token=${encodeURIComponent(mapboxToken())}`;
}

/**
 * Bir matris sorğusu: origins[i] → pickup. Uğursuz olarsa null.
 * @returns {Promise<Array<{durationSec:number, distanceM:number}|null>|null>}
 */
async function fetchMatrix(p, origins, pickup) {
  stats.requests += 1;
  const url = buildUrl(p, [pickup, ...origins], origins.length);
  try {
    // OSRM nginx arxasındadırsa gizli açar (route.service ilə eyni qayda)
    const headers = p === 'osrm' && process.env.OSRM_KEY ? { 'x-osrm-key': process.env.OSRM_KEY } : undefined;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs()), headers });
    if (!res.ok) {
      onFailure(`HTTP ${res.status}`);
      return null;
    }
    const json = await res.json();
    if (!json || (json.code && json.code !== 'Ok') || !Array.isArray(json.durations)) {
      onFailure(json && json.code ? json.code : 'bad response');
      return null;
    }
    onSuccess();
    return origins.map((_, i) => {
      const d = json.durations[i] && json.durations[i][0];
      const m = json.distances && json.distances[i] ? json.distances[i][0] : null;
      // null → yol tapılmadı (məs. sürücü yolsuz yerdədir): bu sürücü üçün ETA bilinmir
      if (d == null || !Number.isFinite(d)) return null;
      return { durationSec: Math.round(d), distanceM: m != null && Number.isFinite(m) ? Math.round(m) : null };
    });
  } catch (e) {
    onFailure(e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || 'network');
    return null;
  }
}

/**
 * Hər mənbədən götürmə nöqtəsinə yol vaxtı və məsafəsi.
 * @param {Array<{lat:number,lng:number}>} origins  sürücülərin nöqtələri (ən çox 24)
 * @param {{lat:number,lng:number}} pickup
 * @returns {Promise<Array<{durationSec:number, distanceM:number|null}|null>|null>}
 *   null → ETA ümumiyyətlə hesablanmadı (söndürülüb / provayder əlçatan deyil); massivdə null → həmin sürücü üçün.
 */
async function durationsToPickup(origins, pickup) {
  const p = provider();
  if (!p || !Array.isArray(origins) || !origins.length || !pickup) return null;
  const list = origins.slice(0, 24);
  const out = new Array(list.length).fill(undefined);
  const missing = [];
  list.forEach((o, i) => {
    const v = cacheGet(pairKey(o, pickup));
    if (v !== undefined) {
      stats.cacheHits += 1;
      out[i] = v;
    } else {
      missing.push(i);
    }
  });
  if (missing.length) {
    if (Date.now() < openUntil) {
      stats.skippedOpen += 1;
      return out.some((v) => v !== undefined) ? out.map((v) => (v === undefined ? null : v)) : null;
    }
    const fetched = await fetchMatrix(p, missing.map((i) => list[i]), pickup);
    if (!fetched) {
      return out.some((v) => v !== undefined) ? out.map((v) => (v === undefined ? null : v)) : null;
    }
    missing.forEach((idx, j) => {
      out[idx] = fetched[j];
      cacheSet(pairKey(list[idx], pickup), fetched[j]);
    });
  }
  return out.map((v) => (v === undefined ? null : v));
}

function getStats() {
  return { provider: provider(), cacheSize: cache.size, breakerOpen: Date.now() < openUntil, ...stats };
}

function reset() {
  cache.clear();
  fails = 0;
  openUntil = 0;
  Object.keys(stats).forEach((k) => { stats[k] = 0; });
}

module.exports = { durationsToPickup, enabled, provider, getStats, reset, buildUrl };
