const { PricingRule } = require('../models');
const { haversineMeters } = require('../utils/geo');
const routeService = require('./route.service');

const VEHICLE_TYPES = ['basic', 'city', 'premium'];
// Köhnə adlar (əvvəlki versiyalardan qalan sifariş/tarif və köhnə müştəri tətbiqləri üçün)
const LEGACY_VEHICLE_TYPES = { bolt: 'premium' };

/** Gələn sinif adını cari ada çevirir (məs. köhnə ad -> 'premium'). Naməlum dəyər olduğu kimi qalır. */
function normalizeVehicleType(t) {
  const v = String(t || 'basic').trim().toLowerCase();
  return LEGACY_VEHICLE_TYPES[v] || v;
}

/**
 * Bir dəfəlik köçürmə (server açılanda, təkrar çağırmaq zərərsizdir):
 * DB-də köhnə sinif adı ilə qalmış tarif və sifarişləri yeni ada keçirir.
 */
async function migrateLegacyVehicleTypes() {
  const { Order } = require('../models');
  let changed = 0;
  for (const [oldName, newName] of Object.entries(LEGACY_VEHICLE_TYPES)) {
    const rules = await PricingRule.find({ vehicleType: oldName });
    for (const r of rules) {
      r.vehicleType = newName;
      if (r.name === `default-${oldName}`) r.name = `default-${newName}`;
      await r.save();
      changed += 1;
    }
    const a = await Order.updateMany({ vehicleType: oldName }, { $set: { vehicleType: newName } });
    const b = await Order.updateMany({ 'pricingSnapshot.vehicleType': oldName }, { $set: { 'pricingSnapshot.vehicleType': newName } });
    changed += (a.modifiedCount || 0) + (b.modifiedCount || 0);
  }
  if (changed) console.log(`[pricing] köhnə sinif adları yeniləndi: ${changed} qeyd`);
  if (changed) ruleCache.clear();
  return changed;
}
const DEFAULT_SPEED_KMH = 30;
// Marşrut məlum deyilsə: düz xətt × 1.3 (şəhər/kənd yolları üçün orta əyrilik)
const STRAIGHT_LINE_FACTOR = 1.3;
// Şəhər + magistral üçün orta sürətin real yuxarı həddi (müddət yoxlaması)
const MAX_PLAUSIBLE_SPEED_KMH = 100;

const vehicleFilter = (vt) => (vt === 'basic' ? { $or: [{ vehicleType: 'basic' }, { vehicleType: { $exists: false } }] } : { vehicleType: vt });

/**
 * Aktiv tarif. Sıra:
 *   1) götürmə nöqtəsinin bölgəsi (cityId) + sinif   2) ümumi tarif (cityId = null) + sinif
 *   3) sinfin tarifi heç yoxdursa: bölgənin, sonra ümumi 'basic'   4) istənilən ümumi tarif
 * Köhnə "city" sinfi bölgədə Standart kimi hesablanır. BAŞQA bölgənin tarifi heç vaxt götürülmür.
 */
async function loadActiveRule(vehicleType, cityId = null) {
  const latest = (filter) => PricingRule.findOne({ active: true, ...filter }).sort({ updatedAt: -1 });
  const steps = [];
  if (cityId) steps.push({ cityId, ...vehicleFilter(vehicleType) });
  if (cityId && vehicleType === 'city') steps.push({ cityId, ...vehicleFilter('basic') });
  steps.push({ cityId: null, ...vehicleFilter(vehicleType) }); // null: sahəsi olmayan köhnə tariflər də uyğun gəlir
  if (vehicleType !== 'basic') {
    if (cityId) steps.push({ cityId, ...vehicleFilter('basic') });
    steps.push({ cityId: null, ...vehicleFilter('basic') });
  }
  steps.push({ cityId: null });
  for (const f of steps) {
    // eslint-disable-next-line no-await-in-loop
    const rule = await latest(f);
    if (rule) return rule;
  }
  return null;
}

