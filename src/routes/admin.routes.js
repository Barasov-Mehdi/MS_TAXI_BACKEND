const router = require('express').Router();
const mongoose = require('mongoose');
const Joi = require('joi');
const { authenticate, requireRoles, invalidateUserCache } = require('../middleware/auth');
const {
  PERMISSIONS, permissionsOf, can, regionGate,
  scopeOf, requireSuperAdmin, driverFilter, loadDriverInScope, scopedDriverIds, loadOrderInScope, scopedOrderFilter,
} = require('../middleware/adminScope');
const { ok, AppError } = require('../utils/errors');
const { getSettings, setSetting, settingError } = require('../services/settings.service');
const orderService = require('../services/order.service');
const { isActive } = require('../utils/orderStatus');
const walletService = require('../services/wallet.service');
const pushService = require('../services/push.service');
const vehicleClassService = require('../services/vehicleClass.service');
const dispatchService = require('../services/dispatch.service');
const supportService = require('../services/support.service');
const customerSupportService = require('../services/customerSupport.service');
const newsService = require('../services/news.service');
const appVersion = require('../services/appVersion.service');
const mapService = require('../services/map.service');
const cityService = require('../services/city.service');
const { publicUser } = require('../services/auth.service');
const presence = require('../services/driverPresence.service');
const { normalizePhone } = require('../utils/validators');
const views = require('../services/adminViews.service');
const { softDeleteDriver } = require('../services/driverAdmin.service');
const realtime = require('../websocket/emitter');
const adminFeed = require('../websocket/adminFeed');
const {
  Order, Driver, Customer, User, Complaint, OrderIssue, City, Rating, Vehicle, TripEarning,
  OrderStatusHistory, Message, DriverDeleteRequest, SupportThread, DriverDocument,
  PricingRule, RegionDiscount, PromoCode, WalletTransaction, AuditLog,
} = require('../models');

/**
 * Admin API.
 *  Baş admin (User.adminCityId = null)  → hər şey.
 *  Regional admin (User.adminCityId dolu) → yalnız öz şəhərinin sürücüləri, onların sifarişləri, balansı, yazışmaları.
 *  Səlahiyyət yoxlaması: middleware/adminScope.js
 */
router.use(authenticate, requireRoles('ADMIN'), regionGate);

async function audit(req, action, entityType, entityId, oldValue, newValue, reason) {
  await AuditLog.create({
    actorId: req.user._id,
    actorRole: 'ADMIN',
    action,
    entityType,
    entityId,
    oldValue,
    newValue,
    reason,
    ip: req.ip,
  });
}

function validated(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body || {}, { stripUnknown: true });
    if (error) return next(new AppError('VALIDATION_ERROR', error.details[0].message, 400));
    req.body = value;
    next();
  };
}

const objectId = Joi.string().hex().length(24);

// =============================================================== Mən (panel üçün)

/** Panel hansı bölmələri göstərəcəyini buradan bilir. */
router.get('/me', async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    ok(res, {
      user: publicUser(req.user),
      isSuperAdmin: isSuper,
      // null → hər şey (baş admin); siyahı → bölgə admininə açılan əlavə bölmələr
      permissions: isSuper ? null : permissionsOf(req.user),
      city: isSuper ? null : cityService.publicCity(await cityService.getCity(cityId)),
    });
  } catch (e) { next(e); }
});

/** İdarə paneli: əsas göstəricilər (regional admin üçün öz şəhəri). */
const ORDER_COUNT_CAP = Number(process.env.ADMIN_ORDER_COUNT_CAP || 10000);

/** Verilmiş sifariş id-lərindən adminin əhatəsinə düşənlər (Set<string>). */
async function scopedOrderIdSet(orderIds, scope) {
  const uniq = [...new Set((orderIds || []).filter(Boolean).map(String))];
  if (!uniq.length) return new Set();
  const rows = await Order.find({ $and: [{ _id: { $in: uniq } }, scope] }).select('_id').lean();
  return new Set(rows.map((r) => String(r._id)));
}

/** Açıq problemlərin sayı (regional admin: yalnız öz şəhərinin sifarişləri). Açıq problem sayı azdır. */
async function countOpenIssues(orderScope) {
  if (!orderScope || !Object.keys(orderScope).length) return OrderIssue.countDocuments({ status: 'OPEN' });
  const open = await OrderIssue.find({ status: 'OPEN' }).select('orderId').limit(5000).lean();
  const allowed = await scopedOrderIdSet(open.map((i) => i.orderId), orderScope);
  return open.filter((i) => allowed.has(String(i.orderId))).length;
}

router.get('/stats', async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    const dFilter = driverFilter(req, { deletedAt: null });
    const today = views.dayStartBaku();
    const ids = await scopedDriverIds(req); // null → hamısı
    const orderScope = (await scopedOrderFilter(req)) || {};
    const earnScope = ids ? { driverId: { $in: ids } } : {};
    const [
      driversTotal, driversOnline, driversPending, driversBlocked,
      ordersToday, completedToday, cancelledToday, activeNow, earnToday,
      unreadSupport, pendingDeletes, openIssues, searchingNow, expiredToday, docsPending,
    ] = await Promise.all([
      Driver.countDocuments(dFilter),
      Driver.countDocuments({ ...dFilter, isOnline: true, connectionLostAt: null }),
      Driver.countDocuments({ ...dFilter, isVerified: false, isActive: true }),
      Driver.countDocuments({ ...dFilter, isActive: false }),
      Order.countDocuments({ ...orderScope, createdAt: { $gte: today }, deletedAt: null }),
      Order.countDocuments({ ...orderScope, completedAt: { $gte: today }, status: { $in: ['COMPLETED', 'TRIP_COMPLETED', 'RATING_PENDING'] } }),
      Order.countDocuments({ ...orderScope, cancelledAt: { $gte: today } }),
      Order.countDocuments({ ...orderScope, status: { $in: ['DRIVER_ASSIGNED', 'DRIVER_ON_THE_WAY', 'DRIVER_HEADING_TO_CUSTOMER', 'DRIVER_ARRIVED', 'TRIP_STARTED'] } }),
      TripEarning.aggregate([
        { $match: { ...earnScope, completedAt: { $gte: today } } },
        { $group: { _id: null, gross: { $sum: '$grossMinor' }, commission: { $sum: '$commissionMinor' } } },
      ]),
      SupportThread.aggregate([
        { $match: isSuper ? {} : { cityId: new mongoose.Types.ObjectId(cityId) } },
        { $group: { _id: null, n: { $sum: '$unreadForAdmin' } } },
      ]),
      DriverDeleteRequest.countDocuments({ status: 'PENDING', ...(isSuper ? {} : { cityId: new mongoose.Types.ObjectId(cityId) }) }),
      countOpenIssues(orderScope),
      Order.countDocuments({ ...orderScope, status: 'SEARCHING_DRIVER' }),
      // Sifariş yarandıqdan ən çox bir neçə dəqiqə sonra EXPIRED olur: createdAt indeksli sahədir (updatedAt hər yazıda dəyişir)
      Order.countDocuments({ ...orderScope, status: 'EXPIRED', createdAt: { $gte: today } }),
      DriverDocument.distinct('driverId', { status: 'PENDING', ...(ids ? { driverId: { $in: ids } } : {}) }).then((l) => l.length),
    ]);
    // Son 7 gün (qrafik üçün)
    const weekStart = new Date(today.getTime() - 6 * 86400000);
    // AUDIT PERF: son 7 gün günlük xülasədən (bu gün canlı)
    const weekIds = earnScope && earnScope.driverId && earnScope.driverId.$in ? earnScope.driverId.$in : null;
    const dailyStats = require('../services/dailyStats.service');
    const week = (await dailyStats.aggregate({ from: weekStart, to: new Date(), driverIds: weekIds, by: 'day' }))
      .map(({ _id, trips, gross, commission }) => ({ _id, trips, gross, commission }))
      .sort((x, y) => (x._id < y._id ? -1 : 1));
    // Dövriyyə yalnız "Hesabatlar" açıq olanda görünür
    const showMoney = can(req, 'reports');
    ok(res, {
      drivers: { total: driversTotal, online: driversOnline, pending: driversPending, blocked: driversBlocked },
      orders: { today: ordersToday, completedToday, cancelledToday, activeNow },
      money: showMoney
        ? { grossToday: (earnToday[0] && earnToday[0].gross) || 0, commissionToday: (earnToday[0] && earnToday[0].commission) || 0 }
        : { grossToday: 0, commissionToday: 0, hidden: true },
      unreadSupport: (unreadSupport[0] && unreadSupport[0].n) || 0,
      unreadCustomerSupport: await customerSupportService.unreadForAdmin(scopeOf(req)).catch(() => 0),
      pendingDeleteRequests: pendingDeletes,
      openIssues,
      unassigned: { searchingNow, expiredToday },
      driversWithPendingDocs: docsPending,
      week: showMoney ? week : week.map((w) => ({ ...w, gross: 0, commission: 0 })),
    });
  } catch (e) { next(e); }
});

// =============================================================== Sifarişlər

const STATUS_GROUPS = {
  active: ['CREATED', 'SEARCHING_DRIVER', 'DRIVER_ASSIGNED', 'DRIVER_ON_THE_WAY', 'DRIVER_HEADING_TO_CUSTOMER', 'DRIVER_ARRIVED', 'TRIP_STARTED', 'QUEUED', 'DRIVER_FINISHING_CURRENT_TRIP', 'WAITING_FOR_ADMIN', 'DISPUTED'],
  // Sürücüsü olmayan: hələ axtarılır və ya heç kim tapılmayıb (ofis əl ilə təyin edə bilər)
  unassigned: ['SEARCHING_DRIVER', 'EXPIRED'],
  completed: ['COMPLETED', 'TRIP_COMPLETED', 'RATING_PENDING'],
  cancelled: ['CUSTOMER_CANCELLED', 'DRIVER_CANCELLED', 'ADMIN_CANCELLED', 'EXPIRED'],
};

