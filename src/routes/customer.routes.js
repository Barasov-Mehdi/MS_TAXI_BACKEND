const router = require('express').Router();
const mongoose = require('mongoose');
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const orderService = require('../services/order.service');
const authService = require('../services/auth.service');
const { parseUsername } = require('../utils/validators');
const pricingService = require('../services/pricing.service');
const locationService = require('../services/location.service');
const chatService = require('../services/chat.service');
const { Order, Complaint, OrderIssue, User, Driver, Rating, Vehicle } = require('../models');
const { OrderStatus } = require('../utils/orderStatus');
const adminFeed = require('../websocket/adminFeed');
const Joi = require('joi');
const promoService = require('../services/promo.service');
const cityService = require('../services/city.service');
const customerSupport = require('../services/customerSupport.service');
const newsService = require('../services/news.service');
const customerAccount = require('../services/customerAccount.service');
const avatarService = require('../services/avatar.service');
const { blockDuringMaintenance } = require('../services/maintenance.service');
const receiptService = require('../services/receipt.service');
const multer = require('multer');
const { publicOrder, withTripPin } = require('../utils/publicOrder');
const surgeService = require('../services/surge.service');
const realtime = require('../websocket/emitter');
const referralService = require('../services/referral.service');
const routeChange = require('../services/routeChange.service');
const feesService = require('../services/fees.service');
const { getSettings } = require('../services/settings.service');
const vehicleClassService = require('../services/vehicleClass.service');
const { isActive, isOngoing } = require('../utils/orderStatus');
const { tripPoint, assertDistinctLegs } = require('../utils/tripPoints');
const rateLimit = require('express-rate-limit');
const { makeStore } = require('../utils/rateLimitStore');

// Qiymət sorğuları server marşrutunu (OSRM / Mapbox) çağırır: bir hesab dəqiqədə ən çox QUOTE_RATE_PER_MIN dəfə.
// Tətbiq qiyməti 60 san-dən bir və ünvan dəyişəndə soruşur — normal istifadə 10-15/dəq-dən çox olmur.
const quoteLimiter = rateLimit({
  windowMs: 60_000,
  max: Number(process.env.QUOTE_RATE_PER_MIN || 40),
  keyGenerator: (req) => `qc:${req.user ? req.user._id : req.ip}`,
  store: makeStore('quoteLimiter'),
  passOnStoreError: true,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: true },
  handler: (req, res, next) =>
    next(new AppError('TOO_MANY_REQUESTS', 'Çox sorğu göndərildi, bir az sonra yenidən cəhd edin', 429)),
});

// Profil şəkli yaddaşda qəbul olunur (diskə yazılmır) → GridFS
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: avatarService.MAX_BYTES, files: 1 } }).single('file');

function validated(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error) return next(new AppError('VALIDATION_ERROR', error.details[0].message, 400));
    req.body = value;
    next();
  };
}

const COMPLAINT_CATEGORIES = ['DRIVER_BEHAVIOR', 'VEHICLE_PROBLEM', 'PAYMENT', 'WRONG_ROUTE', 'SAFETY', 'LOST_ITEM', 'OTHER'];
const CUSTOMER_LANGUAGES = ['az', 'ru', 'en', 'tr'];
const AVATAR_KEY_RE = /^[a-z][a-z0-9]{0,11}$/;

router.use(authenticate, requireRoles('CUSTOMER'));

router.param('id', (req, res, next, id) => {
  if (!mongoose.isValidObjectId(id)) {
    return next(new AppError('ORDER_NOT_FOUND', 'Sifariş tapılmadı', 404));
  }
  return next();
});

