/**
 * Köhnə sifarişlərin arxivi (milyonlarla sifariş üçün).
 *
 * Niyə: ayda milyonlarla sifarişdə `orders` kolleksiyası və onun ~20 indeksi, həmçinin status tarixçəsi və çat
 * mesajları aylıq onlarla GB böyüyür. Canlı sistem yalnız son sifarişlərlə işləyir; köhnələri ayrıca kolleksiyaya
 * (və ya ayrıca, ucuz bazaya) köçürmək həm diski, həm indeks yaddaşını (RAM) azaldır.
 *
 * Nə köçürülür (yalnız BİTMİŞ və ORDER_ARCHIVE_AFTER_DAYS gündən köhnə sifarişlər):
 *   orders → orders_archive, orderstatushistories → orderstatushistories_archive, messages → messages_archive.
 * Nə qalır: qazanc jurnalı (TripEarning), balans əməliyyatları, reytinqlər, şikayətlər — hesabatlar və pul uçotu
 * pozulmur. Arxivlənmiş sifariş müştəri / sürücü tarixçəsində və admin siyahısında görünmür.
 *
 * Təhlükəsizlik:
 *  - Standart olaraq SÖNÜLÜDÜR: ORDER_ARCHIVE_AFTER_DAYS (məs. 365) verilməyibsə heç nə etmir.
 *  - Əvvəl KÖÇÜRÜR (eyni _id ilə; təkrar köçürmə dublikat xətası verir və atlanır), sonra mənbədən SİLİR.
 *    Proses ortada dayansa növbəti dövr qaldığı yerdən davam edir, heç nə itmir.
 *  - Yalnız lider instansiyada, kiçik paketlərlə və paketlər arası fasilə ilə işləyir (canlı yükə mane olmasın).
 *  - ARCHIVE_MONGODB_URI verilsə arxiv ayrıca bazaya yazılır (əsas klasterin diski həqiqətən boşalır). Verilməsə
 *    eyni bazada *_archive kolleksiyalarına (bunlarda yalnız 2-3 indeks var: indeks həcmi xeyli azalır).
 */
const mongoose = require('mongoose');
const { Order, OrderStatusHistory, Message } = require('../models');
const { OrderStatus } = require('../utils/orderStatus');

const TERMINAL = [
  OrderStatus.COMPLETED,
  OrderStatus.TRIP_COMPLETED,
  OrderStatus.RATING_PENDING,
  OrderStatus.CUSTOMER_CANCELLED,
  OrderStatus.DRIVER_CANCELLED,
  OrderStatus.ADMIN_CANCELLED,
  OrderStatus.EXPIRED,
];

const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

function config() {
  return {
    afterDays: num(process.env.ORDER_ARCHIVE_AFTER_DAYS, 0), // 0 → sönülü
    batchSize: Math.min(Math.max(num(process.env.ORDER_ARCHIVE_BATCH, 500), 50), 5000),
    maxBatchesPerRun: Math.max(num(process.env.ORDER_ARCHIVE_MAX_BATCHES, 40), 1),
    pauseMs: Math.max(num(process.env.ORDER_ARCHIVE_PAUSE_MS, 500), 0),
    intervalMs: Math.max(num(process.env.ORDER_ARCHIVE_INTERVAL_MS, 60 * 60 * 1000), 60 * 1000),
  };
}

let archiveConn = null;
let indexesReady = false;

/** Arxiv kolleksiyaları (ayrıca baza və ya eyni baza). */
function archiveDb() {
  const uri = process.env.ARCHIVE_MONGODB_URI;
  if (uri) {
    if (!archiveConn) {
      archiveConn = mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10_000, maxPoolSize: 5 });
    }
    return archiveConn;
  }
  return mongoose.connection;
}

function collections() {
  const db = archiveDb();
  return {
    orders: db.collection('orders_archive'),
    history: db.collection('orderstatushistories_archive'),
    messages: db.collection('messages_archive'),
  };
}

async function ensureIndexes(c) {
  if (indexesReady) return;
  // Lazım olsa (dəstək, mübahisə) arxivdə sifarişi müştəri / sürücü üzrə tapmaq üçün minimum indekslər
  await Promise.all([
    c.orders.createIndex({ customerId: 1, createdAt: -1 }),
    c.orders.createIndex({ driverId: 1, createdAt: -1 }),
    c.history.createIndex({ orderId: 1 }),
    c.messages.createIndex({ orderId: 1 }),
  ]);
  indexesReady = true;
}

