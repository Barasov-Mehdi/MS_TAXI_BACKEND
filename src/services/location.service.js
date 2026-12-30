const crypto = require('crypto');
const { Driver, Customer } = require('../models');
const { getSettings } = require('./settings.service');
const { point, haversineMeters } = require('../utils/geo');
const realtime = require('../websocket/emitter');
const adminFeed = require('../websocket/adminFeed');
const { Order } = require('../models');
const live = require('./liveLocation.service');
const hotCache = require('./hotCache.service');
const presence = require('./driverPresence.service');

const { AppError, isWritesBlocked } = require('../utils/errors');

/** Koordinatları yoxlayır: NaN/aralıqdan kənar dəyər 2dsphere indeksini korlayır və sorğunu çökdürür. */
function parseCoordinates(payload) {
  const latitude = Number(payload && payload.latitude);
  const longitude = Number(payload && payload.longitude);
  if (
    payload == null ||
    payload.latitude == null ||
    payload.longitude == null ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  ) {
    throw new AppError('INVALID_LOCATION', 'Invalid coordinates', 400);
  }
  return { latitude, longitude };
}

/**
 * Konum yazısının maksimum gözləmə müddəti. Yük testi: səfərdəki sürücünün konum yeniləməsi həmin sürücünü dəyişən
 * transaction (qəbul / səfəri bitir) bitənə qədər WriteConflict ilə təkrar-təkrar gözləyirdi (orta ~4 san, 100+
 * toqquşma). Yüzlərlə belə yazı Mongo bağlantı hovuzunu doldururdu, transaction-ın özü isə bağlantı gözləyirdi →
 * qarşılıqlı kilid, bütün sorğular 15 san timeout. Konum hər 8–15 san yenidən gəlir: gecikən yazını atmaq təhlükəsizdir.
 */
const LOCATION_WRITE_MAX_MS = Number(process.env.LOCATION_WRITE_MAX_MS || 300);
/**
 * AUDIT PERF (pool izolyasiyası): eyni anda Mongo-ya gedən konum yazılarının sayı məhduddur. Yük testi (1 000 sürücü,
 * 3 000 açıq tətbiq, 3 sifariş/s): transaction kilidlərini gözləyən konum yazıları 50 bağlantılıq hovuzu doldururdu,
 * qəbul / səfəri bitir / yeni sifariş bağlantı gözləyirdi → P50 8.7 san, timeout-lar. Canlı konum Redis-dədir; Mongo
 * yazısı yalnız ehtiyat nüsxədir: limit dolubsa yazı bu dəfə atlanır, növbəti konumda yenidən cəhd olunur.
 */
const LOCATION_WRITE_MAX_INFLIGHT = Math.max(1, Number(process.env.LOCATION_WRITE_MAX_INFLIGHT || 8));
let inflightWrites = 0;
let skippedWrites = 0;
let busySkips = 0;
let lastSkipLogAt = 0;
function isWriteTimeout(e) {
  // 371: baza yazmağı müvəqqəti bağlayıb — canlı konum Redis-dədir, ehtiyat nüsxə növbəti dəfə yazılar
  return !!e && (isWritesBlocked(e) || e.code === 50 || e.codeName === 'MaxTimeMSExpired' || e.code === 112 || e.codeName === 'WriteConflict');
}
/** Yazı vaxtında bitmədisə atılır (false qaytarır), digər xətalar ötürülür. */
async function boundedWrite(query, { essential = false } = {}) {
  // essential: itirilə bilməyən yazı (Redis-siz rejimdə odometr) — limitə tabe deyil
  if (!essential && inflightWrites >= LOCATION_WRITE_MAX_INFLIGHT) {
    busySkips += 1;
    return false; // sorğu hələ göndərilməyib (mongoose query lazy-dir): bağlantı tutulmur
  }
  inflightWrites += 1;
  try {
    await (query && typeof query.maxTimeMS === 'function' ? query.maxTimeMS(LOCATION_WRITE_MAX_MS) : query);
    return true;
  } catch (e) {
    if (!isWriteTimeout(e)) throw e;
    skippedWrites += 1;
    const now = Date.now();
    if (now - lastSkipLogAt > 60_000) {
      lastSkipLogAt = now;
      console.warn(`[location] ${skippedWrites} konum yazısı ${LOCATION_WRITE_MAX_MS} ms-də bitmədiyi üçün atıldı (toqquşma); ${busySkips} yazı limit (${LOCATION_WRITE_MAX_INFLIGHT}) dolu olduğu üçün təxirə salındı`);
    }
    return false;
  } finally {
    inflightWrites -= 1;
  }
}

