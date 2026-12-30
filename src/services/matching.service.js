const { Driver, Order } = require('../models');
const { getSettings } = require('./settings.service');
const { effectiveDriverRadius } = require('../utils/driverRadius');
const { haversineMeters } = require('../utils/geo');
const { OrderStatus } = require('../utils/orderStatus');
const live = require('./liveLocation.service');
const dstats = require('../utils/dispatchStats');
const etaService = require('./eta.service');

function calculateScore(d, settings) {
  const wDist = settings.matchingWeightDistance ?? 0.45;
  const wRating = settings.matchingWeightRating ?? 0.3;
  const wOnline = settings.matchingWeightOnline ?? 0.1;
  const wPriority = settings.matchingWeightPriority ?? 0.1;
  const wActivePenalty = settings.matchingWeightActivePenalty ?? 0.05;
  const distScore = 1 / (1 + d.distanceMeters / 1000);
  const ratingScore = (d.ratingAvg || 0) / 5;
  const onlineScore = Math.min((d.onlineDurationSeconds || 0) / 3600, 1);
  const priorityScore = Math.min((d.priority || 0) / 10, 1);
  const activePenalty = d.hasActiveOrder ? 1 : 0;
  return (
    wDist * distScore +
    wRating * ratingScore +
    wOnline * onlineScore +
    wPriority * priorityScore -
    wActivePenalty * activePenalty
  );
}

/** Koordinatın GPS ölçmə vaxtı; köhnə sənədlərdə (locationFixAt yoxdur) locationUpdatedAt ilə əvəz olunur. */
function fixTimeOf(driver) {
  return driver.locationFixAt || driver.locationUpdatedAt || null;
}

/** Ehtiyat (relaxed) axtarışda qəbul olunan koordinat yaşı: ekran sönülü dayanan sürücüdə GPS az-az ölçür. */
function relaxedFixSeconds(settings) {
  return settings.driverFixRelaxedSeconds || 300;
}

/**
 * requireFreshFix: yalnız YENİ sifariş axtarışında true verilir. Heartbeat koordinatı dəyişmədən "canlı" göstərə bilər,
 * ona görə ölçmə yaşı ayrıca yoxlanılır.
 * relaxed: dəqiq/təzə koordinatlı sürücü tapılmayanda ehtiyat axtarış — koordinat 5 dəq-ə qədər köhnə və GPS dəqiqliyi
 *   zəif ola bilər (ekran sönülü, bina içində dayanan sürücü). Əvvəl belə sürücü ümumiyyətlə seçilmirdi və sifariş
 *   sürücü hərəkət edib təzə GPS ölçməsi gələnə qədər gözləyirdi (“gec təyin olunur” problemi).
 * forAccept: təklifi QƏBUL edərkən (order.service): sürücü artıq seçilib, mövqe/dəqiqlik yoxlanılmır
 *   (əks halda arxa planda GPS zəifləyəndə "Qəbul et" DRIVER_NOT_ELIGIBLE ilə rədd olunurdu).
 */
function driverCanTakeNewOrder(driver, settings, now = new Date(), { requireFreshFix = false, relaxed = false, forAccept = false } = {}) {
  if (!driver.isOnline || !driver.isActive || !driver.isVerified) return { ok: false, reason: 'NOT_AVAILABLE' };
  if (!forAccept) {
    const staleSec = settings.driverLocationStaleSeconds || 45;
    if (!driver.locationUpdatedAt || (now - new Date(driver.locationUpdatedAt)) / 1000 > staleSec) {
      return { ok: false, reason: 'STALE_LOCATION' };
    }
    if (requireFreshFix) {
      const fixAt = fixTimeOf(driver);
      const maxFixSec = relaxed ? relaxedFixSeconds(settings) : settings.driverFixMaxAgeSeconds || 60;
      if (!fixAt || (now - new Date(fixAt)) / 1000 > maxFixSec) return { ok: false, reason: 'STALE_FIX' };
    }
    const acc = driver.locationMeta && driver.locationMeta.accuracy;
    if (!relaxed && acc != null && acc > (settings.maxLocationAccuracyMeters || 80)) {
      return { ok: false, reason: 'BAD_ACCURACY' };
    }
  }
  if ((driver.walletBalanceMinor || 0) < (settings.minimumDriverBalance || 0) && !settings.negativeBalanceAllowed) {
    return { ok: false, reason: 'LOW_BALANCE' };
  }
  const queued = driver.queuedOrderIds || [];
  if (queued.length >= (settings.maxQueuedOrders || 1)) {
    return { ok: false, reason: 'QUEUE_FULL' };
  }
  if (!driver.currentOrderId) return { ok: true, queued: false };

  return { ok: true, requiresNearDestination: true };
}

