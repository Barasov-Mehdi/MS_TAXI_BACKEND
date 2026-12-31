const router = require('express').Router();
const mongoose = require('mongoose');
const Joi = require('joi');
const { authenticate, requireRoles } = require('../middleware/auth');
const { ok, AppError } = require('../utils/errors');
const { driverOrder } = require('../utils/publicOrder');
const { getSettings } = require('../services/settings.service');
const { radiusLimits } = require('../utils/driverRadius');
const orderService = require('../services/order.service');
const dispatchService = require('../services/dispatch.service');
const locationService = require('../services/location.service');
const presence = require('../services/driverPresence.service');
const driverIdle = require('../services/driverIdle.service');
const aynaPermits = require('../services/ayna/permits');
const {
  Order, Vehicle, WalletTransaction, OrderIssue, Customer, User, Driver, TripEarning,
  Rating, OrderStatusHistory, DriverDeleteRequest,
} = require('../models');
const { OrderStatus } = require('../utils/orderStatus');
const { publicUser } = require('../services/auth.service');
const chatService = require('../services/chat.service');
const cityService = require('../services/city.service');
const supportService = require('../services/support.service');
const documentService = require('../services/document.service');
const newsService = require('../services/news.service');
const appVersion = require('../services/appVersion.service');
const maintenance = require('../services/maintenance.service');
const realtime = require('../websocket/emitter');
const liveLocation = require('../services/liveLocation.service');
const { haversineMeters } = require('../utils/geo');
const adminFeed = require('../websocket/adminFeed');
const multer = require('multer');

// Sənəd şəkli yaddaşda saxlanır (diskə yazılmır), sonra GridFS-ə ötürülür
const uploadImage = multer({ storage: multer.memoryStorage(), limits: { fileSize: documentService.MAX_BYTES, files: 1 } }).single('file');
const withUpload = (req, res, next) =>
  uploadImage(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return next(new AppError('FILE_TOO_LARGE', 'Şəkil ən çox 8 MB ola bilər', 413));
    return next(new AppError('VALIDATION_ERROR', 'Fayl yüklənmədi', 400));
  });

router.use(authenticate, requireRoles('DRIVER'));

// ---- /me əlavə məlumat keşi ----
// Köhnə tətbiq versiyaları /me-ni hər 5 san çağırır; hər çağırış ~6 əlavə Mongo sorğusu idi (avtomobil, şəhər,
// oxunmamış dəstək / xəbər, sənədlər). Bunlar nadir dəyişir: sürücü üzrə ME_EXTRAS_TTL_MS keşlənir. Sürücünün özü
// (onlayn, balans, sifariş) həmişə təzədir. Sürücü özü nəyisə dəyişəndə (istənilən GET olmayan sorğu) keş silinir.
const ME_EXTRAS_TTL_MS = Number(process.env.DRIVER_ME_CACHE_MS || 20000);
const ME_EXTRAS_MAX = 50000;
const meExtrasCache = new Map(); // driverId -> { at, promise }
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.driver) meExtrasCache.delete(String(req.driver._id));
  next();
});
function meExtras(driverDoc) {
  const key = String(driverDoc._id);
  const now = Date.now();
  const hit = ME_EXTRAS_TTL_MS > 0 && meExtrasCache.get(key);
  if (hit && now - hit.at < ME_EXTRAS_TTL_MS) return hit.promise;
  const promise = (async () => {
    const [vehicle, city, supportUnread, newsUnread, docs] = await Promise.all([
      loadVehicle(driverDoc),
      cityService.getCity(driverDoc.cityId),
      supportService.unreadForDriver(driverDoc._id),
      newsService.unreadForDriver(driverDoc),
      documentService.listForDriver(driverDoc._id),
    ]);
    return { vehicle, city: cityService.publicCity(city), supportUnread, newsUnread, documents: docs.summary, cityId: String(driverDoc.cityId || ''), vehicleId: String(driverDoc.vehicleId || '') };
  })();
  promise.catch(() => meExtrasCache.delete(key));
  if (ME_EXTRAS_TTL_MS > 0) {
    if (meExtrasCache.size >= ME_EXTRAS_MAX) {
      for (const [k, v] of meExtrasCache) {
        if (now - v.at >= ME_EXTRAS_TTL_MS || meExtrasCache.size >= ME_EXTRAS_MAX) meExtrasCache.delete(k);
        else break;
      }
    }
    meExtrasCache.set(key, { at: now, promise });
  }
  return promise;
}

/**
 * Sürücüyə qaytarılan sifarişlərə sərnişinin adı və telefonu əlavə edir.
 * Order yalnız customerId (Customer sənədi) saxlayır; ad/telefon Customer.userId → User-dədir.
 * Bu route-lar yalnız sürücünün öz sifarişlərini qaytardığı üçün məlumat yalnız həmin sürücüyə açılır.
 */
const PHONE_AFTER_TRIP_MS = Number(process.env.DRIVER_PHONE_AFTER_TRIP_MIN || 120) * 60 * 1000;
function phoneVisibleToDriver(o) {
  if (!o || !o.status) return false;
  // eslint-disable-next-line global-require
  const { isActive } = require('../utils/orderStatus');
  const done = [OrderStatus.TRIP_COMPLETED, OrderStatus.RATING_PENDING, OrderStatus.COMPLETED].includes(o.status);
  if (!done) return isActive(o.status); // ləğv / vaxtı bitmiş sifariş: nömrə yoxdur
  // Səfər bitib (qiymətləndirmə gözlənilsə də): yalnız qısa müddət
  const end = o.completedAt ? new Date(o.completedAt).getTime() : 0;
  return end > 0 && Date.now() - end < PHONE_AFTER_TRIP_MS;
}

async function withCustomers(input) {
  const single = !Array.isArray(input);
  const list = single ? [input] : input;
  const docs = list.filter(Boolean);
  const ids = [...new Set(docs.map((o) => String(o.customerId)))];
  const customers = ids.length
    ? await Customer.find({ _id: { $in: ids } }).populate('userId', 'firstName lastName username phone').lean()
    : [];
  const byId = new Map(customers.map((c) => [String(c._id), c.userId]));
  const ratingById = new Map(customers.map((c) => [String(c._id), c.ratingCount ? { avg: Math.round(c.ratingAvg * 10) / 10, count: c.ratingCount } : null]));
  const out = list.map((o) => {
    if (!o) return o;
    const obj = driverOrder(o); // endirim / promo sürücüyə göstərilmir
    const u = byId.get(String(o.customerId));
    const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.username || '';
    // Sifariş başqası üçün verilibsə sürücü həmin şəxsin adı/nömrəsi ilə əlaqə saxlayır.
    const other = obj.passenger && obj.passenger.forOther ? obj.passenger : null;
    return {
      ...obj,
      customerName: (other && other.name) || name,
      // AUDIT FIX (məxfilik): əvvəl sürücü "Sifarişlərim" tarixçəsində (son 50 sifariş) BÜTÜN keçmiş sərnişinlərin
      // nömrəsini görürdü — nömrə toplamaq mümkün idi. İndi nömrə yalnız aktiv sifarişdə və bitəndən sonra
      // qısa müddət (unudulmuş əşya və s.) göstərilir.
      customerPhone: phoneVisibleToDriver(obj) ? (other && other.phone) || u?.phone || '' : '',
      forOther: Boolean(other),
      customerRating: ratingById.get(String(o.customerId)) || null,
    };
  });
  return single ? out[0] : out;
}

function validated(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error) return next(new AppError('VALIDATION_ERROR', error.details[0].message, 400));
    req.body = value;
    next();
  };
}

async function loadVehicle(driver) {
  return driver.vehicleId ? Vehicle.findById(driver.vehicleId).lean() : null;
}