const MAX_FIX_AGE_MS = 60 * 60 * 1000;
const finiteOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/** Gələn konum paketini oxuyur (hər iki rejim üçün ortaq). */
function parseDriverPayload(payload) {
  const { latitude, longitude } = parseCoordinates(payload);
  const accuracy = finiteOrNull(payload.accuracy);
  const heading = finiteOrNull(payload.heading);
  const speed = finiteOrNull(payload.speed);
  let ts = payload.timestamp ? new Date(payload.timestamp) : new Date();
  if (Number.isNaN(ts.getTime())) ts = new Date();
  // Gələcəkdən gələn timestamp sonrakı bütün yeniləmələri "köhnə" saydırmasın.
  if (ts.getTime() > Date.now() + 60_000) ts = new Date();
  // Koordinatın yaşı: cihaz özü hesablayıb göndərir (fixAgeMs = göndərmə anı - GPS ölçmə anı), beləliklə
  // telefonun saatı serverdən fərqli olsa belə düzgün qalır. Köhnə tətbiq versiyası göndərmirsə, koordinat təzə sayılır.
  const fixAgeRaw = finiteOrNull(payload.fixAgeMs);
  const fixAgeMs = fixAgeRaw == null ? 0 : Math.min(Math.max(fixAgeRaw, 0), MAX_FIX_AGE_MS);
  return { latitude, longitude, accuracy, heading, speed, ts, fixAgeMs };
}

/** Odometr addımı etibarlıdırmı (sıçrayışlar və zəif GPS atılır). */
function odometerStep(prevCoords, latitude, longitude, accuracy) {
  if (!prevCoords || (prevCoords[0] === 0 && prevCoords[1] === 0)) return 0;
  const step = haversineMeters(prevCoords[1], prevCoords[0], latitude, longitude);
  if (step >= 5 && step <= 2000 && (accuracy == null || accuracy <= 50)) return Math.round(step);
  return 0;
}

/**
 * Konum qəbul edildikdən sonra: səfərdəki sürücünün konumu sərnişinə, odometr, növbə pəncərəsi.
 * addMeters(order, meters): odometri harada saxlamaq (Mongo və ya Redis) çağıran rejim bilir.
 */
/**
 * Canlı izləmənin dayandığı statuslar: bitmiş / ləğv olunmuş sifarişə konum göndərilmir. Sürücünün currentOrderId-si
 * bir neçə yüz ms köhnə qala bilər (keş, paralel transaction) — bu müddətdə əvvəlki müştəri sürücünü görməsin.
 */
const TRACKING_DONE = new Set(['COMPLETED', 'CANCELLED', 'EXPIRED', 'FAILED', 'SEARCHING_DRIVER']);

/** Sifariş bu sürücüyə aiddir və hələ canlı izlənir? (driverId sahəsi yoxdursa — köhnə keş qeydi — yalnız status) */
function isTrackable(order, driver) {
  if (!order || TRACKING_DONE.has(order.status)) return false;
  if (order.driverId && String(order.driverId) !== String(driver._id)) return false;
  return true;
}

/**
 * GPS sıçrayışı (server tərəfi): əvvəlki ölçmədən bu qədər sürətlə (m/san, ≈250 km/saat) və SPIKE_MIN_M-dən uzağa
 * "tullanan" ölçmə müştəriyə göndərilmir, koordinat yazılmır (sürücü canlı sayılır). Ardıcıl SPIKE_MAX_REJECTS
 * ölçmə eyni şeyi deyirsə, deməli əvvəlki nöqtə səhv idi — yeni yer qəbul olunur (sürücü "ilişib" qalmır).
 * Uzun fasilədən sonra (tunel, GPS itməsi) dt böyük olduğu üçün sürət aşağıdır və ölçmə normal qəbul olunur.
 */
const SPIKE_SPEED_MS = Number(process.env.GPS_SPIKE_SPEED_MS || 70);
const SPIKE_MIN_M = 150;
const SPIKE_MAX_REJECTS = 2;
const spikeRejects = new Map(); // driverId -> ardıcıl rədd sayı (soket bir instansiyaya bağlıdır)

function isSpike(driverId, prevCoords, prevTsMs, fix) {
  const id = String(driverId);
  if (!prevCoords || (prevCoords[0] === 0 && prevCoords[1] === 0) || !prevTsMs) {
    spikeRejects.delete(id);
    return false;
  }
  const d = haversineMeters(prevCoords[1], prevCoords[0], fix.latitude, fix.longitude);
  const dt = Math.max(1, (fix.ts.getTime() - prevTsMs) / 1000);
  if (d < SPIKE_MIN_M || d / dt <= SPIKE_SPEED_MS) {
    spikeRejects.delete(id);
    return false;
  }
  const n = (spikeRejects.get(id) || 0) + 1;
  if (n > SPIKE_MAX_REJECTS) {
    spikeRejects.delete(id);
    return false;
  }
  if (spikeRejects.size > 100000) spikeRejects.clear();
  spikeRejects.set(id, n);
  return true;
}

