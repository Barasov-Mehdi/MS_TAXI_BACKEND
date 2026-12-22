/**
 * Sürücülərin CANLI konumu Redis-də (yüksək yük üçün).
 *
 * Niyə: hər onlayn sürücü 8–15 san-dən bir konum göndərir. Əvvəl hər konum MongoDB-dəki sürücü sənədinə yazılırdı;
 * eyni sənədə "qəbul et" / "səfəri bitir" transaction-ları da yazdığı üçün yük altında toqquşmalar Mongo bağlantı
 * hovuzunu doldururdu. "Yaxın sürücülər" və dispatch axtarışı da hər dəfə Mongo coğrafi sorğusu idi.
 *
 * İndi:
 *  - Canlı konum Redis-də: GEO çoxluğu (axtarış) + hər sürücü üçün kiçik hash (dəqiqlik, istiqamət, vaxtlar).
 *  - MongoDB-yə konum yalnız PERSIST_MS-dən bir (default 30 san) yazılır: admin paneli, surge, offline sweep və
 *    digər köhnə kod Mongo sahələri ilə əvvəlki kimi işləyir (sahə ən çox ~30 san köhnə olur, limit 45 san-dir).
 *  - Səfər odometri (tripMeters) Redis-də toplanır və Mongo-ya 30 san-dən bir / səfər bitəndə köçürülür.
 *
 * Redis yoxdursa, qoşulmayıbsa, versiyası köhnədirsə (< 6.2) və ya əmr gecikirsə: ready() false qaytarır və bütün
 * çağıranlar köhnə (yalnız Mongo) yola keçir. Davranış tək instansiyada dəyişmir.
 */
const redis = require('../utils/redis');

const PREFIX = process.env.LIVE_LOCATION_PREFIX || 'll';
const GEO_KEY = `${PREFIX}:geo`;
const ALIVE_KEY = `${PREFIX}:alive`;
const hashKey = (id) => `${PREFIX}:d:${id}`;
const tripKey = (orderId) => `${PREFIX}:t:${orderId}`;

const PERSIST_MS = Number(process.env.LIVE_LOCATION_PERSIST_MS || 30_000);
const HASH_TTL_SEC = 2 * 60 * 60;
const TRIP_TTL_SEC = 24 * 60 * 60;
const COMMAND_TIMEOUT_MS = Number(process.env.LIVE_LOCATION_TIMEOUT_MS || 500);
// Bu müddətdən çox konum göndərməyən sürücü GEO çoxluğundan silinir (offline / tətbiq bağlı)
const CLEANUP_AFTER_MS = 10 * 60 * 1000;

let versionChecked = false;
let versionOk = false;
let disabledUntil = 0; // ardıcıl xətada qısa müddət Mongo-ya keçirik

function switchedOff() {
  return process.env.LIVE_LOCATION === 'off';
}

function client() {
  // Ayrıca REDIS_LIVE_URL verilibsə konumlar həmin Redis-dədir (bax: utils/redis.js)
  return redis.getClient('live');
}

async function checkVersion(c) {
  versionChecked = true;
  try {
    const info = await c.sendCommand(['INFO', 'server']);
    const m = /redis_version:(\d+)\.(\d+)/.exec(String(info)) || /valkey_version:(\d+)\.(\d+)/.exec(String(info));
    const major = m ? Number(m[1]) : 0;
    const minor = m ? Number(m[2]) : 0;
    // GEOSEARCH, ZMSCORE, GETDEL → Redis 6.2+
    versionOk = major > 6 || (major === 6 && minor >= 2);
    if (!versionOk) console.warn(`[live] Redis ${m ? `${major}.${minor}` : '?'} köhnədir (6.2+ lazımdır): canlı konum Mongo-da qalır`);
    else console.log(`[live] canlı konum Redis-də (Redis ${major}.${minor})`);
  } catch (e) {
    versionChecked = false; // növbəti dəfə yenidən yoxla
    versionOk = false;
  }
}