router.get('/me', async (req, res, next) => {
  try {
    ok(res, {
      user: authService.publicUser(req.user),
      customer: req.customer,
      // Ofisdən oxunmamış mesaj sayı ("Dəstək" bölməsindəki nişan)
      supportUnread: await customerSupport.unreadForCustomer(req.customer._id),
      // "Yeniliklər" bölməsində oxunmamış elan sayı
      newsUnread: await newsService.unreadForCustomer(req.customer).catch(() => 0),
    });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Profil şəkli
// Müştərilər tətbiqdəki hazır cizgi avatarlardan seçir: PATCH /customers/me { avatarKey } (bazada yalnız açar).
//
// POST /customers/me/avatar (multipart, sahə "file") → { user }  — REAL şəkil yükləmə.
// Hələlik BAĞLIDIR (MongoDB yaddaşına qənaət): yalnız AVATAR_UPLOAD_ENABLED=true olanda işləyir.
const uploadEnabled = () => String(process.env.AVATAR_UPLOAD_ENABLED || '').toLowerCase() === 'true';

router.post('/me/avatar', (req, res, next) => {
  if (!uploadEnabled()) return next(new AppError('FEATURE_DISABLED', 'Şəkil yükləmə hələlik bağlıdır', 403));
  return avatarUpload(req, res, async (err) => {
    try {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') throw new AppError('FILE_TOO_LARGE', 'Şəkil ən çox 3 MB ola bilər', 413);
        throw new AppError('VALIDATION_ERROR', 'Fayl yüklənmədi', 400);
      }
      await avatarService.setForUser(req.user, req.file, req);
      ok(res, { user: authService.publicUser(req.user) }, {}, 201);
    } catch (e) { next(e); }
  });
});

// DELETE /customers/me/avatar → { user }  — yüklənmiş real şəkli sil (köhnə şəkillər üçün də işləyir)
router.delete('/me/avatar', async (req, res, next) => {
  try {
    await avatarService.clearForUser(req.user);
    ok(res, { user: authService.publicUser(req.user) });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Hesabın silinməsi
// POST /customers/me/delete { reason? } → { deleted: true }
// Aktiv sifariş varsa 409 ACTIVE_ORDER. Uğurlu olanda bütün sessiyalar ləğv olunur (tətbiq çıxış edir).
router.post(
  '/me/delete',
  validated(Joi.object({ reason: Joi.string().trim().allow('').max(300) })),
  async (req, res, next) => {
    try {
      const result = await customerAccount.deleteCustomerAccount({
        user: req.user,
        customer: req.customer,
        reason: req.body.reason || '',
        ip: req.ip,
      });
      ok(res, result);
    } catch (e) { next(e); }
  }
);

// ---------------------------------------------------------------- Yeniliklər (admin elanları)
// GET  /customers/news?before=<ISO>&limit=30 → { news: [...], hasMore, unread }
// POST /customers/news/read                  → hamısı oxundu (nişan sıfırlanır)
// Socket (customers otağı): news_published / news_updated / news_deleted

router.get('/news', async (req, res, next) => {
  try {
    const page = await newsService.listForCustomer(req.customer, { before: req.query.before, limit: req.query.limit });
    ok(res, { ...page, unread: await newsService.unreadForCustomer(req.customer) });
  } catch (e) { next(e); }
});

router.post('/news/read', async (req, res, next) => {
  try {
    await newsService.markReadByCustomer(req.customer._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Ofislə yazışma (dəstək)

router.get('/support', async (req, res, next) => {
  try {
    const page = await customerSupport.listMessages(req.customer._id, { before: req.query.before, limit: req.query.limit });
    ok(res, { ...page, unread: await customerSupport.unreadForCustomer(req.customer._id) });
  } catch (e) { next(e); }
});

router.post(
  '/support/messages',
  validated(Joi.object({
    text: Joi.string().trim().min(1).max(customerSupport.MAX_LEN).required().messages({ 'string.empty': 'Mesaj boş ola bilməz' }),
    clientMessageId: Joi.string().trim().max(64).allow(null, ''),
    lat: Joi.number().min(-90).max(90).allow(null),
    lng: Joi.number().min(-180).max(180).allow(null),
  })),
  async (req, res, next) => {
    try {
      const message = await customerSupport.sendFromCustomer(req.customer, req.body.text, {
        lat: req.body.lat,
        lng: req.body.lng,
        clientMessageId: req.body.clientMessageId || null,
      });
      ok(res, { message }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.post('/support/read', async (req, res, next) => {
  try {
    await customerSupport.markReadByCustomer(req.customer._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

// Ad, soyad, istifadəçi adı və email sonradan əlavə oluna bilər. İstifadəçi adı boş qala bilməz.
router.patch('/me', async (req, res, next) => {
  try {
    const { firstName, lastName, username, email, language, avatarKey, tripPinEnabled } = req.body;
    const user = req.user;

    let customerChanged = false;
    // Tətbiqin dili (push bildirişləri üçün). Yanlış dəyər səssizcə nəzərə alınmır.
    if (language !== undefined && CUSTOMER_LANGUAGES.includes(String(language))) {
      req.customer.language = String(language);
      customerChanged = true;
    }
    // Səfər PIN-i (müştərinin öz seçimi): açıqdırsa hər yeni sifarişdə PIN tələb olunur
    if (tripPinEnabled !== undefined) {
      if (typeof tripPinEnabled !== 'boolean') throw new AppError('VALIDATION_ERROR', 'tripPinEnabled true/false olmalıdır', 400);
      req.customer.tripPinEnabled = tripPinEnabled;
      customerChanged = true;
    }
    if (customerChanged) await req.customer.save();

    // Hazır cizgi avatar (tətbiqdəki şəkil açarı). null / '' → avatar silinir
    if (avatarKey !== undefined) {
      const key = String(avatarKey || '').trim().toLowerCase();
      if (key && !AVATAR_KEY_RE.test(key)) throw new AppError('VALIDATION_ERROR', 'Avatar düzgün deyil', 400);
      user.avatarKey = key || null;
    }

    if (firstName != null) user.firstName = String(firstName).trim().slice(0, 50);
    if (lastName != null) user.lastName = String(lastName).trim().slice(0, 50);

    if (username !== undefined) {
      const parsed = parseUsername(username);
      if (!parsed) {
        throw new AppError(
          'INVALID_USERNAME',
          'İstifadəçi adı 3–20 simvol olmalıdır (hərf, rəqəm, nöqtə, alt xətt)',
          400
        );
      }
      const taken = await User.findOne({ usernameLower: parsed.usernameLower, _id: { $ne: user._id } });
      if (taken) throw new AppError('USERNAME_TAKEN', 'Bu istifadəçi adı artıq tutulub', 409);
      user.username = parsed.username;
      user.usernameLower = parsed.usernameLower;
    }

    if (email !== undefined) {
      const value = String(email || '').trim().toLowerCase();
      if (value) {
        if (value.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          throw new AppError('INVALID_EMAIL', 'Email düzgün deyil', 400);
        }
        const used = await User.findOne({ email: value, _id: { $ne: user._id } });
        if (used) throw new AppError('EMAIL_TAKEN', 'Bu email artıq istifadə olunur', 409);
        user.email = value;
      } else {
        user.email = null;
      }
    }

    try {
      await user.save();
    } catch (e) {
      if (e && e.code === 11000) throw new AppError('USERNAME_TAKEN', 'Bu istifadəçi adı artıq tutulub', 409);
      throw e;
    }
    ok(res, { user: authService.publicUser(user), customer: req.customer });
  } catch (e) { next(e); }
});

router.post('/location', async (req, res, next) => {
  try {
    await locationService.updateCustomerLocation(req.customer, req.body);
    ok(res, { updated: true });
  } catch (e) { next(e); }
});

const toPoint = (p) => ({ ...tripPoint(p), label: p.label, address: p.address });

/** Yeni format: { pickup, stops[] }; köhnə format: pickupLat/pickupLng/destLat/destLng. */
function parseTrip(body) {
  const pickup = toPoint(body.pickup || { lat: body.pickupLat, lng: body.pickupLng });
  let rawStops = [];
  if (Array.isArray(body.stops) && body.stops.length) rawStops = body.stops;
  else if (body.dropoff) rawStops = [body.dropoff];
  else rawStops = [{ lat: body.destLat, lng: body.destLng }];
  if (rawStops.length > 4) throw new AppError('TOO_MANY_STOPS', 'At most 4 stops', 400);
  const stops = rawStops.map(toPoint);
  return { pickup, stops, destination: stops[stops.length - 1] };
}

// Sifarişdən əvvəl qiymət: DB-dəki aktiv tarifdən (admin dəyişə bilər) hesablanır.
router.post('/orders/quote', quoteLimiter, async (req, res, next) => {
  try {
    const { pickup, stops } = parseTrip(req.body);
    const requested = Array.isArray(req.body.vehicleTypes) && req.body.vehicleTypes.length
      ? req.body.vehicleTypes
      : pricingService.VEHICLE_TYPES;
    // Cavab müştərinin istədiyi adla qaytarılır (köhnə tətbiq köhnə adla soruşsa da işləsin)
    const types = requested.filter((t) => pricingService.VEHICLE_TYPES.includes(pricingService.normalizeVehicleType(t)));
    const metrics = await pricingService.resolveTripMetricsAsync({
      points: [pickup, ...stops],
      distanceMeters: req.body.distanceMeters,
      durationMin: req.body.durationMin,
    });
    const quotes = {};
    // Avtomatik tələb çarpanı: sifariş yaradılanda eyni xana / eyni keşdən gəlir (qiymət üst-üstə düşür)
    const demand = await surgeService
      .getDemandInfo(pickup.lat, pickup.lng, { customerId: req.customer && req.customer._id })
      .catch(() => ({ multiplier: 1 }));
    // Bölgə tarifi: sifariş yaradılanda da eyni qayda ilə (götürmə nöqtəsinin bölgəsi) seçilir
    const region = await require('../services/city.service').cityForPoint(pickup.lat, pickup.lng).catch(() => null);
    for (const vehicleType of types) {
      const q = await pricingService.calculateTripPrice({
        ...metrics,
        stopCount: stops.length - 1,
        vehicleType: pricingService.normalizeVehicleType(vehicleType),
        demandMultiplier: demand.multiplier,
        cityId: region ? region.id : null,
      });
      quotes[vehicleType] = {
        priceMinor: q.finalPriceMinor,
        price: q.finalPriceMinor / 100,
        surgeMultiplier: q.surgeMultiplier,
        demandMultiplier: q.demandMultiplier,
      };
      // Bölgə endirimi: tətbiq köhnə qiyməti üstüxətli göstərir (promo kodda olduğu kimi)
      if (q.regionDiscount && q.regionDiscount.amountMinor > 0) {
        quotes[vehicleType].originalPriceMinor = q.finalPriceMinor + q.regionDiscount.amountMinor;
        quotes[vehicleType].discountMinor = q.regionDiscount.amountMinor;
        quotes[vehicleType].regionDiscountPercent = q.regionDiscount.percent;
      }
    }
    // Yaxınlıqda boş Premium avtomobil yoxdursa tətbiq Premium-u seçilməz göstərir (köhnə tətbiqlər bu sahəni nəzərə almır)
    const premiumKeys = Object.keys(quotes).filter((t) => pricingService.normalizeVehicleType(t) === 'premium');
    if (premiumKeys.length) {
      const available = await vehicleClassService.premiumAvailable(pickup.lat, pickup.lng);
      premiumKeys.forEach((t) => { quotes[t].available = available; });
    }

    // Promo kod: hər sinif üçün endirimli qiymət (sifariş yaradılanda eyni qayda tətbiq olunur)
    let promo = null;
    const code = req.body.promoCode ? String(req.body.promoCode).trim().toUpperCase() : '';
    if (code) {
      promo = { code, valid: false, error: null };
      for (const t of Object.keys(quotes)) {
        try {
          const r = await promoService.validateAndQuote(code, req.customer._id, quotes[t].priceMinor, req.user._id, region ? region.id : null);
          const original = quotes[t].priceMinor;
          const before = quotes[t].originalPriceMinor ?? original; // bölgə endirimindən əvvəlki tam qiymət
          // Sifariş yaradılanda olduğu kimi: endirimdən sonra eyni qayda ilə yuvarlanır (qiymətlər üst-üstə düşsün)
          const round = quotes[t].regionDiscountPercent ? pricingService.roundDiscounted : pricingService.roundPrice;
          const finalMinor = round(original - Math.min(r.discountMinor || 0, original));
          quotes[t].originalPriceMinor = before;
          quotes[t].discountMinor = Math.max(0, before - finalMinor);
          quotes[t].priceMinor = finalMinor;
          quotes[t].price = quotes[t].priceMinor / 100;
          promo.valid = true;
        } catch (e) {
          // Bir sinif üçün uyğun olmaya bilər (məs. minimum məbləğ) - digərləri üçün işləyə bilər
          if (!promo.error) promo.error = { code: e.code || 'PROMO_INVALID', message: e.message };
        }
      }
      if (promo.valid) promo.error = null;
    }

    // Əvvəlki gec ləğvdən qalan haqq: sifariş yaradılanda qiymətə əlavə olunacaq (müştəri əvvəlcədən görsün)
    const debtMinor = feesService.sumFees(await feesService.pendingFeesOf(req.customer._id));
    if (debtMinor) {
      for (const t of Object.keys(quotes)) {
        quotes[t].cancellationDebtMinor = debtMinor;
        quotes[t].priceMinor += debtMinor;
        quotes[t].price = quotes[t].priceMinor / 100;
        if (quotes[t].originalPriceMinor != null) quotes[t].originalPriceMinor += debtMinor;
      }
    }
    ok(res, {
      quotes,
      promo,
      ...metrics,
      cancellationDebtMinor: debtMinor,
      // > 1 → tətbiq "Yüksək tələb" nişanını göstərir
      demandMultiplier: demand.multiplier || 1,
      currency: 'AZN',
    });
  } catch (e) { next(e); }
});

// Texniki işlər rejimində yeni sifariş qəbul edilmir (503 MAINTENANCE); aktiv səfərlər davam edir
router.post('/orders', blockDuringMaintenance, async (req, res, next) => {
  try {
    const { promoCode } = req.body;
    const paymentMethod = req.body.paymentMethod
      ? String(req.body.paymentMethod).toUpperCase()
      : req.body.payment
      ? String(req.body.payment).toUpperCase()
      : undefined;
    const { pickup, stops, destination } = parseTrip(req.body);
    assertDistinctLegs([pickup, ...stops]);
    const order = await orderService.createOrder({
      customer: req.customer,
      user: req.user,
      pickup,
      destination,
      stops,
      vehicleType: req.body.vehicleType || 'basic',
      distanceMeters: req.body.distanceMeters,
      durationMin: req.body.durationMin,
      promoCode,
      paymentMethod,
      passenger: req.body.passenger,
      note: req.body.note,
      options: req.body.options,
      // Uşaq rejimi: valideyn uşağı üçün sifariş verir — PIN məcburi, sürücü "Uşaq sərnişin" görür
      childMode: req.body.childMode === true || req.body.childMode === 'true',
      // Təhlükəsizlik kodu: sərnişin bu sifariş üçün özü seçib (istəyə bağlı)
      requirePin: req.body.requirePin === true || req.body.requirePin === 'true',
      idempotencyKey: req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).slice(0, 100) : undefined,
    });
    ok(res, { order: publicOrder(order) }, {}, 201);
  } catch (e) { next(e); }
});

// GET /customers/orders?before=<ISO createdAt>&limit=20 → { orders, hasMore, nextBefore }
router.get('/orders', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 30, 1), 50);
    const filter = { customerId: req.customer._id, deletedAt: null };
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) filter.createdAt = { $lt: before };
    const fetched = await Order.find(filter).sort({ createdAt: -1 }).limit(limit + 1);
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;

    // Tarixçə üçün: hər sifarişə sürücü məlumatı və müştərinin verdiyi ulduz əlavə olunur.
    const driverIds = [...new Set(rows.map((o) => o.driverId && String(o.driverId)).filter(Boolean))];
    const drivers = driverIds.length
      ? await Driver.find({ _id: { $in: driverIds } }).populate('vehicleId')
      : [];
    const users = drivers.length
      ? await User.find({ _id: { $in: drivers.map((d) => d.userId) } })
      : [];
    const userById = new Map(users.map((u) => [String(u._id), u]));
    const driverById = new Map();
    drivers.forEach((d) => {
      const u = userById.get(String(d.userId));
      driverById.set(String(d._id), {
        id: d._id,
        firstName: u && u.firstName,
        lastName: u && u.lastName,
        // Telefon yalnız aktiv səfərdə göstərilir (aşağıda): bitmiş səfərlərdə sürücünün nömrəsi açıq qalmır
        phone: u && u.phone,
        ratingAvg: d.ratingAvg,
        ratingCount: d.ratingCount,
        vehicle: d.vehicleId
          ? {
            make: d.vehicleId.make,
            model: d.vehicleId.model,
            color: d.vehicleId.color,
            plateNumber: d.vehicleId.plateNumber,
          }
          : null,
      });
    });
    const ratings = await Rating.find({ orderId: { $in: rows.map((o) => o._id) } }).select('orderId score');
    const scoreByOrder = new Map(ratings.map((r) => [String(r.orderId), r.score]));
    const complaints = await Complaint.find({ orderId: { $in: rows.map((o) => o._id) } })
      .sort({ createdAt: -1 })
      .select('orderId status category createdAt')
      .lean();
    const complaintByOrder = new Map();
    complaints.forEach((c) => {
      if (!complaintByOrder.has(String(c.orderId))) complaintByOrder.set(String(c.orderId), { status: c.status, category: c.category, createdAt: c.createdAt });
    });

    const orders = rows.map((o) => {
      const drv = o.driverId ? driverById.get(String(o.driverId)) || null : null;
      return publicOrder(o, {
        driver: drv ? { ...drv, phone: isOngoing(o.status) ? drv.phone : undefined } : null,
        myRating: scoreByOrder.get(String(o._id)) || null,
        complaint: complaintByOrder.get(String(o._id)) || null,
      });
    });
    const nextBefore = hasMore && rows.length ? rows[rows.length - 1].createdAt : null;
    ok(res, { orders, hasMore, nextBefore });
  } catch (e) { next(e); }
});

/**
 * Sərnişinə göstərilən sürücü + avtomobil.
 * Avtomobil Driver.vehicleId-də deyilsə (köhnə qeydiyyat / admin əlavə edib, bağlantı qurulmayıb)
 * Vehicle.driverId ilə tapılır — əvvəl bu halda səfər ekranında maşın məlumatı ümumiyyətlə görünmürdü.
 */
async function publicDriver(order) {
  if (!order || !order.driverId) return null;
  const d = await Driver.findById(order.driverId).populate('vehicleId');
  const u = d ? await User.findById(d.userId) : null;
  if (!d || !u) return null;
  let v = d.vehicleId && d.vehicleId.plateNumber !== undefined ? d.vehicleId : null;
  if (!v) {
    v = await Vehicle.findOne({ driverId: d._id }).sort({ isActive: -1, updatedAt: -1 }).lean();
    // Bağlantını bərpa et ki, növbəti dəfə birbaşa tapılsın
    if (v) Driver.updateOne({ _id: d._id, vehicleId: null }, { $set: { vehicleId: v._id } }).catch(() => {});
  }
  const live = isActive(order.status) && order.status !== OrderStatus.TRIP_COMPLETED && order.status !== OrderStatus.RATING_PENDING;
  return {
    id: d._id,
    firstName: u.firstName,
    lastName: u.lastName,
    // Bitmiş səfərdən sonra sürücünün nömrəsi və canlı yeri göstərilmir
    phone: live ? u.phone : undefined,
    ratingAvg: d.ratingAvg,
    location: live ? d.location : undefined,
    vehicle: v
      ? { make: v.make || '', model: v.model || '', color: v.color || '', plateNumber: v.plateNumber || '', year: v.year || null, seats: v.seats || null }
      : null,
  };
}

// Aktiv sifariş. Aktiv səfər yoxdursa, sürücüyə hələ ulduz verilməmiş bitmiş səfər
// { awaitingRating: true } ilə qaytarılır (CustomerHome-da "qiymətləndir" kartı üçün).
// Qeyd: '/orders/:id'-dən əvvəl təyin olunmalıdır.
router.get('/orders/active', async (req, res, next) => {
  try {
    const waiting = [OrderStatus.TRIP_COMPLETED, OrderStatus.RATING_PENDING];
    const inactive = [
      OrderStatus.COMPLETED,
      OrderStatus.CUSTOMER_CANCELLED,
      OrderStatus.DRIVER_CANCELLED,
      OrderStatus.ADMIN_CANCELLED,
      OrderStatus.EXPIRED,
    ];
    const live = await Order.findOne({
      customerId: req.customer._id,
      deletedAt: null,
      status: { $nin: [...inactive, ...waiting] },
    }).select('+startPin').sort({ createdAt: -1 });
    if (live) {
      const settings = await getSettings();
      const cancelFee = await feesService.cancellationFeeFor(live, settings).catch(() => null);
      return ok(res, {
        order: withTripPin(live, publicOrder(live), settings.tripPinEnabled),
        driver: await publicDriver(live),
        awaitingRating: false,
        cancelFee: cancelFee ? { amountMinor: cancelFee.amountMinor, reason: cancelFee.reason, freeUntil: cancelFee.freeUntil, feeMinor: cancelFee.feeMinor || cancelFee.amountMinor } : null,
      });
    }

    const pending = await Order.findOne({
      customerId: req.customer._id,
      deletedAt: null,
      status: { $in: waiting },
      driverId: { $ne: null },
    }).sort({ completedAt: -1, createdAt: -1 });
    if (pending && !pending.ratingId && !(await Rating.exists({ orderId: pending._id }))) {
      return ok(res, { order: publicOrder(pending), driver: await publicDriver(pending), awaitingRating: true });
    }
    return ok(res, { order: null, driver: null, awaitingRating: false });
  } catch (e) { next(e); }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id }).select('+startPin');
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    const driverPublic = await publicDriver(order);
    const { tripPinEnabled } = await getSettings();
    ok(res, { order: withTripPin(order, publicOrder(order), tripPinEnabled), driver: driverPublic });
  } catch (e) { next(e); }
});

// GET /customers/orders/:id/receipt?lang=az → { fileName, mime, base64 }
// PDF qəbz hər dəfə sifarişdən yenidən qurulur — bazaya / diskə heç nə yazılmır.
router.get('/orders/:id/receipt', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    if (!receiptService.canHaveReceipt(order)) {
      throw new AppError('RECEIPT_NOT_AVAILABLE', 'Qəbz yalnız bitmiş səfər üçün verilir', 409);
    }
    const lang = CUSTOMER_LANGUAGES.includes(String(req.query.lang)) ? String(req.query.lang) : req.customer.language || 'az';
    const driver = await publicDriver(order);
    const pdf = await receiptService.buildReceiptPdf({ order, driver, lang });
    res.set('Cache-Control', 'no-store');
    ok(res, { fileName: receiptService.receiptFileName(order), mime: 'application/pdf', base64: pdf.toString('base64') });
  } catch (e) { next(e); }
});

// GET /customers/orders/:id/cancel-fee → indi ləğv etsə tutulacaq haqq (təsdiq pəncərəsi üçün)
router.get('/orders/:id/cancel-fee', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    const fee = await feesService.cancellationFeeFor(order, await getSettings(), feesService.cancelPressedAt(order, req.query.agoMs));
    ok(res, { amountMinor: fee.amountMinor, reason: fee.reason, freeUntil: fee.freeUntil, feeMinor: fee.feeMinor || fee.amountMinor });
  } catch (e) { next(e); }
});

router.post(
  '/orders/:id/cancel',
  validated(Joi.object({
    reason: Joi.string().trim().allow('', null).max(300),
    // İnternetsiz basılmış ləğv: neçə ms əvvəl basılıb (haqq həmin ana görə hesablanır)
    requestedAgoMs: Joi.number().min(0).allow(null),
  })),
  async (req, res, next) => {
    try {
      const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
      if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
      const cancelled = await orderService.cancelOrder({ order, user: req.user, role: 'CUSTOMER', reason: req.body.reason || undefined, requestedAgoMs: req.body.requestedAgoMs || 0 });
      ok(res, {
        order: publicOrder(cancelled),
        cancellationFeeMinor: (cancelled && cancelled.cancellationFee && cancelled.cancellationFee.amountMinor) || 0,
      });
    } catch (e) { next(e); }
  }
);

router.post(
  '/orders/:id/rating',
  validated(Joi.object({
    score: Joi.number().integer().min(1).max(5).required().messages({ 'any.required': 'Ulduz seçin', 'number.base': 'Ulduz seçin' }),
    comment: Joi.string().trim().allow('', null).max(500),
  })),
  async (req, res, next) => {
    try {
      const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
      if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
      ok(res, { rating: await orderService.rateOrder({ order, customer: req.customer, score: req.body.score, comment: req.body.comment || '' }) });
    } catch (e) { next(e); }
  }
);

// ---------------------------------------------------------------- Marşrutun dəyişməsi (Bolt kimi)
// POST /customers/orders/:id/route/quote { stops:[{lat,lng,label,address}], distanceMeters?, durationMin? }
//   → { quote: { previousPriceMinor, priceMinor, differenceMinor, distanceMeters, traveledMeters, remainingMeters, ... } }
//   distanceMeters/durationMin: tətbiqin Mapbox marşrutu (səfər başlayıbsa sürücünün yerindən yeni ünvanlara)
// POST /customers/orders/:id/route { stops, distanceMeters?, durationMin?, expectedPriceMinor }
//   → { order, quote }  |  409 PRICE_CHANGED (details.quote — yeni qiyməti göstərib yenidən təsdiq alın)
const routeBody = Joi.object({
  stops: Joi.array().min(1).max(routeChange.MAX_STOPS).items(Joi.object({
    lat: Joi.number().min(-90).max(90).required(),
    lng: Joi.number().min(-180).max(180).required(),
    label: Joi.string().allow('', null).max(200),
    address: Joi.string().allow('', null).max(300),
  }).unknown(true)).required(),
  distanceMeters: Joi.number().min(0).max(2_000_000).allow(null),
  durationMin: Joi.number().min(0).max(1440).allow(null),
  expectedPriceMinor: Joi.number().integer().min(0).allow(null),
});

router.post('/orders/:id/route/quote', quoteLimiter, validated(routeBody), async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    const quote = await routeChange.quoteRouteChange({
      order, stops: req.body.stops, distanceMeters: req.body.distanceMeters, durationMin: req.body.durationMin,
    });
    ok(res, { quote });
  } catch (e) { next(e); }
});

router.post('/orders/:id/route', validated(routeBody), async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    const result = await routeChange.applyRouteChange({
      order,
      stops: req.body.stops,
      distanceMeters: req.body.distanceMeters,
      durationMin: req.body.durationMin,
      expectedPriceMinor: req.body.expectedPriceMinor,
      actorUserId: req.user._id,
    });
    ok(res, { order: publicOrder(result.order), quote: result.quote });
  } catch (e) { next(e); }
});