async function afterDriverLocation(driver, fix, settings, prevCoords, addMeters) {
  const { latitude, longitude, accuracy, heading, speed, ts, fixAgeMs } = fix;
  if (!driver.currentOrderId) return;
  // Yalnız lazım olan sahələr, BİR sorğu ilə.
  // Keşdən (hotCache): sifarişin statusu / təyinatı dəyişəndə bütün serverlərdə dərhal silinir
  const fetched = await hotCache.orderForLocation(driver.currentOrderId);
  const order = isTrackable(fetched, driver) ? fetched : null;
  // Faktiki yol (odometr): yalnız səfər zamanı, dəqiq GPS ilə və real hərəkətdə (sıçrayışlar atılır)
  if (order && order.status === 'TRIP_STARTED') {
    const step = odometerStep(prevCoords, latitude, longitude, accuracy);
    if (step) await addMeters(order, step);
  }
  if (order) {
    // Bir emit: sərnişinin şəxsi otağı + sifariş otağı (eyni soketə hadisə bir dəfə çatır, trafik 2 dəfə az)
    // fixAgeMs: GPS ölçməsinin serverə çatanda yaşı (cihaz saatından asılı deyil). Müştəri tətbiqi bununla
    // maşının animasiyasını gecikməyə görə düzəldir və köhnə koordinatla maşını "irəli qaçırmır".
    // accuracy / status əlavə sahələrdir (köhnə tətbiqlər tanımır, təsiri yoxdur): yeni müştəri tətbiqi zəif GPS-li
    // ölçməni yumşaq tətbiq edir, status ilə izləmə ekranı sifarişin vəziyyətini konumla eyni anda bilir.
    const payload = { orderId: order._id, latitude, longitude, heading, speed, accuracy, status: order.status, timestamp: ts, fixAgeMs: fixAgeMs || 0 };
    if (typeof realtime.toCustomerAndOrder === 'function') {
      realtime.toCustomerAndOrder(order.customerId, order._id, 'driver_location_updated', payload);
    } else {
      realtime.toCustomer(order.customerId, 'driver_location_updated', payload);
      realtime.toOrder(order._id, 'driver_location_updated', payload);
    }
  }
  const dest = order && order.status === 'TRIP_STARTED' && order.destination && order.destination.coordinates;
  const dist = Array.isArray(dest) ? haversineMeters(latitude, longitude, dest[1], dest[0]) : null;
  if (dist != null && dist <= settings.orderQueueActivationDistance) {
    realtime.toDriver(driver._id, 'queue_window_open', { distanceToDestinationMeters: dist });
  }
}

function applyToDriverObject(driver, fix, now, fixAt) {
  driver.location = point(fix.longitude, fix.latitude);
  driver.locationMeta = { accuracy: fix.accuracy, heading: fix.heading, speed: fix.speed, timestamp: fix.ts };
  driver.locationUpdatedAt = now;
  driver.locationFixAt = fixAt;
}

/* ------------------------------------------------------------------ */
/* Köhnə rejim: hər konum MongoDB-yə (Redis yoxdursa)                  */
/* ------------------------------------------------------------------ */

async function updateDriverLocationMongo(driver, fix) {
  // Köhnə / çox qeyri-dəqiq mövqe koordinatı dəyişmir, amma sürücünün "canlı" olduğunu göstərir:
  // əks halda sürücü tətbiq açıq olduğu halda 45 san sonra offline edilirdi.
  const touchAlive = async () => {
    const t = new Date();
    await boundedWrite(Driver.updateOne({ _id: driver._id }, { $set: { locationUpdatedAt: t } }));
    driver.locationUpdatedAt = t;
    return driver;
  };
  // Eyni (və ya daha köhnə) GPS ölçməsinin təkrarı (heartbeat) koordinatı və "təzəlik" vaxtını dəyişmir, yalnız canlılığı göstərir.
  if (driver.locationMeta && driver.locationMeta.timestamp && fix.ts <= driver.locationMeta.timestamp) {
    return touchAlive();
  }
  const settings = await getSettings();
  if (fix.accuracy != null && fix.accuracy > (settings.maxLocationAccuracyMeters || 80) * 3) {
    return touchAlive();
  }
  const prevTs = driver.locationMeta && driver.locationMeta.timestamp ? new Date(driver.locationMeta.timestamp).getTime() : null;
  if (isSpike(driver._id, driver.location && driver.location.coordinates, prevTs, fix)) return touchAlive();
  const now = new Date();
  const fixAt = new Date(now.getTime() - fix.fixAgeMs);
  const prevCoords = driver.location && driver.location.coordinates;
  // Atomik yeniləmə: tam sənədi save() etmirik ki, paralel dəyişikliklər (currentOrderId, isOnline) üstünə yazılmasın.
  await boundedWrite(Driver.updateOne(
    { _id: driver._id },
    {
      $set: {
        location: point(fix.longitude, fix.latitude),
        locationMeta: { accuracy: fix.accuracy, heading: fix.heading, speed: fix.speed, timestamp: fix.ts },
        locationUpdatedAt: now,
        locationFixAt: fixAt,
      },
    }
  ));
  applyToDriverObject(driver, fix, now, fixAt);
  adminFeed.driverLocation(driver); // admin panelin canlı xəritəsi
  await afterDriverLocation(driver, fix, settings, prevCoords, (order, meters) =>
    boundedWrite(Order.updateOne({ _id: order._id, status: 'TRIP_STARTED' }, { $inc: { tripMeters: meters } }), { essential: true }));
  return driver;
}