const escRx = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Sifarişlər: ?group=active|unassigned|completed|cancelled | ?status=, ?driverId=, ?customerId=, ?from=&to= (ISO),
 * ?q= sifariş ID / müştəri və ya sürücü telefonu / adı, ?page=&limit=.
 * Regional admin: öz şəhərinin sürücülərinin sifarişləri + götürmə nöqtəsi öz şəhərində olanlar.
 */
router.get('/orders', async (req, res, next) => {
  try {
    const and = [];
    const q = {};
    if (req.query.group && STATUS_GROUPS[req.query.group]) q.status = { $in: STATUS_GROUPS[req.query.group] };
    else if (req.query.status) q.status = String(req.query.status);
    if (req.query.group === 'unassigned') q.driverId = null;
    // Silinmiş (yumşaq) sifarişlər standart olaraq göstərilmir: ?includeDeleted=1 ilə görünür
    if (req.query.includeDeleted !== '1') q.deletedAt = null;
    if (req.query.from || req.query.to) {
      q.createdAt = {};
      const f = new Date(req.query.from);
      const t = new Date(req.query.to);
      if (!Number.isNaN(f.getTime())) q.createdAt.$gte = f;
      if (!Number.isNaN(t.getTime())) q.createdAt.$lte = t;
    }
    if (req.query.q) {
      const text = String(req.query.q).trim().slice(0, 60);
      const id = views.oid(text);
      if (id) q._id = id;
      else if (text.length >= 2) {
        const rx = new RegExp(escRx(text), 'i');
        const phone = normalizePhone(text);
        const users = await User.find({
          role: { $in: ['CUSTOMER', 'DRIVER'] },
          $or: [{ firstName: rx }, { lastName: rx }, { username: rx }, { phone: rx }, ...(phone ? [{ phone }] : [])],
        }).select('_id').limit(500).lean();
        const uids = users.map((u) => u._id);
        const [cust, drv] = await Promise.all([
          Customer.find({ userId: { $in: uids } }).distinct('_id'),
          Driver.find({ userId: { $in: uids } }).distinct('_id'),
        ]);
        // AUDIT PERF: əvvəl $or-da indekssiz regex ('passenger.phone' / 'passenger.name') bütün sifarişləri skan
        // edirdi (700k-da 400k sənəd; il ərzində 12M → 10+ san). İndi hər budaq indeksdən istifadə edir: sərnişin
        // telefonu/adı yalnız "başqası üçün" sifarişləri saxlayan kiçik partial indekslərdə axtarılır.
        const branches = [{ customerId: { $in: cust } }, { driverId: { $in: drv } }];
        if (phone) branches.push({ 'passenger.forOther': true, 'passenger.phone': phone });
        branches.push({ 'passenger.forOther': true, 'passenger.name': rx });
        and.push({ $or: branches });
      }
    }
    if (req.query.customerId) q.customerId = views.oid(req.query.customerId);
    if (req.query.driverId) {
      q.driverId = (await loadDriverInScope(req, req.query.driverId, { allowDeleted: true }))._id;
    } else if (scopeOf(req).isSuper && req.query.cityId) {
      const cid = views.oid(req.query.cityId);
      and.push({ $or: [{ cityId: cid }, { driverId: { $in: await Driver.find(driverFilter(req)).distinct('_id') } }] });
    }
    const scope = await scopedOrderFilter(req);
    if (scope) and.push(scope);
    if (and.length) q.$and = and;
    const { skip, limit, page } = views.paging(req.query);
    // Milyonlarla sifarişdə dəqiq ümumi say hər səhifədə bütün uyğun sənədləri sayırdı: say ORDER_COUNT_CAP-də
    // dayanır (totalCapped: true → panel "10 000+" göstərə bilər). Səhifələmə bu həddə qədər işləyir.
    const [orders, counted] = await Promise.all([
      Order.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Order.countDocuments(q, { limit: ORDER_COUNT_CAP + 1 }),
    ]);
    const totalCapped = counted > ORDER_COUNT_CAP;
    const total = totalCapped ? ORDER_COUNT_CAP : counted;
    ok(res, { orders: await views.enrichOrders(orders), total, totalCapped, page, limit });
  } catch (e) { next(e); }
});

/**
 * Sifarişi SİL (yumşaq silmə). Bazadan əl ilə silmək əvəzinə bunu istifadə edin:
 * sənəd qalır (deletedAt qoyulur), admin siyahısında görünmür, sürücünün qazanc/statistikası pozulmur.
 * Aktiv sifarişdirsə əvvəlcə admin tərəfindən ləğv olunur.
 */
router.delete('/orders/:id', async (req, res, next) => {
  try {
    let order = await loadOrderInScope(req, req.params.id);
    if (!order.deletedAt) {
      if (isActive(order.status) && !['TRIP_COMPLETED', 'RATING_PENDING', 'DISPUTED', 'WAITING_FOR_ADMIN'].includes(order.status)) {
        order = await orderService.cancelOrder({ order, user: req.user, role: 'ADMIN', reason: req.body?.reason || 'Admin tərəfindən silindi' });
      }
      await Order.updateOne({ _id: order._id }, { $set: { deletedAt: new Date() } });
      await audit(req, 'ORDER_DELETE', 'Order', order._id, null, { deletedAt: true }, req.body?.reason);
    }
    ok(res, { deleted: true });
  } catch (e) { next(e); }
});

/** Silinmiş sifarişi geri qaytar. */
router.post('/orders/:id/restore', async (req, res, next) => {
  try {
    const order = await loadOrderInScope(req, req.params.id);
    await Order.updateOne({ _id: order._id }, { $set: { deletedAt: null } });
    await audit(req, 'ORDER_RESTORE', 'Order', order._id, null, null);
    ok(res, { restored: true });
  } catch (e) { next(e); }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    ok(res, { order: await loadOrderInScope(req, req.params.id) });
  } catch (e) { next(e); }
});

// GET /admin/orders/:id/receipt?lang=az → { fileName, mime, base64 } — müştəriyə verilən PDF qəbzin eynisi
router.get('/orders/:id/receipt', async (req, res, next) => {
  try {
    const receiptService = require('../services/receipt.service');
    const order = await loadOrderInScope(req, req.params.id);
    if (!receiptService.canHaveReceipt(order)) {
      throw new AppError('RECEIPT_NOT_AVAILABLE', 'Qəbz yalnız bitmiş səfər üçün verilir', 409);
    }
    const lang = ['az', 'ru', 'en', 'tr'].includes(String(req.query.lang)) ? String(req.query.lang) : 'az';
    const pdf = await receiptService.buildReceiptPdf({ order, driver: await receiptService.loadReceiptDriver(order), lang });
    res.set('Cache-Control', 'no-store');
    ok(res, { fileName: receiptService.receiptFileName(order), mime: 'application/pdf', base64: pdf.toString('base64') });
  } catch (e) { next(e); }
});

/** Sifarişin tam təfərrüatı: sürücü, müştəri, status tarixçəsi, reytinq, şikayətlər, problemlər, qazanc, çat. */
router.get('/orders/:id/details', async (req, res, next) => {
  try {
    const order = await loadOrderInScope(req, req.params.id);
    const o = order.toObject();
    const [enriched] = await views.enrichOrders([o]);
    const [history, rating, complaints, issues, earning, messages] = await Promise.all([
      OrderStatusHistory.find({ orderId: o._id }).sort({ createdAt: 1 }).lean(),
      Rating.findOne({ orderId: o._id }).lean(),
      Complaint.find({ orderId: o._id }).sort({ createdAt: -1 }).lean(),
      OrderIssue.find({ orderId: o._id }).sort({ createdAt: -1 }).lean(),
      TripEarning.findOne({ orderId: o._id }).lean(),
      Message.find({ orderId: o._id }).sort({ createdAt: 1 }).limit(200).lean().catch(() => []),
    ]);
    const drv = o.driverId ? await Driver.findById(o.driverId).select('userId').lean() : null;
    const driverUserId = drv ? String(drv.userId) : null;
    const chat = (messages || []).map((m) => ({
      _id: m._id,
      text: m.message,
      createdAt: m.createdAt,
      senderRole: driverUserId && String(m.senderId) === driverUserId ? 'DRIVER' : 'CUSTOMER',
    }));
    ok(res, { order: enriched, history, rating, complaints, issues, earning, messages: chat });
  } catch (e) { next(e); }
});

router.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const order = await loadOrderInScope(req, req.params.id);
    const updated = await orderService.cancelOrder({ order, user: req.user, role: 'ADMIN', reason: req.body.reason });
    await audit(req, 'ORDER_CANCEL', 'Order', order._id, null, updated.status, req.body.reason);
    ok(res, { order: updated });
  } catch (e) { next(e); }
});

router.post('/orders/:id/reassign', async (req, res, next) => {
  try {
    const order = await loadOrderInScope(req, req.params.id);
    // Yeni sürücü də adminin səlahiyyətində olmalıdır
    await loadDriverInScope(req, req.body.driverId);
    const updated = await orderService.adminReassign({
      order, newDriverId: req.body.driverId, adminUser: req.user, reason: req.body.reason,
    });
    await audit(req, 'ORDER_REASSIGN', 'Order', order._id, order.driverId, req.body.driverId, req.body.reason);
    ok(res, { order: updated });
  } catch (e) { next(e); }
});

// =============================================================== Sürücülər

/**
 * Sürücülər: ?status=pending|active|blocked|online|deleted, ?q= ad/telefon/nömrə nişanı,
 * ?cityId=<id>|none (yalnız baş admin), ?page=&limit=
 */