// Bahşiş (nağd): { amountMinor } — 0 bahşişi ləğv edir. Yalnız səfər bitməzdən əvvəl.
router.post(
  '/orders/:id/tip',
  validated(Joi.object({ amountMinor: Joi.number().integer().min(0).max(100000).required() })),
  async (req, res, next) => {
    try {
      const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
      if (!order) throw new AppError('ORDER_NOT_FOUND', 'Sifariş tapılmadı', 404);
      const updated = await orderService.setTip({ order, amountMinor: req.body.amountMinor });
      ok(res, { order: publicOrder(updated) });
    } catch (e) { next(e); }
  }
);

// "Dostunu dəvət et": şəxsi kod, dəvət olunanlar, mükafat promo kodları
router.get('/referral', async (req, res, next) => {
  try {
    ok(res, await referralService.overview(req.customer, req.user));
  } catch (e) { next(e); }
});

router.post(
  '/referral/apply',
  validated(Joi.object({ code: Joi.string().trim().min(3).max(20).required() })),
  async (req, res, next) => {
    try {
      ok(res, await referralService.applyCode(req.customer, req.body.code));
    } catch (e) { next(e); }
  }
);

router.post(
  '/orders/:id/complaints',
  validated(Joi.object({
    category: Joi.string().valid(...COMPLAINT_CATEGORIES).required().messages({ 'any.only': 'Mövzunu seçin', 'any.required': 'Mövzunu seçin' }),
    description: Joi.string().trim().min(5).max(1000).required().messages({
      'string.empty': 'Nə baş verdiyini yazın',
      'string.min': 'Bir az ətraflı yazın (ən azı 5 simvol)',
      'any.required': 'Nə baş verdiyini yazın',
    }),
    attachments: Joi.array().items(Joi.string().max(500)).max(5),
  })),
  async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Sifariş tapılmadı', 404);
    const lost = req.body.category === 'LOST_ITEM';
    if (lost) {
      // Unudulmuş əşya: yalnız bitmiş səfər üçün, səfərdən sonra müəyyən saat ərzində
      const { lostItemReportHours } = await getSettings();
      const hours = Number(lostItemReportHours) || 72;
      const doneAt = order.completedAt || order.updatedAt;
      if (!order.driverId || !order.completedAt) throw new AppError('LOST_ITEM_NOT_ALLOWED', 'Yalnız bitmiş səfər üçün bildirmək olar', 409);
      if (Date.now() - new Date(doneAt).getTime() > hours * 3600 * 1000) {
        throw new AppError('LOST_ITEM_TOO_LATE', `Səfərdən ${hours} saat keçib. Ofislə əlaqə saxlayın`, 409);
      }
    }
    // Unudulmuş əşya bildirişi ayrıca sayılır: açıq şikayət olsa da göndərmək olar (və əksinə)
    const open = await Complaint.findOne({
      orderId: order._id,
      status: { $nin: ['RESOLVED', 'REJECTED'] },
      category: lost ? 'LOST_ITEM' : { $ne: 'LOST_ITEM' },
    });
    if (open) {
      throw new AppError('COMPLAINT_EXISTS', lost ? 'Bu səfər üzrə bildirişiniz artıq göndərilib' : 'Bu səfər üzrə şikayətiniz artıq baxılır', 409);
    }
    const c = await Complaint.create({
      orderId: order._id,
      customerId: req.customer._id,
      driverId: order.driverId,
      category: req.body.category,
      description: req.body.description,
      attachments: req.body.attachments || [],
    });
    adminFeed.feedback({ order, complaint: { _id: c._id, category: c.category } });
    if (lost && order.driverId) {
      // Sürücüyə dərhal: tətbiq açıqdırsa pəncərə, bağlıdırsa push. Sürücü sərnişinə zəng edə bilər.
      const u = req.user;
      const payload = {
        orderId: order._id,
        complaintId: c._id,
        description: c.description,
        customerName: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username || '',
        customerPhone: u.phone || '',
        completedAt: order.completedAt,
      };
      realtime.toDriver(order.driverId, 'lost_item_reported', payload);
      require('../services/push.service').notifyLostItem(order.driverId, { orderId: order._id, description: c.description }).catch(() => {});
    }
    ok(res, { complaint: c }, {}, 201);
  } catch (e) { next(e); }
  }
);