/* ------------------------------------------------------------------ */
/* Yeni rejim: canlı konum Redis-də, Mongo-ya 30 san-dən bir           */
/* ------------------------------------------------------------------ */

/**
 * Toplu yazma (miqyas üçün, istəyə bağlı): LOCATION_PERSIST_BATCH_MS > 0 olduqda sürücü konumları dərhal yox,
 * bu intervalda bir Driver.bulkWrite ilə yazılır (eyni sürücünün sonrakı yazısı əvvəlkini əvəz edir).
 * 100 000 onlayn sürücüdə 30 san-dən bir yazı ≈ saniyədə 3 300 ayrıca updateOne; toplu rejimdə ≈ saniyədə bir neçə
 * bulkWrite. Konum həmişə Redis-də canlıdır; Mongo yalnız admin / offline sweep / ehtiyat üçündür.
 * Default 1 san (yük testi, 30.12.2026: konum yazıları Mongo əməliyyatlarının böyük hissəsi idi). 0 = hər konum ayrıca yazılır.
 */
const PERSIST_BATCH_MS = Number(process.env.LOCATION_PERSIST_BATCH_MS || (process.env.NODE_ENV === 'test' ? 0 : 1000));
const PERSIST_BATCH_MAX = 1000;
const persistQueue = new Map(); // driverId -> { set, nowMs }
let persistTimer = null;
let persistFlushing = false;

async function flushPersistQueue() {
  if (persistFlushing || !persistQueue.size) return;
  persistFlushing = true;
  try {
    while (persistQueue.size) {
      const batch = [];
      for (const [id, v] of persistQueue) {
        batch.push([id, v]);
        persistQueue.delete(id);
        if (batch.length >= PERSIST_BATCH_MAX) break;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        await Driver.bulkWrite(
          batch.map(([id, v]) => ({ updateOne: { filter: { _id: id }, update: { $set: v.set } } })),
          { ordered: false }
        );
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(batch.map(([id, v]) => live.markPersisted(id, v.nowMs).catch(() => {})));
      } catch (e) {
        // Yazılmayanlar növbəti konum yeniləməsində yenidən növbəyə düşəcək (persistedAt yenilənmədi)
        console.error('[location] toplu yazı alınmadı:', e && e.message);
      }
    }
  } finally {
    persistFlushing = false;
  }
}

function startPersistBatching() {
  if (persistTimer || !(PERSIST_BATCH_MS > 0)) return;
  persistTimer = setInterval(() => { flushPersistQueue().catch(() => {}); }, PERSIST_BATCH_MS);
  if (persistTimer.unref) persistTimer.unref();
}

/** Bağlanarkən növbədə qalanları yazır (graceful shutdown). */
async function stopPersistBatching() {
  if (persistTimer) clearInterval(persistTimer);
  persistTimer = null;
  await flushPersistQueue().catch(() => {});
}

/** Mongo-ya konumu yazır (PERSIST_MS-dən bir). Toqquşmada atılır, növbəti dəfə yenidən cəhd olunur. */
async function persistToMongo(driverId, set, nowMs) {
  if (PERSIST_BATCH_MS > 0) {
    const key = String(driverId);
    const prev = persistQueue.get(key);
    persistQueue.set(key, { set: prev ? { ...prev.set, ...set } : set, nowMs });
    startPersistBatching();
    return;
  }
  const ok = await boundedWrite(Driver.updateOne({ _id: driverId }, { $set: set }));
  if (ok) await live.markPersisted(driverId, nowMs);
}