// Tətbiqin ehtiyac duyduğu limitlər (radius yuxarı həddi və s.)
async function limits() {
  const st = await getSettings();
  return {
    maxDriverRadius: radiusLimits(st).max,
    // Sürücünün seçə biləcəyi ən kiçik radius (admin ayarı)
    minDriverRadius: radiusLimits(st).min,
    defaultDriverRadius: st.defaultDriverRadius,
    // Tətbiq tarifi buradan göstərir (sabit kod yox): admin ayarı dəyişəndə tətbiq də dəyişir
    commission: {
      type: st.tripCommissionType === 'FIXED' ? 'FIXED' : 'PERCENTAGE',
      normal: Number(st.tripCommission ?? 10),
      low: Number(st.lowRatingCommission ?? 15),
      threshold: Number(st.ratingThreshold ?? 3),
      lowInclusive: st.lowRatingInclusive !== false,
    },
    // Yeni imkanlar: tətbiq ayara görə göstərir / gizlədir
    tripPinEnabled: Boolean(st.tripPinEnabled),
    tipsEnabled: st.tipsEnabled !== false,
    destinationFilterEnabled: st.destinationFilterEnabled !== false,
    destinationFilterDailyLimit: Number(st.destinationFilterDailyLimit) || 2,
    // Tətbiq "Evə gedirəm" izahında göstərir
    destinationFilterMinProgressPct: Number(st.destinationFilterMinProgressPct) || 20,
    destinationFilterMaxHours: Number(st.destinationFilterMaxHours) || 3,
    destinationFilterArriveMeters: Number(st.destinationFilterArriveMeters) || 500,
    // Tətbiq "Niyə onlayn ola bilmirəm?" kartını düyməyə basmadan göstərsin (POST /online ilə eyni qayda)
    minimumDriverBalance: Number(st.minimumDriverBalance) || 0,
    negativeBalanceAllowed: Boolean(st.negativeBalanceAllowed),
  };
}

// DİQQƏT: User sənədi birbaşa qaytarılmır (passwordHash, OTP/reset kodları sızmasın).
router.get('/me', async (req, res, next) => {
  try {
    const lim = await limits();
    const driver = req.driver.toObject();
    // Köhnə sənədlərdə radius admin həddindən böyük ola bilər (məs. 45000 → tətbiqdə "45.0 km"):
    // axtarışda onsuz da maxDriverRadius ilə məhdudlaşır, ona görə tətbiqə real işləyən dəyər qaytarılır.
    if (lim.maxDriverRadius && driver.radiusMeters > lim.maxDriverRadius) driver.radiusMeters = lim.maxDriverRadius;
    // Köhnə kiçik seçim (məs. 500 m) minimuma qaldırılmış göstərilir: axtarış da onu istifadə edir
    if (lim.minDriverRadius && driver.radiusMeters < lim.minDriverRadius) driver.radiusMeters = lim.minDriverRadius;
    let extras = await meExtras(req.driver);
    // Şəhər / avtomobil admin tərəfindən dəyişibsə keş köhnədir: dərhal yenilə
    if (extras.cityId !== String(req.driver.cityId || '') || extras.vehicleId !== String(req.driver.vehicleId || '')) {
      meExtrasCache.delete(String(req.driver._id));
      extras = await meExtras(req.driver);
    }
    ok(res, {
      user: publicUser(req.user),
      driver,
      vehicle: extras.vehicle,
      limits: lim,
      // Şəhər + ofis məlumatı ("Ofislə əlaqə" bölməsi). null → sürücü şəhər seçməlidir.
      city: extras.city,
      supportUnread: extras.supportUnread,
      // "Yeniliklər" bölməsində oxunmamış elan sayı
      newsUnread: extras.newsUnread,
      documents: extras.documents,
      // Texniki işlər rejimi: tətbiq 5 san-lik sinxronizasiyada da görür (socket hadisəsi itsə belə)
      maintenance: await maintenance.getStatus().catch(() => ({ enabled: false, message: '', until: null })),
    });
  } catch (e) { next(e); }
});

const nameField = Joi.string().trim().min(1).max(50).messages({
  'string.empty': 'Ad boş ola bilməz',
  'string.max': 'Ən çox 50 simvol',
});

router.patch(
  '/me',
  validated(Joi.object({
    firstName: nameField,
    lastName: nameField,
    email: Joi.string().trim().lowercase().email().allow('', null).messages({ 'string.email': 'E-poçt düzgün deyil' }),
  })),
  async (req, res, next) => {
    try {
      const { firstName, lastName, email } = req.body;
      if (firstName !== undefined) req.user.firstName = firstName;
      if (lastName !== undefined) req.user.lastName = lastName;
      if (email !== undefined) {
        const next_ = email || null;
        if (next_ && (await User.exists({ email: next_, _id: { $ne: req.user._id } }))) {
          throw new AppError('EMAIL_TAKEN', 'Bu e-poçt artıq istifadə olunur', 409);
        }
        req.user.email = next_;
      }
      await req.user.save();
      ok(res, { user: publicUser(req.user) });
    } catch (e) { next(e); }
  }
);

/**
 * Şəhəri seç. Yalnız şəhəri olmayan (köhnə) sürücülər üçün: sonradan dəyişmək yalnız baş admin vasitəsilə.
 * (Əks halda sürücü bir regional ofisdən qaçıb başqasına keçə bilərdi.)
 */
