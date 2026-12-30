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
// Hər qiymət sorğusunda axtarış edilmir: onlayn və boş Premium sürücülərin siyahısı hər prosesdə qısa müddət saxlanılır.
const LIST_MS = 10_000;
let list = null;
let listAt = 0;
let loading = null;

async function loadFreePremium(settings) {
  // eslint-disable-next-line global-require
  const { driverCanTakeNewOrder } = require('./matching.service'); // dövri import olmasın
  const docs = await Driver.find({ vehicleClass: PREMIUM, isOnline: true, isActive: true, isVerified: true, currentOrderId: null })
    .select('vehicleClass isOnline isActive isVerified currentOrderId queuedOrderIds walletBalanceMinor radiusMeters location locationMeta locationUpdatedAt locationFixAt')
    .limit(5000)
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

async function freePremium(settings) {
  if (list && Date.now() - listAt < LIST_MS) return list;
  if (!loading) {
    loading = loadFreePremium(settings)
      .then((r) => { list = r; listAt = Date.now(); return r; })
      .finally(() => { loading = null; });
  }
  return loading;
}

/** Xəta olsa true: yoxlama heç vaxt sifarişin qarşısını almır. */
async function premiumAvailable(lat, lng) {
  try {
    const settings = await getSettings();
    if (settings.premiumDispatchEnabled === false) return true;
    const drivers = await freePremium(settings);
    return drivers.some((d) => haversineMeters(d.lat, d.lng, lat, lng) <= d.radius);
  } catch (_) {
    return true;
  }
}

/** Testlər üçün. */
function _reset() { list = null; listAt = 0; loading = null; }

module.exports = { STANDARD, PREMIUM, CLASSES, classOf, premiumOnly, premiumAvailable, _reset };