async function updateDriverLocationLive(driver, fix) {
  const id = String(driver._id);
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const prev = await live.get(id);
  const persist = live.shouldPersist(prev, nowMs);

  const docTs = driver.locationMeta && driver.locationMeta.timestamp ? new Date(driver.locationMeta.timestamp).getTime() : null;
  const lastTs = prev && prev.ts ? prev.ts : docTs;

  const touchAlive = async () => {
    if (prev) {
      await live.touch(id, nowMs, prev);
    } else {
      // Redis-də hələ yoxdur (yeni deploy / Redis yenidən başladı): Mongo-dakı son koordinat əsas götürülür ki,
      // dispatch-in ehtiyat (relaxed) axtarışı sürücünü görə bilsin.
      const c = driver.location && driver.location.coordinates;
      if (Array.isArray(c) && !(c[0] === 0 && c[1] === 0)) {
        const m = driver.locationMeta || {};
        await live.write(id, {
          lat: c[1],
          lng: c[0],
          accuracy: m.accuracy,
          heading: m.heading,
          speed: m.speed,
          ts: docTs,
          fixAt: driver.locationFixAt ? new Date(driver.locationFixAt).getTime() : null,
          updatedAt: nowMs,
        });
      }
    }
    if (persist) await persistToMongo(id, { locationUpdatedAt: now }, nowMs);
    driver.locationUpdatedAt = now;
    return driver;
  };

  if (lastTs && fix.ts.getTime() <= lastTs) return touchAlive();
  const settings = await getSettings();
  if (fix.accuracy != null && fix.accuracy > (settings.maxLocationAccuracyMeters || 80) * 3) return touchAlive();
  const spikePrev = prev ? [prev.lng, prev.lat] : driver.location && driver.location.coordinates;
  if (isSpike(id, spikePrev, lastTs, fix)) return touchAlive();

  const fixAtMs = nowMs - fix.fixAgeMs;
  const fixAt = new Date(fixAtMs);
  const prevCoords = prev ? [prev.lng, prev.lat] : driver.location && driver.location.coordinates;
  await live.write(id, {
    lat: fix.latitude,
    lng: fix.longitude,
    accuracy: fix.accuracy,
    heading: fix.heading,
    speed: fix.speed,
    ts: fix.ts.getTime(),
    fixAt: fixAtMs,
    updatedAt: nowMs,
  });
  if (persist) {
    await persistToMongo(id, {
      location: point(fix.longitude, fix.latitude),
      locationMeta: { accuracy: fix.accuracy, heading: fix.heading, speed: fix.speed, timestamp: fix.ts },
      locationUpdatedAt: now,
      locationFixAt: fixAt,
    }, nowMs);
  }
  applyToDriverObject(driver, fix, now, fixAt);
  adminFeed.driverLocation(driver);

  await afterDriverLocation(driver, fix, settings, prevCoords, async (order, meters) => {
    await live.addTripMeters(order._id, meters);
    if (persist) {
      // Toplanmış odometr Mongo-ya köçürülür (yazı alınmasa geri qaytarılır, itmir)
      const total = await live.takeTripMeters(order._id);
      if (total > 0) {
        const ok = await boundedWrite(Order.updateOne({ _id: order._id, status: 'TRIP_STARTED' }, { $inc: { tripMeters: total } }));
        if (!ok) await live.addTripMeters(order._id, total);
      }
    }
  });
  return driver;
}

async function updateDriverLocation(driver, payload) {
  if (!driver) throw new AppError('PROFILE_NOT_FOUND', 'Driver profile not found', 403);
  const fix = parseDriverPayload(payload);
  // Bağlantı itmişdisə / sessiya sistem tərəfindən bağlanmışdısa bərpa (adi halda əlavə sorğu yoxdur)
  await restorePresence(driver);
  if (live.ready()) {
    try {
      return await updateDriverLocationLive(driver, fix);
    } catch (e) {
      if (e instanceof AppError) throw e;
      // Redis müvəqqəti əlçatan deyil: bu konum köhnə yolla (Mongo) yazılır, heç nə itmir
    }
  }
  return updateDriverLocationMongo(driver, fix);
}

/** Xəta konum axınını pozmasın: bərpa növbəti siqnalda yenidən cəhd olunur. */
async function restorePresence(driver) {
  try {
    return await presence.onAlive(driver);
  } catch (e) {
    console.error('[presence] bərpa alınmadı', String(driver._id), e && e.message);
    return null;
  }
}

/**
 * Koordinatsız "tətbiq canlıdır" siqnalı: GPS hələ ölçmə verməyib (bina içi, qaraj). Koordinatın yaşı DƏYİŞMİR —
 * sifariş uyğunlaşdırması köhnə koordinatı təzə saymır; yalnız bağlantı canlı sayılır.
 */
