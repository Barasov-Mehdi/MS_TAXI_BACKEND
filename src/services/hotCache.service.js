/**
 * Ən sıx yolun (sürücü konumu) Mongo oxumalarını azaldan keş.
 *
 * Əvvəl: hər konum yeniləməsində (onlayn sürücü başına 8–15 san-dən bir)
 *   1) Driver.findOne({ userId })              — sürücünün currentOrderId / cityId / isOnline
 *   2) Order.findById(currentOrderId)           — səfərdəki sürücü üçün sərnişin, status, təyinat
 * 20 000 sürücüdə saniyədə ~2 000 + ~1 000 Mongo oxuması.
 *
 * İndi: hər ikisi instansiyanın yaddaşında saxlanılır. Düzgünlük Mongo "change stream" ilə təmin olunur:
 * sürücünün sifarişi / onlayn vəziyyəti / şəhəri və ya sifarişin statusu / təyinatı hansı koddan dəyişirsə
 * dəyişsin, bütün instansiyalar dəyişikliyi dərhal (adətən < 100 ms) görür və keşdən silir.
 *
 * Bir neçə serverdə axını yalnız bir proses açır və Redis ilə paylaşır (bax changeRelay.service.js).
 *
 * Təhlükəsizlik:
 *  - Dəyişiklik axını qoşulmayıbsa / qopubsa keş SÖNÜLÜR və hər şey əvvəlki kimi birbaşa Mongo-dan oxunur.
 *  - Sürücü keşi yalnız canlı konum Redis-dədirsə istifadə olunur (köhnə rejimdə konum sahələri Mongo-dan təzə lazımdır).
 *  - Oxuma ilə ləğvetmə eyni anda olarsa (yarış), oxunan dəyər keşə yazılmır.
 *  - Hər qeydin maksimum ömrü var (sürücü ~5 dəq, sifariş 10 san) — ehtiyat tədbiri.
 */
const live = require('./liveLocation.service');
const changeRelay = require('./changeRelay.service');

// Ləğvetmə dəyişiklik axını ilə dərhal olur; ömür yalnız ehtiyat üçündür. ±20% səpələnir ki, eyni anda dolan
// qeydlər eyni anda köhnəlib Mongo-ya birdən yük verməsin (yük testində 60 san-də bir "dalğa" görünürdü).
const DRIVER_TTL_MS = Number(process.env.HOT_DRIVER_TTL_MS || 300_000);
const ORDER_TTL_MS = Number(process.env.HOT_ORDER_TTL_MS || 10_000);
const MAX_ENTRIES = 100_000;
const DRIVER_FIELDS = '_id userId cityId isOnline connectionLostAt autoOfflineAt currentOrderId location locationMeta locationUpdatedAt locationFixAt';
// Bu sahələrdən biri dəyişəndə sürücü keşdən silinir (konum sahələri buraya daxil DEYİL: canlı konum Redis-dədir)
const DRIVER_WATCH = ['currentOrderId', 'isOnline', 'connectionLostAt', 'autoOfflineAt', 'cityId', 'isActive', 'isVerified', 'deletedAt', 'userId'];
const ORDER_WATCH = ['status', 'customerId', 'destination', 'driverId'];

const driverByUser = new Map(); // userId -> { at, doc }
const userByDriver = new Map(); // driverId -> userId
const orderInfo = new Map(); // orderId -> { at, info }
const driverInvalidatedAt = new Map(); // driverId -> ms (yarış yoxlaması)
const orderInvalidatedAt = new Map(); // orderId -> ms

let streams = [];
let streamsReady = false;
let restartTimer = null;
let stopped = true;
const stats = { driverHits: 0, driverMisses: 0, orderHits: 0, orderMisses: 0, invalidations: 0 };

const models = () => require('../models');

let relay = null; // çox server: axın paylaşılır
let cleared = 0; // keşin neçə dəfə tam silindiyi

function enabled() {
  return (relay ? relay.fresh() : streamsReady) && process.env.HOT_CACHE !== 'off';
}

function trim(map) {
  if (map.size < MAX_ENTRIES) return;
  // Ən köhnə 10% silinir (Map daxiletmə sırasını saxlayır)
  let n = Math.ceil(MAX_ENTRIES / 10);
  for (const k of map.keys()) {
    map.delete(k);
    n -= 1;
    if (n <= 0) break;
  }
}

function pruneInvalidations(map, now) {
  if (map.size < 10_000) return;
  for (const [k, t] of map) if (now - t > 120_000) map.delete(k);
}

function invalidateDriver(driverId) {
  const id = String(driverId);
  const now = Date.now();
  driverInvalidatedAt.set(id, now);
  pruneInvalidations(driverInvalidatedAt, now);
  const userId = userByDriver.get(id);
  if (userId) driverByUser.delete(userId);
  stats.invalidations += 1;
}

