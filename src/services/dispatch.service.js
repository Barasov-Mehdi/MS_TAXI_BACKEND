/**
 * Ardıcıl sifariş göndərmə (dispatch).
 *
 * Qayda:
 *  1. Sifariş eyni anda yalnız pickup-a ən yaxın BİR sürücüyə təklif olunur.
 *  2. Sürücüyə `driverOfferSeconds` (default 20 san) verilir.
 *  3. Sürücü qəbul etsə - sifariş onundur.
 *     Rədd etsə / ləğv etsə / offline olsa / vaxt bitsə - sifariş avtomatik növbəti ən yaxın sürücüyə keçir.
 *  4. `orderDispatchTimeoutSeconds` (default 180 san = 3 dəq) ərzində heç kim qəbul etməsə, sifariş ləğv (EXPIRED) olunur.
 *
 * Etibarlılıq prinsipləri:
 *  - Vəziyyət yalnız verilənlər bazasında saxlanılır (yaddaşda setTimeout YOXDUR): restart və ya çoxlu instansiya təhlükəsizdir.
 *  - Sifarişin iki dəfə irəli keçməsi `dispatchSeq` ilə (optimistic lock) əngəllənir.
 *  - Sürücü eyni anda yalnız BİR sifariş təklifi ala bilər: `Driver.offerLockUntil` atomik kilidi
 *    (iki sifariş eyni anda eyni sürücünü seçsə, yalnız biri kilidi ala bilir). Kilid özü-özünə bitir.
 *  - Təklifin sonu serverdə də yoxlanılır (order.service.acceptOrder): gec qəbul rədd edilir.
 */
const { Order, OrderStatusHistory, Driver } = require('../models');
const { OrderStatus } = require('../utils/orderStatus');
const { getSettings } = require('./settings.service');
const vehicleClass = require('./vehicleClass.service');
const matchingService = require('./matching.service');
const promoService = require('./promo.service');
const realtime = require('../websocket/emitter');
const pushService = require('./push.service');
const { haversineMeters } = require('../utils/geo');
const live = require('./liveLocation.service');
const dstats = require('../utils/dispatchStats');
const presence = require('./driverPresence.service');
const adminFeed = require('../websocket/adminFeed');
const driverIdle = require('./driverIdle.service');