const HEARTBEAT_PERSIST_MS = 20_000;
async function driverHeartbeat(driver) {
  if (!driver) throw new AppError('PROFILE_NOT_FOUND', 'Driver profile not found', 403);
  await restorePresence(driver);
  const now = new Date();
  if (live.ready()) {
    try {
      const prev = await live.get(driver._id);
      if (prev) await live.touch(driver._id, now.getTime(), prev);
      else await live.markAlive(driver._id, now.getTime());
    } catch (_) { /* aşağıdakı Mongo yazısı kifayətdir */ }
  }
  const last = driver.locationUpdatedAt ? new Date(driver.locationUpdatedAt).getTime() : 0;
  if (now.getTime() - last >= HEARTBEAT_PERSIST_MS) {
    const set = { locationUpdatedAt: now };
    // locationFixAt olmayan köhnə sənəddə "təzəlik" locationUpdatedAt-dan götürülür: heartbeat onu saxta təzələməsin
    if (!driver.locationFixAt) set.locationFixAt = new Date(last);
    await boundedWrite(Driver.updateOne({ _id: driver._id }, { $set: set }), { essential: true });
  }
}

// Yerində duran müştərinin eyni konumu hər ~30 san-dən bir (2dsphere indeksi ilə birlikdə) yenidən yazılırdı: 25 000 açıq
// tətbiqdə saniyədə ~800 lazımsız yazı. Konum 100 m-dən az dəyişibsə 2 dəqiqədə bir yazılır.
const CUSTOMER_PERSIST_MS = 2 * 60_000;
const CUSTOMER_MOVE_M = 100;
const customerSaved = new Map(); // customerId -> { at, lat, lng }

async function updateCustomerLocation(customer, payload) {
  if (!customer) throw new AppError('PROFILE_NOT_FOUND', 'Customer profile not found', 403);
  const { latitude, longitude } = parseCoordinates(payload);
  const location = point(longitude, latitude);
  const locationUpdatedAt = new Date();
  // Atomik yeniləmə: tam sənədi save() etmirik (həm daha yüngül, həm də paralel dəyişikliklərin üstünə yazmır).
  // customer həm mongoose sənədi (REST), həm də lean obyekt (soket) ola bilər.
  const key = String(customer._id);
  const saved = customerSaved.get(key);
  if (!saved || locationUpdatedAt - saved.at >= CUSTOMER_PERSIST_MS || haversineMeters(saved.lat, saved.lng, latitude, longitude) >= CUSTOMER_MOVE_M) {
    // Yazı atılıbsa (limit / vaxt) növbəti konumda yenidən cəhd olunur
    if (await boundedWrite(Customer.updateOne({ _id: customer._id }, { $set: { location, locationUpdatedAt } }))) {
      if (customerSaved.size > 100_000) customerSaved.clear();
      customerSaved.set(key, { at: locationUpdatedAt.getTime(), lat: latitude, lng: longitude });
    }
  }
  customer.location = location;
  customer.locationUpdatedAt = locationUpdatedAt;
  return customer;
}


// Xəritədə göstərmək üçün "köhnə" sayılan konum yaşı (sürücü tətbiqi bağlayıbsa görünməsin).
const NEARBY_MAX_AGE_MS = 3 * 60 * 1000;
const NEARBY_MAX_RESULTS = 12;
const NEARBY_MAX_RESULTS_WITH_BUSY = 20;

// Daxili sürücü id-si müştəriyə açılmasın: sabit, amma geri qaytarıla bilməyən qısa id.
function publicDriverId(id) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 12);
}

/**
 * Müştəri xəritəsi üçün yaxınlıqdakı sürücülər.
 *  - Standart (köhnə tətbiqlər): yalnız boş sürücülər.
 *  - includeBusy: true → aktiv sifarişi olan (məşğul) sürücülər də qaytarılır, hər birində `busy` bayrağı:
 *      busy: false → boş (xəritədə yaşıl), busy: true → sifarişdədir (xəritədə sarı).
 * Sürücünün şəxsi məlumatı (ad, nömrə, sifariş) qaytarılmır.
 *
 * Keş iki səviyyəlidir: (1) instansiyanın öz yaddaşı, (2) Redis — bütün serverlərin ortaq keşi. 15 server olsa
 * belə eyni ~500 m xana üçün nəticə NEARBY_CACHE_TTL_MS ərzində bir dəfə hesablanır.
 */
const NEARBY_CACHE_TTL_MS = Number(process.env.NEARBY_CACHE_TTL_MS || 6000);
const NEARBY_CACHE_MAX = 5000;
const nearbyCache = new Map(); // key -> { at, promise }

