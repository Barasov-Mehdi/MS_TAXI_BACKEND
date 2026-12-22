/**
 * Avtomatik tələb qiyməti (surge).
 *
 * Götürmə nöqtəsi ətrafında (autoSurgeRadiusMeters) son autoSurgeWindowMinutes ərzində yaradılıb hələ sürücü
 * axtarılan sifarişlərin sayı (tələb) ilə boş, onlayn, təzə mövqeli sürücülərin sayı (təklif) müqayisə olunur:
 *
 *   nisbət = (tələb + 1) / (təklif + 1)
 *   nisbət ≤ həd → ×1.0;  əks halda ×(1 + (nisbət − həd) × slope), ən çox autoSurgeMax, 0.1 addımla.
 *
 * DÜZƏLİŞ (canlı test: 2.00 → 2.20): müştərinin ÖZ axtarılan sifarişi də "tələb" sayılırdı. Yaxında boş sürücü
 * olmayanda müştəri ləğv edib yenidən sifariş verəndə öz sifarişi üzündən ×1.1 ödəyirdi. İndi:
 *  - qiyməti soruşan müştərinin öz sifarişləri tələbdən çıxılır;
 *  - surge yalnız BAŞQA müştərilərin ən azı autoSurgeMinDemand (default 3) axtarılan sifarişi olanda başlayır
 *    (kiçik şəhərdə bir-iki sifariş qiyməti qaldırmasın).
 *
 * Nəticə ~1 km xana üzrə 60 san keşlənir (sayılar keşlənir, çarpan hər müştəri üçün ayrıca hesablanır): qiymət
 * təklifi ilə sifariş arasında qiymət "atılmasın", eyni anda gələn sorğular bir hesablamanı paylaşsın.
 * Ayar söndürülüdürsə həmişə 1 qaytarılır (yalnız tarifin öz çarpanı qalır).
 */
const { Order, Driver } = require('../models');
const { getSettings } = require('./settings.service');
const { OrderStatus } = require('../utils/orderStatus');

const CACHE_TTL_MS = Number(process.env.SURGE_CACHE_TTL_MS || 60000);
const CACHE_MAX = 5000;
const EARTH_RADIUS_M = 6378100;
const cache = new Map(); // key -> { at, promise }

const cellKey = (lat, lng, radius) => `${Math.round(lat / 0.01)}:${Math.round(lng / 0.01)}:${radius}`;

/**
 * Saf funksiya (testlər üçün ayrıca): tələb/təklif → çarpan.
 * settings.autoSurgeMinDemand verilməyibsə (köhnə çağırışlar) minimum yoxdur; real ayarlarda default 3-dür.
 */
function multiplierFor(demand, supply, settings) {
  const minDemand = Math.max(0, Number(settings.autoSurgeMinDemand) || 0);
  if (Math.max(0, demand) < minDemand) return 1;
  const threshold = Number(settings.autoSurgeThreshold) || 1.5;
  const slope = Number(settings.autoSurgeSlope) || 0.25;
  const max = Math.max(1, Number(settings.autoSurgeMax) || 1.8);
  const ratio = (Math.max(0, demand) + 1) / (Math.max(0, supply) + 1);
  if (ratio <= threshold) return 1;
  const m = 1 + (ratio - threshold) * slope;
  return Math.min(max, Math.round(m * 10) / 10);
}

/** Xanadakı tələb (müştəriyə görə qruplaşdırılmış) və təklif sayları. */
async function compute(lat, lng, settings) {
  const radius = Number(settings.autoSurgeRadiusMeters) || 3000;
  const windowMs = (Number(settings.autoSurgeWindowMinutes) || 10) * 60 * 1000;
  const now = Date.now();
  const area = { $geoWithin: { $centerSphere: [[lng, lat], radius / EARTH_RADIUS_M] } };
  const staleSec = settings.driverLocationStaleSeconds || 45;
  const [groups, supply] = await Promise.all([
    Order.aggregate([
      {
        $match: {
          status: OrderStatus.SEARCHING_DRIVER,
          createdAt: { $gte: new Date(now - windowMs) },
          pickup: area,
        },
      },
      { $group: { _id: '$customerId', n: { $sum: 1 } } },
    ]),
    Driver.countDocuments({
      isOnline: true,
      connectionLostAt: null,
      isActive: true,
      isVerified: true,
      currentOrderId: null,
      locationUpdatedAt: { $gte: new Date(now - staleSec * 1000) },
      location: area,
    }),
  ]);
  const byCustomer = {};
  let demand = 0;
  (groups || []).forEach((g) => {
    byCustomer[String(g._id)] = g.n;
    demand += g.n;
  });
  return { demand, supply, byCustomer };
}

/**
 * Götürmə nöqtəsi üçün tələb çarpanı. Xəta olarsa 1 (qiymət heç vaxt surge hesablanmadığı üçün pozulmasın).
 * customerId verilsə həmin müştərinin öz axtarılan sifarişləri tələbdən çıxılır.
 * @returns {Promise<{multiplier:number, demand:number|null, supply:number|null}>}
 */
async function getDemandInfo(lat, lng, { customerId = null } = {}) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return { multiplier: 1, demand: null, supply: null };
  const settings = await getSettings();
  if (!settings.autoSurgeEnabled) return { multiplier: 1, demand: null, supply: null };
  const key = cellKey(la, ln, Number(settings.autoSurgeRadiusMeters) || 3000);
  const now = Date.now();
  let hit = cache.get(key);
  if (!hit || now - hit.at >= CACHE_TTL_MS) {
    const promise = compute(la, ln, settings).catch(() => null);
    if (cache.size >= CACHE_MAX) {
      for (const [k, v] of cache) {
        if (now - v.at >= CACHE_TTL_MS || cache.size >= CACHE_MAX) cache.delete(k);
        else break;
      }
    }
    hit = { at: now, promise };
    cache.set(key, hit);
  }
  const counts = await hit.promise;
  if (!counts) return { multiplier: 1, demand: null, supply: null };
  const own = customerId ? counts.byCustomer[String(customerId)] || 0 : 0;
  const demand = Math.max(0, counts.demand - own);
  return { multiplier: multiplierFor(demand, counts.supply, settings), demand, supply: counts.supply };
}

async function getDemandMultiplier(lat, lng, opts) {
  return (await getDemandInfo(lat, lng, opts)).multiplier;
}

function clearCache() {
  cache.clear();
}

module.exports = { getDemandInfo, getDemandMultiplier, multiplierFor, clearCache };