const DEFAULT_OFFER_SECONDS = 20;
const DEFAULT_DISPATCH_TIMEOUT_SECONDS = 180;
const DEFAULT_RETRY_SECONDS = 3;
const DEFAULT_ACCEPT_GRACE_MS = 1500; // şəbəkə gecikməsi üçün qəbul zamanı kiçik güzəşt
const MIN_OFFER_MS = 2000; // ləğvə bundan az qalıbsa, təklif göndərməyin mənası yoxdur
const PROCESS_CONCURRENCY = 10;

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegative(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function dispatchConfig(settings) {
  return {
    offerSeconds: positive(settings.driverOfferSeconds, DEFAULT_OFFER_SECONDS),
    timeoutSeconds: positive(settings.orderDispatchTimeoutSeconds, DEFAULT_DISPATCH_TIMEOUT_SECONDS),
    retrySeconds: positive(settings.dispatchRetrySeconds, DEFAULT_RETRY_SECONDS),
    acceptGraceMs: nonNegative(settings.offerAcceptGraceMs, DEFAULT_ACCEPT_GRACE_MS),
  };
}

const addSeconds = (date, seconds) => new Date(date.getTime() + seconds * 1000);
const earliest = (a, b) => (a <= b ? a : b);

function logError(msg, e) {
  console.error(msg, e && e.stack ? e.stack : e);
}

/** Yeni sifariş üçün dispatch sahələri (Order.create-ə əlavə olunur). */
async function initialDispatchFields(now = new Date()) {
  const { timeoutSeconds } = dispatchConfig(await getSettings());
  return {
    searchDeadlineAt: addSeconds(now, timeoutSeconds),
    dispatchDueAt: now,
  };
}

function notifyOfferEnded(driverId, orderId, reason) {
  if (!driverId) return;
  realtime.toDriver(driverId, 'order_offer_expired', { orderId, reason });
  // Açıq tam ekran təklif pəncərəsini (arxa plan) bağlat
  pushService.sendOfferEnded(driverId, orderId, reason).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Sürücü təklif kilidi                                                */
/* ------------------------------------------------------------------ */

/** Sürücünü bu sifariş üçün atomik "rezerv" edir. Uğurlu olsa true qaytarır. */
async function claimDriverForOffer(driverId, orderId, until, now) {
  const res = await Driver.updateOne(
    {
      _id: driverId,
      $or: [{ offerLockUntil: null }, { offerLockUntil: { $lte: now } }],
    },
    { $set: { offerOrderId: orderId, offerLockUntil: until } }
  );
  return (res.modifiedCount !== undefined ? res.modifiedCount : res.nModified) === 1;
}

/** Kilidi (yalnız həmin sifarişə aiddirsə) buraxır. Xəta olsa belə axını pozmur: kilid özü bitir. */
async function releaseDriverLock(driverId, orderId) {
  if (!driverId) return;
  try {
    await Driver.updateOne(
      { _id: driverId, offerOrderId: orderId },
      { $set: { offerOrderId: null, offerLockUntil: null } }
    );
  } catch (e) {
    logError('releaseDriverLock failed', e);
  }
}

/* ------------------------------------------------------------------ */
/* Sürücüyə gedən təklif                                               */
/* ------------------------------------------------------------------ */

const EQUIPMENT_OPTIONS = ['CHILD_SEAT', 'PET'];

/** Sərnişinin reytinqi (sürücü təklifdə görür). Xəta olarsa null — təklif gecikməsin. */
async function customerRatingOf(customerId) {
  try {
    const { Customer } = require('../models');
    const c = await Customer.findById(customerId).select('ratingAvg ratingCount').lean();
    return c && c.ratingCount ? { avg: Math.round(c.ratingAvg * 10) / 10, count: c.ratingCount } : null;
  } catch (_) {
    return null;
  }
}

function buildOfferPayload(order, { distanceToPickupMeters, etaToPickupSec = null, queued, now, customerRating = null }) {
  const stopsArr = order.stops || [];
  const lastStop = stopsArr[stopsArr.length - 1] || {};
  const remainingMs = order.offerExpiresAt ? order.offerExpiresAt.getTime() - now.getTime() : 0;
  return {
    orderId: order._id,
    pickup: order.pickup,
    destination: order.destination,
    pickupAddress: order.pickupAddress || order.pickupLabel || '',
    destinationAddress: lastStop.address || lastStop.label || '',
    stops: order.stops,
    distanceMeters: order.distanceMeters,
    distanceToPickupMeters,
    // Götürmə nöqtəsinə yol üzrə vaxt (san), ETA provayderi aktivdirsə; yoxsa null
    etaToPickupSec: etaToPickupSec == null ? null : Math.round(etaToPickupSec),
    priceMinor: order.pricingSnapshot && order.pricingSnapshot.finalPriceMinor,
    paymentMethod: order.paymentMethod,
    // Sürücü təklifdə sinfi görür (premium → "Premium" nişanı)
    vehicleType: order.vehicleType || 'basic',
    note: order.note || '',
    options: order.options || [],
    // Sürücü əvvəlcədən bilsin: "Başlat" üçün sərnişinin PIN-i lazım olacaq
    requirePin: Boolean(order.requirePin),
    // Uşaq sərnişin: sürücü təklifdə görür
    childMode: Boolean(order.childMode),
    customerRating,
    queued: Boolean(queued),
    // client geri sayımı offerExpiresAt - serverTime fərqindən aparmalıdır (cihaz saatına güvənmədən)
    offerSeconds: Math.max(1, Math.round(remainingMs / 1000)),
    offerExpiresAt: order.offerExpiresAt,
    serverTime: now,
  };
}

/**
 * Sürücünün hazırda gözləyən (vaxtı bitməmiş) təklifi. Tətbiq yenidən qoşulanda / açılanda
 * təklifi itirməmək üçün istifadə olunur.
 */
async function getPendingOfferForDriver(driver) {
  const now = new Date();
  const order = await Order.findOne({
    status: OrderStatus.SEARCHING_DRIVER,
    currentOfferDriverId: driver._id,
    offerExpiresAt: { $gt: now },
  }).lean();
  if (!order) return null;
  await live.overlayOne(driver);
  const [dlng, dlat] = (driver.location && driver.location.coordinates) || [0, 0];
  const [plng, plat] = order.pickup.coordinates;
  return buildOfferPayload(order, {
    distanceToPickupMeters: Math.round(haversineMeters(dlat, dlng, plat, plng)),
    queued: Boolean(driver.currentOrderId),
    now,
    customerRating: await customerRatingOf(order.customerId),
  });
}

/**
 * Sifarişi növbəti uyğun sürücüyə keçirir (və ya sürücü yoxdursa gözləmə rejiminə salır).
 *
 * @param {string|ObjectId} orderId
 * @param {object} opts
 * @param {string} [opts.reason]          'TIMEOUT' | 'REJECTED' | 'DRIVER_OFFLINE' | 'START'
 * @param {boolean} [opts.onlyIfDue]      true olduqda yalnız vaxtı çatmış sifariş irəli keçir (worker üçün)
 * @param {string|ObjectId} [opts.expectDriverId]  yalnız cari təklif bu sürücüdədirsə irəli keçir (rədd üçün)
 */
async function advanceOffer(orderId, opts = {}) {
  const t0 = Date.now();
  const st = dstats.get();
  try {
    const r = await advanceOfferInner(orderId, opts, t0);
    if (r && r.expired) st.expired += 1;
    else if (r && r.advanced) { if (r.driverId) st.offered += 1; else st.noDriver += 1; }
    else if (r && r.lostRace) st.lostRace += 1;
    return r;
  } finally {
    const ms = Date.now() - t0;
    st.advances += 1;
    st.ms.total += ms;
    if (ms > st.maxMs) st.maxMs = ms;
  }
}

async function advanceOfferInner(orderId, { reason = 'START', onlyIfDue = false, expectDriverId = null } = {}, t0 = Date.now()) {
  let tm = t0;
  const lap = (stage) => { const n = Date.now(); dstats.add(stage, n - tm); tm = n; };
  const order = await Order.findById(orderId).lean();
  if (!order || order.status !== OrderStatus.SEARCHING_DRIVER) return { advanced: false };

  const now = new Date();
  if (onlyIfDue && order.dispatchDueAt && order.dispatchDueAt > now) return { advanced: false };
  if (expectDriverId && String(order.currentOfferDriverId) !== String(expectDriverId)) {
    return { advanced: false };
  }

  const settings = await getSettings();
  const cfg = dispatchConfig(settings);
  const deadline = order.searchDeadlineAt || addSeconds(new Date(order.createdAt), cfg.timeoutSeconds);
  if (deadline <= now) return expireOrder(order._id);

  // Növbəti sürücünü seçib atomik kilidləyirik. Ləğvə çox az qalıbsa, təklif göndərmirik.
  lap('load');
  let next = null;
  let offerExpiresAt = null;
  if (deadline - now >= MIN_OFFER_MS) {
    offerExpiresAt = earliest(addSeconds(now, cfg.offerSeconds), deadline);
    const [plng, plat] = order.pickup.coordinates;
    const rejectedIds = order.rejectedDriverIds || [];
    // 1-ci tur: heç vaxt təklif almamış sürücülər. 2-ci tur (1-ci turda heç kim tapılmadısa): təklifi qaçırmış
    // sürücülər yenidən sınanır (soket qopması və s. səbəbindən təklif çatmamış ola bilər); rədd edənlər və
    // təklifi indicə bitən sürücü istisna olunur.
    const rounds = [
      [...(order.offeredToDriverIds || []), ...rejectedIds],
      [...rejectedIds, ...(order.currentOfferDriverId ? [order.currentOfferDriverId] : [])],
    ];
    // Hər turda əvvəl təzə/dəqiq koordinatlı sürücülər, tapılmasa ehtiyat (relaxed) axtarış: koordinatı 5 dəq-ə qədər
    // köhnə / GPS dəqiqliyi zəif, amma tətbiqi canlı olan sürücü (ekran sönülü, dayanıb). Əvvəl belə sürücü atlanırdı və
    // yeganə onlayn sürücü olsa belə sifariş ona yalnız təzə GPS ölçməsi gələndə (bəzən dəqiqələr sonra) çatırdı.
    // Sifarişin tələbləri: avadanlıq (uşaq oturacağı / heyvan) və "Evə gedirəm" filtri üçün təyinat
    const requiredEquipment = (order.options || []).filter((o) => EQUIPMENT_OPTIONS.includes(o));
    const [dropLng, dropLat] = (order.destination && order.destination.coordinates) || [];
    const dropoff = dropLat != null ? { lat: dropLat, lng: dropLng } : null;
    // PIN tələb edən sifariş yalnız PIN daxil edə bilən (yeni versiyalı) sürücü tətbiqinə təklif olunur
    const requirePin = Boolean(order.requirePin) || Boolean(settings.tripPinEnabled);
    // Uşaq rejimi: yalnız yüksək reytinqli, təcrübəli sürücülər
    const childMode = Boolean(order.childMode);
    // Premium sifariş yalnız adminin Premium təyin etdiyi sürücülərə gedir
    const premiumOnly = vehicleClass.premiumOnly(order.vehicleType, settings);
    const passes = [];
    for (const excludeIds of rounds) {
      passes.push(
        { excludeIds, relaxed: false, requiredEquipment, dropoff, requirePin, childMode, premiumOnly },
        { excludeIds, relaxed: true, requiredEquipment, dropoff, requirePin, childMode, premiumOnly }
      );
    }
    for (const pass of passes) {
      const candidates = await matchingService.findEligibleDrivers(plng, plat, pass);
      lap('find');
      for (const candidate of candidates) {
        if (await claimDriverForOffer(candidate.driver._id, order._id, offerExpiresAt, now)) {
          next = candidate;
          break;
        }
      }
      lap('claim');
      if (next) break;
    }
  }

  let update;
  if (next) {
    update = {
      $set: {
        currentOfferDriverId: next.driver._id,
        offerExpiresAt,
        searchDeadlineAt: deadline,
        dispatchDueAt: offerExpiresAt,
      },
      $addToSet: { offeredToDriverIds: next.driver._id },
      $inc: { dispatchSeq: 1 },
    };
    if (reason === 'REJECTED' && expectDriverId) update.$addToSet.rejectedDriverIds = expectDriverId;
  } else {
    // Uyğun sürücü yoxdur: təkrar cəhd (yeni sürücü online ola bilər) və ya son vaxtda ləğv.
    update = {
      $set: {
        currentOfferDriverId: null,
        offerExpiresAt: null,
        searchDeadlineAt: deadline,
        dispatchDueAt: earliest(addSeconds(now, cfg.retrySeconds), deadline),
      },
      $inc: { dispatchSeq: 1 },
    };
    if (reason === 'REJECTED' && expectDriverId) update.$addToSet = { rejectedDriverIds: expectDriverId };
  }

  // Optimistic lock: başqa proses artıq sifarişi irəli keçiribsə (dispatchSeq dəyişib), heç nə etmirik.
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: OrderStatus.SEARCHING_DRIVER,
      dispatchSeq: order.dispatchSeq ? order.dispatchSeq : { $in: [0, null] },
    },
    update,
    { new: true }
  );
  lap('update');
  if (!claimed) {
    if (next) await releaseDriverLock(next.driver._id, order._id);
    return { advanced: false, lostRace: true };
  }

  const previousDriverId = order.currentOfferDriverId;
  if (previousDriverId) {
    await releaseDriverLock(previousDriverId, claimed._id);
    notifyOfferEnded(previousDriverId, claimed._id, reason);
    if (reason === 'TIMEOUT') {
      driverIdle.noteMissedOffer(previousDriverId, claimed._id).catch((e) => logError('noteMissedOffer failed', e));
    }
  }

  if (next) {
    const offerPayload = buildOfferPayload(claimed, {
      // Yol məsafəsi bilinirsə o göstərilir (sürücü kartında "1.2 km" yol üzrədir), yoxsa kuş uçuşu
      distanceToPickupMeters: Math.round(next.roadDistanceMeters != null ? next.roadDistanceMeters : next.distanceMeters),
      etaToPickupSec: next.etaSeconds != null ? next.etaSeconds : null,
      queued: next.hasActiveOrder,
      now,
      customerRating: await customerRatingOf(claimed.customerId),
    });
    realtime.toDriver(next.driver._id, 'new_order', offerPayload);
    // Tətbiq arxa planda / ekran kilidli olsa belə tam ekran təklif üçün push (socket-ə əlavə kanal)
    pushService.sendOffer(next.driver._id, offerPayload).catch((e) => logError('push sendOffer failed', e));
  }

  lap('notify');
  return { advanced: true, order: claimed, driverId: next ? next.driver._id : null };
}