// Tarif hər qiymət sorğusunda / sifarişdə bazadan oxunurdu (sifariş başına 2 dəfə). Qısa keş: admin tarifi dəyişəndə
// bu prosesdə dərhal silinir, digər serverlərdə ən gec PRICING_CACHE_MS sonra yenilənir (ayarlar keşi kimi).
const PRICING_CACHE_MS = Number(process.env.PRICING_CACHE_MS || 5000);
const ruleCache = new Map(); // "cityId|vehicleType" -> { at, promise }
async function getActiveRule(vehicleType = 'basic', cityId = null) {
  const city = cityId ? String(cityId) : null;
  if (!(PRICING_CACHE_MS > 0)) return loadActiveRule(vehicleType, city);
  const key = `${city || ''}|${vehicleType}`;
  const hit = ruleCache.get(key);
  if (hit && Date.now() - hit.at < PRICING_CACHE_MS) return hit.promise;
  const promise = loadActiveRule(vehicleType, city);
  ruleCache.set(key, { at: Date.now(), promise });
  promise.catch(() => ruleCache.delete(key));
  return promise;
}

function invalidateRuleCache() {
  ruleCache.clear();
}

/**
 * Marşrutun məsafəsi və müddəti (sinxron, şəbəkəsiz yoxlama). Müştərinin göndərdiyi (Mapbox) dəyər
 * məntiqli hüdudlardadırsa qəbul edilir; əks halda düz xətt məsafəsindən təxmin edilir.
 * Hüdud genişdir: dağ yollarında (serpantin, körpü dolanbacı) yol düz xəttdən 3-4 dəfə uzun ola bilir.
 */
