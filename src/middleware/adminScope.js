const mongoose = require('mongoose');
const { Driver, Order } = require('../models');
const { AppError } = require('../utils/errors');

/**
 * Admin səlahiyyət sahəsi.
 *  - Baş admin (User.adminCityId = null): bütün şəhərlər, bütün bölmələr.
 *  - Regional admin (User.adminCityId dolu): yalnız öz şəhərinin sürücüləri, onların sifarişləri,
 *    balans əməliyyatları və yazışmaları; əlavə bölmələri baş admin açır (PERMISSIONS). Ayarlar, tariflər, promo kodlar, sərnişinlər, şəhərlər, adminlər — yalnız baş admin.
 */
function scopeOf(req) {
  const cityId = req.user && req.user.adminCityId ? String(req.user.adminCityId) : null;
  return { isSuper: !cityId, cityId };
}

/** Yalnız baş admin. */
function requireSuperAdmin(req, res, next) {
  if (!scopeOf(req).isSuper) return next(new AppError('FORBIDDEN', 'Bu bölmə yalnız baş admin üçündür', 403));
  next();
}

/**
 * Sürücü sorğusu üçün filtr. Regional admin üçün həmişə öz şəhəri;
 * baş admin ?cityId= ilə süzə bilər (cityId=none → şəhəri olmayan sürücülər).
 */
function driverFilter(req, extra = {}) {
  const { isSuper, cityId } = scopeOf(req);
  if (!isSuper) return { ...extra, cityId: new mongoose.Types.ObjectId(cityId) };
  const q = req.query && req.query.cityId;
  if (q === 'none') return { ...extra, cityId: null };
  if (q && mongoose.isValidObjectId(q)) return { ...extra, cityId: new mongoose.Types.ObjectId(q) };
  return { ...extra };
}

const inScope = (req, driver) => {
  const { isSuper, cityId } = scopeOf(req);
  return isSuper || (driver && driver.cityId && String(driver.cityId) === cityId);
};

/**
 * Sürücünü yükləyir və adminin ona səlahiyyəti olduğunu yoxlayır.
 * Başqa şəhərin sürücüsü regional admin üçün "tapılmadı" kimi görünür (varlığı da sızmasın).
 */
async function loadDriverInScope(req, driverId, { allowDeleted = false } = {}) {
  if (!mongoose.isValidObjectId(String(driverId || ''))) throw new AppError('DRIVER_NOT_FOUND', 'Driver not found', 404);
  const driver = await Driver.findById(driverId);
  if (!driver || !inScope(req, driver)) throw new AppError('DRIVER_NOT_FOUND', 'Driver not found', 404);
  // Silinmiş sürücü üzərində əməliyyat olmaz (yalnız baxış: allowDeleted)
  if (driver.deletedAt && !allowDeleted) throw new AppError('DRIVER_NOT_FOUND', 'Driver not found', 404);
  return driver;
}

/** Regional admin üçün: öz şəhərindəki sürücülərin id-ləri (sifariş/tranzaksiya süzgəci üçün). */
async function scopedDriverIds(req) {
  const { isSuper } = scopeOf(req);
  if (isSuper) return null; // null → məhdudiyyət yoxdur
  return Driver.find(driverFilter(req)).distinct('_id');
}

/**
 * Sifarişi yükləyir; regional admin yalnız öz şəhərinin sürücüsünə təyin olunmuş sifarişə müdaxilə edə bilər.
 */
async function loadOrderInScope(req, orderId) {
  if (!mongoose.isValidObjectId(String(orderId || ''))) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
  const order = await Order.findById(orderId);
  if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
  if (scopeOf(req).isSuper) return order;
  // Sifarişin şəhəri adminin şəhəridirsə (sürücü tapılmasa da) görünür
  if (order.cityId && String(order.cityId) === scopeOf(req).cityId) return order;
  if (!order.driverId) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
  const n = await Driver.countDocuments(driverFilter(req, { _id: order.driverId }));
  if (!n) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
  return order;
}

/**
 * Sifariş sorğusu üçün səlahiyyət süzgəci. Regional admin: öz şəhərinin sürücülərinin sifarişləri
 * VƏ götürmə nöqtəsi öz şəhərində olan (sürücüsüz/cavabsız da) sifarişlər. Baş admin: null (məhdudiyyət yox).
 */
