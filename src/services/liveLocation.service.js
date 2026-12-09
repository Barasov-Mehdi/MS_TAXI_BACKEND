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
  return redis.getClient();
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
  if (switchedOff() || !redis.enabled()) return false;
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
  if (switchedOff() || !redis.enabled()) return false;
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
async function run(args) {
  const c = client();
  let t;
  try {
    return await Promise.race([
      c.sendCommand(args.map(String)),
      new Promise((_, reject) => {
        t = setTimeout(() => reject(new Error('LIVE_TIMEOUT')), COMMAND_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    disabledUntil = Date.now() + 10_000;
    // AUDIT: insident zamanı hər əmr üçün log yazılırdı (Mongo 10 san dayananda ~8000 sətir) — 10 san-də bir xülasə
    failedSinceLog += 1;
    const now = Date.now();
    if (now - lastFailLogAt >= 10_000) {
      console.error(`[live] Redis əmri alınmadı (${failedSinceLog} əmr / son ${Math.round((now - (lastFailLogAt || now)) / 1000)} san), 10 san Mongo rejimi:`, args[0], e && e.message);
      lastFailLogAt = now;
      failedSinceLog = 0;
    }
    throw e;
  } finally {
    clearTimeout(t);
  }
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

/** Bir neçə sürücü üçün (əmrlər avtomatik bir paketdə gedir). Map<id, konum>. */
async function getMany(ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await Promise.all(ids.map((id) => run(['HMGET', hashKey(id), ...FIELDS])));
  ids.forEach((id, i) => {
    const v = parseHash(rows[i]);
    if (v) out.set(String(id), v);
  });
  return out;
}

const s = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '' : String(v));

/** Yeni GPS ölçməsi: GEO + hash + canlılıq. */
async function write(driverId, { lat, lng, accuracy, heading, speed, ts, fixAt, updatedAt }) {
  const id = String(driverId);
  await Promise.all([
    run(['GEOADD', GEO_KEY, lng, lat, id]),
    run(['HSET', hashKey(id), 'lat', lat, 'lng', lng, 'acc', s(accuracy), 'hd', s(heading), 'sp', s(speed), 'ts', s(ts), 'fix', s(fixAt), 'up', s(updatedAt)]),
    run(['EXPIRE', hashKey(id), HASH_TTL_SEC]),
    run(['ZADD', ALIVE_KEY, updatedAt, id]),
  ]);
}

/** Koordinat dəyişmədən "canlıdır" (heartbeat / zəif GPS). */
async function touch(driverId, updatedAt) {
  const id = String(driverId);
  await Promise.all([
    run(['HSET', hashKey(id), 'up', updatedAt]),
    run(['ZADD', ALIVE_KEY, 'XX', updatedAt, id]),
  ]);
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
  write,
  touch,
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