router.patch('/me/city', async (req, res, next) => {
  try {
    // Köhnə bazadan köçürülən sürücüdə artıq mövcud olmayan şəhərin id-si qala bilər: /me "şəhər yoxdur" göstərir,
    // seçəndə isə "kilidlidir" xətası gəlirdi. Şəhər həqiqətən varsa kilid qalır, yoxdursa sürücü yenidən seçir.
    const stale = !!req.driver.cityId && !(await cityService.getCity(req.driver.cityId));
    if (req.driver.cityId && !stale) throw new AppError('CITY_LOCKED', 'Şəhəri dəyişmək üçün ofislə əlaqə saxlayın', 409);
    const city = await cityService.requireActiveCity(req.body && req.body.cityId);
    const r = await Driver.updateOne({ _id: req.driver._id, ...(stale ? {} : { cityId: null }) }, { $set: { cityId: city._id } });
    if (!r.modifiedCount) throw new AppError('CITY_LOCKED', 'Şəhəri dəyişmək üçün ofislə əlaqə saxlayın', 409);
    ok(res, { city: cityService.publicCity(city) });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Avadanlıq və "Evə gedirəm"

/** Avadanlıq: { equipment: ['CHILD_SEAT', 'PET'] } — uşaq oturacağı / heyvan qəbul edir. */
const DRIVER_EQUIPMENT = ['CHILD_SEAT', 'PET']; // models/Driver.js → equipment enum ilə eyni
router.patch(
  '/me/equipment',
  validated(Joi.object({ equipment: Joi.array().items(Joi.string().valid(...DRIVER_EQUIPMENT)).max(5).required() })),
  async (req, res, next) => {
    try {
      const equipment = [...new Set(req.body.equipment)];
      await Driver.updateOne({ _id: req.driver._id }, { $set: { equipment } });
      ok(res, { equipment });
    } catch (e) { next(e); }
  }
);

const bakuDay = (d = new Date()) => new Date(d.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);

/** "Evə gedirəm": { lat, lng, address } — gündə destinationFilterDailyLimit dəfə. */
router.put(
  '/me/destination',
  validated(Joi.object({
    lat: Joi.number().min(-90).max(90).required(),
    lng: Joi.number().min(-180).max(180).required(),
    address: Joi.string().trim().allow('').max(200),
  })),
  async (req, res, next) => {
    try {
      const st = await getSettings();
      if (st.destinationFilterEnabled === false) throw new AppError('DESTINATION_FILTER_DISABLED', 'Bu imkan hazırda bağlıdır', 409);
      const limit = Number(st.destinationFilterDailyLimit) || 2;
      const today = bakuDay();
      const uses = req.driver.destinationFilterUses || {};
      const used = uses.day === today ? uses.count || 0 : 0;
      if (used >= limit) throw new AppError('DESTINATION_FILTER_LIMIT', `Bu imkandan gündə ${limit} dəfə istifadə etmək olar`, 429);
      // Sürücünün indiki yeri → hədəfə məsafə (GPS ilə avtomatik sönmə üçün; bax destinationFilter.service)
      let startDistM = null;
      try {
        let pos = null;
        if (liveLocation.ready()) {
          const l = await liveLocation.get(req.driver._id);
          if (l && l.lat != null) pos = { lat: l.lat, lng: l.lng };
        }
        const c = req.driver.location && req.driver.location.coordinates;
        if (!pos && Array.isArray(c) && !(c[0] === 0 && c[1] === 0)) pos = { lat: c[1], lng: c[0] };
        if (pos) startDistM = Math.round(haversineMeters(pos.lat, pos.lng, req.body.lat, req.body.lng));
      } catch (_) { /* məsafə bilinmir — GPS qaydası adi kimi işləyir */ }
      const destinationFilter = { lat: req.body.lat, lng: req.body.lng, address: req.body.address || '', setAt: new Date(), startDistM };
      await Driver.updateOne(
        { _id: req.driver._id },
        { $set: { destinationFilter, destinationFilterUses: { day: today, count: used + 1 } } }
      );
      ok(res, {
        destinationFilter,
        usesLeft: Math.max(0, limit - used - 1),
        expiresAt: new Date(destinationFilter.setAt.getTime() + (Number(st.destinationFilterMaxHours) || 3) * 3600 * 1000),
      });
    } catch (e) { next(e); }
  }
);

router.delete('/me/destination', async (req, res, next) => {
  try {
    await Driver.updateOne({ _id: req.driver._id }, { $set: { destinationFilter: { lat: null, lng: null, address: '', setAt: null, startDistM: null } } });
    ok(res, { destinationFilter: null });
  } catch (e) { next(e); }
});

/** Aktiv şəhərlər (köhnə sürücünün şəhər seçimi üçün). */
router.get('/cities', async (req, res, next) => {
  try {
    ok(res, { cities: await cityService.listActive() });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Sənədlər (vəsiqə, sürücülük vəsiqəsi, texpasport)

router.get('/documents', async (req, res, next) => {
  try {
    ok(res, await documentService.listForDriver(req.driver._id));
  } catch (e) { next(e); }
});

/** multipart/form-data, sahə: file (şəkil). Eyni növ yenidən yüklənəndə köhnəsi əvəz olunur. */
router.post('/documents/:type', withUpload, async (req, res, next) => {
  try {
    const doc = await documentService.upload(req.driver._id, req.params.type, req.file);
    const list = await documentService.listForDriver(req.driver._id);
    realtime.toAdminCity(req.driver.cityId, 'document_uploaded', {
      driverId: req.driver._id,
      type: doc.type,
      label: doc.label,
      summary: list.summary,
    });
    ok(res, { document: doc, ...list }, {}, 201);
  } catch (e) { next(e); }
});

router.get('/documents/:type/file', async (req, res, next) => {
  try {
    const { DriverDocument } = require('../models');
    const doc = await DriverDocument.findOne({ driverId: req.driver._id, type: String(req.params.type) });
    if (!doc) throw new AppError('NOT_FOUND', 'Sənəd tapılmadı', 404);
    await documentService.streamFile(doc, res);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Ofislə yazışma (admin)

router.get('/support', async (req, res, next) => {
  try {
    const page = await supportService.listMessages(req.driver._id, { before: req.query.before, limit: req.query.limit });
    ok(res, {
      ...page,
      city: cityService.publicCity(await cityService.getCity(req.driver.cityId)),
      unread: await supportService.unreadForDriver(req.driver._id),
    });
  } catch (e) { next(e); }
});

router.post(
  '/support/messages',
  validated(Joi.object({ text: Joi.string().trim().min(1).max(supportService.MAX_LEN).required() })),
  async (req, res, next) => {
    try {
      ok(res, { message: await supportService.sendFromDriver(req.driver, req.body.text) }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.post('/support/read', async (req, res, next) => {
  try {
    await supportService.markReadByDriver(req.driver._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------- Yeniliklər (elanlar)

router.get('/news', async (req, res, next) => {
  try {
    const page = await newsService.listForDriver(req.driver, { before: req.query.before, limit: req.query.limit });
    ok(res, { ...page, unread: await newsService.unreadForDriver(req.driver) });
  } catch (e) { next(e); }
});

router.post('/news/read', async (req, res, next) => {
  try {
    await newsService.markReadByDriver(req.driver._id);
    ok(res, { unread: 0 });
  } catch (e) { next(e); }
});

router.post('/online', async (req, res, next) => {
  try {
    // Bloklanmış sürücüyə "təsdiqlənməyib" yox, bloklandığı bildirilir
    if (!req.driver.isActive) {
      throw new AppError('DRIVER_BLOCKED', 'Administrator hesabınızı bloklayıb. Ətraflı məlumat üçün ofislə əlaqə saxlayın', 403);
    }
    if (!req.driver.isVerified) {
      throw new AppError('DRIVER_NOT_VERIFIED', 'Hesabınız hələ administrator tərəfindən təsdiqlənməyib', 403);
    }
    // Sürücü hesabının silinməsini istəyibsə (gözləyir) yeni sifariş almır
    if (await DriverDeleteRequest.exists({ driverId: req.driver._id, status: 'PENDING', selfRequested: true })) {
      throw new AppError('DELETE_PENDING', 'Hesab silmə sorğunuz gözləyir. Onlayn olmaq üçün sorğunu Profildən geri götürün', 403);
    }
    // Balans çatmırsa sürücü onlayn olub heç vaxt sifariş almazdı (matching LOW_BALANCE ilə atlayır): açıq xəta göstərilir.
    const st = await getSettings();
    if (!st.negativeBalanceAllowed && (req.driver.walletBalanceMinor || 0) < (st.minimumDriverBalance || 0)) {
      throw new AppError(
        'LOW_BALANCE',
        'Balansınız kifayət etmir. Sifariş almaq üçün balansı artırın',
        403,
        { balanceMinor: req.driver.walletBalanceMinor || 0, minimumMinor: st.minimumDriverBalance || 0 }
      );
    }
    // İcazə sənədləri (AYNA): ayar açıqdırsa natamam / vaxtı keçmiş sənədlə onlayn olmaq olmur
    const permitIssue = await aynaPermits.onlineBlock(req.driver._id, st);
    if (permitIssue) throw new AppError('DRIVER_NOT_VERIFIED', `İcazə sənədləriniz tam deyil: ${permitIssue}`, 403, { reason: 'PERMIT' });
    // Sessiya artıq açıqdırsa (tətbiq yenidən təsdiqləyir) onlayn müddəti sıfırlanmır
    const since = req.driver.isOnline && req.driver.onlineSince;
    Object.assign(req.driver, presence.onlineSet());
    if (since) req.driver.onlineSince = since;
    await req.driver.save();
    adminFeed.driverChanged(req.driver._id, 'online');
    ok(res, { driver: req.driver });
  } catch (e) { next(e); }
});

router.post('/offline', async (req, res, next) => {
  try {
    if (req.driver.currentOrderId) {
      const current = await Order.findById(req.driver.currentOrderId);
      if (current && current.status === OrderStatus.TRIP_STARTED) {
        throw new AppError('ACTIVE_TRIP', 'Cannot go offline during an active trip', 409);
      }
    }
    Object.assign(req.driver, presence.offlineSet(presence.REASON.MANUAL));
    await req.driver.save();
    liveLocation.remove(req.driver._id).catch(() => {});
    // Üzərində gözləyən təklif varsa, 20 san gözləmədən növbəti sürücüyə keçir.
    await dispatchService.advanceOffersOfDriver(req.driver._id, 'DRIVER_OFFLINE');
    adminFeed.driverChanged(req.driver._id, 'offline');
    ok(res, { driver: req.driver });
  } catch (e) { next(e); }
});

// FCM cihaz tokeni: tətbiq açılanda / token yenilənəndə çağırılır.
// Eyni token başqa sürücüdə qalıbsa (telefonda hesab dəyişib) oradan silinir ki, təklif səhv şəxsə getməsin.
router.post('/device-token', async (req, res, next) => {
  try {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (token.length < 20 || token.length > 4096) {
      throw new AppError('VALIDATION_ERROR', 'Invalid token', 400);
    }
    await Driver.updateMany({ fcmToken: token, _id: { $ne: req.driver._id } }, { $set: { fcmToken: null } });
    await Driver.updateOne({ _id: req.driver._id }, { $set: { fcmToken: token, fcmTokenUpdatedAt: new Date() } });
    // Tətbiq versiyası (köhnə versiyalı sürücülərə yeniləmə bildirişi göndərmək üçün)
    await appVersion.rememberDriverVersion(req.driver._id, {
      versionCode: req.body?.appVersionCode,
      versionName: req.body?.appVersionName,
      platform: req.body?.appPlatform, // 'android' | 'ios' (köhnə tətbiq göndərmir → dəyişmir)
    });
    ok(res, { saved: true });
  } catch (e) { next(e); }
});

/**
 * "Bildirişləri yoxla" (tətbiqdən): serverdə Firebase və token vəziyyəti + 5 san sonra test bildirişi.
 * Sürücü bu müddətdə tətbiqi arxa plana keçirir: bildiriş gəlirsə arxa plan bildirişləri işləyir.
 */
router.post('/push-test', async (req, res, next) => {
  try {
    const pushService = require('../services/push.service');
    const delaySec = Math.min(Math.max(Number(req.body?.delaySec) || 5, 0), 15);
    ok(res, await pushService.testDriver(req.driver._id, { delayMs: delaySec * 1000 }));
  } catch (e) { next(e); }
});

/**
 * Native cihaz tokeni: Kotlin tərəfi (tam ekran təklif, arxa plan mövqe servisi) bunu istifadə edir.
 * JS 15 dəqiqəlik access tokeni arxa planda yeniləyə bilmir (Android-də JS taymerləri dayanır), ona görə
 * qəbul / rədd / mövqe bu uzunömürlü, yalnız bir neçə endpoint-ə icazəli tokenlə gedir.
 */
router.post('/device-session', async (req, res, next) => {
  try {
    if (req.authScope === 'device') throw new AppError('FORBIDDEN', 'Not allowed', 403);
    const crypto = require('crypto');
    const { signDevice } = require('../services/auth.service');
    // Bu girişin cihaz sessiyası artıq varsa EYNİ id saxlanılır. Əvvəl hər çağırış köhnə tokeni dərhal ləğv edirdi:
    // cavab yolda itəndə (zəif internet) telefonda ləğv edilmiş token qalırdı, 15 dəqiqədən sonra access token də
    // bitirdi və arxa planda mövqe 401 alırdı → sürücü oflayn. Yeni giriş / çıxış / parol sıfırlama id-ni silir.
    const cur = await Driver.findById(req.driver._id).select('+deviceSessionId').lean();
    let sid = cur && cur.deviceSessionId;
    if (!sid) {
      const fresh = crypto.randomBytes(16).toString('hex');
      const doc = await Driver.findOneAndUpdate(
        { _id: req.driver._id, deviceSessionId: null },
        { $set: { deviceSessionId: fresh } },
        { new: true }
      ).select('+deviceSessionId').lean();
      sid = doc ? doc.deviceSessionId : (await Driver.findById(req.driver._id).select('+deviceSessionId').lean()).deviceSessionId;
    }
    ok(res, { deviceToken: signDevice(req.user, sid) });
  } catch (e) { next(e); }
});

router.delete('/device-token', async (req, res, next) => {
  try {
    await Driver.updateOne({ _id: req.driver._id }, { $set: { fcmToken: null, deviceSessionId: null } });
    ok(res, { removed: true });
  } catch (e) { next(e); }
});

/**
 * "Tətbiq canlıdır" (koordinatsız): GPS hələ ölçmə verməyib. Native servis və JS mövqe olmayanda bunu göndərir —
 * əvvəl belə sürücü 45 saniyəyə oflayn edilirdi. Cihaz tokeni ilə də işləyir.
 */
router.post('/heartbeat', async (req, res, next) => {
  try {
    await locationService.driverHeartbeat(req.driver);
    ok(res, { alive: true, isOnline: !!req.driver.isOnline });
  } catch (e) { next(e); }
});

/** Sürücü tətbiqi açdı və ya "Hələ işləyirsiniz?" sualına cavab verdi. */
router.post('/activity', async (req, res, next) => {
  try {
    await driverIdle.noteActivity(req.driver);
    ok(res, { active: true });
  } catch (e) { next(e); }
});

router.post('/location', async (req, res, next) => {
  try {
    await locationService.updateDriverLocation(req.driver, req.body);
    ok(res, { updated: true });
  } catch (e) { next(e); }
});

router.patch('/radius', async (req, res, next) => {
  try {
    const settings = await getSettings();
    const r = Math.round(Number(req.body.radiusMeters));
    const { min, max } = radiusLimits(settings);
    if (!r || r < min || r > max) {
      const km = (m) => (m % 1000 ? (m / 1000).toFixed(1) : String(m / 1000));
      throw new AppError('INVALID_RADIUS', `Radius ${km(min)} km ilə ${km(max)} km arasında olmalıdır`, 400, { min, max });
    }
    req.driver.radiusMeters = r;
    await req.driver.save();
    ok(res, { radiusMeters: req.driver.radiusMeters });
  } catch (e) { next(e); }
});

const vehicleSchema = Joi.object({
  make: Joi.string().trim().min(1).max(40).required().messages({ 'any.required': 'Markanı yazın', 'string.empty': 'Markanı yazın' }),
  model: Joi.string().trim().min(1).max(40).required().messages({ 'any.required': 'Modeli yazın', 'string.empty': 'Modeli yazın' }),
  color: Joi.string().trim().min(1).max(30).required().messages({ 'any.required': 'Rəngi yazın', 'string.empty': 'Rəngi yazın' }),
  plateNumber: Joi.string().trim().min(4).max(12).required().messages({
    'any.required': 'Nömrə nişanını yazın',
    'string.empty': 'Nömrə nişanını yazın',
    'string.min': 'Nömrə nişanı düzgün deyil',
  }),
  year: Joi.number().integer().min(1980).max(new Date().getFullYear() + 1).allow(null).messages({
    'number.min': 'İl düzgün deyil',
    'number.max': 'İl düzgün deyil',
    'number.base': 'İl düzgün deyil',
  }),
  seats: Joi.number().integer().min(1).max(8),
});

router.get('/vehicle', async (req, res, next) => {
  try {
    ok(res, { vehicle: await loadVehicle(req.driver) });
  } catch (e) { next(e); }
});

// Avtomobil yoxdursa yaradır, varsa YENİLƏYİR (təkrar sənəd yaranmır). Yalnız icazə verilən sahələr qəbul olunur.
async function saveVehicle(req, res, next) {
  try {
    if (req.driver.currentOrderId) {
      throw new AppError('ACTIVE_TRIP', 'Aktiv sifariş zamanı avtomobili dəyişmək olmaz', 409);
    }
    const data = { ...req.body, plateNumber: req.body.plateNumber.replace(/[\s]+/g, '').toUpperCase() };
    let vehicle = req.driver.vehicleId ? await Vehicle.findById(req.driver.vehicleId) : null;
    const created = !vehicle;
    const before = vehicle ? { make: vehicle.make, model: vehicle.model, year: vehicle.year || null, plateNumber: vehicle.plateNumber } : null;
    try {
      if (vehicle) {
        vehicle.set(data);
        await vehicle.save();
      } else {
        vehicle = await Vehicle.create({ ...data, driverId: req.driver._id });
        req.driver.vehicleId = vehicle._id;
        await req.driver.save();
      }
    } catch (e) {
      if (e && e.code === 11000) throw new AppError('PLATE_TAKEN', 'Bu nömrə nişanı artıq qeydiyyatdadır', 409);
      throw e;
    }
    // Premium admin tərəfindən KONKRET avtomobilə verilir: sürücü avtomobili dəyişsə sinif Standart olur, admin yenidən baxır
    const changed = before && ['make', 'model', 'year', 'plateNumber'].some((k) => String(before[k] || '') !== String(vehicle[k] || ''));
    if (changed && req.driver.vehicleClass === 'premium') {
      req.driver.vehicleClass = 'standard';
      await req.driver.save();
      require('../services/push.service').notifyAccount(req.driver._id, 'standard').catch(() => {});
      adminFeed.driverChanged(req.driver._id, 'updated');
    }
    ok(res, { vehicle }, {}, created ? 201 : 200);
  } catch (e) { next(e); }
}
router.put('/vehicle', validated(vehicleSchema), saveVehicle);
router.post('/vehicle', validated(vehicleSchema), saveVehicle); // köhnə tətbiqlərlə uyğunluq

router.get('/orders', async (req, res, next) => {
  try {
    const rows = await Order.find({ driverId: req.driver._id }).sort({ createdAt: -1 }).limit(50);
    ok(res, { orders: await withCustomers(rows) });
  } catch (e) { next(e); }
});

// Gündəlik statistika: hər gün üçün tamamlanan sifariş sayı və qazanc (son N gün, bugünkü daxil).
// gross = sərnişindən tutulan məbləğ, commission = balansdan çıxılan komissiya, net = gross - commission.
const STATS_TZ = process.env.STATS_TIMEZONE || 'Asia/Baku';
const DONE = [OrderStatus.TRIP_COMPLETED, OrderStatus.RATING_PENDING, OrderStatus.COMPLETED];

function dayKey(date) {
  // en-CA → YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: STATS_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

router.get('/stats', async (req, res, next) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 31);
    // Aralığın başlanğıcı: (days) gün əvvəl, bir az geniş götürülür, sonra açarlara görə süzülür.
    const keys = [];
    for (let i = 0; i < days; i++) keys.push(dayKey(new Date(Date.now() - i * 86400000)));
    const since = new Date(Date.now() - (days + 1) * 86400000);
    const dayExpr = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field, timezone: STATS_TZ } });

    // Statistika qazanc jurnalından (TripEarning) hesablanır: sifariş bazadan silinsə də rəqəmlər itmir.
    const rows = await TripEarning.aggregate([
      { $match: { driverId: req.driver._id, completedAt: { $gte: since } } },
      {
        $group: {
          _id: dayExpr('$completedAt'),
          trips: { $sum: 1 },
          grossMinor: { $sum: '$grossMinor' },
          commissionMinor: { $sum: '$commissionMinor' },
          distanceMeters: { $sum: '$distanceMeters' },
        },
      },
    ]);
    const byDay = new Map(rows.map((r) => [r._id, r]));
    const list = keys.map((date) => {
      const r = byDay.get(date);
      const grossMinor = r?.grossMinor || 0;
      const commissionMinor = r?.commissionMinor || 0;
      return {
        date,
        trips: r?.trips || 0,
        grossMinor,
        commissionMinor,
        netMinor: grossMinor - commissionMinor,
        distanceMeters: r?.distanceMeters || 0,
      };
    });
    ok(res, { timezone: STATS_TZ, today: list[0], days: list });
  } catch (e) { next(e); }
});

// =============================================================== Profil xülasəsi
// Sürücü profilindəki "Göstəricilər", "Reytinq" və "Hesab" bölmələri üçün bir sorğu:
//  - ümumi: səfər sayı, qazanc, komissiya, məsafə (TripEarning jurnalından — sifariş silinsə də itmir)
//  - son 30 gün: təklif, qəbul, ləğv sayı və faizləri, tamamlanan səfərlər
//  - reytinq bölgüsü (1–5 ulduz) və son şərhlər (sərnişin adı göstərilmir)
//  - hesab silmə sorğusunun vəziyyəti
const PERF_DAYS = 30;

function pct(part, whole) {
  if (!whole) return null;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

/** İcazə sənədlərinin məlumatı (AYNA): sürücü özü doldurur, admin / AYNA yoxlayır. FİN geri qaytarılmır. */
router.get('/permit', async (req, res, next) => {
  try {
    ok(res, { permit: await aynaPermits.forDriver(req.driver._id) });
  } catch (e) { next(e); }
});
router.put('/permit', async (req, res, next) => {
  try {
    ok(res, { permit: await aynaPermits.saveByDriver(req.driver._id, req.body || {}) });
  } catch (e) { next(e); }
});

router.get('/profile/summary', async (req, res, next) => {
  try {
    const driverId = req.driver._id;
    const userId = req.user._id;
    const since = new Date(Date.now() - PERF_DAYS * 86400000);

    const [totalsAgg, recentAgg, offered, accepted, cancelled, ratingAgg, recentRatings, deleteRequest] = await Promise.all([
      TripEarning.aggregate([
        { $match: { driverId } },
        {
          $group: {
            _id: null,
            trips: { $sum: 1 },
            grossMinor: { $sum: '$grossMinor' },
            commissionMinor: { $sum: '$commissionMinor' },
            netMinor: { $sum: '$netMinor' },
            distanceMeters: { $sum: '$distanceMeters' },
            durationMin: { $sum: '$durationMin' },
            first: { $min: '$completedAt' },
          },
        },
      ]),
      TripEarning.aggregate([
        { $match: { driverId, completedAt: { $gte: since } } },
        { $group: { _id: null, trips: { $sum: 1 }, netMinor: { $sum: '$netMinor' } } },
      ]),
      // Sürücüyə göstərilən təkliflər (dispatch hər təklifdə offeredToDriverIds-ə əlavə edir)
      Order.countDocuments({ offeredToDriverIds: driverId, createdAt: { $gte: since } }),
      // Qəbul: SEARCHING_DRIVER → (təyin olundu / növbə) keçidini sürücü özü edib
      OrderStatusHistory.countDocuments({
        actorId: userId,
        actorRole: 'DRIVER',
        fromStatus: OrderStatus.SEARCHING_DRIVER,
        createdAt: { $gte: since },
      }),
      // Ləğv: qəbuldan sonra sürücü imtina edib (sifariş növbəti sürücüyə keçib və ya ləğv olunub)
      OrderStatusHistory.countDocuments({
        actorId: userId,
        actorRole: 'DRIVER',
        toStatus: { $in: [OrderStatus.DRIVER_CANCELLED, OrderStatus.SEARCHING_DRIVER] },
        createdAt: { $gte: since },
      }),
      Rating.aggregate([{ $match: { driverId } }, { $group: { _id: '$score', n: { $sum: 1 } } }]),
      Rating.find({ driverId, comment: { $nin: [null, ''] } })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('score comment createdAt')
        .lean(),
      DriverDeleteRequest.findOne({ driverId }).sort({ createdAt: -1 }).select('status reason createdAt reviewNote selfRequested').lean(),
    ]);

    const t = totalsAgg[0] || {};
    const r = recentAgg[0] || {};
    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const row of ratingAgg) {
      const k = Math.round(Number(row._id));
      if (breakdown[k] !== undefined) breakdown[k] += row.n;
    }
    // Təklif sayı köhnə məlumatda qəbul sayından az ola bilər (təklif siyahısı sonradan əlavə olunub)
    const offers = Math.max(offered, accepted);

    ok(res, {
      driverCode: `D-${String(driverId).slice(-6).toUpperCase()}`,
      memberSince: req.driver.createdAt || req.user.createdAt || null,
      firstTripAt: t.first || null,
      totals: {
        trips: t.trips || 0,
        grossMinor: t.grossMinor || 0,
        commissionMinor: t.commissionMinor || 0,
        netMinor: t.netMinor || 0,
        distanceMeters: t.distanceMeters || 0,
        durationMin: t.durationMin || 0,
      },
      performance: {
        days: PERF_DAYS,
        trips: r.trips || 0,
        netMinor: r.netMinor || 0,
        offers,
        accepted,
        cancelled,
        acceptanceRate: pct(accepted, offers),
        cancellationRate: pct(cancelled, accepted),
      },
      ratings: {
        avg: req.driver.ratingAvg ?? null,
        count: req.driver.ratingCount || 0,
        breakdown,
        recent: recentRatings.map((x) => ({ score: x.score, comment: x.comment, createdAt: x.createdAt })),
      },
      deleteRequest: deleteRequest
        ? {
            status: deleteRequest.status,
            reason: deleteRequest.reason,
            createdAt: deleteRequest.createdAt,
            reviewNote: deleteRequest.reviewNote || '',
            selfRequested: Boolean(deleteRequest.selfRequested),
          }
        : null,
    });
  } catch (e) { next(e); }
});

// =============================================================== Nəticələr (gün / həftə / ay / il)
// GET /drivers/results?period=day|week|month|year&offset=0
//  offset: 0 → cari dövr, 1 → əvvəlki (dünən / keçən həftə ...). Hesablamalar STATS_TZ (Bakı) vaxtı ilə.
// Cavab: dövrün sərhədləri, cəmlər (TripEarning jurnalından), əvvəlki dövrlə müqayisə, qrafik üçün sıra.
const RESULT_PERIODS = ['day', 'week', 'month', 'year'];

function tzParts(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: STATS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'short', hourCycle: 'h23',
    }).formatToParts(date).map((x) => [x.type, x.value])
  );
  return { y: +p.year, m: +p.month - 1, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: p.weekday };
}
// Saat qurşağının UTC-dən fərqi (ms) verilən anda
function tzOffsetMs(date) {
  const t = tzParts(date);
  return Date.UTC(t.y, t.m, t.d, t.h, t.mi, t.s) - Math.floor(date.getTime() / 1000) * 1000;
}
// Yerli (STATS_TZ) tarixin gecə yarısı → UTC an. Date.UTC ay/gün daşmasını özü düzəldir.
function localMidnight(y, m, d) {
  const guess = new Date(Date.UTC(y, m, d));
  return new Date(guess.getTime() - tzOffsetMs(guess));
}
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function periodRange(period, offset, now = new Date()) {
  const t = tzParts(now);
  if (period === 'day') return { from: localMidnight(t.y, t.m, t.d - offset), to: localMidnight(t.y, t.m, t.d - offset + 1) };
  if (period === 'week') {
    const mon = t.d - WD[t.wd] - offset * 7; // həftə bazar ertəsindən başlayır
    return { from: localMidnight(t.y, t.m, mon), to: localMidnight(t.y, t.m, mon + 7) };
  }
  if (period === 'month') return { from: localMidnight(t.y, t.m - offset, 1), to: localMidnight(t.y, t.m - offset + 1, 1) };
  return { from: localMidnight(t.y - offset, 0, 1), to: localMidnight(t.y - offset + 1, 0, 1) };
}

/** Qrafik sütunları: gün → saatlar, həftə/ay → günlər, il → aylar (boş olanlar da daxil). */
function bucketKeys(period, from, to) {
  if (period === 'day') return Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
  const keys = [];
  if (period === 'year') {
    const y = tzParts(new Date(from.getTime() + 12 * 3600000)).y;
    for (let m = 1; m <= 12; m++) keys.push(`${y}-${String(m).padStart(2, '0')}`);
    return keys;
  }
  for (let t = from.getTime() + 12 * 3600000; t < to.getTime(); t += 86400000) keys.push(dayKey(new Date(t)));
  return keys;
}

async function periodTotals(driverId, from, to) {
  const [row] = await TripEarning.aggregate([
    { $match: { driverId, completedAt: { $gte: from, $lt: to } } },
    {
      $group: {
        _id: null,
        trips: { $sum: 1 },
        grossMinor: { $sum: '$grossMinor' },
        commissionMinor: { $sum: '$commissionMinor' },
        netMinor: { $sum: '$netMinor' },
        distanceMeters: { $sum: '$distanceMeters' },
        durationMin: { $sum: '$durationMin' },
        cashMinor: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'CASH'] }, '$grossMinor', 0] } },
      },
    },
  ]);
  const r = row || {};
  const trips = r.trips || 0;
  return {
    trips,
    grossMinor: r.grossMinor || 0,
    commissionMinor: r.commissionMinor || 0,
    netMinor: r.netMinor || 0,
    distanceMeters: r.distanceMeters || 0,
    durationMin: r.durationMin || 0,
    cashMinor: r.cashMinor || 0,
    avgPerTripMinor: trips ? Math.round((r.netMinor || 0) / trips) : 0,
  };
}

router.get('/results', async (req, res, next) => {
  try {
    const period = RESULT_PERIODS.includes(req.query.period) ? req.query.period : 'day';
    const offset = Math.min(Math.max(parseInt(req.query.offset, 10) || 0, 0), period === 'day' ? 400 : period === 'week' ? 104 : 36);
    const driverId = req.driver._id;
    const { from, to } = periodRange(period, offset);
    const prev = periodRange(period, offset + 1);
    const fmt = period === 'day' ? '%H' : period === 'year' ? '%Y-%m' : '%Y-%m-%d';

    const [totals, previous, rows, cancelled] = await Promise.all([
      periodTotals(driverId, from, to),
      periodTotals(driverId, prev.from, prev.to),
      TripEarning.aggregate([
        { $match: { driverId, completedAt: { $gte: from, $lt: to } } },
        {
          $group: {
            _id: { $dateToString: { format: fmt, date: '$completedAt', timezone: STATS_TZ } },
            trips: { $sum: 1 },
            netMinor: { $sum: '$netMinor' },
          },
        },
      ]),
      OrderStatusHistory.countDocuments({
        actorId: req.user._id,
        actorRole: 'DRIVER',
        toStatus: { $in: [OrderStatus.DRIVER_CANCELLED, OrderStatus.SEARCHING_DRIVER] },
        createdAt: { $gte: from, $lt: to },
      }),
    ]);
    const byKey = new Map(rows.map((r) => [r._id, r]));
    const series = bucketKeys(period, from, to).map((key) => ({
      key,
      trips: byKey.get(key)?.trips || 0,
      netMinor: byKey.get(key)?.netMinor || 0,
    }));
    const best = series.reduce((b, x) => (x.netMinor > (b ? b.netMinor : 0) ? x : b), null);

    ok(res, {
      period,
      offset,
      timezone: STATS_TZ,
      tzOffsetMin: Math.round(tzOffsetMs(from) / 60000),
      from,
      to,
      totals: { ...totals, cancelled },
      previous,
      changePct: previous.netMinor ? Math.round(((totals.netMinor - previous.netMinor) / Math.abs(previous.netMinor)) * 100) : null,
      series,
      best: best ? { key: best.key, netMinor: best.netMinor, trips: best.trips } : null,
    });
  } catch (e) { next(e); }
});

// =============================================================== Hesabı silmə sorğusu (sürücünün özü)
// Google Play tələbi: istifadəçi hesabının silinməsini tətbiqin içindən istəyə bilməlidir.
// Sorğu admin paneldəki "Silmə sorğuları" siyahısına düşür; baş admin təsdiqləyəndə hesab silinir.
router.post(
  '/me/delete-request',
  validated(Joi.object({ reason: Joi.string().trim().min(3).max(500).required().messages({
    'string.min': 'Səbəbi qısaca yazın',
    'any.required': 'Səbəbi qısaca yazın',
    'string.empty': 'Səbəbi qısaca yazın',
  }) })),
  async (req, res, next) => {
    try {
      if (req.driver.currentOrderId) {
        throw new AppError('ACTIVE_ORDER', 'Aktiv sifariş bitənə qədər hesabı silmək olmaz', 409);
      }
      const name = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim();
      let request;
      try {
        request = await DriverDeleteRequest.create({
          driverId: req.driver._id,
          cityId: req.driver.cityId || null,
          requestedBy: req.user._id,
          requestedByName: name ? `${name} (sürücü)` : 'Sürücü',
          reason: req.body.reason,
          selfRequested: true,
          driverName: name,
          driverPhone: req.user.phone || '',
        });
      } catch (e) {
        if (e && e.code === 11000) throw new AppError('REQUEST_EXISTS', 'Silmə sorğunuz artıq göndərilib', 409);
        throw e;
      }
      // Sorğu göndərilibsə sürücü oflayn olur: yeni sifariş gəlməsin
      if (req.driver.isOnline) {
        await Driver.updateOne({ _id: req.driver._id }, { $set: presence.offlineSet(presence.REASON.DELETE_REQUEST) });
      }
      try {
        realtime.toAdmin('delete_request', { request, cityName: '' });
      } catch (_) { /* admin paneli bağlı ola bilər */ }
      ok(res, { request: { status: request.status, reason: request.reason, createdAt: request.createdAt, selfRequested: true } }, {}, 201);
    } catch (e) { next(e); }
  }
);

/** Sürücü öz gözləyən sorğusunu geri götürür. */
router.delete('/me/delete-request', async (req, res, next) => {
  try {
    const r = await DriverDeleteRequest.findOneAndUpdate(
      { driverId: req.driver._id, status: 'PENDING', selfRequested: true },
      { $set: { status: 'CANCELLED', reviewedBy: req.user._id, reviewedAt: new Date() } },
      { new: true }
    );
    if (!r) throw new AppError('NOT_FOUND', 'Gözləyən sorğu tapılmadı', 404);
    try {
      realtime.toAdminCity(r.cityId, 'delete_request_updated', { request: r });
    } catch (_) { /* */ }
    ok(res, { cancelled: true });
  } catch (e) { next(e); }
});

// Xəritədə iki bölgə göstərilir:
//  YAŞIL  (hotspot)    — müştəri tələbinin çox olduğu yer. Üç siqnal birləşdirilir:
//     1) tətbiqi indi açıq olan müştərilər (son HOTSPOT_APP_OPEN_MIN dəq. konum göndərib) — çəki 1
//     2) son HOTSPOT_WINDOW_MIN dəqiqədə verilmiş sifarişlərin götürmə nöqtələri — çəki 2
//     3) hələ sürücü gözləyən sifarişlərin götürmə nöqtələri — çəki 4
//  SARI   (returnSpot) — yaxın zamanda səfərlərin BİTDİYİ (varış) yerlər. Müştəri evdən gedibsə,
//     bir müddət sonra geri qayıtmaq üçün taksi çağıracaq: son RETURN_WINDOW_MIN dəqiqədə başlayan/bitən
//     səfərlərin təyinat nöqtələri hüceyrələrə bölünür, ən sıx hüceyrə qaytarılır.
const HOTSPOT_WINDOW_MIN = 30;
const HOTSPOT_APP_OPEN_MIN = 3;
const RETURN_WINDOW_MIN = 180;
const HOTSPOT_SEARCH_M = 10000; // sürücünün ətrafında axtarış radiusu
const HOTSPOT_CLUSTER_M = 250; // bir kümədə: mərkəz nöqtəsindən maksimum məsafə
const HOTSPOT_SEPARATION_M = 450; // iki dairənin mərkəzləri arası minimum məsafə
const HOTSPOT_MAX_ZONES = 3; // hər rəngdən ən çox neçə dairə
const HOTSPOT_MIN_COUNT = 2; // dairənin görünməsi üçün hüceyrədə ən azı bu qədər nöqtə
const HOTSPOT_RADIUS_MIN_M = 150; // dairənin radiusu kümənin ölçüsünə görə seçilir
const HOTSPOT_RADIUS_MAX_M = 300;
const W_APP = 1;
const W_ORDER = 2;
const W_WAITING = 4;

// items: [{ c: [lng, lat], w: çəki }] → ən sıx kümələr (ən çoxu `max` ədəd, xalına görə sıralı).
// Sabit şəbəkə əvəzinə "yaxınlıq" sayılır: hər nöqtənin HOTSPOT_CLUSTER_M daxilindəki qonşuları toplanır.
// Seçilmiş kümənin ətrafındakı (HOTSPOT_SEPARATION_M) nöqtələr atılır ki, dairələr üst-üstə düşməsin.
function pickClusters(items, max = HOTSPOT_MAX_ZONES) {
  let pts = items.filter(({ c }) => c && c.length >= 2 && !(c[0] === 0 && c[1] === 0));
  const out = [];
  while (pts.length && out.length < max) {
    const latRef = pts[0].c[1];
    const kx = 111320 * Math.cos((latRef * Math.PI) / 180);
    const ky = 111320;
    const dist = (p, q) => Math.hypot((p[0] - q[0]) * kx, (p[1] - q[1]) * ky);
    let best = null;
    for (const a of pts) {
      const members = pts.filter((b) => dist(a.c, b.c) <= HOTSPOT_CLUSTER_M);
      const score = members.reduce((s, m) => s + m.w, 0);
      if (!best || score > best.score) best = { members, score };
    }
    if (!best || best.members.length < HOTSPOT_MIN_COUNT) break;
    const n = best.members.length;
    const center = [
      best.members.reduce((s, m) => s + m.c[0], 0) / n,
      best.members.reduce((s, m) => s + m.c[1], 0) / n,
    ];
    const spread = Math.max(...best.members.map((m) => dist(center, m.c)));
    const radiusMeters = Math.round(
      Math.min(HOTSPOT_RADIUS_MAX_M, Math.max(HOTSPOT_RADIUS_MIN_M, spread + 80)),
    );
    out.push({ center, radiusMeters, count: n });
    pts = pts.filter((p) => dist(p.c, center) > HOTSPOT_SEPARATION_M);
  }
  return out;
}

// Svetoforlar (xəritə): bütün aktiv nöqtələr, ETag ilə. Dəyişiklik yoxdursa 304 (gövdəsiz) — tətbiq telefondakı
// siyahını işlədir. Server siyahını prosesdə 30 san keşləyir (services/trafficLight.service.js).
router.get('/traffic-lights', async (req, res, next) => {
  try {
    await require('../services/trafficLight.service').sendPayload(req, res);
  } catch (e) { next(e); }
});

/** Xəritə nişanları bölgə-bölgə: ?t=5157-3040.etag,... (services/mapSigns.service.js) */
router.get('/map-signs', async (req, res, next) => {
  try {
    await require('../services/mapSigns.service').sendTiles(req, res, 'driver');
  } catch (e) { next(e); }
});
// Reklam lövhələri (bilbord): sürücüdə yalnız şəkil, kart açılmır (köhnə versiyalar)
router.get('/billboards', async (req, res, next) => {
  try {
    await require('../services/billboard.service').sendPayload(req, res, 'driver');
  } catch (e) { next(e); }
});

// Baras ofisləri: bütün bölgələrin telefonu, ünvanı, iş saatı (admin panel → Şəhərlər və ofislər)
router.get('/offices', async (req, res, next) => {
  try {
    ok(res, { offices: await require('../services/city.service').listOffices() });
  } catch (e) { next(e); }
});

// Radarlar və piyada keçidləri: svetoforlarla eyni prinsip (ETag / 304). Yaxınlaşma telefonda hesablanır.
router.get('/road-alerts', async (req, res, next) => {
  try {
    await require('../services/roadAlert.service').sendPayload(req, res);
  } catch (e) { next(e); }
});

// Sponsorlu məkanların lövhələri (sürücü xəritəsi): müştərilərlə eyni keşlənmiş siyahı, ETag / 304. Göstərilmə sayılmır.
router.get('/sponsored-places', async (req, res, next) => {
  try {
    await require('../services/sponsoredPlace.service').sendPayload(req, res);
  } catch (e) { next(e); }
});

router.get('/hotspot', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return next(new AppError('VALIDATION_ERROR', 'lat/lng düzgün deyil', 400));
    }
    const geo = { $geoWithin: { $centerSphere: [[lng, lat], HOTSPOT_SEARCH_M / 6371000] } };
    const now = Date.now();
    const returnSince = new Date(now - RETURN_WINDOW_MIN * 60000);
    const [orders, openCustomers, tripOrders] = await Promise.all([
      Order.find({
        createdAt: { $gte: new Date(now - HOTSPOT_WINDOW_MIN * 60000) },
        status: { $nin: [OrderStatus.ADMIN_CANCELLED] },
        pickup: geo,
      }).select('pickup status').limit(1000).lean(),
      Customer.find({
        locationUpdatedAt: { $gte: new Date(now - HOTSPOT_APP_OPEN_MIN * 60000) },
        location: geo,
      }).select('location').limit(1000).lean(),
      Order.find({
        status: {
          $in: [OrderStatus.TRIP_STARTED, OrderStatus.TRIP_COMPLETED, OrderStatus.RATING_PENDING, OrderStatus.COMPLETED],
        },
        $or: [{ completedAt: { $gte: returnSince } }, { startedAt: { $gte: returnSince } }],
        destination: geo,
      }).select('destination').limit(1000).lean(),
    ]);

    const demand = [
      ...orders.map((o) => ({ c: o.pickup?.coordinates, w: o.status === OrderStatus.SEARCHING_DRIVER ? W_WAITING : W_ORDER })),
      ...openCustomers.map((c) => ({ c: c.location?.coordinates, w: W_APP })),
    ];
    const arrivals = tripOrders.map((o) => ({ c: o.destination?.coordinates, w: 1 }));

    const hotspots = pickClusters(demand);
    const returnSpots = pickClusters(arrivals);
    // hotspot/returnSpot: köhnə tətbiqlərlə uyğunluq (ən sıx bölgə)
    const out = { hotspots, returnSpots, hotspot: hotspots[0] || null, returnSpot: returnSpots[0] || null };
    // Yoxlama üçün: /drivers/hotspot?lat=..&lng=..&debug=1 → neçə nöqtə tapıldığını göstərir (şəxsi məlumat yoxdur)
    if (req.query.debug === '1') out.debug = { orders: orders.length, openCustomers: openCustomers.length, arrivals: arrivals.length, greenZones: hotspots.length, yellowZones: returnSpots.length };
    ok(res, out);
  } catch (e) { next(e); }
});

// Tətbiq yenidən açılanda / bağlantı bərpa olunanda: gözləyən (vaxtı bitməmiş) təklif varsa qaytarılır.
router.get('/offers/current', async (req, res, next) => {
  try {
    ok(res, { offer: await dispatchService.getPendingOfferForDriver(req.driver) });
  } catch (e) { next(e); }
});

router.param('id', (req, res, next, id) => {
  if (!mongoose.isValidObjectId(id)) {
    return next(new AppError('ORDER_NOT_FOUND', 'Order not found', 404));
  }
  return next();
});

// Tətbiq yenidən açılanda: davam edən sifariş (sərnişin adı/nömrəsi ilə) və növbədəki sifarişlər.
// Qeyd: '/orders/:id'-dən əvvəl təyin olunmalıdır.
router.get('/orders/active', async (req, res, next) => {
  try {
    const driver = await Driver.findById(req.driver._id).lean();
    const current = driver.currentOrderId ? await Order.findById(driver.currentOrderId) : null;
    const queuedIds = driver.queuedOrderIds || [];
    const queued = queuedIds.length ? await Order.find({ _id: { $in: queuedIds } }) : [];
    ok(res, {
      order: current ? await withCustomers(current) : null,
      queued: await withCustomers(queued),
    });
  } catch (e) { next(e); }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, driverId: req.driver._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    ok(res, { order: await withCustomers(order) });
  } catch (e) { next(e); }
});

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