function invalidateOrder(orderId) {
  const id = String(orderId);
  const now = Date.now();
  orderInvalidatedAt.set(id, now);
  pruneInvalidations(orderInvalidatedAt, now);
  orderInfo.delete(id);
  stats.invalidations += 1;
}

function clearAll() {
  cleared += 1; // bu anda gedən oxumalar da keşə yazılmasın
  driverByUser.clear();
  userByDriver.clear();
  orderInfo.clear();
}

/**
 * Konum yeniləməsi üçün sürücü (lean). Keş yalnız dəyişiklik axını işləyəndə və canlı konum Redis-dədirsə.
 */
async function driverForLocation(userId) {
  const { Driver } = models();
  const key = String(userId);
  const useCache = enabled() && live.ready();
  if (useCache) {
    const hit = driverByUser.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) {
      stats.driverHits += 1;
      return hit.doc;
    }
  }
  stats.driverMisses += 1;
  const t0 = Date.now();
  const gen = cleared;
  const doc = await Driver.findOne({ userId }).select(DRIVER_FIELDS).lean();
  if (useCache && doc) {
    const id = String(doc._id);
    // Oxuma vaxtı ləğvetmə gəlibsə, bu dəyər köhnə ola bilər: keşə yazılmır
    if (!((driverInvalidatedAt.get(id) || 0) >= t0) && cleared === gen) {
      trim(driverByUser);
      driverByUser.set(key, { at: Date.now(), ttl: DRIVER_TTL_MS * (0.8 + Math.random() * 0.4), doc });
      userByDriver.set(id, key);
    }
  }
  return doc;
}

/** Səfərdəki sürücünün konumu üçün sifariş məlumatı: { _id, customerId, status, destination }. */
async function orderForLocation(orderId) {
  const { Order } = models();
  const key = String(orderId);
  const useCache = enabled();
  if (useCache) {
    const hit = orderInfo.get(key);
    if (hit && Date.now() - hit.at < ORDER_TTL_MS) {
      stats.orderHits += 1;
      return hit.info;
    }
  }
  stats.orderMisses += 1;
  const t0 = Date.now();
  const gen = cleared;
  const info = await Order.findById(orderId).select('customerId driverId status destination').lean();
  if (useCache && info && !((orderInvalidatedAt.get(key) || 0) >= t0) && cleared === gen) {
    trim(orderInfo);
    orderInfo.set(key, { at: Date.now(), info });
  }
  return info;
}

/** Dəyişiklik axını üçün filtr: yalnız izlənən sahələr dəyişəndə hadisə gəlir (konum yazıları gəlmir). */
function watchPipeline(fields) {
  // AUDIT PERF: 'insert' çıxarıldı. Keş yalnız MÖVCUD sənədləri saxlayır (null keşlənmir), yeni sənədin
  // girişi heç nəyi invalidasiya etmir; amma hər yeni sifariş BÜTÜN instansiyalara hadisə kimi gedirdi və
  // kütləvi yazıda (import / miqrasiya / arxiv bərpası) API-ni boğurdu (test: 100k insert → P95 2.95 san).
  const or = [{ operationType: { $in: ['replace', 'delete'] } }];
  fields.forEach((f) => {
    or.push({ [`updateDescription.updatedFields.${f}`]: { $exists: true } });
  });
  or.push({ 'updateDescription.removedFields': { $in: fields } });
  return [{ $match: { $or: or } }, { $project: { documentKey: 1, operationType: 1 } }];
}

function scheduleRestart() {
  streamsReady = false;
  clearAll();
  if (stopped || restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    openStreams();
  }, 5000);
  if (restartTimer.unref) restartTimer.unref();
}