/**
 * Server açılarkən çağırılır: Redis qoşulmasını və versiya yoxlamasını GÖZLƏYİR (ən çox timeoutMs).
 * Əks halda açılışdan sonrakı ilk konumlar yalnız Mongo-ya yazılırdı və Redis-dən axtarış həmin sürücüləri
 * növbəti konuma qədər (8–15 san) görmürdü (canlı test: ən yaxın sürücü təklif almadı).
 */
async function init(timeoutMs = 5000) {
  if (switchedOff() || !redis.enabled('live')) return false;
  const c = client();
  const until = Date.now() + timeoutMs;
  while (c && !c.isReady && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!c || !c.isReady) return false;
  await checkVersion(c);
  return ready();
}

/** Redis canlı konum üçün istifadəyə hazırdır. */
function ready() {
  if (switchedOff() || !redis.enabled('live')) return false;
  const c = client();
  if (!c || !c.isReady) return false;
  if (!versionChecked) {
    checkVersion(c);
    return false;
  }
  return versionOk && Date.now() >= disabledUntil;
}

let failedSinceLog = 0;
let lastFailLogAt = 0;
/** Əmri vaxt limiti ilə icra edir. Xəta/gecikmə → null və 10 san Mongo rejimi. */
// AUDIT (yük testi B, REDIS_TIMEOUT): taymer Node-un ÖZ event loop-unda ölçülür. Proses CPU-da doyanda (event loop
// 0.5–2 san bloklanır) taymer Redis cavabından ƏVVƏL işə düşürdü: cavab artıq soketdə gözləsə də "LIVE_TIMEOUT" sayılırdı.
// Bircə yalançı timeout bütün instansiyanı 10 san Mongo rejiminə keçirir → Mongo-ya əlavə yük → daha çox bloklanma (spiral).
// Düzəliş: (1) taymer işə düşəndə bir I/O dövrü (setImmediate) gözlənilir — soketdəki cavab oxunsun;
// (2) Mongo rejiminə yalnız FAIL_WINDOW_MS ərzində FAIL_THRESHOLD xətadan sonra keçilir (real Redis kəsintisi dərhal
// minlərlə xəta verir, ona görə aşkarlama gecikmir).
const FAIL_THRESHOLD = Number(process.env.LIVE_FAIL_THRESHOLD || 3);
const FAIL_WINDOW_MS = 5000;
let recentFails = [];

// Taymer bu qədər GEC işə düşübsə, gecikmənin səbəbi Redis yox, bu prosesin özünün doymasıdır (event loop bloklanıb).
// Belə xəta Mongo rejiminə keçid üçün SAYILMIR: Mongo yolu daha ağırdır, doymuş prosesi daha da boğardı
// (ölçülüb: 15 000 soket / 1 nüvə → event loop 5.3 san, 18 ölçmədən 15-də Mongo rejimi).
const LOCAL_LAG_MS = Number(process.env.LIVE_LOCAL_LAG_MS || 200);
function timeoutAfter(ms, setT) {
  const due = Date.now() + ms;
  return new Promise((_, reject) => {
    setT(setTimeout(() => setImmediate(() => {
      const e = new Error('LIVE_TIMEOUT');
      e.localLag = Date.now() - due > LOCAL_LAG_MS;
      reject(e);
    }), ms));
  });
}

async function guarded(promise, name) {
  const args = [name];
  let t;
  try {
    return await Promise.race([
      promise,
      timeoutAfter(COMMAND_TIMEOUT_MS, (x) => { t = x; }),
    ]);
  } catch (e) {
    const failAt = Date.now();
    if (!(e && e.localLag)) {
      recentFails = recentFails.filter((x) => failAt - x < FAIL_WINDOW_MS);
      recentFails.push(failAt);
      if (recentFails.length >= FAIL_THRESHOLD) disabledUntil = failAt + 10_000;
    }
    // AUDIT: insident zamanı hər əmr üçün log yazılırdı (Mongo 10 san dayananda ~8000 sətir) — 10 san-də bir xülasə
    failedSinceLog += 1;
    const now = Date.now();
    if (now - lastFailLogAt >= 10_000) {
      console.error(`[live] Redis əmri alınmadı (${failedSinceLog} əmr / son ${Math.round((now - (lastFailLogAt || now)) / 1000)} san), ${Date.now() < disabledUntil ? '10 san Mongo rejimi' : 'Redis rejimi qalır'}:`, args[0], e && e.message, e && e.localLag ? '(proses doyub, Redis xətası sayılmadı)' : '');
      lastFailLogAt = now;
      failedSinceLog = 0;
    }
    throw e;
  } finally {
    clearTimeout(t);
  }
}