// FCM cihaz tokeni: tətbiq açılanda / token yenilənəndə göndərilir (push bildirişləri üçün)
router.post(
  '/fcm-token',
  validated(Joi.object({
    token: Joi.string().trim().min(20).max(4096).required(),
    // İstəyə bağlı: cihazdakı tətbiq versiyası (yeniləmə bildirişləri üçün)
    appVersionCode: Joi.number().integer().min(1),
    appVersionName: Joi.string().trim().max(30).allow(''),
    appPlatform: Joi.string().valid('android', 'ios'),
  })),
  async (req, res, next) => {
    try {
      const { Customer } = require('../models');
      // Eyni cihaz başqa hesabla açılıbsa köhnə hesabdan token götürülür (bildiriş səhv adama getməsin)
      await Customer.updateMany({ fcmToken: req.body.token, _id: { $ne: req.customer._id } }, { $set: { fcmToken: null } });
      await Customer.updateOne({ _id: req.customer._id }, { $set: { fcmToken: req.body.token, fcmTokenUpdatedAt: new Date() } });
      if (req.body.appVersionCode) {
        await require('../services/appVersion.service').rememberCustomerVersion(req.customer._id, {
          versionCode: req.body.appVersionCode,
          versionName: req.body.appVersionName,
          platform: req.body.appPlatform,
        });
      }
      ok(res, { saved: true });
    } catch (e) { next(e); }
  }
);