/** Yeni yaradılmış sifarişin ilk təklifini göndərir. */
function startDispatch(orderId) {
  return advanceOffer(orderId, { reason: 'START' });
}

/**
 * Sürücü sifarişi rədd edir (və ya təklifi ləğv edir). Yalnız cari təklif sahibi rədd edə bilər;
 * sifariş dərhal növbəti ən yaxın sürücüyə keçir.
 */
async function rejectOffer({ orderId, driver }) {
  const result = await advanceOffer(orderId, { reason: 'REJECTED', expectDriverId: driver._id });
  return { rejected: true, advanced: Boolean(result.advanced) };
}

/**
 * Sürücü offline oldu / bağlantısı kəsildi: onda gözləyən təklifləri 20 san gözləmədən növbəti sürücüyə keçirir.
 */
async function advanceOffersOfDriver(driverId, reason = 'DRIVER_OFFLINE') {
  const orders = await Order.find({
    status: OrderStatus.SEARCHING_DRIVER,
    currentOfferDriverId: driverId,
  })
    .select('_id')
    .lean();
  for (const { _id } of orders) {
    try {
      await advanceOffer(_id, { reason, expectDriverId: driverId });
    } catch (e) {
      logError(`advanceOffersOfDriver failed for order ${String(_id)}`, e);
    }
  }
  return orders.length;
}