router.get('/drivers', async (req, res, next) => {
  try {
    const st = String(req.query.status || '');
    const q = driverFilter(req, { deletedAt: st === 'deleted' ? { $ne: null } : null });
    if (st === 'pending') Object.assign(q, { isVerified: false, isActive: true });
    if (st === 'active') Object.assign(q, { isVerified: true, isActive: true });
    if (st === 'blocked') q.isActive = false;
    // Avtomobil sinfi: premium | standard (sahəsi olmayan köhnə sürücülər Standart sayılır)
    if (req.query.vehicleClass === 'premium') q.vehicleClass = 'premium';
    if (req.query.vehicleClass === 'standard') q.vehicleClass = { $ne: 'premium' };
    // Bağlantısı itmiş sürücü (services/driverPresence) "onlayn" sayılmır: sifariş ala bilmir
    if (st === 'online' || req.query.online === '1') Object.assign(q, { isOnline: true, connectionLostAt: null });
    if (st === 'reconnecting') Object.assign(q, { isOnline: true, connectionLostAt: { $ne: null } });
    if (st === 'deleted' && !scopeOf(req).isSuper) throw new AppError('FORBIDDEN', 'Insufficient role', 403);
    if (req.query.q) {
      const text = String(req.query.q).trim().slice(0, 50);
      const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const phone = normalizePhone(text);
      const [users, vehicles] = await Promise.all([
        User.find({
          role: 'DRIVER',
          $or: [{ firstName: rx }, { lastName: rx }, { phone: rx }, { deletedPhone: rx }, ...(phone ? [{ phone }] : [])],
        }).distinct('_id'),
        Vehicle.find({ plateNumber: rx }).distinct('driverId'),
      ]);
      q.$or = [{ userId: { $in: users } }, { _id: { $in: vehicles } }];
    }
    const { skip, limit, page } = views.paging(req.query, 30);
    const [docs, total] = await Promise.all([
      Driver.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-fcmToken').lean(),
      Driver.countDocuments(q),
    ]);
    const info = await views.driverInfoMap(docs.map((d) => d._id));
    const drivers = docs.map((d) => ({ ...d, ...info.get(String(d._id)), _id: d._id }));
    ok(res, { drivers, total, page, limit });
  } catch (e) { next(e); }
});

router.get('/drivers/:id', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id, { allowDeleted: true });
    // Yalnız panelə lazım olan sahələr: əvvəl parol hash-i, sıfırlama kodu və sessiya id-si də (regional adminə belə) gedirdi
    await driver.populate('userId', 'firstName lastName phone deletedPhone email isActive createdAt avatarUrl avatarKey role');
    await driver.populate('cityId', 'name');
    ok(res, { driver });
  } catch (e) { next(e); }
});

/** Sürücü kartı: profil, avtomobil, statistika, son sifarişlər, reytinqlər, balans hərəkəti, silmə sorğusu. */
router.get('/drivers/:id/overview', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id, { allowDeleted: true });
    const d = driver.toObject();
    delete d.fcmToken;
    const [user, vehicle, city, totals, orders, ratings, transactions, deleteRequest, complaints] = await Promise.all([
      User.findById(d.userId).select('firstName lastName phone deletedPhone isActive createdAt').lean(),
      Vehicle.findOne({ driverId: d._id }).sort({ createdAt: -1 }).lean(),
      d.cityId ? City.findById(d.cityId).select('name').lean() : null,
      TripEarning.aggregate([
        { $match: { driverId: d._id } },
        { $group: { _id: null, trips: { $sum: 1 }, gross: { $sum: '$grossMinor' }, commission: { $sum: '$commissionMinor' } } },
      ]),
      Order.find({ driverId: d._id }).sort({ createdAt: -1 }).limit(15).lean(),
      Rating.find({ driverId: d._id }).sort({ createdAt: -1 }).limit(20).lean(),
      WalletTransaction.find({ driverId: d._id }).sort({ createdAt: -1 }).limit(20).lean(),
      DriverDeleteRequest.findOne({ driverId: d._id }).sort({ createdAt: -1 }).lean(),
      Complaint.countDocuments({ driverId: d._id }),
    ]);
    const customers = await views.customerInfoMap(ratings.map((r) => r.customerId));
    ok(res, {
      driver: d,
      user: user ? { ...user, phone: user.deletedPhone || user.phone } : null,
      vehicle: vehicle ? { ...vehicle, plateNumber: String(vehicle.plateNumber || '').replace(/#del\d+$/, '') } : null,
      city,
      stats: {
        trips: (totals[0] && totals[0].trips) || 0,
        grossMinor: (totals[0] && totals[0].gross) || 0,
        commissionMinor: (totals[0] && totals[0].commission) || 0,
        complaints,
      },
      orders: await views.enrichOrders(orders),
      ratings: ratings.map((r) => ({ ...r, customer: customers.get(String(r.customerId)) || null })),
      transactions,
      deleteRequest,
      documents: (await require('../services/document.service').listForDriver(d._id)).summary,
    });
  } catch (e) { next(e); }
});

router.patch('/drivers/:id', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id);
    const old = driver.toObject();
    // Yalnız icazə verilən sahələr: body-dən bakiye, cari sifariş, FCM token və s. dəyişdirilə bilməz
    // (bakiye üçün /wallet/top-up və /wallet/adjustment istifadə olunur - audit və idempotency ilə).
    const ALLOWED = ['isVerified', 'isActive', 'priority', 'radiusMeters'];
    for (const key of ALLOWED) {
      if (req.body[key] !== undefined) driver[key] = req.body[key];
    }
    // Avtomobil sinfi (Standart / Premium): Premium üçün avtomobil məlumatı olmalıdır
    if (req.body.vehicleClass !== undefined) {
      if (!vehicleClassService.CLASSES.includes(req.body.vehicleClass)) {
        throw new AppError('VALIDATION_ERROR', 'Sinif yalnız Standart və ya Premium ola bilər', 400);
      }
      if (req.body.vehicleClass === 'premium' && !driver.vehicleId && !(await Vehicle.exists({ driverId: driver._id }))) {
        throw new AppError('VEHICLE_REQUIRED', 'Əvvəlcə avtomobil məlumatlarını əlavə edin', 409);
      }
      driver.vehicleClass = req.body.vehicleClass;
    }
    // Şəhəri yalnız baş admin dəyişə bilər (regional admin sürücünü başqa ofisə "ötürə" bilməz)
    if (req.body.cityId !== undefined) {
      if (!scopeOf(req).isSuper) throw new AppError('FORBIDDEN', 'Şəhəri yalnız baş admin dəyişə bilər', 403);
      driver.cityId = req.body.cityId ? (await cityService.requireActiveCity(req.body.cityId))._id : null;
    }
    // Təsdiqi götürülən / bloklanan sürücü onlayn qalmasın: əks halda tətbiqdə "Onlayn" görünür, amma heç vaxt sifariş almır.
    const lostAccess = driver.isOnline && (!driver.isVerified || !driver.isActive);
    if (lostAccess) {
      Object.assign(driver, presence.offlineSet(presence.REASON.ADMIN));
    } else if (driver.autoOfflineAt && (!driver.isVerified || !driver.isActive)) {
      driver.autoOfflineAt = null; // bağlanmış sessiya blokdan sonra özü davam etməsin
    }
    await driver.save();
    if (lostAccess) {
      realtime.toDriver(driver._id, 'driver_offline', { reason: driver.isActive ? 'NOT_VERIFIED' : 'BLOCKED' });
      await dispatchService.advanceOffersOfDriver(driver._id, 'DRIVER_OFFLINE').catch(() => {});
    }
    await audit(req, 'DRIVER_UPDATE', 'Driver', driver._id, old, driver.toObject(), req.body.reason);
    adminFeed.driverChanged(driver._id, old.isActive !== driver.isActive ? (driver.isActive ? 'unblocked' : 'blocked') : old.isVerified !== driver.isVerified ? (driver.isVerified ? 'verified' : 'unverified') : 'updated');
    // Hesab statusu dəyişibsə sürücüyə bildiriş (təsdiq / deaktiv)
    if (old.isVerified !== driver.isVerified) {
      pushService.notifyAccount(driver._id, driver.isVerified ? 'verified' : 'unverified', { premium: vehicleClassService.classOf(driver) === 'premium' }).catch(() => {});
    }
    const oldClass = vehicleClassService.classOf(old);
    const newClass = vehicleClassService.classOf(driver);
    // Təsdiqlə birlikdə təyin olunubsa bir bildiriş gedir (sinif həmin mətndədir)
    const justVerified = !old.isVerified && driver.isVerified;
    if (oldClass !== newClass && !justVerified) pushService.notifyAccount(driver._id, newClass).catch(() => {});
    if (old.isActive !== driver.isActive) {
      pushService.notifyAccount(driver._id, driver.isActive ? 'activated' : 'blocked').catch(() => {});
    }
    ok(res, { driver });
  } catch (e) { next(e); }
});

// =============================================================== Sürücünü silmək
// Regional admin silə bilməz: sorğu göndərir. Baş admin birbaşa silir və ya sorğunu təsdiqləyir.

router.post(
  '/drivers/:id/delete-request',
  validated(Joi.object({ reason: Joi.string().trim().min(3).max(500).required() })),
  async (req, res, next) => {
    try {
      const driver = await loadDriverInScope(req, req.params.id);
      const info = (await views.driverInfoMap([driver._id])).get(String(driver._id)) || {};
      let request;
      try {
        request = await DriverDeleteRequest.create({
          driverId: driver._id,
          cityId: driver.cityId || null,
          requestedBy: req.user._id,
          requestedByName: views.displayName(req.user),
          reason: req.body.reason,
          driverName: info.name || '',
          driverPhone: info.phone || '',
        });
      } catch (e) {
        if (e && e.code === 11000) throw new AppError('REQUEST_EXISTS', 'Bu sürücü üçün artıq gözləyən sorğu var', 409);
        throw e;
      }
      await audit(req, 'DRIVER_DELETE_REQUEST', 'Driver', driver._id, null, { requestId: request._id }, req.body.reason);
      realtime.toAdmin('delete_request', { request, cityName: info.cityName || '' });
      ok(res, { request }, {}, 201);
    } catch (e) { next(e); }
  }
);