/** Dublikat (artıq köçürülmüş) sənədlər xəta sayılmır. */
async function copyMany(collection, docs) {
  if (!docs.length) return 0;
  try {
    const r = await collection.insertMany(docs, { ordered: false });
    return r.insertedCount || 0;
  } catch (e) {
    const writeErrors = (e && (e.writeErrors || (e.result && e.result.writeErrors))) || [];
    const list = Array.isArray(writeErrors) ? writeErrors : [writeErrors];
    const onlyDuplicates = e && (e.code === 11000 || (list.length && list.every((w) => (w.code || (w.err && w.err.code)) === 11000)));
    if (!onlyDuplicates) throw e;
    return (e.result && e.result.insertedCount) || e.insertedCount || 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Bir paket: köçür, sonra sil. Köçürülən sifariş sayını qaytarır. */
async function archiveBatch(cutoff, batchSize, c = collections()) {
  const orders = await Order.collection
    .find({ status: { $in: TERMINAL }, createdAt: { $lt: cutoff } })
    .sort({ status: 1, createdAt: 1 })
    .limit(batchSize)
    .toArray();
  if (!orders.length) return 0;
  const ids = orders.map((o) => o._id);
  const [history, messages] = await Promise.all([
    OrderStatusHistory.collection.find({ orderId: { $in: ids } }).toArray(),
    Message.collection.find({ orderId: { $in: ids } }).toArray(),
  ]);
  // Əvvəl əlaqəli qeydlər, sonra sifariş: ortada dayansa sifariş hələ əsas bazadadır və növbəti dəfə təkrarlanır
  await copyMany(c.history, history);
  await copyMany(c.messages, messages);
  await copyMany(c.orders, orders);
  // Silmə: yalnız köçürülmüş qeydlər (bu arada sifariş statusu dəyişibsə — praktik olaraq olmur — toxunulmur)
  await OrderStatusHistory.collection.deleteMany({ _id: { $in: history.map((h) => h._id) } });
  await Message.collection.deleteMany({ _id: { $in: messages.map((m) => m._id) } });
  const del = await Order.collection.deleteMany({ _id: { $in: ids }, status: { $in: TERMINAL } });
  return del.deletedCount || 0;
}

/** Bir dövr: maxBatchesPerRun paketə qədər. */
async function runOnce({ now = new Date(), log = console.log } = {}) {
  const cfg = config();
  if (!(cfg.afterDays > 0)) return { enabled: false, archived: 0 };
  const cutoff = new Date(now.getTime() - cfg.afterDays * 86400000);
  const c = collections();
  await ensureIndexes(c);
  let archived = 0;
  for (let i = 0; i < cfg.maxBatchesPerRun; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const n = await archiveBatch(cutoff, cfg.batchSize, c);
    archived += n;
    if (n < cfg.batchSize) break;
    // eslint-disable-next-line no-await-in-loop
    if (cfg.pauseMs) await sleep(cfg.pauseMs);
  }
  if (archived) log(`[archive] ${archived} sifariş arxivə köçürüldü (${cfg.afterDays} gündən köhnə)`);
  return { enabled: true, archived, cutoff };
}

let timer = null;
let running = false;

function startScheduler(intervalMs, { isLeader } = {}) {
  if (timer) return timer;
  const cfg = config();
  if (!(cfg.afterDays > 0)) return null;
  const leader = typeof isLeader === 'function' ? isLeader : () => true;
  const tick = async () => {
    if (running || !leader()) return;
    running = true;
    try {
      await runOnce();
    } catch (e) {
      console.error('[archive] xəta', e && e.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, intervalMs || cfg.intervalMs);
  if (timer.unref) timer.unref();
  // İlk dövr açılışdan bir az sonra (deploy anında yük olmasın)
  const first = setTimeout(tick, 2 * 60 * 1000);
  if (first.unref) first.unref();
  return timer;
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Tam silmə (purge.service): şəxsin ARXİVDƏKİ sifarişləri də.
 *  withOrders = true → sifarişlər + status tarixçəsi + çat silinir;
 *  false → sifarişlər qalır, şəxsdən ayrılır (əsas bazadakı kimi).
 * who: { driverId } və ya { customerId }. Arxiv heç vaxt yaradılmayıbsa boş keçir.
 */
async function purgePerson(who, withOrders) {
  // Baza bağlantısı yoxdursa (testlər, açılış) gözləyib ilişməsin
  if (!process.env.ARCHIVE_MONGODB_URI && mongoose.connection.readyState !== 1) return 0;
  const c = collections();
  const filter = who.driverId ? { driverId: who.driverId } : { customerId: who.customerId };
  const ids = (await c.orders.find(filter, { projection: { _id: 1 } }).toArray()).map((o) => o._id);
  // Çat mesajları şəxsin göndərdiyi / aldığı kimi də silinir (sifarişlər qalsa belə)
  if (who.senderIds && who.senderIds.length) {
    await c.messages.deleteMany({ $or: [{ senderId: { $in: who.senderIds } }, { receiverId: { $in: who.senderIds } }] });
  }
  if (!ids.length) return 0;
  if (withOrders) {
    await c.history.deleteMany({ orderId: { $in: ids } });
    await c.messages.deleteMany({ orderId: { $in: ids } });
    const r = await c.orders.deleteMany({ _id: { $in: ids } });
    return r.deletedCount || 0;
  }
  if (who.driverId) await c.orders.updateMany(filter, { $set: { driverId: null } });
  else await c.orders.updateMany(filter, { $set: { 'passenger.name': '', 'passenger.phone': '', idempotencyKey: null } });
  return 0;
}

async function close() {
  if (archiveConn) await archiveConn.close().catch(() => {});
  archiveConn = null;
}

module.exports = { TERMINAL, runOnce, archiveBatch, purgePerson, startScheduler, stopScheduler, close, _copyMany: copyMany };