function openStreams() {
  if (stopped) return;
  const { Driver, Order } = models();
  if (!Driver || typeof Driver.watch !== 'function' || !Order || typeof Order.watch !== 'function') return; // testlər
  closeStreams();
  try {
    const ds = Driver.watch(watchPipeline(DRIVER_WATCH));
    const os = Order.watch(watchPipeline(ORDER_WATCH));
    let opened = 0;
    const onOpen = () => {
      opened += 1;
      // Hər iki axın hazır olandan sonra keş açılır (bundan əvvəlki dəyişikliklər keşdə yoxdur: keş boşdur)
      if (opened === 2) {
        clearAll();
        streamsReady = true;
        console.log('[hotCache] dəyişiklik axını hazırdır: sürücü/sifariş keşi aktivdir');
      }
    };
    const onError = (e) => {
      if (stopped) return;
      console.error('[hotCache] dəyişiklik axını qopdu, keş söndürüldü (5 san sonra yenidən):', e && e.message);
      closeStreams();
      scheduleRestart();
    };
    ds.on('change', (ev) => ev && ev.documentKey && invalidateDriver(ev.documentKey._id));
    os.on('change', (ev) => ev && ev.documentKey && invalidateOrder(ev.documentKey._id));
    ds.on('error', onError);
    os.on('error', onError);
    ds.on('close', () => { if (!stopped && streamsReady) onError(new Error('closed')); });
    os.on('close', () => { if (!stopped && streamsReady) onError(new Error('closed')); });
    // Server kursoru açılanda sürücü ilk "resumeTokenChanged" hadisəsini verir: bundan sonrakı heç bir dəyişiklik
    // buraxılmır. Keş yalnız bu andan sonra açılır (əvvəlki boşluqda keşə yazılmış qeyd olmur).
    ds.once('resumeTokenChanged', onOpen);
    os.once('resumeTokenChanged', onOpen);
    streams = [ds, os];
  } catch (e) {
    console.error('[hotCache] dəyişiklik axını açılmadı, keşsiz davam:', e && e.message);
    scheduleRestart();
  }
}

function closeStreams() {
  const old = streams;
  streams = [];
  streamsReady = false;
  old.forEach((s) => {
    try {
      s.removeAllListeners();
      s.on('error', () => {});
      s.close();
    } catch (_) { /* artıq bağlıdır */ }
  });
}

let statsTimer = null;
function logStats() {
  const d = stats.driverHits + stats.driverMisses;
  const o = stats.orderHits + stats.orderMisses;
  if (!d && !o) return;
  const pct = (h, t) => (t ? Math.round((100 * h) / t) : 0);
  console.log(`[hotCache] son dəqiqə: sürücü ${pct(stats.driverHits, d)}% keşdən (${d}), sifariş ${pct(stats.orderHits, o)}% keşdən (${o}), ləğv ${stats.invalidations}, aktiv: ${enabled()}`);
  stats.driverHits = 0; stats.driverMisses = 0; stats.orderHits = 0; stats.orderMisses = 0; stats.invalidations = 0;
}

/** Lider üçün: sürücü, sifariş və ayar axınlarını açır; hamısı hazır olanda onReady. Bağlayan funksiya qaytarır. */
function openShared({ onReady, onError, onDriver, onOrder, onSettings }) {
  const { Driver, Order, SystemSetting } = models();
  let closed = false;
  const list = [];
  const close = () => {
    closed = true;
    list.forEach((s) => {
      try {
        s.removeAllListeners();
        s.on('error', () => {});
        s.close();
      } catch (_) { /* artıq bağlıdır */ }
    });
  };
  const fail = (e) => { if (!closed) onError(e); };
  try {
    let opened = 0;
    const add = (stream, onChange) => {
      list.push(stream);
      stream.on('change', onChange);
      stream.on('error', fail);
      stream.on('close', () => fail(new Error('closed')));
      stream.once('resumeTokenChanged', () => { opened += 1; if (opened === 3 && !closed) onReady(); });
    };
    add(Driver.watch(watchPipeline(DRIVER_WATCH)), (ev) => ev && ev.documentKey && onDriver(ev.documentKey._id));
    add(Order.watch(watchPipeline(ORDER_WATCH)), (ev) => ev && ev.documentKey && onOrder(ev.documentKey._id));
    add(SystemSetting.watch([], {}), () => onSettings());
  } catch (e) {
    setImmediate(() => fail(e));
  }
  return close;
}

function start() {
  if (process.env.HOT_CACHE === 'off') return;
  stopped = false;
  if (changeRelay.wanted()) {
    const settings = require('./settings.service');
    relay = changeRelay.create({
      open: openShared,
      onDriver: invalidateDriver,
      onOrder: invalidateOrder,
      onSettings: () => settings.invalidateSettingsCache(),
      onReset: () => { clearAll(); settings.invalidateSettingsCache(); },
    });
    relay.start().catch((e) => console.error('[relay] başlamadı', e && e.message));
  } else openStreams();
  if (!statsTimer) {
    statsTimer = setInterval(logStats, Number(process.env.HOT_CACHE_LOG_MS || 60_000));
    if (statsTimer.unref) statsTimer.unref();
  }
}

function stop() {
  stopped = true;
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = null;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  if (relay) relay.stop();
  relay = null;
  closeStreams();
  clearAll();
}

module.exports = {
  start,
  stop,
  enabled,
  driverForLocation,
  orderForLocation,
  invalidateDriver,
  invalidateOrder,
  stats,
  // testlər üçün
  _watchPipeline: watchPipeline,
  _setReady: (v) => { streamsReady = !!v; if (!v) clearAll(); },
};