/**
 * Sürücünün ƏN TƏZƏ yeri: Redis (canlı) → Mongo.
 * AUDIT (Dekabr 2026, E2E testi): növbəli sifarişin qəbulunda sürücü Mongo-dan oxunurdu, Mongo-ya isə konum
 * partiyalarla (onlarla saniyə gecikmə ilə) yazılır. Təklif canlı konumla (≤ 500 m) gəlir, qəbulda isə köhnə konum
 * (məs. 1.2 km) yoxlanırdı → NOT_NEAR_DESTINATION: növbəli sifariş praktik olaraq qəbul edilə bilmirdi.
 */
async function freshCoords(driver) {
  if (live.ready()) {
    try {
      const l = await live.get(driver._id);
      if (l && l.lat != null && l.lng != null) return [l.lng, l.lat];
    } catch (_) { /* Mongo-dan */ }
  }
  return driver.location && driver.location.coordinates;
}

async function distanceToCurrentDestination(driver) {
  if (!driver.currentOrderId) return null;
  const current = await Order.findById(driver.currentOrderId).lean();
  if (!current || current.status !== OrderStatus.TRIP_STARTED) return null;
  const coords = await freshCoords(driver);
  if (!Array.isArray(coords)) return null;
  const [dlng, dlat] = coords;
  const [olng, olat] = current.destination.coordinates;
  return haversineMeters(dlat, dlng, olat, olng);
}


/**
 * Bir neçə məşğul sürücünün cari təyinatına qalan məsafəsi — BİR Mongo sorğusu ilə (sürücü başına ayrıca yox).
 * Sürücü koordinatı: nearby-dən gələn sənəd (canlı yolda Redis koordinatı artıq üzərinə yazılıb).
 * Səfər başlamayıbsa (TRIP_STARTED deyil) dəyər null olur. Xəta olsa boş Map → ardıcıl köhnə yola düşülür.
 */
async function busyDistancesToDestination(drivers) {
  const out = new Map();
  if (!drivers.length) return out;
  try {
    const orders = await Order.find({ _id: { $in: drivers.map((d) => d.currentOrderId) } })
      .select('status destination').lean();
    const byId = new Map(orders.map((o) => [String(o._id), o]));
    drivers.forEach((d) => {
      const o = byId.get(String(d.currentOrderId));
      const c = d.location && d.location.coordinates;
      if (!o || o.status !== OrderStatus.TRIP_STARTED || !Array.isArray(c) || !o.destination) {
        out.set(String(d._id), null);
        return;
      }
      const [olng, olat] = o.destination.coordinates;
      out.set(String(d._id), haversineMeters(c[1], c[0], olat, olng));
    });
  } catch (_) { out.clear(); }
  return out;
}

/** Yol vaxtı ilə yenidən sıralanan ən yaxın boş sürücü sayı (bir matris sorğusu). */
const ETA_CANDIDATES = () => Math.min(Math.max(Number(process.env.ETA_CANDIDATES) || 6, 2), 20);
/** Götürmə nöqtəsinə yol vaxtı bundan çox olan sürücü siyahının sonuna keçir (0 → söndürülüb). */
const ETA_MAX_PICKUP_SECONDS = () => Number(process.env.ETA_MAX_PICKUP_SECONDS) || 0;

