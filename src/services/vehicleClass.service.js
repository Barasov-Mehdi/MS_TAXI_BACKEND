/**
 * Sürücü sinfi: Standart / Premium.
 *
 * Qayda:
 *  - Sinfi YALNIZ admin təyin edir (təsdiq zamanı avtomobilin markasına, modelinə və ilinə baxaraq; sonra dəyişə bilər).
 *  - Premium sifariş yalnız Premium sürücülərə təklif olunur.
 *  - Premium sürücü həm Premium, həm Standart sifariş alır.
 *  - Standart sürücü yalnız Standart sifariş alır. Sahəsi olmayan köhnə sənədlər Standart sayılır.
 *  - Köhnə tətbiqlərdən gələn "city" sifarişi Standart kimi paylanır.
 *
 * Ayar: premiumDispatchEnabled = false → əvvəlki davranış (bütün sinif sifarişləri hamıya gedir).
 */
const { Driver } = require('../models');
const { getSettings } = require('./settings.service');
const { normalizeVehicleType } = require('./pricing.service');
const { effectiveDriverRadius } = require('../utils/driverRadius');
const { haversineMeters } = require('../utils/geo');
const live = require('./liveLocation.service');

const STANDARD = 'standard';
const PREMIUM = 'premium';
const CLASSES = [STANDARD, PREMIUM];

const classOf = (driver) => (driver && driver.vehicleClass === PREMIUM ? PREMIUM : STANDARD);

/** Bu sifariş yalnız Premium sürücülərə getməlidir? */
function premiumOnly(vehicleType, settings) {
  return settings.premiumDispatchEnabled !== false && normalizeVehicleType(vehicleType) === PREMIUM;
}

// ---- "Yaxınlıqda Premium avtomobil varmı?" (qiymət sorğusu üçün) ----
// ~1 km xana üzrə yalnız YAXINDAKI boş Premium sürücülər oxunur və qısa müddət saxlanılır.
// Əvvəl hər proses 10 saniyədən bir bütün ölkənin siyahısını (5000 sənəd) yükləyirdi: yük testində (31.12.2026) qiymət sorğusu
// 25 ms-dən 286 ms-ə qalxmışdı, 5000-dən çox boş Premium olanda isə yaxındakı sürücü siyahıya düşməyə bilərdi.
const LIST_MS = 10_000;
const CELL_DEG = 0.01;
const CELL_MAX = 2000;
const NEAR_LIMIT = 200;
const MARGIN_M = 1500; // xananın yarısı (~700 m) + bazadakı konumun canlı konumdan gecikməsi
const EARTH_RADIUS_M = 6378100;
const cells = new Map(); // xana -> { at, promise }

async function loadFreePremium(lat, lng, settings) {
  // eslint-disable-next-line global-require
  const { driverCanTakeNewOrder } = require('./matching.service'); // dövri import olmasın
  const maxR = (Number(settings.maxDriverRadius) || 5000) + MARGIN_M;
  const docs = await Driver.find({
    vehicleClass: PREMIUM,
    isOnline: true,
    location: { $geoWithin: { $centerSphere: [[lng, lat], maxR / EARTH_RADIUS_M] } },
    isActive: true,
    isVerified: true,
    currentOrderId: null,
  })
    .select('vehicleClass isOnline isActive isVerified currentOrderId queuedOrderIds walletBalanceMinor radiusMeters location locationMeta locationUpdatedAt locationFixAt')
    .limit(NEAR_LIMIT)
    .lean();
  await live.overlayMany(docs);
  const now = new Date();
  return docs
    .filter((d) => driverCanTakeNewOrder(d, settings, now, { requireFreshFix: true, relaxed: true }).ok)
    .filter((d) => d.location && Array.isArray(d.location.coordinates))
    .map((d) => ({
      lng: d.location.coordinates[0],
      lat: d.location.coordinates[1],
      radius: effectiveDriverRadius(d.radiusMeters, settings),
    }));
}

function freePremium(lat, lng, settings) {
  const y = Math.round(lat / CELL_DEG);
  const x = Math.round(lng / CELL_DEG);
  const key = `${y}:${x}`;
  const hit = cells.get(key);
  if (hit && Date.now() - hit.at < LIST_MS) return hit.promise;
  const promise = loadFreePremium(y * CELL_DEG, x * CELL_DEG, settings);
  cells.delete(key); // yenilənən xana sıranın sonuna keçsin
  if (cells.size >= CELL_MAX) cells.delete(cells.keys().next().value);
  const entry = { at: Date.now(), promise };
  cells.set(key, entry);
  promise.catch(() => { if (cells.get(key) === entry) cells.delete(key); });
  return promise;
}

/** Xəta olsa true: yoxlama heç vaxt sifarişin qarşısını almır. */
async function premiumAvailable(lat, lng) {
  try {
    const settings = await getSettings();
    if (settings.premiumDispatchEnabled === false) return true;
    const drivers = await freePremium(Number(lat), Number(lng), settings);
    return drivers.some((d) => haversineMeters(d.lat, d.lng, lat, lng) <= d.radius);
  } catch (_) {
    return true;
  }
}

/** Testlər üçün. */
function _reset() { cells.clear(); }

module.exports = { STANDARD, PREMIUM, CLASSES, classOf, premiumOnly, premiumAvailable, _reset };