/** Sorğular: baş admin hamısını, regional admin öz şəhərininkiləri görür. ?status=PENDING|APPROVED|REJECTED */
router.get('/delete-requests', async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    const q = isSuper ? {} : { cityId: new mongoose.Types.ObjectId(cityId) };
    if (req.query.status) q.status = String(req.query.status);
    const requests = await DriverDeleteRequest.find(q).sort({ createdAt: -1 }).limit(200).lean();
    const cities = await City.find({ _id: { $in: requests.map((r) => r.cityId).filter(Boolean) } }).select('name').lean();
    const cityName = new Map(cities.map((c) => [String(c._id), c.name]));
    ok(res, { requests: requests.map((r) => ({ ...r, cityName: r.cityId ? cityName.get(String(r.cityId)) || '' : '' })) });
  } catch (e) { next(e); }
});

/** Regional admin öz sorğusunu geri götürə bilər. */
router.post('/delete-requests/:id/cancel', async (req, res, next) => {
  try {
    const r = await DriverDeleteRequest.findOne({ _id: views.oid(req.params.id), status: 'PENDING' });
    if (!r) throw new AppError('NOT_FOUND', 'Sorğu tapılmadı', 404);
    if (!scopeOf(req).isSuper && String(r.requestedBy) !== String(req.user._id)) throw new AppError('FORBIDDEN', 'Insufficient role', 403);
    r.status = 'CANCELLED';
    r.reviewedBy = req.user._id;
    r.reviewedAt = new Date();
    await r.save();
    ok(res, { request: r });
  } catch (e) { next(e); }
});

router.post(
  '/delete-requests/:id/approve',
  requireSuperAdmin,
  validated(Joi.object({ note: Joi.string().allow('').max(500) })),
  async (req, res, next) => {
    try {
      const r = await DriverDeleteRequest.findOne({ _id: views.oid(req.params.id), status: 'PENDING' });
      if (!r) throw new AppError('NOT_FOUND', 'Sorğu tapılmadı', 404);
      await softDeleteDriver(r.driverId, req.user);
      r.status = 'APPROVED';
      r.reviewedBy = req.user._id;
      r.reviewedAt = new Date();
      r.reviewNote = req.body.note || '';
      await r.save();
      await audit(req, 'DRIVER_DELETE', 'Driver', r.driverId, null, { requestId: r._id }, r.reason);
      realtime.toAdminCity(r.cityId, 'delete_request_updated', { request: r });
      ok(res, { request: r });
    } catch (e) { next(e); }
  }
);

router.post(
  '/delete-requests/:id/reject',
  requireSuperAdmin,
  validated(Joi.object({ note: Joi.string().allow('').max(500) })),
  async (req, res, next) => {
    try {
      const r = await DriverDeleteRequest.findOne({ _id: views.oid(req.params.id), status: 'PENDING' });
      if (!r) throw new AppError('NOT_FOUND', 'Sorğu tapılmadı', 404);
      r.status = 'REJECTED';
      r.reviewedBy = req.user._id;
      r.reviewedAt = new Date();
      r.reviewNote = req.body.note || '';
      await r.save();
      realtime.toAdminCity(r.cityId, 'delete_request_updated', { request: r });
      ok(res, { request: r });
    } catch (e) { next(e); }
  }
);

/** Baş admin sürücünü birbaşa silir. */
router.delete('/drivers/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id);
    await softDeleteDriver(driver._id, req.user);
    await DriverDeleteRequest.updateMany(
      { driverId: driver._id, status: 'PENDING' },
      { $set: { status: 'APPROVED', reviewedBy: req.user._id, reviewedAt: new Date() } }
    );
    await audit(req, 'DRIVER_DELETE', 'Driver', driver._id, null, null, req.body && req.body.reason);
    ok(res, { deleted: true });
  } catch (e) { next(e); }
});

// =============================================================== Ofis ↔ sürücü yazışması

/** Yazışmalar siyahısı (son mesaja görə). ?unread=1 yalnız cavabsızlar. Baş admin ?cityId= ilə süzə bilər. */
router.get('/support/threads', async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    let city;
    if (!isSuper) city = new mongoose.Types.ObjectId(cityId);
    else if (req.query.cityId === 'none') city = null;
    else if (req.query.cityId && mongoose.isValidObjectId(req.query.cityId)) city = new mongoose.Types.ObjectId(req.query.cityId);
    const threads = await supportService.listThreads({
      cityId: city,
      unreadOnly: req.query.unread === '1',
      limit: req.query.limit,
    });
    ok(res, { threads, unreadTotal: threads.reduce((n, t) => n + (t.unreadForAdmin || 0), 0) });
  } catch (e) { next(e); }
});

router.get('/support/:driverId/messages', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.driverId);
    ok(res, await supportService.listMessages(driver._id, { before: req.query.before, limit: req.query.limit }));
  } catch (e) { next(e); }
});