/**
 * Ən yaxın (kuş uçuşu) boş sürücüləri YOL VAXTINA görə yenidən sıralayır. Hər namizədə etaSeconds və
 * roadDistanceMeters əlavə olunur. ETA hesablanmasa (provayder söndürülüb / cavab vermir) sıralama dəyişmir.
 * Məşğul (növbəli) sürücülər həmişə boşlardan sonra qalır.
 */
async function rankByRoadEta(candidates, pickupLat, pickupLng) {
  if (!etaService.enabled() || !candidates.length) return candidates;
  const free = candidates.filter((c) => !c.hasActiveOrder);
  const busy = candidates.filter((c) => c.hasActiveOrder);
  const top = free.slice(0, ETA_CANDIDATES());
  // Ödənişli provayderdə tək namizəd üçün sorğu atılmır (seçim onsuz da birdir)
  if (!top.length || (top.length < 2 && etaService.provider() === 'mapbox')) return candidates;
  const origins = top.map((c) => ({ lat: c.driver.location.coordinates[1], lng: c.driver.location.coordinates[0] }));
  let etas = null;
  try {
    etas = await etaService.durationsToPickup(origins, { lat: pickupLat, lng: pickupLng });
  } catch (_) {
    etas = null;
  }
  if (!etas) return candidates;
  top.forEach((c, i) => {
    const r = etas[i];
    if (r) {
      c.etaSeconds = r.durationSec;
      if (r.distanceM != null) c.roadDistanceMeters = r.distanceM;
    }
  });
  const maxEta = ETA_MAX_PICKUP_SECONDS();
  const rank = (c) => {
    if (c.etaSeconds == null) return Number.MAX_SAFE_INTEGER; // ETA bilinmir: ETA-lı sürücülərdən sonra
    if (maxEta && c.etaSeconds > maxEta) return 1e12 + c.etaSeconds; // çox uzaq: ETA bilinənlərin sonunda
    return c.etaSeconds;
  };
  const sortedTop = top
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map((x) => x.c);
  return [...sortedTop, ...free.slice(top.length), ...busy];
}

// ---- Diaqnostika: sürücü niyə seçilmədi? (Heroku loglarında "[match]" ilə axtarın) ----
let lastDiagAt = 0;
async function logWhyNoCandidates(pickupLng, pickupLat, nearbyCount, skipped, excludeIds) {
  const t = Date.now();
  if (t - lastDiagAt < 10_000) return; // təkrar cəhd hər 3 san-dir, log spam olmasın
  lastDiagAt = t;
  try {
    const online = await Driver.find({ isOnline: true })
      .select('isActive isVerified location locationMeta locationUpdatedAt locationFixAt offerLockUntil currentOrderId queuedOrderIds walletBalanceMinor radiusMeters')
      .limit(20)
      .lean();
    const now = Date.now();
    const rows = online.map((d) => ({
      id: String(d._id),
      active: d.isActive,
      verified: d.isVerified,
      coords: d.location && d.location.coordinates,
      locAgeSec: d.locationUpdatedAt ? Math.round((now - new Date(d.locationUpdatedAt)) / 1000) : null,
      fixAgeSec: d.locationFixAt ? Math.round((now - new Date(d.locationFixAt)) / 1000) : null,
      accuracy: d.locationMeta && d.locationMeta.accuracy,
      lockedUntil: d.offerLockUntil,
      currentOrderId: d.currentOrderId,
      queued: (d.queuedOrderIds || []).length,
      balanceMinor: d.walletBalanceMinor,
      radiusMeters: d.radiusMeters,
      alreadyOffered: (excludeIds || []).map(String).includes(String(d._id)),
    }));
    console.log('[match] uyğun sürücü yoxdur', JSON.stringify({
      pickup: [pickupLng, pickupLat],
      nearSphereFound: nearbyCount,
      skipped,
      onlineDrivers: rows,
    }));
  } catch (e) {
    console.error('[match] diaqnostika xətası', e && e.message);
  }
}