router.delete('/fcm-token', async (req, res, next) => {
  try {
    const { Customer } = require('../models');
    await Customer.updateOne({ _id: req.customer._id }, { $set: { fcmToken: null } });
    ok(res, { removed: true });
  } catch (e) { next(e); }
});

// Xəritə nişanları (müştəri): svetoforlar, piyada keçidləri / radarlar, reklam lövhələri. ETag / 304 — sürücü ilə eyni keş.
router.get('/traffic-lights', async (req, res, next) => {
  try {
    await require('../services/trafficLight.service').sendPayload(req, res);
  } catch (e) { next(e); }
});
router.get('/road-alerts', async (req, res, next) => {
  try {
    await require('../services/roadAlert.service').sendPayload(req, res);
  } catch (e) { next(e); }
});
/** Xəritə nişanları bölgə-bölgə: ?t=5157-3040.etag,... (services/mapSigns.service.js) */
router.get('/map-signs', async (req, res, next) => {
  try {
    await require('../services/mapSigns.service').sendTiles(req, res, 'customer');
  } catch (e) { next(e); }
});
router.get('/billboards', async (req, res, next) => {
  try {
    await require('../services/billboard.service').sendPayload(req, res, 'customer');
  } catch (e) { next(e); }
});

// Müştəri üçün ofis (dəstək) məlumatı: mövqeyə ən yaxın şəhərin ofisi + bütün ofislər
router.get('/office', async (req, res, next) => {
  try {
    const all = await cityService.listActive();
    const near = await cityService.cityForPoint(req.query.lat, req.query.lng);
    const nearest = near ? all.find((c) => String(c._id) === String(near.id)) || null : null;
    ok(res, { nearest, cities: all.filter((c) => c.officePhone || c.officeAddress) });
  } catch (e) { next(e); }
});