/** Sürücüyə yaz (sürücü əvvəl yazmayıbsa da olar). */
router.post(
  '/support/:driverId/messages',
  validated(Joi.object({ text: Joi.string().trim().min(1).max(supportService.MAX_LEN).required() })),
  async (req, res, next) => {
    try {
      const driver = await loadDriverInScope(req, req.params.driverId);
      const message = await supportService.sendFromAdmin(req.user, driver, req.body.text);
      ok(res, { message }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.post('/support/:driverId/read', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.driverId);
    await supportService.markReadByAdmin(driver._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

/**
 * Hamıya mesaj: regional admin → öz şəhərinin bütün sürücülərinə; baş admin → hamıya və ya ?cityId= şəhərə.
 * Body: { text, onlyActive?: true }
 */
router.post(
  '/support/broadcast',
  validated(Joi.object({
    text: Joi.string().trim().min(1).max(supportService.MAX_LEN).required(),
    cityId: objectId.allow(null, ''),
    onlyActive: Joi.boolean().default(true),
  })),
  async (req, res, next) => {
    try {
      if (req.body.cityId) req.query.cityId = req.body.cityId;
      const q = driverFilter(req, { deletedAt: null });
      if (req.body.onlyActive) q.isActive = true;
      const r = await supportService.broadcast(req.user, q, req.body.text);
      await audit(req, 'SUPPORT_BROADCAST', 'Driver', null, null, { ...r, text: req.body.text, cityId: q.cityId || null });
      ok(res, r);
    } catch (e) { next(e); }
  }
);

// =============================================================== Ofis ↔ sərnişin yazışması

router.get('/customer-support/threads', async (req, res, next) => {
  try {
    const threads = await customerSupportService.listThreads(scopeOf(req), {
      cityId: req.query.cityId,
      unreadOnly: req.query.unread === '1',
      limit: req.query.limit,
    });
    ok(res, { threads, unreadTotal: threads.reduce((n, t) => n + (t.unreadForAdmin || 0), 0) });
  } catch (e) { next(e); }
});

router.get('/customer-support/:customerId/messages', async (req, res, next) => {
  try {
    const c = await customerSupportService.loadCustomerInScope(scopeOf(req), req.params.customerId);
    ok(res, await customerSupportService.listMessages(c._id, { before: req.query.before, limit: req.query.limit }));
  } catch (e) { next(e); }
});

router.post(
  '/customer-support/:customerId/messages',
  validated(Joi.object({ text: Joi.string().trim().min(1).max(customerSupportService.MAX_LEN).required() })),
  async (req, res, next) => {
    try {
      const c = await customerSupportService.loadCustomerInScope(scopeOf(req), req.params.customerId);
      ok(res, { message: await customerSupportService.sendFromAdmin(req.user, scopeOf(req), c, req.body.text) }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.post('/customer-support/:customerId/read', async (req, res, next) => {
  try {
    const c = await customerSupportService.loadCustomerInScope(scopeOf(req), req.params.customerId);
    await customerSupportService.markReadByAdmin(c._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

// =============================================================== Balans

/** Admin əməliyyatından sonra sürücüyə bildiriş + canlı balans yeniləməsi (xəta əsas cavabı pozmasın). */
function announceBalance(driverId, tx, kind) {
  try {
    realtime.toDriver(driverId, 'balance_updated', { balanceMinor: tx.balanceAfterMinor });
    pushService
      .notifyBalanceChange(driverId, { amountMinor: tx.amountMinor, balanceMinor: tx.balanceAfterMinor, kind })
      .catch((e) => console.error('[push] balans bildirişi alınmadı', e && e.message));
  } catch (e) {
    console.error('[push] balans bildirişi alınmadı', e && e.message);
  }
}

router.get('/wallet-transactions', async (req, res, next) => {
  try {
    const q = {};
    if (req.query.driverId) q.driverId = (await loadDriverInScope(req, req.query.driverId))._id;
    else {
      const ids = await scopedDriverIds(req);
      if (ids) q.driverId = { $in: ids };
    }
    const txs = await WalletTransaction.find(q).sort({ createdAt: -1 }).limit(200).lean();
    const info = await views.driverInfoMap(txs.map((t) => t.driverId));
    ok(res, { transactions: txs.map((t) => ({ ...t, driver: info.get(String(t.driverId)) || null })) });
  } catch (e) { next(e); }
});

/**
 * AUDIT FIX: balans məbləği yoxlanılmırdı — top-up mənfi (-3000), kəsr (10.555) və 10^15 qəbul edirdi.
 * Regional admin mənfi "top-up" ilə yalnız baş admin üçün olan düzəlişi (adjustment) yan keçə bilərdi.
 * Məbləğ tam ədəd olmalıdır və [min, WALLET_MAX_MINOR] aralığında. Idempotency açarı sürücüyə bağlanır
 * (açar unikal indeksdə qlobaldır: eyni açar başqa sürücünün əməliyyatını qaytarmasın). Açar gəlməyibsə
 * eyni məbləğli təkrar klik 10 saniyəlik pəncərədə bir dəfə yazılır.
 */
const WALLET_MAX_MINOR = Number(process.env.WALLET_MAX_MINOR || 10_000_00); // 10 000 AZN
function walletAmount(raw, { allowNegative }) {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n === 0 || Math.abs(n) > WALLET_MAX_MINOR || (!allowNegative && n < 0)) {
    throw new AppError(
      'INVALID_AMOUNT',
      allowNegative
        ? `Məbləğ sıfırdan fərqli tam qəpik olmalıdır (|məbləğ| ≤ ${WALLET_MAX_MINOR / 100} AZN)`
        : `Məbləğ müsbət tam qəpik olmalıdır (≤ ${WALLET_MAX_MINOR / 100} AZN)`,
      400
    );
  }
  return n;
}
function walletIdemKey(req, prefix, driverId, amountMinor) {
  const h = req.headers['idempotency-key'];
  if (h) return `${prefix}:${driverId}:${String(h).slice(0, 100)}`;
  return `${prefix}:${driverId}:${req.user._id}:${amountMinor}:${Math.floor(Date.now() / 10_000)}`;
}

router.post('/drivers/:id/wallet/top-up', async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id);
    const amountMinor = walletAmount(req.body.amountMinor, { allowNegative: false });
    const tx = await walletService.applyTransaction({
      driverId: driver._id,
      type: 'TOP_UP',
      amountMinor,
      referenceType: 'ADMIN',
      referenceId: req.user._id,
      idempotencyKey: walletIdemKey(req, 'topup', driver._id, amountMinor),
      note: req.body.note,
      createdBy: req.user._id,
    });
    await audit(req, 'WALLET_TOPUP', 'Driver', driver._id, null, tx.toObject());
    announceBalance(driver._id, tx, 'TOP_UP');
    ok(res, { transaction: tx });
  } catch (e) { next(e); }
});

router.post('/drivers/:id/wallet/adjustment', requireSuperAdmin, async (req, res, next) => {
  try {
    const driver = await loadDriverInScope(req, req.params.id);
    const amountMinor = walletAmount(req.body.amountMinor, { allowNegative: true });
    const tx = await walletService.applyTransaction({
      driverId: driver._id,
      type: 'MANUAL_ADJUSTMENT',
      amountMinor,
      referenceType: 'ADMIN',
      referenceId: req.user._id,
      idempotencyKey: walletIdemKey(req, 'adj', driver._id, amountMinor),
      note: req.body.note,
      createdBy: req.user._id,
    });
    await audit(req, 'WALLET_ADJUST', 'Driver', driver._id, null, tx.toObject(), req.body.reason);
    announceBalance(driver._id, tx, 'MANUAL_ADJUSTMENT');
    ok(res, { transaction: tx });
  } catch (e) { next(e); }
});

// =============================================================== Problemlər (sifariş üzrə)

router.get('/issues', async (req, res, next) => {
  try {
    const q = {};
    const scope = await scopedOrderFilter(req);
    if (!scope) {
      ok(res, { issues: await OrderIssue.find(q).sort({ createdAt: -1 }).limit(100) });
      return;
    }
    // Regional admin: əvvəl şəhərin BÜTÜN sifariş id-ləri yüklənirdi (milyonlarla sifarişdə 16 MB limiti / yavaşlıq).
    // İndi son problemlər götürülür və yalnız onların sifarişləri şəhər üzrə yoxlanılır.
    const recent = await OrderIssue.find(q).sort({ createdAt: -1 }).limit(1000);
    const allowed = await scopedOrderIdSet(recent.map((i) => i.orderId), scope);
    ok(res, { issues: recent.filter((i) => allowed.has(String(i.orderId))).slice(0, 100) });
  } catch (e) { next(e); }
});

router.patch('/issues/:id', async (req, res, next) => {
  try {
    const issue = await OrderIssue.findById(req.params.id);
    if (!issue) throw new AppError('NOT_FOUND', 'Issue not found', 404);
    await loadOrderInScope(req, issue.orderId);
    const ALLOWED = ['status', 'adminNotes'];
    for (const k of ALLOWED) if (req.body[k] !== undefined) issue.set(k, req.body[k]);
    await issue.save();
    ok(res, { issue });
  } catch (e) { next(e); }
});

// =============================================================== Jurnal

router.get('/audit-logs', async (req, res, next) => {
  try {
    // Regional admin yalnız öz əməliyyatlarını görür
    const q = scopeOf(req).isSuper ? {} : { actorId: req.user._id };
    ok(res, { logs: await AuditLog.find(q).sort({ createdAt: -1 }).limit(200) });
  } catch (e) { next(e); }
});

// =============================================================== Hesabı bağla / aç

async function loadUserInScope(req, userId) {
  if (!mongoose.isValidObjectId(String(userId || ''))) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  const user = await User.findById(userId);
  if (!user) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  if (scopeOf(req).isSuper) return { user, driver: user.role === 'DRIVER' ? await Driver.findOne({ userId: user._id }) : null };
  // Regional admin yalnız öz şəhərinin sürücü hesabını bağlaya/aça bilər
  if (user.role !== 'DRIVER') throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  const driver = await Driver.findOne({ userId: user._id });
  await loadDriverInScope(req, driver && driver._id);
  return { user, driver };
}

router.post('/users/:id/disable', async (req, res, next) => {
  try {
    const { user, driver } = await loadUserInScope(req, req.params.id);
    if (String(user._id) === String(req.user._id)) throw new AppError('FORBIDDEN', 'Öz hesabınızı bağlaya bilməzsiniz', 403);
    user.isActive = false;
    await user.save();
    if (driver) {
      const drv = await Driver.findOneAndUpdate(
        { _id: driver._id, $or: [{ isOnline: true }, { autoOfflineAt: { $ne: null } }] },
        { $set: presence.offlineSet(presence.REASON.ADMIN) },
        { new: true }
      );
      if (drv) await dispatchService.advanceOffersOfDriver(drv._id, 'DRIVER_OFFLINE').catch(() => {});
      realtime.toDriver(driver._id, 'driver_offline', { reason: 'BLOCKED' });
      pushService.notifyAccount(driver._id, 'blocked').catch(() => {});
    }
    // Açıq soket bağlantıları dərhal qırılır (əvvəl token bitənə qədər hadisələr almağa davam edirdi)
    if (user.role === 'CUSTOMER') {
      const cust = await Customer.findOne({ userId: user._id }).select('_id').lean();
      if (cust) realtime.toCustomer(cust._id, 'account_blocked', { reason: req.body.reason || null });
    }
    if (realtime.disconnectRoom) setTimeout(() => realtime.disconnectRoom(`${String(user.role).toLowerCase()}:${user._id}`), 500).unref();
    await audit(req, 'USER_DISABLE', 'User', user._id, true, false, req.body.reason);
    ok(res, { user: publicUser(user) });
  } catch (e) { next(e); }
});

router.post('/users/:id/enable', async (req, res, next) => {
  try {
    const { user, driver } = await loadUserInScope(req, req.params.id);
    user.isActive = true;
    await user.save();
    if (driver) pushService.notifyAccount(driver._id, 'activated').catch(() => {});
    await audit(req, 'USER_ENABLE', 'User', user._id, false, true, req.body.reason);
    ok(res, { user: publicUser(user) });
  } catch (e) { next(e); }
});

// =============================================================== YALNIZ BAŞ ADMİN
// Şəhərlər, adminlər, sərnişinlər, şikayətlər, tariflər, promo kodlar, ümumi ayarlar.

// ---- Şəhərlər ----
router.get('/cities', async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    // Regional admin öz şəhərini görür (ofis məlumatını yeniləyə bilsin deyə)
    const q = isSuper ? {} : { _id: cityId };
    const cities = await City.find(q).sort({ sortOrder: 1, name: 1 }).lean();
    const counts = await Driver.aggregate([{ $group: { _id: '$cityId', n: { $sum: 1 } } }]);
    const byCity = new Map(counts.map((c) => [String(c._id), c.n]));
    ok(res, { cities: cities.map((c) => ({ ...c, driverCount: byCity.get(String(c._id)) || 0 })) });
  } catch (e) { next(e); }
});

const cityBody = {
  name: Joi.string().trim().min(2).max(80),
  isActive: Joi.boolean(),
  sortOrder: Joi.number().integer().min(0).max(10000),
  officeAddress: Joi.string().allow('').max(300),
  officePhone: Joi.string().allow('').max(30),
  workHours: Joi.string().allow('').max(120),
  center: Joi.object({ lat: Joi.number().min(38).max(42.5).allow(null), lng: Joi.number().min(44).max(51).allow(null) }),
  radiusKm: Joi.number().min(5).max(200),
};

router.post('/cities', requireSuperAdmin, validated(Joi.object({ ...cityBody, name: cityBody.name.required() })), async (req, res, next) => {
  try {
    const city = await City.create(req.body);
    cityService.invalidateCenters();
    await audit(req, 'CITY_CREATE', 'City', city._id, null, city.toObject());
    ok(res, { city }, {}, 201);
  } catch (e) {
    if (e && e.code === 11000) return next(new AppError('CITY_EXISTS', 'Bu adda şəhər artıq var', 409));
    next(e);
  }
});

/** Regional admin yalnız öz şəhərinin ofis məlumatını (ünvan, telefon, iş saatı) dəyişə bilər. */
router.patch('/cities/:id', validated(Joi.object(cityBody)), async (req, res, next) => {
  try {
    const { isSuper, cityId } = scopeOf(req);
    if (!isSuper && String(req.params.id) !== cityId) throw new AppError('FORBIDDEN', 'Insufficient role', 403);
    const city = await City.findById(req.params.id);
    if (!city) throw new AppError('CITY_NOT_FOUND', 'Şəhər tapılmadı', 404);
    const old = city.toObject();
    const allowed = isSuper ? Object.keys(cityBody) : ['officeAddress', 'officePhone', 'workHours'];
    for (const k of allowed) if (req.body[k] !== undefined) city.set(k, req.body[k]);
    await city.save();
    cityService.invalidateCenters();
    await audit(req, 'CITY_UPDATE', 'City', city._id, old, city.toObject());
    ok(res, { city });
  } catch (e) {
    if (e && e.code === 11000) return next(new AppError('CITY_EXISTS', 'Bu adda şəhər artıq var', 409));
    next(e);
  }
});

// ---- Adminlər ----
router.get('/admins', requireSuperAdmin, async (req, res, next) => {
  try {
    const admins = await User.find({ role: 'ADMIN' }).sort({ createdAt: 1 }).lean();
    const cities = await City.find({ _id: { $in: admins.map((a) => a.adminCityId).filter(Boolean) } }).select('name').lean();
    const names = new Map(cities.map((c) => [String(c._id), c.name]));
    ok(res, {
      admins: admins.map((a) => ({
        ...publicUser(a),
        isActive: a.isActive,
        cityName: a.adminCityId ? names.get(String(a.adminCityId)) || '' : null,
        createdAt: a.createdAt,
      })),
    });
  } catch (e) { next(e); }
});

const permissionList = Joi.array().items(Joi.string().valid(...PERMISSIONS)).unique();

/** Yeni admin. cityId boşdursa → baş admin; doludursa → həmin şəhərin regional admini. */
router.post(
  '/admins',
  requireSuperAdmin,
  validated(Joi.object({
    phone: Joi.string().required(),
    password: Joi.string().min(8).max(100).required(),
    firstName: Joi.string().trim().allow('').max(50),
    lastName: Joi.string().trim().allow('').max(50),
    cityId: objectId.allow(null, ''),
    permissions: permissionList,
  })),
  async (req, res, next) => {
    try {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw new AppError('VALIDATION_ERROR', 'Telefon nömrəsi düzgün deyil', 400);
      if (await User.findOne({ phone })) throw new AppError('PHONE_TAKEN', 'Bu nömrə artıq qeydiyyatdadır', 409);
      const city = req.body.cityId ? await cityService.requireActiveCity(req.body.cityId) : null;
      const user = await User.create({
        role: 'ADMIN',
        phone,
        phoneVerified: true,
        passwordHash: await User.hashPassword(req.body.password),
        firstName: req.body.firstName || '',
        lastName: req.body.lastName || '',
        adminCityId: city ? city._id : null,
        adminPermissions: city && req.body.permissions ? req.body.permissions : null,
      });
      await audit(req, 'ADMIN_CREATE', 'User', user._id, null, { phone, cityId: city ? city._id : null, permissions: city ? permissionsOf(user) : null });
      ok(res, { admin: publicUser(user) }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.patch(
  '/admins/:id',
  requireSuperAdmin,
  validated(Joi.object({
    cityId: objectId.allow(null, ''),
    permissions: permissionList,
    isActive: Joi.boolean(),
    password: Joi.string().min(8).max(100),
    firstName: Joi.string().trim().allow('').max(50),
    lastName: Joi.string().trim().allow('').max(50),
  })),
  async (req, res, next) => {
    try {
      const user = await User.findOne({ _id: req.params.id, role: 'ADMIN' });
      if (!user) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
      const isSelf = String(user._id) === String(req.user._id);
      if (isSelf && (req.body.isActive === false || req.body.cityId)) {
        throw new AppError('FORBIDDEN', 'Öz hesabınızı bağlaya və ya regional edə bilməzsiniz', 403);
      }
      if (req.body.cityId !== undefined) {
        user.adminCityId = req.body.cityId ? (await cityService.requireActiveCity(req.body.cityId))._id : null;
      }
      if (req.body.permissions !== undefined) user.adminPermissions = req.body.permissions;
      if (req.body.isActive !== undefined) user.isActive = req.body.isActive;
      if (req.body.firstName !== undefined) user.firstName = req.body.firstName;
      if (req.body.lastName !== undefined) user.lastName = req.body.lastName;
      if (req.body.password) user.passwordHash = await User.hashPassword(req.body.password);
      await user.save();
      if (invalidateUserCache) invalidateUserCache(user._id); // səlahiyyət dərhal dəyişsin
      await audit(req, 'ADMIN_UPDATE', 'User', user._id, null, { ...req.body, password: req.body.password ? '***' : undefined });
      ok(res, { admin: publicUser(user) });
    } catch (e) { next(e); }
  }
);

// ---- Sərnişinlər: admin.extra.routes.js ----

// ---- Müştəri rəyləri (reytinq və şikayət) — regional admin öz şəhərinin sürücüləri üzrə ----

/** Reytinqlər: ?maxScore=3 (yalnız aşağı), ?withComment=1, ?driverId=, ?page= */
router.get('/ratings', async (req, res, next) => {
  try {
    const q = {};
    if (req.query.driverId) q.driverId = (await loadDriverInScope(req, req.query.driverId, { allowDeleted: true }))._id;
    else {
      const ids = await scopedDriverIds(req);
      if (ids) q.driverId = { $in: ids };
    }
    if (req.query.maxScore) q.score = { $lte: Number(req.query.maxScore) || 5 };
    if (req.query.withComment === '1') q.comment = { $nin: [null, ''] };
    const { skip, limit, page } = views.paging(req.query, 30);
    const [docs, total] = await Promise.all([
      Rating.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Rating.countDocuments(q),
    ]);
    const [drivers, customers] = await Promise.all([
      views.driverInfoMap(docs.map((r) => r.driverId)),
      views.customerInfoMap(docs.map((r) => r.customerId)),
    ]);
    ok(res, {
      ratings: docs.map((r) => ({ ...r, driver: drivers.get(String(r.driverId)) || null, customer: customers.get(String(r.customerId)) || null })),
      total,
      page,
      limit,
    });
  } catch (e) { next(e); }
});

/** Şikayətlər: ?status=OPEN|IN_REVIEW|RESOLVED|REJECTED... */
router.get('/complaints', async (req, res, next) => {
  try {
    const q = {};
    const ids = await scopedDriverIds(req);
    if (ids) q.driverId = { $in: ids };
    if (req.query.status) q.status = String(req.query.status);
    const { skip, limit, page } = views.paging(req.query, 30);
    const [docs, total] = await Promise.all([
      Complaint.find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Complaint.countDocuments(q),
    ]);
    const [drivers, customers] = await Promise.all([
      views.driverInfoMap(docs.map((c) => c.driverId)),
      views.customerInfoMap(docs.map((c) => c.customerId)),
    ]);
    ok(res, {
      complaints: docs.map((c) => ({ ...c, driver: c.driverId ? drivers.get(String(c.driverId)) || null : null, customer: customers.get(String(c.customerId)) || null })),
      total,
      page,
      limit,
    });
  } catch (e) { next(e); }
});

router.patch(
  '/complaints/:id',
  validated(Joi.object({
    status: Joi.string().valid('OPEN', 'IN_REVIEW', 'WAITING_FOR_CUSTOMER', 'WAITING_FOR_DRIVER', 'RESOLVED', 'REJECTED'),
    adminNotes: Joi.string().allow('').max(2000),
  })),
  async (req, res, next) => {
    try {
      const c = await Complaint.findById(views.oid(req.params.id));
      if (!c) throw new AppError('NOT_FOUND', 'Complaint not found', 404);
      if (!scopeOf(req).isSuper) {
        if (!c.driverId) throw new AppError('NOT_FOUND', 'Complaint not found', 404);
        await loadDriverInScope(req, c.driverId, { allowDeleted: true });
      }
      if (req.body.status !== undefined) c.status = req.body.status;
      if (req.body.adminNotes !== undefined) c.adminNotes = req.body.adminNotes;
      await c.save();
      await audit(req, 'COMPLAINT_UPDATE', 'Complaint', c._id, null, req.body);
      ok(res, { complaint: c });
    } catch (e) { next(e); }
  }
);

// ---- Tariflər, promo kodlar, ayarlar ----
router.get('/pricing-rules', requireSuperAdmin, async (req, res) => {
  ok(res, { rules: await PricingRule.find().populate('cityId', 'name').lean() });
});

// Tarifin sinfi yalnız tanınan siniflərdən biri ola bilər
async function pricingBody(body) {
  const pricingService = require('../services/pricing.service');
  const b = { ...body };
  delete b._id;
  delete b.version;
  if (b.vehicleType !== undefined) {
    b.vehicleType = pricingService.normalizeVehicleType(b.vehicleType);
    if (!pricingService.VEHICLE_TYPES.includes(b.vehicleType)) {
      throw new AppError('INVALID_VEHICLE_TYPE', 'Avtomobil sinfi düzgün deyil', 400);
    }
  }
  if (b.cityId !== undefined) {
    const id = b.cityId && b.cityId._id ? b.cityId._id : b.cityId;
    b.cityId = id || null;
    if (b.cityId && !(mongoose.isValidObjectId(b.cityId) && await City.exists({ _id: b.cityId }))) {
      throw new AppError('CITY_NOT_FOUND', 'Seçilən bölgə tapılmadı', 400);
    }
  }
  return b;
}

/** Bir bölgədə hər sinif üçün yalnız BİR aktiv tarif ola bilər (hansının işlədiyi aydın olsun). Ümumi tarifdə əvvəlki qayda: ən sonuncusu işləyir. */
async function assertSingleRegionRule(rule) {
  if (!rule.cityId || rule.active === false) return;
  const other = await PricingRule.findOne({ _id: { $ne: rule._id }, active: true, cityId: rule.cityId, vehicleType: rule.vehicleType || 'basic' }).select('name').lean();
  if (other) throw new AppError('PRICING_REGION_EXISTS', `Bu bölgədə bu sinif üçün aktiv tarif artıq var: "${other.name}". Onu düzəldin və ya deaktiv edin`, 409);
}

router.post('/pricing-rules', requireSuperAdmin, async (req, res, next) => {
  try {
    const rule = new PricingRule(await pricingBody(req.body));
    await assertSingleRegionRule(rule);
    await rule.save();
    require('../services/pricing.service').invalidateRuleCache();
    await audit(req, 'PRICING_CREATE', 'PricingRule', rule._id, null, rule.toObject());
    ok(res, { rule }, {}, 201);
  } catch (e) { next(e); }
});

router.patch('/pricing-rules/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const rule = await PricingRule.findById(req.params.id);
    if (!rule) throw new AppError('NOT_FOUND', 'Pricing rule not found', 404);
    Object.assign(rule, await pricingBody(req.body));
    await assertSingleRegionRule(rule);
    rule.version += 1;
    await rule.save();
    require('../services/pricing.service').invalidateRuleCache();
    await audit(req, 'PRICING_UPDATE', 'PricingRule', rule._id, null, rule.toObject());
    ok(res, { rule });
  } catch (e) { next(e); }
});

// ---- Bölgə endirimləri (avtomatik faiz endirimi) ----
async function checkCities(ids) {
  const unique = [...new Set((ids || []).map(String))];
  if (unique.some((id) => !mongoose.isValidObjectId(id)) || (unique.length && (await City.countDocuments({ _id: { $in: unique } })) !== unique.length)) {
    throw new AppError('CITY_NOT_FOUND', 'Seçilən bölgə tapılmadı', 400);
  }
  return unique;
}
const discountBody = {
  name: Joi.string().trim().allow('').max(80),
  percent: Joi.number().integer().min(1).max(90),
  cityIds: Joi.array().items(objectId).max(200),
  vehicleTypes: Joi.array().items(Joi.string().valid('basic', 'premium')).unique(),
  payer: Joi.string().valid('platform', 'driver'),
  startDate: Joi.date().iso().allow(null),
  endDate: Joi.date().iso().allow(null),
  active: Joi.boolean(),
};
async function saveDiscount(req, doc, isNew) {
  if (req.body.cityIds) req.body.cityIds = await checkCities(req.body.cityIds);
  doc.set(req.body);
  if (doc.startDate && doc.endDate && doc.endDate <= doc.startDate) throw new AppError('VALIDATION_ERROR', 'Son tarix başlanğıcdan sonra olmalıdır', 400);
  await doc.save();
  require('../services/pricing.service').invalidateDiscountCache();
  await audit(req, isNew ? 'DISCOUNT_CREATE' : 'DISCOUNT_UPDATE', 'RegionDiscount', doc._id, null, doc.toObject());
  return doc;
}

router.get('/region-discounts', requireSuperAdmin, async (req, res, next) => {
  try { ok(res, { discounts: await RegionDiscount.find().sort({ createdAt: -1 }).lean() }); } catch (e) { next(e); }
});
router.post('/region-discounts', requireSuperAdmin, validated(Joi.object({ ...discountBody, percent: discountBody.percent.required() })), async (req, res, next) => {
  try { ok(res, { discount: await saveDiscount(req, new RegionDiscount(), true) }, {}, 201); } catch (e) { next(e); }
});
router.patch('/region-discounts/:id', requireSuperAdmin, validated(Joi.object(discountBody)), async (req, res, next) => {
  try {
    const doc = await RegionDiscount.findById(views.oid(req.params.id));
    if (!doc) throw new AppError('NOT_FOUND', 'Endirim tapılmadı', 404);
    ok(res, { discount: await saveDiscount(req, doc, false) });
  } catch (e) { next(e); }
});
router.delete('/region-discounts/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const doc = await RegionDiscount.findByIdAndDelete(views.oid(req.params.id));
    if (!doc) throw new AppError('NOT_FOUND', 'Endirim tapılmadı', 404);
    require('../services/pricing.service').invalidateDiscountCache();
    await audit(req, 'DISCOUNT_DELETE', 'RegionDiscount', doc._id, doc.toObject(), null);
    ok(res, { deleted: true });
  } catch (e) { next(e); }
});

router.get('/promo-codes', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, { promos: await PromoCode.find() });
  } catch (e) { next(e); }
});

router.post('/promo-codes', requireSuperAdmin, async (req, res, next) => {
  try {
    if (req.body.cityIds !== undefined) req.body.cityIds = await checkCities(req.body.cityIds);
    const promo = await PromoCode.create({ ...req.body, code: String(req.body.code).toUpperCase() });
    await audit(req, 'PROMO_CREATE', 'PromoCode', promo._id, null, promo.toObject());
    ok(res, { promo }, {}, 201);
  } catch (e) { next(e); }
});

router.patch('/promo-codes/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const old = await PromoCode.findById(req.params.id);
    if (!old) throw new AppError('NOT_FOUND', 'Promo kod tapılmadı', 404);
    // Yalnız adi sahələr ($-operatorlar və istifadə sayğacı dəyişdirilə bilməz)
    const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => !k.startsWith('$') && !['_id', 'usedCount'].includes(k)));
    if (patch.cityIds !== undefined) patch.cityIds = await checkCities(patch.cityIds);
    if (patch.code !== undefined) patch.code = String(patch.code).toUpperCase();
    const promo = await PromoCode.findByIdAndUpdate(old._id, { $set: patch }, { new: true, runValidators: true });
    await audit(req, 'PROMO_UPDATE', 'PromoCode', promo._id, old.toObject(), promo.toObject());
    ok(res, { promo });
  } catch (e) { next(e); }
});