/** Axtarış müddəti bitdi - heç bir sürücü qəbul etmədi: sifariş ləğv (EXPIRED) olunur. */
async function expireOrder(orderId, reason = 'NO_DRIVER_ACCEPTED') {
  const now = new Date();
  const previous = await Order.findOneAndUpdate(
    { _id: orderId, status: OrderStatus.SEARCHING_DRIVER },
    {
      $set: {
        status: OrderStatus.EXPIRED,
        cancelledAt: now,
        cancelReason: reason,
        cancelledBy: 'SYSTEM',
        currentOfferDriverId: null,
        offerExpiresAt: null,
        dispatchDueAt: null,
      },
      $inc: { version: 1, dispatchSeq: 1 },
    },
    { new: false }
  );
  if (!previous) return { expired: false };

  await OrderStatusHistory.create({
    orderId: previous._id,
    fromStatus: OrderStatus.SEARCHING_DRIVER,
    toStatus: OrderStatus.EXPIRED,
    actorRole: 'SYSTEM',
    reason,
  });

  await releaseDriverLock(previous.currentOfferDriverId, previous._id);
  // Sifariş gerçəkləşmədi: müştərinin promo kodu yanmamalıdır.
  await promoService.releasePromoForOrder(previous._id).catch((e) => logError('release promo failed', e));

  notifyOfferEnded(previous.currentOfferDriverId, previous._id, 'EXPIRED');
  if (previous.currentOfferDriverId) {
    driverIdle.noteMissedOffer(previous.currentOfferDriverId, previous._id).catch((e) => logError('noteMissedOffer failed', e));
  }
  const payload = { orderId: previous._id, status: OrderStatus.EXPIRED, reason };
  realtime.toCustomer(previous.customerId, 'order_status_changed', payload);
  realtime.toCustomer(previous.customerId, 'order_expired', payload);
  realtime.toOrder(previous._id, 'order_status_changed', payload);
  // Regional ofis görsün: müştəriyə zəng edib sürücünü əl ilə təyin edə bilər
  if (realtime.toAdminCity) {
    realtime.toAdminCity(previous.cityId || null, 'order_unassigned', {
      orderId: previous._id,
      pickupAddress: previous.pickupAddress || '',
      priceMinor: previous.pricingSnapshot && previous.pricingSnapshot.finalPriceMinor,
    });
  }
  return { expired: true };
}