const ISSUE_TYPES = ['DRIVER_NOT_ARRIVED', 'WRONG_PICKUP', 'WRONG_DESTINATION', 'PAYMENT_PROBLEM', 'PRICE_PROBLEM', 'APP_PROBLEM', 'SAFETY', 'ACCIDENT', 'OTHER'];
const MAX_ISSUES_PER_ORDER = 5;

router.post(
  '/orders/:id/issues',
  validated(Joi.object({
    type: Joi.string().valid(...ISSUE_TYPES).required(),
    description: Joi.string().trim().allow('').max(1000),
  })),
  async (req, res, next) => {
    try {
      const order = await Order.findOne({ _id: req.params.id, customerId: req.customer._id });
      if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
      const count = await OrderIssue.countDocuments({ orderId: order._id, reporterUserId: req.user._id });
      if (count >= MAX_ISSUES_PER_ORDER) {
        throw new AppError('TOO_MANY_ISSUES', 'Bu səfər üzrə çox sayda müraciət göndərilib. Dəstəyə yazın', 429);
      }
      const issue = await OrderIssue.create({
        orderId: order._id,
        reporterRole: 'CUSTOMER',
        reporterUserId: req.user._id,
        type: req.body.type,
        description: req.body.description || '',
      });
      adminFeed.issue(issue);
      ok(res, { issue }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.get('/orders/:id/messages', async (req, res, next) => {
  try {
    ok(res, { messages: await chatService.listMessages(req.params.id, req.user) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/messages', async (req, res, next) => {
  try {
    const msg = await chatService.sendMessage({
      orderId: req.params.id,
      senderUser: req.user,
      message: req.body.message,
      clientMessageId: req.body.clientMessageId,
    });
    ok(res, { message: msg }, {}, 201);
  } catch (e) { next(e); }
});

module.exports = router;