function nearbyCacheKey(lat, lng, radius, withBusy) {
  // ~500 m xana (0.005°). Yük testi: 150 m-lik xanada keş demək olar heç tutmurdu (4 000 açıq tətbiqdə Mongo doldu),
  // 500 m + 6 san ilə eyni yük rahat keçdi. Xəritədə sürücülərin öz koordinatı dəyişmir, yalnız axtarış mərkəzi yuvarlaqlaşır.
  const size = Number(process.env.NEARBY_CELL_DEG || 0.005);
  const cell = (v) => Math.round(v / size);
  return `${cell(lat)}:${cell(lng)}:${radius}:${withBusy ? 1 : 0}`;
}

/** Push rejimi üçün xana (bax: utils/nearbyCell.js — açar nearbyCacheKey ilə eynidir). */
const nearbyCell = (args) => require('../utils/nearbyCell').nearbyCell(args, nearbyCacheKey);

async function sharedNearby(key, args) {
  const cached = await live.sharedGet(`nb:${key}`);
  if (cached) return cached;
  const result = await findNearbyDriversUncached(args);
  live.sharedSet(`nb:${key}`, result, NEARBY_CACHE_TTL_MS);
  return result;
}

async function findNearbyDrivers(args = {}) {
  const lat = Number(args.latitude);
  const lng = Number(args.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return [];
  }
  if (!NEARBY_CACHE_TTL_MS) return findNearbyDriversUncached(args);
  const radiusKey = Math.round((Number(args.radiusM) || 3000) / 500) * 500;
  const withBusy = args.includeBusy === true || args.includeBusy === 'true' || args.includeBusy === 1;
  const key = nearbyCacheKey(lat, lng, radiusKey, withBusy);
  const now = Date.now();
  const hit = nearbyCache.get(key);
  if (hit && now - hit.at < NEARBY_CACHE_TTL_MS) return hit.promise;
  const promise = sharedNearby(key, args).catch((e) => {
    nearbyCache.delete(key);
    throw e;
  });
  if (nearbyCache.size >= NEARBY_CACHE_MAX) {
    // Köhnə qeydlər təmizlənir (Map daxiletmə sırasını saxlayır)
    for (const [k, v] of nearbyCache) {
      if (now - v.at >= NEARBY_CACHE_TTL_MS || nearbyCache.size >= NEARBY_CACHE_MAX) nearbyCache.delete(k);
      else break;
    }
  }
  nearbyCache.set(key, { at: now, promise });
  return promise;
}

/** Redis GEO ilə: koordinatlar canlıdır, Mongo-ya yalnız _id ilə status sorğusu gedir (coğrafi sorğu yox). */
async function findNearbyDriversLive(lat, lng, radius, withBusy) {
  const want = withBusy ? NEARBY_MAX_RESULTS_WITH_BUSY : NEARBY_MAX_RESULTS;
  const hits = await live.search(lng, lat, radius, want * 4);
  const cutoff = Date.now() - NEARBY_MAX_AGE_MS;
  const out = [];
  // Namizədlər məsafəyə görə sıralıdır: əvvəl ən yaxın hissə yoxlanılır, qalanı yalnız siyahı dolmayanda oxunur.
  // Əvvəl hər xana üçün 48–80 namizədin hamısı Redis + Mongo-dan oxunurdu, istifadə olunan isə 12–20 idi (yük testində
  // Mongo vaxtının ən böyük hissəsi). Nəticə eynidir.
  const first = Math.ceil(want * 1.5);
  for (let from = 0; from < hits.length && out.length < want; from = from ? hits.length : first) {
    const part = hits.slice(from, from ? hits.length : first);
    // eslint-disable-next-line no-await-in-loop
    const liveMap = await live.getMany(part.map((h) => h.id));
    const fresh = part.filter((h) => {
      const l = liveMap.get(h.id);
      return l && l.updatedAt != null && l.updatedAt >= cutoff && (l.fixAt == null || l.fixAt >= cutoff);
    });
    if (!fresh.length) continue;
    const q = { _id: { $in: fresh.map((h) => h.id) }, isOnline: true, connectionLostAt: null, isActive: true, isVerified: true, deletedAt: null };
    if (!withBusy) q.currentOrderId = null;
    // eslint-disable-next-line no-await-in-loop
    const rows = await Driver.find(q).select('_id currentOrderId').lean();
    const byId = new Map(rows.map((r) => [String(r._id), r]));
    fresh.forEach((h) => {
      if (out.length >= want || !byId.has(h.id)) return;
      const l = liveMap.get(h.id);
      out.push({
        id: publicDriverId(h.id),
        latitude: l.lat,
        longitude: l.lng,
        heading: l.heading,
        busy: !!byId.get(h.id).currentOrderId,
      });
    });
  }
  return out;
}