/**
 * Worker tick: vaxtı çatmış sifarişləri işləyir (təklif bitib, təkrar cəhd vaxtıdır, ya da ümumi müddət bitib).
 * Dispatch sahələri olmayan köhnə sifarişlər də (dispatchDueAt boş) tutulur. Ən köhnələr əvvəl işlənir.
 */
/**
 * Sifarişi bu instansiya üçün qısa müddətə "sahiblənir" (çox instansiya rejimi). Bir neçə server eyni anda
 * vaxtı çatmış sifarişləri götürəndə hər sifarişi yalnız biri emal edir; dispatchSeq (optimistic lock) əlavə qorumadır.
 */
const DISPATCH_CLAIM_MS = Number(process.env.DISPATCH_CLAIM_MS || 2000);
async function claimDueOrder(orderId, now) {
  const res = await Order.updateOne(
    {
      _id: orderId,
      status: OrderStatus.SEARCHING_DRIVER,
      $or: [{ dispatchClaimUntil: null }, { dispatchClaimUntil: { $lte: now } }],
    },
    { $set: { dispatchClaimUntil: new Date(now.getTime() + DISPATCH_CLAIM_MS) } }
  );
  return (res.modifiedCount !== undefined ? res.modifiedCount : res.nModified) === 1;
}

