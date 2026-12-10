/**
 * Xəritə mənbəyi: Mapbox və ya öz serverimiz (MapLibre + baras-osrm-dəki karolar).
 *
 * Admin (baş admin) seçir:   PUT /admin/map { provider: 'mapbox' | 'maplibre' }
 * Tətbiqlər oxuyur (girişsiz): GET /app/status → { map: { provider, styles: { day, night } | null } }
 * Dəyişəndə socket: `map_provider_changed` — tətbiqlər yeni mənbəni yadda saxlayır və növbəti açılışda keçir
 * (açıq xəritəni səfər ortasında dəyişmirik — sürücü naviqasiyası titrəməsin).
 *
 * Təhlükəsizlik:
 *  - 'maplibre' YALNIZ xəritə serveri cavab verirsə yandırılır (stil + bir karo yoxlanılır), əks halda 409.
 *  - Server ünvanı yoxdursa (MAP_SERVER_URL / https OSRM_URL), tətbiqlərə həmişə 'mapbox' gedir.
 *  - Tətbiq tərəfində də ehtiyat var: MapLibre xəritəsi yüklənməsə həmin açılışda Mapbox-a keçir.
 */
const { getSettings, setSetting } = require('./settings.service');
const { AppError } = require('../utils/errors');

const PROVIDERS = ['mapbox', 'maplibre'];
const CHECK_TIMEOUT_MS = 6000;
// Yoxlama karosu: Bakı mərkəzi, z14 (baras-osrm qurulanda bu karonun varlığı da yoxlanılır)
const CHECK_TILE = { z: 14, x: 10461, y: 6178 };

/** Xəritə serverinin ünvanı (sonda / olmadan) və ya ''. Ayrıca təyin olunmayıbsa https OSRM_URL götürülür. */
function serverUrl() {
  const explicit = String(process.env.MAP_SERVER_URL || '').trim();
  const osrm = String(process.env.OSRM_URL || '').trim();
  const url = explicit || (/^https:\/\//i.test(osrm) ? osrm : '');
  return url.replace(/\/+$/, '');
}

function styleUrls() {
  const base = serverUrl();
  return base ? { day: `${base}/styles/day.json`, night: `${base}/styles/night.json` } : null;
}

function normProvider(v) {
  return PROVIDERS.includes(v) ? v : 'mapbox';
}

/**
 * Avtomatik ehtiyat keçid (failover): admin MapLibre seçib, amma xəritə serveri ardıcıl yoxlamalarda cavab vermir →
 * tətbiqlərə müvəqqəti 'mapbox' göndərilir. Server bərpa olunanda avtomatik yenidən 'maplibre'.
 * Adminin seçimi (mapProvider) DƏYİŞMİR; yalnız `mapServerDown` bayrağı qoyulur/silinir (lider instansiya yazır,
 * bütün instansiyalar getSettings keşi ilə ≤5 san-də görür). MAP_AUTO_FAILOVER=false → söndürülür.
 */
function autoFailoverEnabled() {
  return String(process.env.MAP_AUTO_FAILOVER || 'true').toLowerCase() !== 'false';
}

function serverMarkedDown(st) {
  return autoFailoverEnabled() && !!(st && st.mapServerDown && st.mapServerDown.down);
}

/** Tətbiqlərə gedən vəziyyət. */
async function getStatus() {
  const st = await getSettings();
  const wanted = normProvider(st.mapProvider);
  const styles = styleUrls();
  const provider = wanted === 'maplibre' && styles && !serverMarkedDown(st) ? 'maplibre' : 'mapbox';
  return { provider, styles: provider === 'maplibre' ? styles : null };
}

async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Xəritə serverini yoxlayır: hər iki stil açılır, karo ünvanı düzgündür, bir karo gəlir.
 * @returns {Promise<{ok: boolean, reason?: string, tileUrl?: string}>}
 */
async function checkServer() {
  const styles = styleUrls();
  if (!styles) return { ok: false, reason: 'MAP_SERVER_URL təyin olunmayıb' };
  try {
    let tileTemplate = null;
    for (const url of [styles.day, styles.night]) {
      const r = await fetchWithTimeout(url);
      if (!r.ok) return { ok: false, reason: `${url} → HTTP ${r.status}` };
      const style = await r.json();
      const src = style && style.sources && style.sources.baras;
      const tiles = src && Array.isArray(src.tiles) ? src.tiles[0] : null;
      if (style.version !== 8 || !tiles) return { ok: false, reason: `${url} → stil formatı səhvdir` };
      if (tiles.includes('${')) return { ok: false, reason: 'Stildə PUBLIC_URL doldurulmayıb (baras-osrm-də PUBLIC_URL təyin edin)' };
      tileTemplate = tiles;
    }
    const tileUrl = tileTemplate.replace('{z}', CHECK_TILE.z).replace('{x}', CHECK_TILE.x).replace('{y}', CHECK_TILE.y);
    const t = await fetchWithTimeout(tileUrl);
    if (!t.ok) return { ok: false, reason: `Karo gəlmədi: HTTP ${t.status}`, tileUrl };
    const size = (await t.arrayBuffer()).byteLength;
    if (!size) return { ok: false, reason: 'Karo boşdur', tileUrl };
    return { ok: true, tileUrl };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'AbortError' ? 'Server vaxtında cavab vermədi' : String((e && e.message) || e) };
  }
}