async function findNearbyDriversUncached({ latitude, longitude, radiusM, includeBusy } = {}) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return [];
  }
  const settings = await getSettings();
  const maxR = settings.maxDriverRadius || 5000;
  const radius = Math.min(Math.max(Number(radiusM) || 3000, 200), maxR);

  const withBusy = includeBusy === true || includeBusy === 'true' || includeBusy === 1;
  if (live.ready()) {
    try {
      const fromLive = await findNearbyDriversLive(lat, lng, radius, withBusy);
      // Boşdursa Mongo ilə də yoxlanılır (Redis yenidən qoşulanda konum hələ yalnız Mongo-da ola bilər)
      if (fromLive.length) return fromLive;
    } catch (_) {
      // Redis əlçatan deyil: köhnə yol (Mongo coğrafi sorğusu)
    }
  }
  const cutoff = new Date(Date.now() - NEARBY_MAX_AGE_MS);
  const query = {
    isOnline: true,
    connectionLostAt: null,
    isActive: true,
    isVerified: true,
    deletedAt: null,
    locationUpdatedAt: { $gte: cutoff },
    // Köhnə koordinatlı sürücü xəritədə görünməsin (köhnə sənədlərdə locationFixAt yoxdur - onlar üçün locationUpdatedAt)
    $and: [{ $or: [{ locationFixAt: { $gte: cutoff } }, { locationFixAt: null }] }],
    location: {
      $nearSphere: {
        $geometry: { type: 'Point', coordinates: [lng, lat] },
        $maxDistance: radius,
      },
    },
  };
  if (!withBusy) query.currentOrderId = null;

  const rows = await Driver.find(query)
    .select('location locationMeta currentOrderId')
    .limit(withBusy ? NEARBY_MAX_RESULTS_WITH_BUSY : NEARBY_MAX_RESULTS)
    .lean();

  return rows.map((d) => ({
    id: publicDriverId(d._id),
    latitude: d.location.coordinates[1],
    longitude: d.location.coordinates[0],
    heading: d.locationMeta ? d.locationMeta.heading : null,
    busy: !!d.currentOrderId,
  }));
}

/**
 * Sifariş otağına qoşulan (və ya yenidən qoşulan) müştəriyə sürücünün SON konumu dərhal.
 * Əvvəl soket bərpa olunanda müştəri sürücünün növbəti konumunu (dayanan maşında 15 san-ə qədər) gözləyirdi və
 * xəritədə köhnə yer qalırdı. Payload adi `driver_location_updated` ilə eynidir (timestamp ilə: müştəri onu
 * artıq aldığı daha təzə ölçmənin üstünə yazmır). Konum yoxdursa və ya sifariş izlənmirsə null.
 */
async function lastLocationPayload(order) {
  if (!order || !order.driverId || TRACKING_DONE.has(order.status)) return null;
  const now = Date.now();
  let lat = null;
  let lng = null;
  let meta = {};
  let fixAt = null;
  if (live.ready()) {
    try {
      const l = await live.get(order.driverId);
      if (l) {
        lat = l.lat;
        lng = l.lng;
        meta = { accuracy: l.accuracy, heading: l.heading, speed: l.speed, timestamp: l.ts ? new Date(l.ts) : null };
        fixAt = l.fixAt || l.updatedAt || null;
      }
    } catch (_) { /* Mongo-dan */ }
  }
  if (lat == null) {
    const d = await Driver.findById(order.driverId).select('location locationMeta locationFixAt locationUpdatedAt').lean();
    const c = d && d.location && d.location.coordinates;
    if (!Array.isArray(c) || (c[0] === 0 && c[1] === 0)) return null;
    [lng, lat] = c;
    meta = d.locationMeta || {};
    fixAt = d.locationFixAt ? new Date(d.locationFixAt).getTime() : d.locationUpdatedAt ? new Date(d.locationUpdatedAt).getTime() : null;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    orderId: order._id,
    latitude: lat,
    longitude: lng,
    heading: meta.heading ?? null,
    speed: meta.speed ?? null,
    accuracy: meta.accuracy ?? null,
    status: order.status,
    timestamp: meta.timestamp || (fixAt ? new Date(fixAt) : new Date(now)),
    fixAgeMs: fixAt ? Math.max(0, now - fixAt) : 0,
    snapshot: true,
  };
}

module.exports = {
  lastLocationPayload,
  _isSpike: isSpike,
  _isTrackable: isTrackable,
  _resetSpikes: () => spikeRejects.clear(),
  updateDriverLocation, driverHeartbeat, updateCustomerLocation, findNearbyDrivers, nearbyCell, stopPersistBatching, _flushPersistQueue: flushPersistQueue };