async function run(args) {
  return guarded(client().sendCommand(args.map(String)), args[0]);
}

/**
 * Bir neçə əmr BİR pipeline-da, BİR taymerlə (əvvəl hər əmr üçün ayrıca Promise.race + setTimeout).
 * Ölçülüb: nearby axtarışı 48 HMGET göndərir → 8 500 soketdə server CPU-su azalır (bax hesabat). Klient multi
 * dəstəkləmirsə (testlərdəki saxta klient) köhnə yol.
 */
async function runMany(cmds) {
  const c = client();
  if (!cmds.length) return [];
  if (!c || typeof c.multi !== 'function') return Promise.all(cmds.map((x) => run(x)));
  const m = c.multi();
  cmds.forEach((x) => m.addCommand(x.map(String)));
  return guarded(m.execAsPipeline(), `${cmds[0][0]}x${cmds.length}`);
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function parseHash(arr) {
  // HMGET sırası: lat lng acc hd sp ts fix up pm
  if (!arr || arr[0] == null || arr[1] == null) return null;
  return {
    lat: Number(arr[0]),
    lng: Number(arr[1]),
    accuracy: num(arr[2]),
    heading: num(arr[3]),
    speed: num(arr[4]),
    ts: num(arr[5]),
    fixAt: num(arr[6]),
    updatedAt: num(arr[7]),
    persistedAt: num(arr[8]),
  };
}
const FIELDS = ['lat', 'lng', 'acc', 'hd', 'sp', 'ts', 'fix', 'up', 'pm'];

/** Sürücünün Redis-dəki son konumu (yoxdursa null). */
async function get(driverId) {
  const arr = await run(['HMGET', hashKey(driverId), ...FIELDS]);
  return parseHash(arr);
}

/**
 * Qısa proses daxili keş (getMany üçün): "yaxın sürücülər" hesablamaları eyni sürücünü bir saniyə ərzində dəfələrlə
 * oxuyurdu. Ölçülüb (Dekabr 2026, 2 000 tətbiq): Redis əmrlərinin 85%-i bu HMGET-lər idi. Böyük miqyasda (on minlərlə
 * tətbiq) tək Redis-in ilk tıxanacağı yer budur. Konum hər 3-5 san gəlir; 1 san köhnəlik xəritədə görünmür.
 * LIVE_READ_CACHE_MS=0 — söndürülür.
 */
const READ_CACHE_MS = Number.isFinite(Number(process.env.LIVE_READ_CACHE_MS)) ? Number(process.env.LIVE_READ_CACHE_MS) : 1000;
const READ_CACHE_MAX = 50000;
const readCache = new Map(); // id -> { at, v }
function cacheGet(id, now) {
  const e = readCache.get(id);
  if (!e) return undefined;
  if (now - e.at > READ_CACHE_MS) {
    readCache.delete(id);
    return undefined;
  }
  return e;
}
function cacheSet(id, v, now) {
  if (readCache.size >= READ_CACHE_MAX) {
    // köhnələrin təmizlənməsi: ən köhnə 10%
    let n = Math.ceil(READ_CACHE_MAX / 10);
    for (const k of readCache.keys()) {
      readCache.delete(k);
      if (--n <= 0) break;
    }
  }
  readCache.set(id, { at: now, v });
}

/** Bir neçə sürücü üçün (əmrlər bir paketdə gedir; son 1 san oxunanlar keşdən). Map<id, konum>. */
async function getMany(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const now = Date.now();
  const need = [];
  for (const raw of ids) {
    const id = String(raw);
    const hit = READ_CACHE_MS > 0 ? cacheGet(id, now) : undefined;
    if (hit) {
      if (hit.v) out.set(id, hit.v);
    } else {
      need.push(id);
    }
  }
  if (!need.length) return out;
  const rows = await runMany(need.map((id) => ['HMGET', hashKey(id), ...FIELDS]));
  need.forEach((id, i) => {
    const v = parseHash(rows[i]);
    if (READ_CACHE_MS > 0) cacheSet(id, v, now);
    if (v) out.set(id, v);
  });
  return out;
}

const s = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '' : String(v));