async function scopedOrderFilter(req) {
  const { isSuper, cityId } = scopeOf(req);
  if (isSuper) return null;
  const ids = await scopedDriverIds(req);
  return { $or: [{ driverId: { $in: ids } }, { cityId: new mongoose.Types.ObjectId(cityId) }] };
}

// ------------------------------------------------------------------ bölgə admininin bölmələri
/**
 * Baş admin hər bölgə admininə aşağıdakı bölmələri ayrıca açır / bağlayır (Adminlər → Düzəlt).
 * Əsas iş (öz bölgəsinin sifarişləri, sürücüləri, sənədləri, sürücü yazışması, ofis məlumatı) həmişə açıqdır.
 * Tarif, promo kod, reklam, ayarlar, adminlər, AYNA, kapasite bu siyahıda YOXDUR: heç vaxt bölgə admininə açılmır.
 */
const PERMISSIONS = ['customers', 'feedback', 'wallet', 'reports', 'news', 'intercity', 'map'];
const DEFAULT_PERMISSIONS = ['customers', 'feedback', 'wallet'];

function permissionsOf(user) {
  const list = user && user.adminPermissions;
  if (list === null || list === undefined) return [...DEFAULT_PERMISSIONS];
  return PERMISSIONS.filter((p) => Array.from(list).includes(p));
}
const can = (req, permission) => scopeOf(req).isSuper || permissionsOf(req.user).includes(permission);

const denied = (msg) => new AppError('FORBIDDEN', msg, 403);
const NO_PERMISSION = 'Bu bölmə sizə açıq deyil. Baş adminə müraciət edin';

/** Ayrıca router-lər üçün (ünvanlar, svetoforlar, radarlar, şəhərlərarası). */
const requirePermission = (permission) => (req, res, next) => next(can(req, permission) ? undefined : denied(NO_PERMISSION));

/**
 * /admin router-i: bölgə admini üçün İCAZƏ SİYAHISI. Siyahıda olmayan hər yol bağlıdır —
 * sabah əlavə olunan yeni bölmə də baş admin açıq şəkildə yazmayınca bölgə admininə görünmür.
 */
const CORE = null;
const REGION_ROUTES = [
  [/^(GET) \/(me|stats|live|maintenance|map|audit|audit-logs|cities)$/, CORE],
  [/^PATCH \/cities\/[^/]+$/, CORE], // yalnız öz ofisinin telefonu, ünvanı, iş saatı (route özü yoxlayır)
  [/^POST \/drivers\/[^/]+\/wallet\/top-up$/, 'wallet'],
  [/^GET \/wallet-transactions$/, 'wallet'],
  [/^\w+ \/(orders|drivers|documents|delete-requests)(\/.*)?$/, CORE],
  [/^POST \/users\/[^/]+\/(disable|enable)$/, CORE],
  [/^POST \/support\/broadcast$/, 'news'],
  [/^\w+ \/support(\/.*)?$/, CORE],
  [/^\w+ \/(customers|customer-support)(\/.*)?$/, 'customers'],
  [/^\w+ \/(ratings|complaints|issues)(\/.*)?$/, 'feedback'],
  [/^GET \/reports$/, 'reports'],
  [/^\w+ \/news(\/.*)?$/, 'news'],
];
function regionGate(req, res, next) {
  if (scopeOf(req).isSuper) return next();
  const path = (req.path || '/').toLowerCase().replace(/\/+$/, '') || '/';
  const line = `${req.method === 'HEAD' ? 'GET' : req.method} ${path}`;
  const rule = REGION_ROUTES.find(([re]) => re.test(line));
  if (!rule) return next(denied('Bu bölmə yalnız baş admin üçündür'));
  if (rule[1] && !can(req, rule[1])) return next(denied(NO_PERMISSION));
  return next();
}

module.exports = {
  PERMISSIONS, DEFAULT_PERMISSIONS, permissionsOf, can, requirePermission, regionGate,
  scopedOrderFilter, scopeOf, requireSuperAdmin, driverFilter, inScope, loadDriverInScope, scopedDriverIds, loadOrderInScope };