router.get('/settings', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, { settings: await getSettings() });
  } catch (e) { next(e); }
});

router.patch('/settings', requireSuperAdmin, async (req, res, next) => {
  try {
    const current = await getSettings();
    // Əvvəl HAMISI yoxlanılır: biri səhvdirsə heç nə yazılmır. Rəqəm mətn kimi gəlibsə ("10") rəqəmə çevrilir.
    for (const [k, v] of Object.entries(req.body)) {
      if (typeof current[k] === 'number' && typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) req.body[k] = Number(v);
      const problem = settingError(k, req.body[k], { ...current, ...req.body });
      if (problem) throw new AppError('VALIDATION_ERROR', problem, 400);
    }
    for (const [k, v] of Object.entries(req.body)) {
      // Xəritə mənbəyi yalnız yoxlama ilə dəyişir (server hazır deyilsə 409) — PUT /admin/map ilə eyni yol
      if (k === 'mapProvider') {
        await mapService.setProvider(v);
        continue;
      }
      await setSetting(k, v);
    }
    await audit(req, 'SETTINGS_UPDATE', 'SystemSetting', null, null, req.body);
    ok(res, { settings: await getSettings() });
  } catch (e) { next(e); }
});

// =============================================================== Yeniliklər (sürücü və müştəri tətbiqində "Yeniliklər" bölməsi)
// audience: drivers (default) | customers | all.
// Baş admin: hamıya (cityId boş) və ya bir şəhərin sürücülərinə. Regional admin: yalnız öz şəhərinin sürücülərinə.
// Müştərilərə gedən elan (customers / all) şəhərə bağlanmır.