/** Yeni GPS ölçməsi: GEO + hash + canlılıq. */
async function write(driverId, { lat, lng, accuracy, heading, speed, ts, fixAt, updatedAt }) {
  const id = String(driverId);
  readCache.delete(id); // bu prosesdə köhnə oxu qalmasın
  const cmds = [
    ['GEOADD', GEO_KEY, lng, lat, id],
    ['HSET', hashKey(id), 'lat', lat, 'lng', lng, 'acc', s(accuracy), 'hd', s(heading), 'sp', s(speed), 'ts', s(ts), 'fix', s(fixAt), 'up', s(updatedAt)],
    ['ZADD', ALIVE_KEY, updatedAt, id],
  ];
  // TTL hər konumda yox, ömrünün üçdə biri keçəndə yenilənir (miqyasda Redis əmrlərinin ~20%-i EXPIRE idi)
  const nowMs = Date.now();
  const last = expireAt.get(id) || 0;
  if (nowMs - last > (HASH_TTL_SEC * 1000) / 3) {
    cmds.push(['EXPIRE', hashKey(id), HASH_TTL_SEC]);
    expireAt.set(id, nowMs);
    if (expireAt.size > 200000) expireAt.clear();
  }
  // Bir pipeline, bir taymer (əvvəl 4 ayrı əmr, hər birinə ayrıca taymer)
  await runMany(cmds);
}
const expireAt = new Map(); // id -> son EXPIRE vaxtı (bu prosesdə)

/** Koordinat dəyişmədən "canlıdır" (heartbeat / zəif GPS). */
/** Bu qədər fasilədən sonra gələn siqnalda sürücü axtarış çoxluğuna yenidən əlavə olunur (cleanup / remove onu silə bilərdi). */
const REJOIN_AFTER_MS = 60_000;
async function touch(driverId, updatedAt, prev = null) {
  const id = String(driverId);
  const cmds = [
    ['HSET', hashKey(id), 'up', updatedAt],
    ['ZADD', ALIVE_KEY, updatedAt, id],
  ];
  // Dayanmış maşın eyni ölçməni təkrar göndərir: GEO-dan silinmişdisə yeni GPS ölçməsinə qədər sifariş almırdı
  if (prev && prev.lat != null && prev.lng != null && updatedAt - (prev.updatedAt || 0) > REJOIN_AFTER_MS) {
    cmds.push(['GEOADD', GEO_KEY, prev.lng, prev.lat, id]);
    cmds.push(['EXPIRE', hashKey(id), HASH_TTL_SEC]);
  }
  readCache.delete(id);
  await runMany(cmds);
}

/** Koordinatsız "canlıdır" (GPS hələ yoxdur): yalnız canlılıq çoxluğu. */
async function markAlive(driverId, at) {
  await run(['ZADD', ALIVE_KEY, at, String(driverId)]);
}

let notReadySince = 0;
/**
 * Canlılıq məlumatı indi ETİBARSIZDIRMI? Redis işlədilir, amma cavab vermir: Mongo-dakı vaxtlar onlarla saniyə
 * köhnə ola bilər, ona görə heç kim "bağlantı itib" elan edilmir. Redis uzun müddət yoxdursa bütün konumlar onsuz da
 * birbaşa Mongo-ya yazılır və oradakı vaxt dəqiqdir — onda false qayıdır.
 */