/**
 * claim: true → çox instansiya rejimi (hər server dövrü işlədir, sifarişlər atomik bölüşdürülür).
 * partitions: bu serverin dispatch hissələri (utils/instances.partitionsFor). Verilibsə server yalnız öz
 *   hissələrinə baxır — 30 server eyni 100 sifariş üstündə yarışmır. Hissəsi "sahibsiz" qalan (instansiya
 *   sayı dəyişərkən) və RESCUE_MS-dən çox gecikmiş sifarişləri isə istənilən server xilas edir.
 * false → köhnə rejim (yalnız lider instansiya işlədir).
 */
const RESCUE_MS = Number(process.env.DISPATCH_RESCUE_MS || 5000);
async function processDueOrders(opts = {}) {
  const t0 = Date.now();
  try {
    return await processDueOrdersInner(opts);
  } finally {
    const st = dstats.get();
    const ms = Date.now() - t0;
    st.ticks += 1;
    if (ms > st.tickMaxMs) st.tickMaxMs = ms;
  }
}

async function processDueOrdersInner({ batchSize = 100, claim = false, partitions = null } = {}) {
  const now = new Date();
  const base = {
    status: OrderStatus.SEARCHING_DRIVER,
    $or: [{ dispatchDueAt: { $lte: now } }, { dispatchDueAt: null }],
  };
  let due;
  if (claim && Array.isArray(partitions)) {
    // Köhnə sifarişlərin hissəsi yoxdur (null) → 0-cı hissənin sahibi götürür
    const mine = partitions.includes(0) ? [...partitions, null] : partitions;
    const [own, late] = await Promise.all([
      Order.find({ ...base, dispatchPartition: { $in: mine } })
        .sort({ dispatchDueAt: 1 }).select('_id').limit(batchSize).lean(),
      Order.find({ status: OrderStatus.SEARCHING_DRIVER, dispatchDueAt: { $lte: new Date(now.getTime() - RESCUE_MS) } })
        .sort({ dispatchDueAt: 1 }).select('_id').limit(20).lean(),
    ]);
    const seen = new Set();
    due = [...own, ...late].filter((o) => {
      const k = String(o._id);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  } else {
    due = await Order.find(base).sort({ dispatchDueAt: 1 }).select('_id').limit(batchSize).lean();
  }

  // Çox instansiyada (hissəsiz rejimdə) hamı eyni siyahını alır: qarışdırırıq ki, serverlər eyni sifariş üstündə yarışmasın
  if (claim && !Array.isArray(partitions)) {
    for (let i = due.length - 1; i > 0; i -= 1) {
      const k = Math.floor(Math.random() * (i + 1));
      [due[i], due[k]] = [due[k], due[i]];
    }
  }

  { const st = dstats.get(); if (due.length > st.dueMax) st.dueMax = due.length; }
  let processed = 0;
  for (let i = 0; i < due.length; i += PROCESS_CONCURRENCY) {
    const chunk = due.slice(i, i + PROCESS_CONCURRENCY);
    await Promise.all(
      chunk.map(async ({ _id }) => {
        try {
          if (claim && !(await claimDueOrder(_id, now))) return;
          await advanceOffer(_id, { reason: 'TIMEOUT', onlyIfDue: true });
          processed += 1;
        } catch (e) {
          logError(`dispatch error for order ${String(_id)}`, e);
        }
      })
    );
  }
  return processed;
}

/**
 * Siqnalı kəsilmiş boş sürücülər — İKİ mərhələ (bax: driverPresence.service.js):
 *  1) driverLocationStaleSeconds (45 san) siqnal yoxdur → "bağlantı itib": sessiya açıq qalır, amma sifariş təklif
 *     olunmur, gözləyən təklif dərhal növbəti sürücüyə keçir, müştəri və admin onu onlayn görmür.
 *  2) driverDisconnectGraceSeconds (10 dəq) də keçib → tətbiq həqiqətən bağlanıb: sessiya bağlanır (OFFLINE).
 * Aktiv sifarişi olan sürücülərə toxunulmur (səfər zamanı GPS qısa müddət kəsilə bilər).
 */
// Server yenidən başlayanda bütün siqnallar "köhnədir" (server özü yox idi): tətbiqlər yenidən qoşulana qədər gözlənilir
const SWEEP_BOOT_MARGIN_MS = Number(process.env.SWEEP_BOOT_MARGIN_MS || 30_000);
const sweepStartedAt = Date.now();

async function sweepStaleDrivers({ now = Date.now(), upSince = sweepStartedAt } = {}) {
  const settings = await getSettings();
  const stale = presence.staleMs(settings);
  if (now - upSince < stale + SWEEP_BOOT_MARGIN_MS) return 0;
  if (live.uncertain(now)) return 0; // Redis cavab vermir: kimin canlı olduğu bilinmir, heç kimə toxunulmur
  const cutoff = new Date(now - stale);
  const lost = await markConnectionLost(cutoff, new Date(now));
  const closed = await closeLostSessions(new Date(now - presence.graceMs(settings)), new Date(now));
  return lost + closed;
}

/** Redis-də canlı olanları ayırır (Mongo vaxtı ~30 san gecikə bilər). Redis xətasında null. */
async function withoutAlive(ids, cutoffMs) {
  if (!ids.length || !live.ready()) return ids;
  try {
    const alive = await live.aliveSince(ids.map(String), cutoffMs);
    return ids.filter((id) => !alive.has(String(id)));
  } catch (_) {
    return null; // bu dövrdə qərar verilmir (səhvən kənarlaşdırmaqdan yaxşıdır)
  }
}

const ADMIN_LOST_PER_SEC = 100;
/** Admin paneli xəbərdar edilir; çox sürücüdə tədricən (göndərilən an bazadakı cari vəziyyət oxunur). */
function notifyAdminLost(ids) {
  for (let i = 0; i < ids.length; i += ADMIN_LOST_PER_SEC) {
    const part = ids.slice(i, i + ADMIN_LOST_PER_SEC);
    const send = () => part.forEach((id) => adminFeed.driverChanged(id, 'connection_lost'));
    if (i === 0) send();
    else setTimeout(send, (i / ADMIN_LOST_PER_SEC) * 1000).unref();
  }
}

async function markConnectionLost(cutoff, now) {
  // locationUpdatedAt = null: heç vaxt siqnal göndərməyib. Əvvəl belə sürücü süpürgəyə düşmürdü və tətbiq bağlansa da
  // həmişəlik "onlayn" qalırdı; onun üçün ölçü sessiyanın açıldığı vaxtdır.
  const filter = {
    isOnline: true,
    connectionLostAt: null,
    currentOrderId: null,
    $or: [
      { locationUpdatedAt: { $lt: cutoff } },
      { locationUpdatedAt: null, onlineSince: { $lt: cutoff } },
      { locationUpdatedAt: null, onlineSince: null },
    ],
  };
  const rows = await Driver.find(filter).select('_id').lean();
  const ids = await withoutAlive(rows.map((d) => d._id), cutoff.getTime());
  if (!ids || !ids.length) return 0;
  // Filtr təkrar yoxlanılır: arada siqnal gəlibsə bu sürücüyə toxunulmur
  await Driver.updateMany({ ...filter, _id: { $in: ids } }, { $set: { connectionLostAt: now } });
  console.log(`[presence] bağlantı itdi (${ids.length}): ${ids.slice(0, 20).map(String).join(', ')}${ids.length > 20 ? ' …' : ''}`);
  // Kütləvi kəsinti (operator / region): minlərlə sürücü eyni anda itir. Əvvəl hər biri üçün ayrıca sorğular lider
  // serveri ~45 san 90% CPU-da saxlayırdı (ölçülüb: 18 750 sürücü). İndi yalnız üzərində təklif olanlar emal edilir.
  const offered = await Order.find({ status: OrderStatus.SEARCHING_DRIVER, currentOfferDriverId: { $ne: null } })
    .select('currentOfferDriverId')
    .lean();
  const lostSet = new Set(ids.map(String));
  const affected = [...new Set(offered.map((o) => String(o.currentOfferDriverId)))].filter((id) => lostSet.has(id));
  for (const id of affected) {
    // eslint-disable-next-line no-await-in-loop
    await advanceOffersOfDriver(id, 'DRIVER_OFFLINE').catch((e) => logError('stale advance failed', e));
  }
  notifyAdminLost(ids);
  return ids.length;
}

async function closeLostSessions(graceCutoff, now) {
  const filter = { isOnline: true, currentOrderId: null, connectionLostAt: { $lt: graceCutoff } };
  const rows = await Driver.find(filter).select('_id').lean();
  const ids = await withoutAlive(rows.map((d) => d._id), graceCutoff.getTime());
  if (!ids || !ids.length) return 0;
  let closed = 0;
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const r = await Driver.updateOne({ ...filter, _id: id }, { $set: presence.offlineSet(presence.REASON.CONNECTION_LOST, now) });
    if (!(r.modifiedCount !== undefined ? r.modifiedCount : r.nModified)) continue; // siqnal elə indi qayıtdı
    closed += 1;
    live.remove(id).catch(() => {});
    realtime.toDriver(id, 'driver_offline', { reason: 'STALE_LOCATION', resumable: true });
    pushService.notifyConnectionLost(id).catch(() => {});
  }
  if (closed) console.log(`[presence] siqnal qayıtmadı, onlayn sessiya bağlandı: ${closed} sürücü`);
  return closed;
}

module.exports = {
  initialDispatchFields,
  startDispatch,
  advanceOffer,
  rejectOffer,
  advanceOffersOfDriver,
  expireOrder,
  processDueOrders,
  sweepStaleDrivers,
  getPendingOfferForDriver,
  releaseDriverLock,
  claimDriverForOffer,
  buildOfferPayload,
  dispatchConfig,
};