router.post('/orders/:id/accept', async (req, res, next) => {
  try {
    const order = await orderService.acceptOrder({
      orderId: req.params.id,
      driver: req.driver,
      user: req.user,
    });
    driverIdle.noteAnswer(req.driver).catch(() => {});
    ok(res, { order: await withCustomers(order) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/reject', async (req, res, next) => {
  try {
    driverIdle.noteAnswer(req.driver).catch(() => {});
    ok(res, await orderService.rejectOrder({ orderId: req.params.id, driver: req.driver }));
  } catch (e) { next(e); }
});

router.post('/orders/:id/arrive', async (req, res, next) => {
  try {
    ok(res, { order: await withCustomers(await orderService.arrive({ orderId: req.params.id, driver: req.driver, user: req.user })) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/start', async (req, res, next) => {
  try {
    const order = await orderService.startTrip({ orderId: req.params.id, driver: req.driver, user: req.user, pin: req.body && req.body.pin });
    ok(res, { order: await withCustomers(order) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/complete', async (req, res, next) => {
  try {
    const done = await orderService.completeTrip({
      orderId: req.params.id,
      driver: req.driver,
      user: req.user,
      idempotencyKey: req.get('Idempotency-Key'),
    });
    ok(res, { order: await withCustomers(done) });
  } catch (e) { next(e); }
});

// Sərnişini qiymətləndir (səfərdən sonra 24 saat ərzində, bir dəfə)
router.post(
  '/orders/:id/rate-customer',
  validated(Joi.object({ score: Joi.number().integer().min(1).max(5).required(), comment: Joi.string().trim().allow('').max(500) })),
  async (req, res, next) => {
    try {
      const rating = await orderService.rateCustomer({ orderId: req.params.id, driver: req.driver, score: req.body.score, comment: req.body.comment });
      ok(res, { rating: { score: rating.score, comment: rating.comment } }, {}, 201);
    } catch (e) { next(e); }
  }
);

// Səfəri yarıda dayandır: gedilən km qədər ödəniş, sərnişin üçün avtomatik yeni sifariş
router.post('/orders/:id/stop', async (req, res, next) => {
  try {
    const r = await orderService.stopTrip({
      orderId: req.params.id,
      driver: req.driver,
      user: req.user,
      reason: req.body?.reason,
      latitude: req.body?.latitude,
      longitude: req.body?.longitude,
      doneStops: req.body?.doneStops,
    });
    ok(res, { ...r, order: await withCustomers(r.order) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, driverId: req.driver._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    ok(res, { order: driverOrder(await orderService.cancelOrder({ order, user: req.user, role: 'DRIVER', reason: req.body.reason })) });
  } catch (e) { next(e); }
});

router.post('/orders/:id/issues', async (req, res, next) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, driverId: req.driver._id });
    if (!order) throw new AppError('ORDER_NOT_FOUND', 'Order not found', 404);
    const issue = await OrderIssue.create({
      orderId: order._id,
      reporterRole: 'DRIVER',
      reporterUserId: req.user._id,
      type: req.body.type,
      description: req.body.description,
    });
    adminFeed.issue(issue);
    ok(res, { issue }, {}, 201);
  } catch (e) { next(e); }
});

router.get('/wallet', async (req, res) => {
  ok(res, { balanceMinor: req.driver.walletBalanceMinor });
});

router.get('/wallet/transactions', async (req, res, next) => {
  try {
    const txs = await WalletTransaction.find({ driverId: req.driver._id }).sort({ createdAt: -1 }).limit(100).select('-idempotencyKey').lean(); // daxili açar ("discount:…") sürücüyə getmir
    ok(res, { transactions: txs });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports._test = { periodRange, bucketKeys, phoneVisibleToDriver };