function resolveTripMetrics({ points, distanceMeters, durationMin }) {
  let straight = 0;
  for (let i = 1; i < points.length; i += 1) {
    straight += haversineMeters(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  const d = Number(distanceMeters);
  const okDistance = Number.isFinite(d) && d > 0 && d >= straight * 0.9 && d <= straight * 4 + 3000;
  const finalDistance = okDistance ? Math.round(d) : Math.round(straight * STRAIGHT_LINE_FACTOR);

  const t = Number(durationMin);
  // AUDIT: aşağı hədd yox idi → OSRM əlçatmaz olanda dəyişdirilmiş tətbiq 0.1 dəq göndərib dəqiqə haqqını sıfırlaya bilərdi.
  // Məsafəni MAX_PLAUSIBLE_SPEED_KMH-dan sürətli qət etmək mümkün deyil: belə müddət qəbul olunmur, təxmin götürülür.
  const minPlausibleMin = (finalDistance / 1000 / MAX_PLAUSIBLE_SPEED_KMH) * 60;
  const okDuration = Number.isFinite(t) && t > 0 && t <= 600 && t >= minPlausibleMin;
  const finalDuration = okDuration ? t : (finalDistance / 1000 / DEFAULT_SPEED_KMH) * 60;
  return { distanceMeters: finalDistance, durationMin: Math.round(finalDuration * 10) / 10, source: okDistance ? 'client' : 'estimate' };
}

/**
 * Əsas funksiya: əvvəl SERVERİN öz marşrutu (route.service, MAPBOX_TOKEN varsa), sonra sinxron yoxlama.
 * Tətbiqin km-i serverinkinə ±15% yaxındırsa tətbiqinki saxlanılır: müştərinin ekranda gördüyü km ilə
 * qiymətin km-i eyni olur. Fərq böyükdürsə serverin hesabı keçərlidir (saxta km ilə ucuz qiymət alınmasın).
 */
async function resolveTripMetricsAsync({ points, distanceMeters, durationMin }) {
  const server = await routeService.routeMetrics(points).catch(() => null);
  if (!server) return resolveTripMetrics({ points, distanceMeters, durationMin });
  const d = Number(distanceMeters);
  const closeDistance = Number.isFinite(d) && d > 0 && Math.abs(d - server.distanceMeters) <= server.distanceMeters * 0.15 + 150;
  const t = Number(durationMin);
  const closeDuration = Number.isFinite(t) && t > 0 && t <= Math.max(server.durationMin * 2, server.durationMin + 10)
    && t >= server.durationMin * 0.5;
  return {
    distanceMeters: closeDistance ? Math.round(d) : server.distanceMeters,
    durationMin: Math.round((closeDuration ? t : server.durationMin) * 10) / 10,
    source: closeDistance ? 'client' : 'server',
  };
}

/**
 * Band pricing: first matching band where distanceKm is in [fromKm, toKm).
 * Last band includes upper bound.
 */
function priceFromBands(distanceKm, rule) {
  if (!rule.bands || !rule.bands.length) {
    const distFare = Math.round((distanceKm * (rule.perKmMinor || 0)));
    return (rule.baseFareMinor || 0) + distFare;
  }
  const sorted = [...rule.bands].sort((a, b) => a.fromKm - b.fromKm);
  let fare = sorted[sorted.length - 1].fareMinor;
  for (const band of sorted) {
    const inclusiveMax = band.toKm;
    if (distanceKm >= band.fromKm && distanceKm < inclusiveMax) {
      fare = band.fareMinor;
      break;
    }
    if (distanceKm >= band.fromKm && distanceKm <= inclusiveMax && band === sorted[sorted.length - 1]) {
      fare = band.fareMinor;
    }
  }
  // example 3.4km -> band 3-4 = 240
  for (const band of sorted) {
    if (distanceKm >= band.fromKm && distanceKm <= band.toKm) {
      fare = band.fareMinor;
    }
  }
  // Son zolaqdan uzun səfər: hər əlavə km üçün perKmMinor (şəhərlərarası səfərlər sabit qiymətə getməsin).
  // Əvvəl son zolaq (məs. 5–1000 km) bütün uzun səfərlərə eyni qiyməti verirdi: 40 km = 5 km.
  const last = sorted[sorted.length - 1];
  const perKm = Number(rule.perKmMinor) || 0;
  if (perKm > 0 && Number.isFinite(last.toKm) && distanceKm > last.toKm) {
    fare = last.fareMinor + Math.round((distanceKm - last.toKm) * perKm);
  }
  return (rule.baseFareMinor || 0) + fare;
}

/**
 * Təhlükəli tarif / promo konfiqurasiyası barədə xəbərdarlıqlar (server açılışında və scripts/check-pricing.js).
 * Heç nəyi dəyişmir, yalnız siyahı qaytarır.
 */
async function auditPricingConfig() {
  const warnings = [];
  const rules = await PricingRule.find({ active: true }).lean();
  for (const r of rules) {
    const bands = [...(r.bands || [])].sort((a, b) => a.fromKm - b.fromKm);
    const last = bands[bands.length - 1];
    if (last && last.toKm - last.fromKm >= 20 && !(Number(r.perKmMinor) > 0)) {
      warnings.push(`Tarif "${r.name}" (${r.vehicleType}): son zolaq ${last.fromKm}–${last.toKm} km sabit ${(last.fareMinor / 100).toFixed(2)} AZN, km haqqı (perKmMinor) yoxdur → ${last.fromKm} km-dən uzun bütün səfərlər eyni qiymətədir`);
    }
    if (!bands.length && !(Number(r.perKmMinor) > 0)) {
      warnings.push(`Tarif "${r.name}" (${r.vehicleType}): zolaq da, km haqqı da yoxdur`);
    }
  }
  try {
    // eslint-disable-next-line global-require
    const { PromoCode } = require('../models');
    const free = await PromoCode.find({ active: true, $or: [{ freeTrip: true }, { discountType: 'FREE_TRIP' }] }).lean();
    for (const p of free) {
      warnings.push(`Promo "${p.code}" aktivdir: PULSUZ səfər verir (limit ${p.usageLimit == null ? 'yoxdur' : p.usageLimit}). Bilərəkdən deyilsə admin paneldən söndürün`);
    }
  } catch (_) { /* promo modeli yoxdur */ }
  return warnings;
}

function applyBounds(amount, rule, demandMultiplier = 1) {
  let v = amount;
  if (rule.minFareMinor != null) v = Math.max(v, rule.minFareMinor);
  if (rule.maxFareMinor != null) v = Math.min(v, rule.maxFareMinor);
  // Tarifin əl ilə çarpanı × avtomatik tələb çarpanı (surge.service)
  const surge = (rule.surgeMultiplier || 1) * cleanMultiplier(demandMultiplier);
  return Math.round(v * surge);
}

/** Etibarsız / 1-dən kiçik çarpan qiyməti endirməsin. */
function cleanMultiplier(m) {
  const n = Number(m);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 5) : 1;
}

/**
 * Yekun qiymət 10 qəpiyə yuvarlanır (ən yaxın): 1.88 → 1.90, 1.84 → 1.80, 1.85 → 1.90.
 * Bütün ekranlarda (müştəri, sürücü, admin) qiymət 0 ilə bitir; müştərinin ödədiyi = sürücünün gördüyü.
 * Addımı dəyişmək: PRICE_ROUND_MINOR (məs. 50 → 0.50 AZN, 1 → yuvarlama yoxdur).
 */
function roundStep() {
  const n = Number.parseInt(process.env.PRICE_ROUND_MINOR || '10', 10);
  return Number.isFinite(n) && n >= 1 ? n : 10;
}

/**
 * Bölgə endirimi olan qiymət də 0 ilə bitir, müştərinin xeyrinə AŞAĞI yuvarlanır: 2.45 → 2.40, 0.95 → 0.90.
 * (Ən yaxına yuvarlansaydı 1.00 ₼-də 5% itərdi: 0.95 → 1.00.)
 */
function roundDiscounted(minor) {
  const step = roundStep();
  const v = Math.max(0, Math.round(Number(minor) || 0));
  if (step <= 1 || v === 0) return v;
  return Math.max(step, Math.floor(v / step) * step);
}

function roundPrice(minor, step = roundStep()) {
  const v = Math.max(0, Math.round(Number(minor) || 0));
  if (step <= 1 || v === 0) return v;
  // Pulsuz olmayan gediş 0-a yuvarlanmasın
  return Math.max(step, Math.round(v / step) * step);
}

// ------------------------------------------------------------------ bölgə endirimi
let discountCache = { at: 0, promise: null };
function invalidateDiscountCache() { discountCache = { at: 0, promise: null }; }
async function activeDiscounts() {
  // eslint-disable-next-line global-require
  const { RegionDiscount } = require('../models');
  if (!RegionDiscount) return [];
  if (PRICING_CACHE_MS > 0 && discountCache.promise && Date.now() - discountCache.at < PRICING_CACHE_MS) return discountCache.promise;
  // Promise.resolve: Mongoose sorğusu iki dəfə gözlənilə bilməz ("Query was already executed"), keşdə əsl Promise saxlanılır
  const promise = Promise.resolve(RegionDiscount.find({ active: true }).lean());
  const entry = { at: Date.now(), promise };
  discountCache = entry;
  promise.catch(() => { if (discountCache === entry) invalidateDiscountCache(); });
  return promise;
}

/** Bu bölgə + sinif üçün indi işləyən ən böyük endirim; yoxdursa null. */
async function regionDiscountFor(vehicleType, cityId, now = new Date()) {
  const cls = vehicleType === 'premium' ? 'premium' : 'basic'; // köhnə "city" sinfi Standart sayılır
  const list = (await activeDiscounts()).filter((d) =>
    (!d.startDate || now >= new Date(d.startDate)) && (!d.endDate || now <= new Date(d.endDate))
    && (!(d.vehicleTypes || []).length || d.vehicleTypes.includes(cls))
    && (!(d.cityIds || []).length || (cityId && d.cityIds.some((c) => String(c) === String(cityId)))));
  if (!list.length) return null;
  const best = list.reduce((a, b) => (b.percent > a.percent ? b : a));
  return { id: best._id, percent: best.percent, payer: best.payer === 'driver' ? 'driver' : 'platform' };
}

/**
 * regionDiscount: verilməyib → indi aktiv olan axtarılır; verilib (sifarişin öz endirimi və ya null) → yalnız o işləyir.
 * promoPayer: promo endirimini kim ödəyir (platform | driver).
 */
async function calculateTripPrice({
  distanceMeters,
  durationMin = 0,
  stopCount = 0,
  vehicleType = 'basic',
  promoDiscountMinor = 0,
  demandMultiplier = 1,
  cityId = null,
  regionDiscount,
  promoPayer = 'driver',
}) {
  const rule = await getActiveRule(vehicleType, cityId);
  if (!rule) {
    const err = new Error('No active pricing rule');
    err.code = 'PRICING_NOT_CONFIGURED';
    err.status = 500;
    throw err;
  }
  const distanceKm = distanceMeters / 1000;
  const distanceFareMinor = priceFromBands(distanceKm, rule) - (rule.baseFareMinor || 0);
  const timeFareMinor = Math.round((durationMin || 0) * (rule.perMinuteMinor || 0));
  const stopFareMinor = Math.max(0, stopCount) * (rule.stopFeeMinor || 0);
  const raw = priceFromBands(distanceKm, rule) + timeFareMinor + stopFareMinor;
  const demand = cleanMultiplier(demandMultiplier);
  const surged = applyBounds(raw, rule, demand);
  const found = regionDiscount === undefined ? await regionDiscountFor(vehicleType, cityId) : regionDiscount;
  const region = found && Number(found.percent) > 0 ? found : null;
  // Əvvəl bölgə endirimi (tam qiymətin faizi, 10 qəpiyə aşağı yuvarlanır), sonra promo kod qalan məbləğdən
  const full = roundPrice(surged);
  const afterRegion = region ? Math.min(full, roundDiscounted(full * (1 - Math.min(90, Number(region.percent)) / 100))) : surged;
  const regionMinor = region ? full - afterRegion : 0;
  const promoMinor = Math.min(promoDiscountMinor || 0, afterRegion);
  const finalPriceMinor = (region ? roundDiscounted : roundPrice)(Math.max(0, afterRegion - promoMinor));
  // Göstərilən endirim = tam qiymət − ödənilən (yuvarlaqlaşdırma fərqi qəbzdə 1 qəpik kimi qalmasın)
  const discount = regionMinor + promoMinor > 0 ? Math.max(0, full - finalPriceMinor) : 0;
  const promoPaid = Math.max(0, full - regionMinor - finalPriceMinor);
  const platformDiscountMinor = (region && region.payer !== 'driver' ? regionMinor : 0)
    + (promoMinor > 0 && promoPayer === 'platform' ? promoPaid : 0);
  return {
    pricingRuleId: rule._id,
    pricingRuleVersion: rule.version,
    baseFareMinor: rule.baseFareMinor || 0,
    distanceFareMinor,
    timeFareMinor,
    stopFareMinor,
    vehicleType,
    waitingFareMinor: 0,
    discountMinor: discount,
    ...(region ? { regionDiscount: { id: region.id, percent: region.percent, payer: region.payer, amountMinor: regionMinor } } : {}),
    platformDiscountMinor,
    surgeMultiplier: Math.round((rule.surgeMultiplier || 1) * demand * 100) / 100,
    demandMultiplier: demand,
    finalPriceMinor,
    cancellationFeeMinor: rule.cancellationFeeMinor || 0,
  };
}

module.exports = {
  auditPricingConfig,
  calculateTripPrice,
  roundPrice,
  roundDiscounted,
  getActiveRule,
  invalidateRuleCache,
  invalidateDiscountCache,
  regionDiscountFor,
  priceFromBands,
  resolveTripMetrics,
  resolveTripMetricsAsync,
  VEHICLE_TYPES,
  normalizeVehicleType,
  migrateLegacyVehicleTypes,
};