/**
 * Sifarişə uyğun sürücüləri tapır və SIRALAYIR.
 * Sıralama: əvvəlcə boş sürücülər, sonra sifarişi bitirməyə yaxın olanlar; hər qrupda pickup-a ən yaxın birinci.
 * excludeIds - artıq təklif olunmuş və ya başqa sifarişdə təklif gözləyən sürücülər.
 * (calculateScore saxlanılıb, lakin dispatch sıralaması üçün istifadə olunmur: sifarişi ən yaxın sürücü almalıdır.)
 */
/**
 * "Evə gedirəm": sifarişin təyinatı sürücünü hədəfə ən azı minProgressPct faiz yaxınlaşdırmalıdır.
 * Filtr yoxdursa / ayar söndürülübsə həmişə true.
 */
function fitsDestinationFilter(driver, dropoff, settings) {
  const f = driver.destinationFilter;
  if (!settings.destinationFilterEnabled || !f || f.lat == null || f.lng == null) return true;
  // Vaxtı keçmiş filtr (destinationFilterMaxHours) dərhal nəzərə alınmır — planlayıcı onu bir dəqiqə ərzində silir
  // (services/destinationFilter.service.js). Burada import yoxdur: matching ↔ emitter dövri asılılığı olmasın.
  const maxH = Number(settings.destinationFilterMaxHours) > 0 ? Number(settings.destinationFilterMaxHours) : 3;
  if (f.setAt && Date.now() - new Date(f.setAt).getTime() > maxH * 3600 * 1000) return true;
  if (!dropoff || dropoff.lat == null || dropoff.lng == null) return false;
  const [dlng, dlat] = (driver.location && driver.location.coordinates) || [];
  if (dlat == null) return false;
  const fromDriver = haversineMeters(dlat, dlng, f.lat, f.lng);
  const fromDropoff = haversineMeters(dropoff.lat, dropoff.lng, f.lat, f.lng);
  const pct = Math.min(Math.max(Number(settings.destinationFilterMinProgressPct) || 20, 0), 90);
  // Hədəfə artıq çox yaxındırsa (≤ 1.5 km), hədəfdən uzaqlaşdırmayan istənilən sifariş uyğundur
  if (fromDriver <= 1500) return fromDropoff <= 1500;
  return fromDropoff <= fromDriver * (1 - pct / 100);
}

/** Sifarişin tələb etdiyi avadanlıq (uşaq oturacağı, heyvan) sürücüdə varmı. */
function hasEquipment(driver, required) {
  if (!required || !required.length) return true;
  const own = new Set((driver.equipment || []).map(String));
  return required.every((r) => own.has(r));
}

/** PIN tələb edən sifariş: sürücü tətbiqi PIN daxil edə bilən versiyadadırmı (versiya bilinmirsə — köhnə sayılır). */
function canEnterPin(driver, settings) {
  const minCode = Number(settings.pinMinDriverVersionCode) || 0;
  if (!minCode) return true;
  return (Number(driver.appVersionCode) || 0) >= minCode;
}

/**
 * Uşaq rejimi: yalnız etibarlı sürücü — reytinq ≥ childModeMinDriverRating və ən azı childModeMinDriverTrips qiymət
 * (yeni, hələ yoxlanmamış sürücüyə uşaq verilmir).
 */
function trustedForChild(driver, settings) {
  const minRating = Number(settings.childModeMinDriverRating);
  const minTrips = Number(settings.childModeMinDriverTrips);
  if (Number.isFinite(minRating) && minRating > 0 && !((driver.ratingAvg || 0) >= minRating)) return false;
  if (Number.isFinite(minTrips) && minTrips > 0 && !((driver.ratingCount || 0) >= minTrips)) return false;
  return true;
}