function uncertain(now = Date.now()) {
  if (switchedOff() || !redis.enabled('live') || ready()) {
    notReadySince = 0;
    return false;
  }
  if (versionChecked && !versionOk) return false; // köhnə Redis: rejim daimi olaraq Mongo-dur
  if (!notReadySince) notReadySince = now;
  return now - notReadySince < 2 * 60_000;
}

async function markPersisted(driverId, at) {
  await run(['HSET', hashKey(driverId), 'pm', at]);
}

/** Mongo-ya yazmaq vaxtıdır? (əvvəlki yazıdan PERSIST_MS keçib və ya heç yazılmayıb) */
function shouldPersist(prev, now) {
  return !prev || !prev.persistedAt || now - prev.persistedAt >= PERSIST_MS;
}

/**
 * Nöqtə ətrafında sürücülər, məsafəyə görə artan sıra ilə: [{ id, distanceMeters, lat, lng }].
 * Yalnız GEO çoxluğu: onlayn/aktiv/məşğul yoxlaması çağıranın işidir (Mongo-da _id ilə).
 */
async function search(lng, lat, radiusM, count) {
  const rows = await run(['GEOSEARCH', GEO_KEY, 'FROMLONLAT', lng, lat, 'BYRADIUS', Math.round(radiusM), 'm', 'ASC', 'COUNT', count, 'WITHDIST', 'WITHCOORD']);
  return (rows || []).map((r) => ({
    id: String(r[0]),
    distanceMeters: Number(r[1]),
    lng: Number(r[2][0]),
    lat: Number(r[2][1]),
  }));
}

/** Verilən sürücülərdən hansılar cutoffMs-dən sonra canlı olub (Set<id>). */
async function aliveSince(ids, cutoffMs) {
  const set = new Set();
  if (!ids.length) return set;
  const scores = await run(['ZMSCORE', ALIVE_KEY, ...ids.map(String)]);
  ids.forEach((id, i) => {
    const sc = scores && scores[i] != null ? Number(scores[i]) : null;
    if (sc != null && sc >= cutoffMs) set.add(String(id));
  });
  return set;
}

/** Səfər odometri: Redis-də toplanır (Mongo sənədi ilə toqquşmur). */
async function addTripMeters(orderId, meters) {
  await Promise.all([run(['INCRBY', tripKey(orderId), Math.round(meters)]), run(['EXPIRE', tripKey(orderId), TRIP_TTL_SEC])]);
}

/** Toplanmış metrləri götürür və sıfırlayır (Mongo-ya köçürmək üçün). */
async function takeTripMeters(orderId) {
  const v = await run(['GETDEL', tripKey(orderId)]);
  return v == null ? 0 : Number(v) || 0;
}

/**
 * Sifarişin Redis-də toplanmış odometrini Mongo-ya köçürür (səfəri bitir / dayandır / marşrut dəyişməsindən əvvəl,
 * order.tripMeters dəqiq olsun deyə). Redis yoxdursa heç nə etmir. Xəta sifariş axınını dayandırmır.
 */
async function flushTripMeters(orderId) {
  if (!orderId || !ready()) return 0;
  try {
    const meters = await takeTripMeters(orderId);
    if (meters > 0) {
      // eslint-disable-next-line global-require
      const { Order } = require('../models');
      await Order.updateOne({ _id: orderId }, { $inc: { tripMeters: meters } });
    }
    return meters;
  } catch (e) {
    console.error('[live] tripMeters köçürülmədi', e && e.message);
    return 0;
  }
}