function broadcast(status) {
  try {
    // eslint-disable-next-line global-require
    const rt = require('../websocket/emitter');
    if (rt.toCustomers) rt.toCustomers('map_provider_changed', status);
    if (rt.toDrivers) rt.toDrivers(null, 'map_provider_changed', status);
  } catch (_) { /* səssiz */ }
}

/** Admin: mənbəni dəyişir. 'maplibre' yalnız server sağlamdırsa. */
async function setProvider(provider) {
  if (!PROVIDERS.includes(provider)) {
    throw new AppError('VALIDATION_ERROR', "provider 'mapbox' və ya 'maplibre' olmalıdır", 400);
  }
  if (provider === 'maplibre') {
    if (!serverUrl()) {
      throw new AppError('MAP_SERVER_NOT_CONFIGURED', 'Xəritə serveri ünvanı yoxdur: backend-də MAP_SERVER_URL təyin edin', 409);
    }
    const check = await checkServer();
    if (!check.ok) {
      throw new AppError('MAP_SERVER_UNAVAILABLE', `Xəritə serveri hazır deyil: ${check.reason}`, 409, check);
    }
  }
  await setSetting('mapProvider', provider);
  // Server indicə yoxlanıldı və sağlamdır: köhnə "server düşüb" bayrağı qalmasın
  if (provider === 'maplibre') {
    await setSetting('mapServerDown', null);
    health.fails = 0;
    health.oks = 0;
  }
  const status = await getStatus();
  broadcast(status);
  return status;
}

// ------------------------------------------------------------------ Sağlamlıq monitoru (yalnız lider)
const HEALTH_INTERVAL_MS = Number(process.env.MAP_HEALTH_INTERVAL_MS || 30_000);
// Ardıcıl neçə uğursuz yoxlamadan sonra Mapbox-a keçilir (1 təsadüfi xəta keçid etdirməsin)
const FAIL_THRESHOLD = Math.max(1, Number(process.env.MAP_HEALTH_FAIL_THRESHOLD || 2));
// Ardıcıl neçə uğurlu yoxlamadan sonra MapLibre-yə qayıdılır (titrəyən server tez-tez keçid etdirməsin)
const RECOVER_THRESHOLD = Math.max(1, Number(process.env.MAP_HEALTH_RECOVER_THRESHOLD || 3));

const health = { fails: 0, oks: 0, running: false, lastCheckAt: null, lastResult: null };
let healthTimer = null;

/** Bir yoxlama addımı. Qaytarır: 'down' | 'recovered' | null (dəyişiklik yoxdur). */
async function healthTick() {
  if (health.running) return null;
  health.running = true;
  try {
    const st = await getSettings();
    if (normProvider(st.mapProvider) !== 'maplibre' || !serverUrl() || !autoFailoverEnabled()) {
      health.fails = 0;
      health.oks = 0;
      return null;
    }
    const r = await checkServer();
    health.lastCheckAt = new Date().toISOString();
    health.lastResult = r;
    const isDown = !!(st.mapServerDown && st.mapServerDown.down);
    if (r.ok) {
      health.fails = 0;
      health.oks += 1;
      if (isDown && health.oks >= RECOVER_THRESHOLD) {
        await setSetting('mapServerDown', null);
        console.warn('[map] xəritə serveri bərpa olundu: tətbiqlər yenidən MapLibre istifadə edəcək');
        broadcast(await getStatus());
        return 'recovered';
      }
    } else {
      health.oks = 0;
      health.fails += 1;
      if (!isDown && health.fails >= FAIL_THRESHOLD) {
        await setSetting('mapServerDown', { down: true, since: new Date().toISOString(), reason: String(r.reason || '').slice(0, 300) });
        console.error(`[map] xəritə serveri cavab vermir (${r.reason}): tətbiqlər müvəqqəti Mapbox-a keçirilir`);
        broadcast(await getStatus());
        return 'down';
      }
    }
    return null;
  } catch (e) {
    console.error('[map] sağlamlıq yoxlaması xətası', e && e.message);
    return null;
  } finally {
    health.running = false;
  }
}

function startHealthMonitor({ isLeader = () => true, intervalMs = HEALTH_INTERVAL_MS } = {}) {
  if (healthTimer || !(intervalMs > 0)) return;
  healthTimer = setInterval(() => {
    if (isLeader()) healthTick();
  }, intervalMs);
  healthTimer.unref();
}

function stopHealthMonitor() {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
}

/** Admin panel üçün geniş məlumat. */
async function getAdminStatus({ check = false } = {}) {
  const st = await getSettings();
  return {
    ...(await getStatus()),
    selected: normProvider(st.mapProvider),
    serverUrl: serverUrl() || null,
    serverStyles: styleUrls(),
    autoFailover: autoFailoverEnabled(),
    serverDown: st.mapServerDown && st.mapServerDown.down ? st.mapServerDown : null,
    ...(check ? { check: await checkServer() } : {}),
  };
}

function _resetHealth() {
  health.fails = 0;
  health.oks = 0;
  health.running = false;
}

module.exports = {
  PROVIDERS, getStatus, getAdminStatus, setProvider, checkServer, serverUrl,
  healthTick, startHealthMonitor, stopHealthMonitor, _resetHealth,
};