/** Köhnə yol: MongoDB coğrafi sorğusu (Redis yoxdursa). */
function nearbyCandidatesMongo(pickupLng, pickupLat, maxR, { excludeIds, now, fixCutoff, premiumOnly = false }) {
  return Driver.find({
    isOnline: true,
    isActive: true,
    isVerified: true,
    ...(premiumOnly ? { vehicleClass: 'premium' } : {}),
    ...(excludeIds.length ? { _id: { $nin: excludeIds } } : {}),
    $and: [
      // Başqa sifariş təklifi gözləyən (kilidli) sürücülər atlanır
      { $or: [{ offerLockUntil: null }, { offerLockUntil: { $lte: now } }] },
      // Köhnə koordinatlı sürücülər $nearSphere-in limit(50) nəticəsini doldurmasın (kod daxilindəki yoxlama əsasdır)
      { $or: [{ locationFixAt: { $gte: fixCutoff } }, { locationFixAt: null }] },
    ],
    location: {
      $nearSphere: {
        $geometry: { type: 'Point', coordinates: [pickupLng, pickupLat] },
        $maxDistance: maxR,
      },
    },
  }).limit(50);
}

/**
 * Yeni yol (yüksək yük): ən yaxın sürücülər Redis GEO-dan canlı koordinatla, sonra Mongo-dan yalnız _id ilə
 * status (onlayn / aktiv / təsdiqli / təklif kilidi). Mongo-da coğrafi sorğu yoxdur. Qaytarılan sənədlərin konum
 * sahələri canlı dəyərlə əvəzlənib (gate yoxlamaları və məsafə təzə koordinatla hesablanır).
 */
async function nearbyCandidatesLive(pickupLng, pickupLat, maxR, { excludeIds, now, fixSec, settings, premiumOnly = false }) {
  const nowMs = now.getTime();
  const staleMs = (settings.driverLocationStaleSeconds || 45) * 1000;
  const exclude = new Set((excludeIds || []).map(String));
  let fallback = null;
  // Əvvəl ən yaxın 150, hamısı məşğul/kilidli olsa genişləndirilir
  for (const count of [150, 1000]) {
    // eslint-disable-next-line no-await-in-loop
    const hits = await live.search(pickupLng, pickupLat, maxR, count);
    const ids = hits.map((h) => h.id).filter((id) => !exclude.has(id));
    // eslint-disable-next-line no-await-in-loop
    const liveMap = await live.getMany(ids);
    const fresh = ids.filter((id) => {
      const l = liveMap.get(id);
      return l && l.updatedAt != null && nowMs - l.updatedAt <= staleMs && (l.fixAt == null || nowMs - l.fixAt <= fixSec * 1000);
    });
    if (fresh.length) {
      // eslint-disable-next-line no-await-in-loop
      const eligible = {
        isOnline: true,
        isActive: true,
        isVerified: true,
        // Premium sifariş: süzgəc burada olmalıdır (aşağıda ən yaxın ≤ 70 seçilir, Premium onların arasına düşməyə bilər)
        ...(premiumOnly ? { vehicleClass: 'premium' } : {}),
        $or: [{ offerLockUntil: null }, { offerLockUntil: { $lte: now } }],
      };
      // İki addım: əvvəl yalnız "boş / məşğul" (kiçik cavab), sonra tam sənəd yalnız seçilən ≤ 70 sürücü üçün.
      // Yük testi (30.12.2026): sürücülərin çoxu səfərdə olanda hər axtarış 1000-ə qədər TAM sənəd oxuyurdu və
      // serverlərin CPU-sunu / yaddaşını bu doldururdu. Seçim qaydası dəyişməyib.
      // eslint-disable-next-line no-await-in-loop
      const light = await Driver.find({ _id: { $in: fresh }, ...eligible }).select('_id currentOrderId').lean();
      if (light.length) {
        const order = new Map(fresh.map((id, i) => [id, i]));
        const near = (x, y) => order.get(String(x._id)) - order.get(String(y._id));
        light.sort(near);
        // Boş sürücülər (50-yə qədər) + növbə üçün ən yaxın məşğullar (20-yə qədər), məsafəyə görə.
        // Əvvəl sadəcə ən yaxın 50 götürülürdü: sıx nöqtədə (hava limanı, mərkəz) onların çoxu məşğul olanda
        // bir az uzaqdakı boş sürücülər heç baxılmırdı və sifariş "sürücü yoxdur" deyə gözləyirdi.
        const picked = light.filter((d) => !d.currentOrderId).slice(0, 50)
          .concat(light.filter((d) => d.currentOrderId).slice(0, 20)).map((d) => d._id);
        // eslint-disable-next-line no-await-in-loop
        const top = await Driver.find({ _id: { $in: picked }, ...eligible }).lean();
        top.forEach((d) => live.overlay(d, liveMap.get(String(d._id))));
        top.sort(near);
        // Ən yaxınlar arasında boş sürücü yoxdursa və radiusda başqa sürücü də varsa axtarış genişləndirilir
        if (top.some((d) => !d.currentOrderId) || hits.length < count) return top;
        if (!fallback) fallback = top;
      }
    }
    if (hits.length < count) break; // radiusda başqa sürücü yoxdur
  }
  return fallback || [];
}