/** Mongo sürücü sənədinin (lean və ya mongoose) konum sahələrini canlı dəyərlə əvəz edir (yalnız daha təzədirsə). */
function overlay(doc, live) {
  if (!doc || !live) return doc;
  const docUp = doc.locationUpdatedAt ? new Date(doc.locationUpdatedAt).getTime() : 0;
  if (live.updatedAt && live.updatedAt < docUp) return doc;
  doc.location = { type: 'Point', coordinates: [live.lng, live.lat] };
  doc.locationMeta = {
    accuracy: live.accuracy,
    heading: live.heading,
    speed: live.speed,
    timestamp: live.ts ? new Date(live.ts) : null,
  };
  if (live.updatedAt) doc.locationUpdatedAt = new Date(live.updatedAt);
  if (live.fixAt) doc.locationFixAt = new Date(live.fixAt);
  return doc;
}

/** Sənədlər siyahısına canlı konum (Redis yoxdursa / xəta olsa dəyişmədən qaytarır). */
async function overlayMany(docs) {
  if (!docs || !docs.length || !ready()) return docs;
  try {
    const map = await getMany(docs.map((d) => String(d._id)));
    docs.forEach((d) => overlay(d, map.get(String(d._id))));
  } catch (_) { /* Mongo dəyərləri qalır */ }
  return docs;
}

/** Bir sənəd üçün. */
async function overlayOne(doc) {
  if (!doc || !ready()) return doc;
  try {
    overlay(doc, await get(doc._id));
  } catch (_) { /* Mongo dəyəri qalır */ }
  return doc;
}

/** Uzun müddət konum göndərməyən sürücüləri GEO çoxluğundan silir (lider instansiyada, dəqiqədə bir). */
async function cleanup(now = Date.now()) {
  if (!ready()) return 0;
  const stale = await run(['ZRANGEBYSCORE', ALIVE_KEY, '-inf', now - CLEANUP_AFTER_MS, 'LIMIT', 0, 5000]);
  if (!stale || !stale.length) return 0;
  await Promise.all([run(['ZREM', ALIVE_KEY, ...stale]), run(['ZREM', GEO_KEY, ...stale])]);
  return stale.length;
}

/** Sürücü offline oldu: dərhal axtarışdan çıxır. */
async function remove(driverId) {
  if (!ready()) return;
  const id = String(driverId);
  await Promise.all([run(['ZREM', GEO_KEY, id]), run(['ZREM', ALIVE_KEY, id])]).catch(() => {});
}

/**
 * Bütün instansiyaların ortaq qısa ömürlü keşi (məs. "yaxın sürücülər" xanası). 15 server olsa belə eyni xana
 * üçün nəticə bir dəfə hesablanır. Xəta → null (çağıran özü hesablayır).
 */
async function sharedGet(key) {
  if (!ready()) return null;
  try {
    const v = await run(['GET', `${PREFIX}:c:${key}`]);
    return v == null ? null : JSON.parse(v);
  } catch (_) {
    return null;
  }
}
async function sharedSet(key, value, ttlMs) {
  if (!ready()) return;
  try {
    await run(['SET', `${PREFIX}:c:${key}`, JSON.stringify(value), 'PX', Math.max(1, Math.round(ttlMs))]);
  } catch (_) { /* keşsiz davam */ }
}

/** Yalnız testlər üçün: xəta sonrası 10 san-lik Mongo rejimini sıfırlayır. */
function _resetBackoff() {
  recentFails = [];
  disabledUntil = 0;
}

let cleanupTimer = null;
function startCleanup({ isLeader } = {}) {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    if (typeof isLeader === 'function' && !isLeader()) return;
    cleanup().catch((e) => console.error('[live] cleanup', e && e.message));
  }, 60_000);
  if (cleanupTimer.unref) cleanupTimer.unref();
}
function stopCleanup() {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = null;
}

module.exports = {
  init,
  ready,
  get,
  getMany,
  _clearReadCache: () => readCache.clear(),
  write,
  touch,
  markAlive,
  uncertain,
  markPersisted,
  shouldPersist,
  search,
  aliveSince,
  addTripMeters,
  takeTripMeters,
  flushTripMeters,
  overlay,
  overlayMany,
  overlayOne,
  cleanup,
  remove,
  sharedGet,
  sharedSet,
  startCleanup,
  stopCleanup,
  PERSIST_MS,
  _resetBackoff,
};