const newsBody = {
  title: Joi.string().trim().min(2).max(120),
  body: Joi.string().trim().min(2).max(4000),
  kind: Joi.string().valid('info', 'promo', 'warning', 'update'),
  audience: Joi.string().valid(...newsService.AUDIENCES),
  cityId: objectId.allow(null, ''),
  pinned: Joi.boolean(),
  linkUrl: Joi.string().trim().uri({ scheme: ['https', 'http', 'tel', 'market'] }).max(500).allow(null, ''),
  linkLabel: Joi.string().trim().max(40).allow(null, ''),
  expiresAt: Joi.date().iso().allow(null, ''),
  imageId: objectId.allow(null, ''),
  imageUrl: Joi.string().trim().uri({ scheme: ['https', 'http'] }).max(500).allow(null, ''),
};

// Xəbər şəkli: yaddaşda qəbul olunur → GridFS. Admin panel göndərmədən əvvəl şəkli kiçildir (≤1600px).
const newsImageUpload = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { fileSize: require('../services/newsImage.service').MAX_BYTES, files: 1 },
}).single('file');

router.post('/news/image', (req, res, next) =>
  newsImageUpload(req, res, async (err) => {
    try {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') throw new AppError('FILE_TOO_LARGE', 'Şəkil ən çox 5 MB ola bilər', 413);
        throw new AppError('VALIDATION_ERROR', 'Fayl yüklənmədi', 400);
      }
      const images = require('../services/newsImage.service');
      const r = await images.upload(req.file, { uploadedBy: req.user._id });
      ok(res, { ...r, imageUrl: images.urlFor(r.imageId, req) }, {}, 201);
    } catch (e) { next(e); }
  }));

router.get('/news', async (req, res, next) => {
  try {
    ok(res, {
      news: await newsService.listForAdmin(scopeOf(req), { cityId: req.query.cityId, audience: req.query.audience, limit: req.query.limit }),
    });
  } catch (e) { next(e); }
});

router.post(
  '/news',
  validated(Joi.object({
    ...newsBody,
    title: newsBody.title.required(),
    body: newsBody.body.required(),
    publishedAt: Joi.date().iso().allow(null, ''),
    notify: Joi.boolean().default(true), // push bildirişi göndərilsin
  })),
  async (req, res, next) => {
    try {
      const r = await newsService.create(req.user, scopeOf(req), req.body);
      await audit(req, 'NEWS_CREATE', 'News', r.news.id, null, { title: r.news.title, audience: r.news.audience, cityId: r.news.cityId, delivery: r.delivery });
      ok(res, r, {}, 201);
    } catch (e) { next(e); }
  }
);