async function findEligibleDrivers(pickupLng, pickupLat, { excludeIds = [], relaxed = false, requiredEquipment = [], dropoff = null, requirePin = false, childMode = false, premiumOnly = false } = {}) {
  const settings = await getSettings();
  const maxR = settings.maxDriverRadius || 5000;
  const now = new Date();
  const fixSec = relaxed ? relaxedFixSeconds(settings) : settings.driverFixMaxAgeSeconds || 60;
  const fixCutoff = new Date(now.getTime() - fixSec * 1000);

  let nearby = null;
  if (live.ready()) {
    try {
      nearby = await nearbyCandidatesLive(pickupLng, pickupLat, maxR, { excludeIds, now, fixSec, settings, premiumOnly });
    } catch (_) {
      nearby = null; // Redis əlçatan deyil: köhnə yol
    }
  }
  // Redis-də namizəd yoxdursa Mongo ilə də yoxlanılır: Redis yenidən qoşulanda / açılışdan dərhal sonra sürücünün
  // konumu hələ yalnız Mongo-da ola bilər — "sürücü tapılmadı" yalnız hər iki mənbə boş olanda deyilir.
  if (!nearby || !nearby.length) nearby = await nearbyCandidatesMongo(pickupLng, pickupLat, maxR, { excludeIds, now, fixCutoff, premiumOnly });

  const candidates = [];
  const skipped = [];
  // Məşğul sürücülərin təyinata məsafəsi PARALEL hesablanır (əvvəl hər biri üçün ardıcıl Mongo sorğusu idi:
  // yük testində sürücü axtarışının ~2 san çəkməsinin əsas səbəbi). Yalnız növbə şərti yoxlanan sürücülər üçün.
  const toDestMap = await busyDistancesToDestination(nearby.filter((d) => d.currentOrderId));
  for (const driver of nearby) {
    const gate = driverCanTakeNewOrder(driver, settings, now, { requireFreshFix: true, relaxed });
    if (!gate.ok) {
      skipped.push({ driverId: String(driver._id), reason: gate.reason });
      continue;
    }

    const [dlng, dlat] = driver.location.coordinates;
    const dist = haversineMeters(dlat, dlng, pickupLat, pickupLng);
    // Admin həddləri daxilində (köhnə 500 m seçimləri minDriverRadius-a qaldırılır)
    const radius = effectiveDriverRadius(driver.radiusMeters, settings);
    if (dist > radius) {
      skipped.push({ driverId: String(driver._id), reason: 'OUT_OF_RADIUS', distM: Math.round(dist), radiusM: radius });
      continue;
    }
    if (premiumOnly && driver.vehicleClass !== 'premium') {
      skipped.push({ driverId: String(driver._id), reason: 'NOT_PREMIUM' });
      continue;
    }
    if (!hasEquipment(driver, requiredEquipment)) {
      skipped.push({ driverId: String(driver._id), reason: 'NO_EQUIPMENT' });
      continue;
    }
    if (childMode && !trustedForChild(driver, settings)) {
      skipped.push({ driverId: String(driver._id), reason: 'NOT_TRUSTED_FOR_CHILD', rating: driver.ratingAvg, trips: driver.ratingCount });
      continue;
    }
    if (requirePin && !canEnterPin(driver, settings)) {
      skipped.push({ driverId: String(driver._id), reason: 'APP_TOO_OLD_FOR_PIN' });
      continue;
    }
    if (!fitsDestinationFilter(driver, dropoff, settings)) {
      skipped.push({ driverId: String(driver._id), reason: 'DESTINATION_FILTER' });
      continue;
    }

    let hasActive = Boolean(driver.currentOrderId);
    if (gate.requiresNearDestination) {
      const toDest = toDestMap.has(String(driver._id)) ? toDestMap.get(String(driver._id)) : await distanceToCurrentDestination(driver);
      if (toDest == null || toDest > settings.orderQueueActivationDistance) {
        skipped.push({ driverId: String(driver._id), reason: 'BUSY_NOT_NEAR_DESTINATION', toDestM: toDest == null ? null : Math.round(toDest) });
        continue;
      }
      hasActive = true;
    }

    const onlineDurationSeconds = driver.onlineSince
      ? Math.max(0, (now - new Date(driver.onlineSince)) / 1000)
      : 0;

    const score = calculateScore(
      {
        distanceMeters: dist,
        ratingAvg: driver.ratingAvg,
        onlineDurationSeconds,
        priority: driver.priority,
        hasActiveOrder: hasActive,
      },
      settings
    );

    candidates.push({
      driver,
      distanceMeters: dist,
      score,
      hasActiveOrder: hasActive,
    });
  }

  // Şəhərlərarası səfərə az qalan / yolda olan sürücülərə adi sifariş göndərilmir (bir sorğu ilə)
  if (candidates.length) {
    // eslint-disable-next-line global-require
    const blocked = await require('./intercity/intercity.service').driversBlockedByIntercity(candidates.map((c) => c.driver._id), now);
    if (blocked.size) {
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        if (blocked.has(String(candidates[i].driver._id))) {
          skipped.push({ driverId: String(candidates[i].driver._id), reason: 'INTERCITY_SOON' });
          candidates.splice(i, 1);
        }
      }
    }
  }

  // AYNA tələbi olan bölgədə sənədsiz sürücüyə təklif getmir (qayda sönükdürsə sorğu yoxdur)
  if (candidates.length) {
    // eslint-disable-next-line global-require
    const [permits, cities] = [require('./ayna/permits'), require('./city.service')];
    if (permits.isActive(settings)) {
      const city = await cities.cityForPoint(pickupLat, pickupLng);
      const noPermit = await permits.blockedForOrder(candidates.map((c) => c.driver), city && city.id, settings);
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        if (noPermit.has(String(candidates[i].driver._id))) {
          skipped.push({ driverId: String(candidates[i].driver._id), reason: 'NO_PERMIT' });
          candidates.splice(i, 1);
        }
      }
    }
  }

  // Yük testi / kapasite ekranı üçün: namizəd niyə atlandı (sayğac, ucuz)
  if (!candidates.length) {
    if (!nearby.length) dstats.skip('NO_NEARBY');
    skipped.forEach((x) => dstats.skip(x.reason));
  }
  // Diaqnostika yalnız ehtiyat (relaxed) axtarış da boş qalanda: hər iki mərhələdə log yazılmasın
  if (!candidates.length && relaxed) {
    await logWhyNoCandidates(pickupLng, pickupLat, nearby.length, skipped, excludeIds);
  }

  candidates.sort((a, b) => {
    if (a.hasActiveOrder !== b.hasActiveOrder) return a.hasActiveOrder ? 1 : -1;
    return a.distanceMeters - b.distanceMeters;
  });
  // Ən yaxın boş sürücülər yol vaxtına görə yenidən sıralanır (dağ/çay olan bölgələrdə kuş uçuşu aldadıcıdır)
  return rankByRoadEta(candidates, pickupLat, pickupLng);
}

module.exports = {
  findEligibleDrivers,
  fitsDestinationFilter,
  hasEquipment,
  canEnterPin,
  trustedForChild,
  calculateScore,
  driverCanTakeNewOrder,
  distanceToCurrentDestination,
  rankByRoadEta,
};