router.patch('/news/:id', validated(Joi.object({ ...newsBody, publishedAt: Joi.date().iso().allow(null, '') })), async (req, res, next) => {
  try {
    const n = await newsService.update(scopeOf(req), req.params.id, req.body);
    await audit(req, 'NEWS_UPDATE', 'News', n.id, null, req.body);
    ok(res, { news: n });
  } catch (e) { next(e); }
});

router.delete('/news/:id', async (req, res, next) => {
  try {
    const r = await newsService.remove(scopeOf(req), req.params.id);
    await audit(req, 'NEWS_DELETE', 'News', req.params.id, null, null);
    ok(res, r);
  } catch (e) { next(e); }
});

// =============================================================== Push bildiriş diaqnostikası

/** Firebase konfiqurasiyası (hansı layihə, son xəta) + tokeni olan sürücü sayı. */
router.get('/push/status', requireSuperAdmin, async (req, res, next) => {
  try {
    const [withToken, total] = await Promise.all([
      Driver.countDocuments({ deletedAt: null, fcmToken: { $ne: null } }),
      Driver.countDocuments({ deletedAt: null }),
    ]);
    ok(res, { ...pushService.getStatus(), drivers: { total, withToken } });
  } catch (e) { next(e); }
});

/** Bir sürücüyə test bildirişi (telefon və ya id ilə) + addım-addım nəticə. */
router.post(
  '/push/test',
  validated(Joi.object({
    driverId: objectId,
    phone: Joi.string().trim().max(20),
    target: Joi.string().valid('driver', 'customer').default('driver'),
  }).or('driverId', 'phone')),
  async (req, res, next) => {
    try {
      // Sərnişin (yalnız baş admin): telefonla tapılır
      if (req.body.target === 'customer') {
        if (!scopeOf(req).isSuper) throw new AppError('FORBIDDEN', 'Yalnız baş admin', 403);
        const u = await User.findOne({ phone: normalizePhone(req.body.phone) || req.body.phone, role: 'CUSTOMER' }).select('_id').lean();
        const c = u && (await Customer.findOne({ userId: u._id }).select('_id').lean());
        if (!c) throw new AppError('NOT_FOUND', 'Sərnişin tapılmadı', 404);
        return ok(res, await pushService.testCustomer(c._id));
      }
      let driverId = req.body.driverId;
      if (!driverId) {
        const u = await User.findOne({ phone: normalizePhone(req.body.phone) || req.body.phone, role: 'DRIVER' }).select('_id').lean();
        const d = u && (await Driver.findOne({ userId: u._id }).select('_id').lean());
        if (!d) throw new AppError('DRIVER_NOT_FOUND', 'Sürücü tapılmadı', 404);
        driverId = d._id;
      }
      const driver = await loadDriverInScope(req, driverId);
      ok(res, await pushService.testDriver(driver._id));
    } catch (e) { next(e); }
  }
);

// =============================================================== Tətbiq versiyası (yalnız baş admin)
// Play-ə yeni AAB yüklədikdən və yayımlandıqdan SONRA çağırın:
//   PUT /admin/app-version { app: "driver",   latestVersionCode: 4,  latestVersionName: "3.1.0", minVersionCode: 3, notes: ["..."], notify: true }
//   PUT /admin/app-version { app: "customer", latestVersionCode: 12, latestVersionName: "1.4.0", notes: ["..."], notify: true }
//   PUT /admin/app-version { app: "driver", platform: "ios", latestVersionCode: 5, latestVersionName: "3.1.4",
//                            storeUrl: "https://apps.apple.com/az/app/id...", notify: true }
// Versiyanı dəyişmədən köhnə versiyalılara bildirişi təkrar göndərmək:
//   POST /admin/app-version/notify { app: "customer", platform: "ios" }
// GET /admin/app-version?app=driver&platform=ios       — bir platforma
// GET /admin/app-version?app=driver&platform=all       — hər iki platforma: { android: {...}, ios: {...} }
// app verilməsə "driver", platform verilməsə "android" sayılır (köhnə admin paneli ilə uyğunluq).

const appParam = Joi.string().valid(...appVersion.APP_NAMES).default('driver');
const platformParam = Joi.string().valid(...appVersion.PLATFORMS).default('android');

router.get('/app-version', requireSuperAdmin, async (req, res, next) => {
  try {
    const app = String(req.query.app || 'driver');
    const platform = String(req.query.platform || 'android');
    if (!appVersion.isApp(app)) throw new AppError('VALIDATION_ERROR', 'app: driver və ya customer', 400);
    if (platform === 'all') {
      const [android, ios] = await Promise.all([appVersion.stats(app, 'android'), appVersion.stats(app, 'ios')]);
      return ok(res, { app, android, ios });
    }
    if (!appVersion.isPlatform(platform)) throw new AppError('VALIDATION_ERROR', 'platform: android, ios və ya all', 400);
    const st = await appVersion.stats(app, platform);
    // Köhnə admin paneli `drivers` sahəsini oxuyur
    ok(res, app === 'driver' ? { ...st, drivers: { reported: st.users.reported, outdated: st.users.outdated } } : st);
  } catch (e) { next(e); }
});

router.post(
  '/app-version/notify',
  requireSuperAdmin,
  validated(Joi.object({ app: appParam, platform: platformParam })),
  async (req, res, next) => {
    try {
      const r = await appVersion.notifyOutdated(req.body.app, req.body.platform);
      await audit(req, 'APP_VERSION_NOTIFY', 'SystemSetting', null, null, { app: req.body.app, platform: req.body.platform, ...r });
      ok(res, r);
    } catch (e) { next(e); }
  }
);

router.put(
  '/app-version',
  requireSuperAdmin,
  validated(Joi.object({
    app: appParam,
    platform: platformParam,
    latestVersionCode: Joi.number().integer().min(1).required(),
    latestVersionName: Joi.string().trim().max(30).required(),
    minVersionCode: Joi.number().integer().min(1),
    notes: Joi.alternatives(Joi.array().items(Joi.string().trim().max(200)).max(20), Joi.string().max(4000).allow('')),
    storeUrl: Joi.string().trim().uri().max(500),
    notify: Joi.boolean().default(false),
  })),
  async (req, res, next) => {
    try {
      const { notify, app, ...data } = req.body;
      if (data.minVersionCode && data.minVersionCode > data.latestVersionCode) {
        throw new AppError('VALIDATION_ERROR', 'minVersionCode latestVersionCode-dan böyük ola bilməz', 400);
      }
      const r = await appVersion.setInfo(app, data, { notify }); // data.platform: android | ios
      await audit(req, 'APP_VERSION_UPDATE', 'SystemSetting', null, null, { app, ...data, notify, notified: r.notified, targets: r.targets });
      ok(res, r);
    } catch (e) { next(e); }
  }
);

// ---------------------------------------------------------------- Texniki işlər rejimi
// GET /admin/maintenance → { enabled, message, until }    — bütün adminlər (paneldə xəbərdarlıq zolağı)
// PUT /admin/maintenance { enabled, message?, until? }  — yalnız baş admin
//   enabled=true  → müştəri tətbiqində "Texniki işlər aparılır" pəncərəsi, yeni sifariş bağlanır
//   enabled=false → hər şey normal; mətn və vaxt təmizlənir
const maintenance = require('../services/maintenance.service');

router.get('/maintenance', async (req, res, next) => {
  try {
    ok(res, await maintenance.getStatus());
  } catch (e) { next(e); }
});

router.put(
  '/maintenance',
  requireSuperAdmin,
  validated(Joi.object({
    enabled: Joi.boolean().required(),
    message: Joi.string().trim().max(maintenance.MAX_MESSAGE).allow(''),
    until: Joi.date().iso().allow(null, ''),
  })),
  async (req, res, next) => {
    try {
      const before = await maintenance.getStatus();
      const r = await maintenance.setStatus(req.body);
      await audit(req, r.enabled ? 'MAINTENANCE_ON' : 'MAINTENANCE_OFF', 'SystemSetting', null, before, r);
      ok(res, r);
    } catch (e) { next(e); }
  }
);

// =============================================================== Xəritə mənbəyi (Mapbox ↔ öz serverimiz)
// GET /admin/map?check=1 → { provider, selected, styles, serverUrl, serverStyles, check? }  — bütün adminlər
// PUT /admin/map { provider: 'mapbox' | 'maplibre' }                                      — yalnız baş admin
//   'maplibre' yalnız xəritə serveri cavab verirsə yandırılır (əks halda 409 MAP_SERVER_UNAVAILABLE + səbəb).
//   Tətbiqlər yeni mənbəni növbəti açılışda istifadə edir; MapLibre yüklənməsə özləri Mapbox-a keçir.
router.get('/map', async (req, res, next) => {
  try {
    ok(res, await mapService.getAdminStatus({ check: req.query.check === '1' || req.query.check === 'true' }));
  } catch (e) { next(e); }
});

router.put(
  '/map',
  requireSuperAdmin,
  validated(Joi.object({ provider: Joi.string().valid(...mapService.PROVIDERS).required() })),
  async (req, res, next) => {
    try {
      const before = await mapService.getStatus();
      const r = await mapService.setProvider(req.body.provider);
      await audit(req, 'MAP_PROVIDER_UPDATE', 'SystemSetting', null, before, r);
      ok(res, r);
    } catch (e) { next(e); }
  }
);

// =============================================================== Kapasite (yalnız baş admin)
// GET /admin/capacity → bütün server proseslərinin soket / CPU / event loop göstəriciləri + böyütmə tövsiyəsi
router.get('/capacity', requireSuperAdmin, async (req, res, next) => {
  try {
    ok(res, await require('../services/capacity.service').overview());
  } catch (e) { next(e); }
});

// Əlavə bölmələr: sənədlər, namizəd sürücülər, sərnişinlər, canlı xəritə, hesabatlar, jurnal
router.use(require('./admin.extra.routes'));

// Tam silmə (yalnız baş admin): /drivers/:id/purge, /customers/:id/purge
router.use(require('./admin.purge.routes'));

module.exports = router;
