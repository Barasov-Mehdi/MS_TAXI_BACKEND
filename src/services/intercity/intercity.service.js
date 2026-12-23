/**
 * Şəhərlərarası paylaşımlı taksi (Intercity Shared Ride).
 *
 * Sürücü elan verir (haradan → hara, tarix/saat, bir oturacağın qiyməti); müştəri axtarır, avtomobilin
 * oturacaq sxemində yer(lər) seçir, hər sərnişinin cinsini qeyd edir və təsdiqləyir.
 *
 * Təhlükəsizlik və düzgünlük:
 *  - Qiymət YALNIZ serverdə hesablanır (oturacağın qiyməti × yer sayı); tətbiqdən gələn qiymətə etibar edilmir.
 *  - Oturacaqlar elan sənədinin içindədir; hər dəyişiklik version şərti ilə yazılır (casTrip): paralel
 *    sorğulardan yalnız biri keçir, digəri təzə vəziyyətlə yenidən yoxlanılır → eyni yer iki dəfə satılmır,
 *    bir neçə yer birlikdə ya tam tutulur, ya heç biri.
 *  - Maksimum sərnişin sayını yalnız admin dəyişir (avtomobil üzrə və ya elan üzrə), qanuni tutumdan çox olmaz.
 *  - Sürücü yalnız öz elanlarını, müştəri yalnız öz sifarişlərini idarə edir (sorğular sahibə görə süzülür).
 */
const mongoose = require('mongoose');
const {
  IntercityTrip, IntercityBooking, IntercityRoute, City, Vehicle, Driver, User, Customer,
} = require('../../models');
const { AppError } = require('../../utils/errors');
const { getSettings, setSetting } = require('../settings.service');
const realtime = require('../../websocket/emitter');
const { scopeOf } = require('../../middleware/adminScope');
const L = require('./layouts');
const S = require('./seats');

// ------------------------------------------------------------------ ayarlar

const SETTINGS_KEY = 'intercity';

const DEFAULTS = Object.freeze({
  enabled: true,
  // Yeni avtomobil üçün standart maksimum sərnişin sayı (admin avtomobil üzrə dəyişə bilər)
  defaultMaxPassengers: 3,
  // Müvəqqəti seçimin müddəti (saniyə): bu vaxtda təsdiqlənməsə yer avtomatik boşalır
  holdSeconds: 300,
  // Bir oturacağın qiymət həddləri (qəpik); istiqamət üzrə ayrıca da verilə bilər
  minSeatPriceMinor: 100,
  maxSeatPriceMinor: 10000,
  // Səfər başa çatanda sürücünün balansından tutulan faiz (0 → tutulmur)
  commissionPercent: 0,
  // true → yalnız admin-in yaratdığı istiqamətlərdə elan vermək olar
  requireRoute: false,
  maxActiveTripsPerDriver: 5,
  // Elan ən tezi bu qədər dəqiqə sonraya, ən geci bu qədər gün sonraya verilə bilər
  minLeadMinutes: 15,
  maxDaysAhead: 30,
  // Sürücü səfəri yola düşmədən ən çox bu qədər dəqiqə əvvəl başlada bilər
  startEarlyMinutes: 120,
  // Başlanmamış elan yola düşmə vaxtından bu qədər saat sonra EXPIRED olur
  expireAfterHours: 6,
  // Başlanmış, amma bitirilməmiş səfər bu qədər saat sonra avtomatik COMPLETED olur
  autoCompleteHours: 24,
  // Eyni sürücünün iki elanı arasında ən az fərq (dəqiqə)
  tripGapMinutes: 90,
  // Şəhərlərarası səfərə bu qədər dəqiqə qalanda (və səfər zamanı) sürücüyə adi sifariş göndərilmir. 0 → söndürülüb
  blockOrdersBeforeMinutes: 180,
  // "Gecə" yola düşmə (sürücüyə istirahət xəbərdarlığı): bu saatlar arası (Bakı vaxtı)
  nightStartHour: 22,
  nightEndHour: 6,
});

const LIMITS = {
  defaultMaxPassengers: [1, 20],
  holdSeconds: [60, 1800],
  minSeatPriceMinor: [0, 1000000],
  maxSeatPriceMinor: [0, 1000000],
  commissionPercent: [0, 50],
  maxActiveTripsPerDriver: [1, 50],
  minLeadMinutes: [0, 1440],
  maxDaysAhead: [1, 90],
  startEarlyMinutes: [0, 1440],
  expireAfterHours: [1, 72],
  autoCompleteHours: [1, 168],
  tripGapMinutes: [0, 1440],
  blockOrdersBeforeMinutes: [0, 1440],
  nightStartHour: [0, 23],
  nightEndHour: [0, 23],
};

async function getConfig() {
  const all = await getSettings();
  const saved = all && typeof all[SETTINGS_KEY] === 'object' && all[SETTINGS_KEY] ? all[SETTINGS_KEY] : {};
  return { ...DEFAULTS, ...saved };
}

/** Admin: ayarları dəyişir (yalnız tanınan açarlar, həddlər yoxlanılır). */
async function updateConfig(patch) {
  const cur = await getConfig();
  const next = { ...cur };
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULTS)) continue;
    if (typeof DEFAULTS[k] === 'boolean') {
      if (typeof v !== 'boolean') throw new AppError('VALIDATION_ERROR', `${k}: true/false olmalıdır`, 400);
      next[k] = v;
    } else {
      const n = Number(v);
      const [lo, hi] = LIMITS[k] || [0, Number.MAX_SAFE_INTEGER];
      if (!Number.isInteger(n) || n < lo || n > hi) throw new AppError('VALIDATION_ERROR', `${k}: ${lo}–${hi} arası tam ədəd olmalıdır`, 400);
      next[k] = n;
    }
  }
  if (next.minSeatPriceMinor > next.maxSeatPriceMinor) {
    throw new AppError('VALIDATION_ERROR', 'Minimum qiymət maksimumdan böyük ola bilməz', 400);
  }
  await setSetting(SETTINGS_KEY, next);
  return next;
}

async function requireEnabled() {
  const cfg = await getConfig();
  if (!cfg.enabled) throw new AppError('INTERCITY_DISABLED', 'Şəhərlərarası səfərlər hazırda mövcud deyil', 403);
  return cfg;
}

// ------------------------------------------------------------------ vaxt (Azərbaycan: UTC+4, yay saatı yoxdur)

const TZ_OFFSET_MS = 4 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function localToUtc(date, time) {
  if (!DATE_RE.test(String(date || '')) || !TIME_RE.test(String(time || ''))) return null;
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d, hh, mm) - TZ_OFFSET_MS);
  // 2026-02-31 kimi tarixlər rədd edilir
  const back = new Date(at.getTime() + TZ_OFFSET_MS);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return at;
}

function utcToLocal(at) {
  const t = new Date(new Date(at).getTime() + TZ_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return { date: `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`, time: `${p(t.getUTCHours())}:${p(t.getUTCMinutes())}` };
}

/** Yerli günün [başlanğıc, son) UTC aralığı. */
function localDayRange(date) {
  const start = localToUtc(date, '00:00');
  return start ? [start, new Date(start.getTime() + 24 * 60 * 60 * 1000)] : null;
}

// ------------------------------------------------------------------ köməkçilər

const oid = (v) => (mongoose.isValidObjectId(String(v || '')) ? new mongoose.Types.ObjectId(String(v)) : null);
const idStr = (v) => (v == null ? null : String(v));
const OPEN_TRIP = ['DRAFT', 'ACTIVE', 'FULLY_BOOKED'];
const LIVE_TRIP = ['DRAFT', 'ACTIVE', 'FULLY_BOOKED', 'STARTED'];
const LIVE_BOOKING = ['PENDING', 'CONFIRMED'];

function notFoundTrip() {
  return new AppError('TRIP_NOT_FOUND', 'Səfər tapılmadı', 404);
}
function notFoundBooking() {
  return new AppError('BOOKING_NOT_FOUND', 'Sifariş tapılmadı', 404);
}

const MAX_CAS_ATTEMPTS = 8;

/**
 * Elanı version şərti ilə dəyişir (compare-and-set). mutate(trip) → { set, push?, result } | null (dəyişiklik yoxdur).
 * mutate xəta atarsa (məs. SEAT_TAKEN) heç nə yazılmır. Başqa sorğu araya girərsə təzə sənədlə təkrarlanır.
 */
async function casTrip(tripId, mutate) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const trip = await IntercityTrip.findById(tripId).lean();
    if (!trip) throw notFoundTrip();
    const change = mutate(trip);
    if (!change) return { trip, result: undefined, changed: false };
    const update = { $set: change.set, $inc: { version: 1 } };
    if (change.push) update.$push = change.push;
    const r = await IntercityTrip.updateOne({ _id: trip._id, version: trip.version }, update);
    if (r && (r.modifiedCount === 1 || r.nModified === 1)) {
      return { trip: { ...trip, ...change.set, version: trip.version + 1 }, result: change.result, changed: true };
    }
  }
  throw new AppError('TEMPORARILY_UNAVAILABLE', 'Çox sayda eyni vaxtlı sorğu. Yenidən cəhd edin', 503);
}

/** Oturacaqlar dəyişəndə elanın statusu + tarixçə. */
function seatChange(trip, seats, by) {
  const status = S.statusAfter(trip.status, seats, trip.maxPassengers);
  const set = { seats, bookedCount: S.bookedCountOf(seats), status };
  const push = status !== trip.status ? { statusHistory: { status, at: new Date(), by } } : undefined;
  return { set, push };
}

async function findRoute(fromCityId, toCityId) {
  const direct = await IntercityRoute.findOne({ fromCityId, toCityId }).lean();
  if (direct) return direct;
  return IntercityRoute.findOne({ fromCityId: toCityId, toCityId: fromCityId, bothWays: true }).lean();
}

function priceLimits(cfg, route) {
  const min = route && Number.isInteger(route.minSeatPriceMinor) ? route.minSeatPriceMinor : cfg.minSeatPriceMinor;
  const max = route && Number.isInteger(route.maxSeatPriceMinor) ? route.maxSeatPriceMinor : cfg.maxSeatPriceMinor;
  return { min, max };
}

function checkPrice(price, limits) {
  const n = Number(price);
  if (!Number.isInteger(n) || n <= 0) throw new AppError('PRICE_INVALID', 'Qiyməti düzgün daxil edin', 400);
  if (n < limits.min || n > limits.max) {
    throw new AppError('PRICE_OUT_OF_RANGE', `Bir oturacağın qiyməti ${limits.min / 100}–${limits.max / 100} AZN arası olmalıdır`, 400, limits);
  }
  return n;
}

/** Admin limiti: avtomobildəki dəyər və ya ümumi standart, qanuni tutumdan çox olmamaqla. */
function vehicleMaxPassengers(vehicle, cfg) {
  const layout = L.layoutForVehicle(vehicle);
  const cap = L.legalCapacity(layout, vehicle);
  const set = vehicle && vehicle.intercity && Number(vehicle.intercity.maxPassengers);
  const wanted = Number.isInteger(set) && set > 0 ? set : cfg.defaultMaxPassengers;
  return { layout, cap, maxPassengers: Math.max(1, Math.min(wanted, cap)) };
}

function trimName(v) {
  return String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// ------------------------------------------------------------------ bildirişlər

const CUSTOMER_TEXTS = {
  az: {
    tripCancelled: ['Səfər ləğv edildi', '{route} ({when}) səfəri sürücü tərəfindən ləğv edildi'],
    tripCancelledAdmin: ['Səfər ləğv edildi', '{route} ({when}) səfəri ləğv edildi'],
    tripStarted: ['Səfər başladı', '{route} səfəri yola düşdü'],
    tripExpired: ['Səfər baş tutmadı', '{route} ({when}) səfəri baş tutmadı, rezervasiyanız ləğv edildi'],
    tripCompleted: ['Səfər başa çatdı', '{route} səfəri başa çatdı. Xoş yol!'],
  },
  ru: {
    tripCancelled: ['Поездка отменена', 'Водитель отменил поездку {route} ({when})'],
    tripCancelledAdmin: ['Поездка отменена', 'Поездка {route} ({when}) отменена'],
    tripStarted: ['Поездка началась', 'Поездка {route} отправилась'],
    tripExpired: ['Поездка не состоялась', 'Поездка {route} ({when}) не состоялась, бронь отменена'],
    tripCompleted: ['Поездка завершена', 'Поездка {route} завершена. Счастливого пути!'],
  },
  en: {
    tripCancelled: ['Trip cancelled', 'The driver cancelled the {route} trip ({when})'],
    tripCancelledAdmin: ['Trip cancelled', 'The {route} trip ({when}) was cancelled'],
    tripStarted: ['Trip started', 'Your {route} trip has departed'],
    tripExpired: ['Trip did not take place', 'The {route} trip ({when}) did not take place, your booking was cancelled'],
    tripCompleted: ['Trip completed', 'Your {route} trip is complete. Have a nice day!'],
  },
  tr: {
    tripCancelled: ['Yolculuk iptal edildi', '{route} ({when}) yolculuğu sürücü tarafından iptal edildi'],
    tripCancelledAdmin: ['Yolculuk iptal edildi', '{route} ({when}) yolculuğu iptal edildi'],
    tripStarted: ['Yolculuk başladı', '{route} yolculuğu yola çıktı'],
    tripExpired: ['Yolculuk gerçekleşmedi', '{route} ({when}) yolculuğu gerçekleşmedi, rezervasyonunuz iptal edildi'],
    tripCompleted: ['Yolculuk tamamlandı', '{route} yolculuğu tamamlandı. İyi günler!'],
  },
};

const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
const routeText = (trip) => `${trip.fromName} → ${trip.toName}`;
const whenText = (trip) => `${trip.localDate.split('-').reverse().join('.')} ${trip.localTime}`;

function push() {
  return require('../push.service'); // eslint-disable-line global-require
}
function notifyLang(customerId) {
  return require('../customerNotify').languageOf(customerId).catch(() => 'az'); // eslint-disable-line global-require
}

/** Müştəriyə push + soket (xəta səfər əməliyyatını pozmur). */
async function notifyCustomer(booking, trip, key) {
  try {
    realtime.toCustomer(booking.customerId, 'intercity_booking_updated', {
      bookingId: idStr(booking._id), tripId: idStr(trip._id), status: booking.status, tripStatus: trip.status,
    });
    if (!key) return;
    const lang = await notifyLang(booking.customerId);
    const t = (CUSTOMER_TEXTS[lang] || CUSTOMER_TEXTS.az)[key] || CUSTOMER_TEXTS.az[key];
    const vars = { route: routeText(trip), when: whenText(trip) };
    await push().sendToCustomer(booking.customerId, {
      title: fill(t[0], vars),
      body: fill(t[1], vars),
      type: 'intercity',
      data: { bookingId: idStr(booking._id), tripId: idStr(trip._id), event: key },
      tag: `intercity-${idStr(booking._id)}`,
    });
  } catch (e) {
    console.error('[intercity] müştəri bildirişi', e && e.message);
  }
}

async function notifyDriver(trip, title, body, event) {
  try {
    realtime.toDriver(trip.driverId, 'intercity_trip_updated', {
      tripId: idStr(trip._id), status: trip.status, bookedCount: trip.bookedCount, event,
    });
    if (title) {
      await push().sendNotification(trip.driverId, {
        title, body, type: 'intercity', channel: 'trip', data: { tripId: idStr(trip._id), event },
      });
    }
  } catch (e) {
    console.error('[intercity] sürücü bildirişi', e && e.message);
  }
}

function notifyAdmins(trip) {
  try {
    realtime.toAdminsFor(trip.cityId || null, 'intercity_trip_changed', { tripId: idStr(trip._id), status: trip.status, bookedCount: trip.bookedCount });
  } catch (e) { /* admin lenti vacib deyil */ }
}

// ------------------------------------------------------------------ görünüşlər

async function loadDriverCards(driverIds) {
  const ids = [...new Set(driverIds.map(String))];
  const drivers = await Driver.find({ _id: { $in: ids } }).select('userId ratingAvg ratingCount').lean();
  const users = await User.find({ _id: { $in: drivers.map((d) => d.userId) } }).select('firstName lastName avatarUrl avatarKey phone').lean();
  const uMap = new Map(users.map((u) => [String(u._id), u]));
  const out = new Map();
  drivers.forEach((d) => {
    const u = uMap.get(String(d.userId)) || {};
    out.set(String(d._id), {
      id: String(d._id),
      name: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
      avatarUrl: u.avatarUrl || null,
      avatarKey: u.avatarKey || null,
      ratingAvg: d.ratingAvg != null ? Math.round(d.ratingAvg * 10) / 10 : null,
      ratingCount: d.ratingCount || 0,
      phone: u.phone || null, // yalnız təsdiqlənmiş sifarişin sahibinə verilir (aşağıda silinir)
    });
  });
  return out;
}

async function routeInfo(trip) {
  const r = await findRoute(trip.fromCityId, trip.toCityId).catch(() => null);
  return r && r.durationMin ? r.durationMin : null;
}

/** Müştəri üçün elan (başqa sərnişinlərin adları / id-ləri YOX, yalnız rəng və say). */
function customerTripView(trip, driverCard, now, { viewerBookingIds = [], showPhone = false, durationMin = null } = {}) {
  const summary = S.genderSummary(trip.seats);
  const driver = driverCard ? { ...driverCard } : null;
  if (driver && !showPhone) delete driver.phone;
  return {
    id: idStr(trip._id),
    status: trip.status,
    from: { id: idStr(trip.fromCityId), name: trip.fromName },
    to: { id: idStr(trip.toCityId), name: trip.toName },
    departAt: trip.departAt,
    date: trip.localDate,
    time: trip.localTime,
    durationMin,
    seatPriceMinor: trip.seatPriceMinor,
    note: trip.note || '',
    maxPassengers: trip.maxPassengers,
    freeSeats: S.freeSeatsCount(trip, now),
    passengers: summary,
    layout: L.publicLayout(L.getLayout(trip.layout)),
    seats: S.publicSeats(trip, now, viewerBookingIds),
    vehicle: trip.vehicle,
    driver,
  };
}

function bookingView(b) {
  return {
    id: idStr(b._id),
    tripId: idStr(b.tripId),
    status: b.status,
    seats: b.status === 'PENDING' ? b.seatCodes : b.passengers.map((p) => p.seat),
    passengers: b.passengers || [],
    seatCount: b.seatCount,
    seatPriceMinor: b.seatPriceMinor,
    totalMinor: b.totalMinor,
    paymentMethod: b.paymentMethod,
    holdUntil: b.status === 'PENDING' ? b.holdUntil : null,
    from: b.fromName,
    to: b.toName,
    departAt: b.departAt,
    createdAt: b.createdAt,
    confirmedAt: b.confirmedAt,
    cancelledAt: b.cancelledAt,
    cancelledBy: b.cancelledBy,
    cancelReason: b.cancelReason || '',
  };
}

/** Sürücü üçün elan: oturacaqlar cinsi ilə, sifarişlər sərnişin adları və əlaqə ilə. */
function driverTripView(trip, now, bookings = []) {
  const seats = S.normalize(trip.seats, now).map((s) => ({
    code: s.code,
    state: s.state === 'BOOKED' ? (s.gender === 'F' ? 'female' : 'male') : s.state === 'HELD' ? 'held' : 'free',
  }));
  return {
    id: idStr(trip._id),
    status: trip.status,
    from: { id: idStr(trip.fromCityId), name: trip.fromName },
    to: { id: idStr(trip.toCityId), name: trip.toName },
    departAt: trip.departAt,
    date: trip.localDate,
    time: trip.localTime,
    seatPriceMinor: trip.seatPriceMinor,
    note: trip.note || '',
    maxPassengers: trip.maxPassengers,
    bookedCount: S.bookedCountOf(trip.seats),
    heldCount: S.occupiedCount(trip.seats, now, null) - S.bookedCountOf(trip.seats),
    freeSeats: S.freeSeatsCount(trip, now),
    passengers: S.genderSummary(trip.seats),
    expectedIncomeMinor: S.bookedCountOf(trip.seats) * trip.seatPriceMinor,
    layout: L.publicLayout(L.getLayout(trip.layout)),
    seats,
    vehicle: trip.vehicle,
    bookings,
    cancelReason: trip.cancelReason || '',
    cancelledBy: trip.cancelledBy || null,
    startedAt: trip.startedAt,
    completedAt: trip.completedAt,
    createdAt: trip.createdAt,
  };
}

async function bookingsForDriver(tripId) {
  const list = await IntercityBooking.find({ tripId, status: { $in: ['CONFIRMED', 'COMPLETED'] } }).sort({ confirmedAt: 1 }).lean();
  const users = await User.find({ _id: { $in: list.map((b) => b.userId) } }).select('firstName lastName username phone').lean();
  const uMap = new Map(users.map((u) => [String(u._id), u]));
  return list.map((b) => {
    const u = uMap.get(String(b.userId)) || {};
    return {
      id: idStr(b._id),
      status: b.status,
      customer: { name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '', phone: u.phone || null },
      passengers: b.passengers,
      seatCount: b.seatCount,
      totalMinor: b.totalMinor,
      confirmedAt: b.confirmedAt,
    };
  });
}

// ------------------------------------------------------------------ şəhərlər / istiqamətlər

async function listCitiesForApps() {
  const cfg = await getConfig();
  const cities = await City.find({ isActive: true }).sort({ sortOrder: 1, name: 1 }).select('name').lean();
  const routes = await IntercityRoute.find({ isActive: true }).lean();
  const byId = new Map(cities.map((c) => [String(c._id), c.name]));
  return {
    enabled: cfg.enabled,
    requireRoute: cfg.requireRoute,
    cities: cities.map((c) => ({ id: String(c._id), name: c.name })),
    routes: routes
      .filter((r) => byId.has(String(r.fromCityId)) && byId.has(String(r.toCityId)))
      .map((r) => ({
        id: String(r._id),
        from: { id: String(r.fromCityId), name: byId.get(String(r.fromCityId)) },
        to: { id: String(r.toCityId), name: byId.get(String(r.toCityId)) },
        bothWays: r.bothWays,
        durationMin: r.durationMin,
        minSeatPriceMinor: priceLimits(cfg, r).min,
        maxSeatPriceMinor: priceLimits(cfg, r).max,
      })),
    priceLimits: { min: cfg.minSeatPriceMinor, max: cfg.maxSeatPriceMinor },
    holdSeconds: cfg.holdSeconds,
  };
}

async function loadActiveCity(id, label) {
  const cid = oid(id);
  const city = cid ? await City.findOne({ _id: cid, isActive: true }).select('name').lean() : null;
  if (!city) throw new AppError('CITY_NOT_FOUND', `${label} şəhəri tapılmadı`, 400);
  return city;
}

// ------------------------------------------------------------------ SÜRÜCÜ

async function driverVehicle(driver) {
  if (!driver.vehicleId) throw new AppError('VEHICLE_REQUIRED', 'Profilinizdə avtomobil yoxdur. Ofislə əlaqə saxlayın', 400);
  const vehicle = await Vehicle.findById(driver.vehicleId).lean();
  if (!vehicle || vehicle.isActive === false) throw new AppError('VEHICLE_REQUIRED', 'Avtomobiliniz aktiv deyil. Ofislə əlaqə saxlayın', 400);
  return vehicle;
}

function assertDriverAllowed(driver) {
  if (!driver || driver.deletedAt || driver.isActive === false) throw new AppError('FORBIDDEN', 'Hesabınız aktiv deyil', 403);
  if (!driver.isVerified) throw new AppError('DRIVER_NOT_VERIFIED', 'Hesabınız hələ administrator tərəfindən təsdiqlənməyib', 403);
}

/** Sürücü tətbiqi: elan forması üçün məlumat. */
async function driverConfig(driver) {
  const base = await listCitiesForApps();
  const cfg = await getConfig();
  let vehicle = null;
  let cap = null;
  try {
    const v = await driverVehicle(driver);
    const m = vehicleMaxPassengers(v, cfg);
    cap = { maxPassengers: m.maxPassengers, legalCapacity: m.cap, layout: L.publicLayout(m.layout) };
    vehicle = { make: v.make || '', model: v.model || '', color: v.color || '', plateNumber: v.plateNumber || '', year: v.year || null };
  } catch (e) { /* avtomobil yoxdur — tətbiq xəbərdarlıq göstərir */ }
  return {
    ...base,
    verified: !!driver.isVerified,
    vehicle,
    seats: cap,
    minLeadMinutes: cfg.minLeadMinutes,
    maxDaysAhead: cfg.maxDaysAhead,
    commissionPercent: cfg.commissionPercent,
  };
}

async function validateTripInput(driver, input, cfg, { excludeTripId = null } = {}) {
  const from = await loadActiveCity(input.fromCityId, 'Çıxış');
  const to = await loadActiveCity(input.toCityId, 'Təyinat');
  if (String(from._id) === String(to._id)) throw new AppError('SAME_CITY', 'Çıxış və təyinat şəhəri eyni ola bilməz', 400);
  const route = await findRoute(from._id, to._id);
  if ((route && !route.isActive) || (!route && cfg.requireRoute)) {
    throw new AppError('ROUTE_NOT_ALLOWED', 'Bu istiqamətdə elan vermək hazırda mümkün deyil', 400);
  }
  const price = checkPrice(input.seatPriceMinor, priceLimits(cfg, route));
  const departAt = localToUtc(input.date, input.time);
  if (!departAt) throw new AppError('INVALID_DATETIME', 'Tarix və ya saat düzgün deyil', 400);
  const now = Date.now();
  if (departAt.getTime() < now + cfg.minLeadMinutes * 60000) {
    throw new AppError('DEPART_TOO_SOON', `Yola düşmə vaxtı ən azı ${cfg.minLeadMinutes} dəqiqə sonra olmalıdır`, 400);
  }
  if (departAt.getTime() > now + cfg.maxDaysAhead * 86400000) {
    throw new AppError('DEPART_TOO_FAR', `Elanı ən çox ${cfg.maxDaysAhead} gün əvvəldən vermək olar`, 400);
  }
  const gap = cfg.tripGapMinutes * 60000;
  if (gap > 0) {
    const clash = await IntercityTrip.exists({
      driverId: driver._id,
      status: { $in: LIVE_TRIP },
      departAt: { $gt: new Date(departAt.getTime() - gap), $lt: new Date(departAt.getTime() + gap) },
      ...(excludeTripId ? { _id: { $ne: excludeTripId } } : {}),
    });
    if (clash) throw new AppError('TRIP_TIME_CONFLICT', 'Bu vaxta yaxın başqa elanınız var', 409);
  }
  const note = String(input.note || '').trim().slice(0, 300);
  return { from, to, route, price, departAt, note };
}

async function createTrip(driver, input) {
  const cfg = await requireEnabled();
  assertDriverAllowed(driver);
  const vehicle = await driverVehicle(driver);
  const active = await IntercityTrip.countDocuments({ driverId: driver._id, status: { $in: LIVE_TRIP } });
  if (active >= cfg.maxActiveTripsPerDriver) {
    throw new AppError('TOO_MANY_TRIPS', `Eyni anda ən çox ${cfg.maxActiveTripsPerDriver} aktiv elan ola bilər`, 409);
  }
  const v = await validateTripInput(driver, input, cfg);
  const { layout, maxPassengers } = vehicleMaxPassengers(vehicle, cfg);
  const status = input.publish === false ? 'DRAFT' : 'ACTIVE';
  const local = utcToLocal(v.departAt);
  const trip = await IntercityTrip.create({
    driverId: driver._id,
    cityId: driver.cityId || null,
    vehicleId: vehicle._id,
    vehicle: { make: vehicle.make || '', model: vehicle.model || '', color: vehicle.color || '', plateNumber: vehicle.plateNumber || '', year: vehicle.year || null },
    fromCityId: v.from._id,
    toCityId: v.to._id,
    fromName: v.from.name,
    toName: v.to.name,
    departAt: v.departAt,
    localDate: local.date,
    localTime: local.time,
    seatPriceMinor: v.price,
    note: v.note,
    layout: layout.id,
    maxPassengers,
    seats: L.passengerSeatCodes(layout).map((code) => ({ code, state: 'FREE' })),
    status,
    statusHistory: [{ status, at: new Date(), by: 'DRIVER' }],
  });
  const lean = trip.toObject();
  notifyAdmins(lean);
  return driverTripView(lean, new Date(), []);
}

async function loadOwnTrip(driver, tripId) {
  const id = oid(tripId);
  const trip = id ? await IntercityTrip.findOne({ _id: id, driverId: driver._id }).lean() : null;
  if (!trip) throw notFoundTrip();
  return trip;
}

async function driverTrips(driver, { scope = 'active', page = 1, limit = 20 } = {}) {
  const filter = { driverId: driver._id };
  if (scope === 'history') filter.status = { $in: ['COMPLETED', 'CANCELLED', 'EXPIRED'] };
  else filter.status = { $in: LIVE_TRIP };
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const pg = Math.max(1, Number(page) || 1);
  const sort = scope === 'history' ? { departAt: -1 } : { departAt: 1 };
  const [list, total] = await Promise.all([
    IntercityTrip.find(filter).sort(sort).skip((pg - 1) * lim).limit(lim).lean(),
    IntercityTrip.countDocuments(filter),
  ]);
  const now = new Date();
  return { trips: list.map((t) => driverTripView(t, now)), total, page: pg, limit: lim };
}

async function driverTripDetail(driver, tripId) {
  const trip = await loadOwnTrip(driver, tripId);
  return driverTripView(trip, new Date(), await bookingsForDriver(trip._id));
}

/** Qiymət / vaxt yalnız heç kim yer tutmayanda dəyişir; qeyd həmişə. */
async function updateTrip(driver, tripId, input) {
  const cfg = await getConfig();
  const trip = await loadOwnTrip(driver, tripId);
  if (!OPEN_TRIP.includes(trip.status)) throw new AppError('TRIP_NOT_EDITABLE', 'Bu səfəri artıq dəyişmək olmaz', 409);
  const set = {};
  if (input.note !== undefined) set.note = String(input.note || '').trim().slice(0, 300);
  const changesCore = input.seatPriceMinor !== undefined || input.date !== undefined || input.time !== undefined;
  if (changesCore) {
    const v = await validateTripInput(driver, {
      fromCityId: trip.fromCityId,
      toCityId: trip.toCityId,
      seatPriceMinor: input.seatPriceMinor !== undefined ? input.seatPriceMinor : trip.seatPriceMinor,
      date: input.date !== undefined ? input.date : trip.localDate,
      time: input.time !== undefined ? input.time : trip.localTime,
      note: set.note !== undefined ? set.note : trip.note,
    }, cfg, { excludeTripId: trip._id });
    const local = utcToLocal(v.departAt);
    Object.assign(set, { seatPriceMinor: v.price, departAt: v.departAt, localDate: local.date, localTime: local.time });
  }
  const { trip: saved } = await casTrip(trip._id, (t) => {
    if (t.status !== trip.status && !OPEN_TRIP.includes(t.status)) throw new AppError('TRIP_NOT_EDITABLE', 'Bu səfəri artıq dəyişmək olmaz', 409);
    if (changesCore && S.occupiedCount(t.seats, new Date(), null) > 0) {
      throw new AppError('TRIP_HAS_BOOKINGS', 'Artıq yer tutulub — qiyməti və vaxtı dəyişmək olmaz. Lazımdırsa səfəri ləğv edin', 409);
    }
    return Object.keys(set).length ? { set } : null;
  });
  notifyAdmins(saved);
  return driverTripView(saved, new Date(), await bookingsForDriver(saved._id));
}

async function setTripStatus(trip, to, by, extra = {}) {
  return casTrip(trip._id, (t) => {
    const allowed = extra.from || [];
    if (!allowed.includes(t.status)) {
      throw new AppError('INVALID_TRIP_STATUS', 'Bu əməliyyat səfərin indiki vəziyyətində mümkün deyil', 409, { status: t.status });
    }
    if (extra.check) extra.check(t);
    const target = typeof to === 'function' ? to(t) : to;
    const set = { status: target, ...(extra.set ? extra.set(t) : {}) };
    return { set, push: { statusHistory: { status: target, at: new Date(), by } } };
  });
}

async function activateTrip(driver, tripId) {
  await requireEnabled();
  const trip = await loadOwnTrip(driver, tripId);
  const { trip: saved } = await setTripStatus(trip, (t) => S.statusAfter('ACTIVE', t.seats, t.maxPassengers), 'DRIVER', {
    from: ['DRAFT'],
    check: (t) => {
      if (new Date(t.departAt) <= new Date()) throw new AppError('TRIP_IN_PAST', 'Yola düşmə vaxtı keçib', 409);
    },
  });
  notifyAdmins(saved);
  return driverTripDetail(driver, saved._id);
}

async function deactivateTrip(driver, tripId) {
  const trip = await loadOwnTrip(driver, tripId);
  const { trip: saved } = await setTripStatus(trip, 'DRAFT', 'DRIVER', { from: ['ACTIVE', 'FULLY_BOOKED'] });
  notifyAdmins(saved);
  return driverTripDetail(driver, saved._id);
}

/** Səfəri ləğv edir; bütün aktiv sifarişlər ləğv olunur, müştərilərə bildiriş gedir. */
async function cancelTripCore(trip, by, reason) {
  const now = new Date();
  const { trip: saved } = await setTripStatus(trip, 'CANCELLED', by, {
    from: OPEN_TRIP,
    set: (t) => ({
      cancelledAt: now,
      cancelledBy: by,
      cancelReason: String(reason || '').trim().slice(0, 300),
      // yerlər boşaldılır (statistika üçün cinslər bookings-də qalır)
      seats: t.seats.map((s) => ({ code: s.code, state: 'FREE', bookingId: null, gender: null, holdUntil: null })),
    }),
  });
  const affected = await IntercityBooking.find({ tripId: saved._id, status: { $in: LIVE_BOOKING } }).lean();
  if (affected.length) {
    await IntercityBooking.updateMany(
      { _id: { $in: affected.map((b) => b._id) }, status: { $in: LIVE_BOOKING } },
      { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: by, cancelReason: saved.cancelReason || (by === 'DRIVER' ? 'Sürücü səfəri ləğv etdi' : 'Səfər ləğv edildi') } }
    );
    const key = by === 'DRIVER' ? 'tripCancelled' : 'tripCancelledAdmin';
    await Promise.all(affected.map((b) => notifyCustomer({ ...b, status: 'CANCELLED' }, saved, b.status === 'CONFIRMED' ? key : null)));
  }
  notifyAdmins(saved);
  return saved;
}

/** Sürücü hesabı silinir: yola düşmüş səfəri varsa silmək olmaz (yoxlama silmədən ƏVVƏL çağırılır). */
async function assertNoStartedTrip(driverId) {
  if (await IntercityTrip.exists({ driverId, status: 'STARTED' })) {
    throw new AppError('DRIVER_BUSY', 'Sürücünün davam edən şəhərlərarası səfəri var. Səfər bitəndən sonra silin', 409);
  }
}

/** Silinmiş sürücünün açıq elanları ləğv olunur və yer tutmuş sərnişinlərə bildiriş gedir. */
async function cancelOpenTripsOfDriver(driverId, reason) {
  const trips = await IntercityTrip.find({ driverId, status: { $in: OPEN_TRIP } }).lean();
  let n = 0;
  for (const t of trips) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await cancelTripCore(t, 'ADMIN', reason);
      n += 1;
    } catch (e) {
      console.error('[intercity] sürücü silinməsi: elan ləğv olunmadı', String(t._id), e && e.message);
    }
  }
  return n;
}

/** Müştəri hesabını silir: yola düşmüş səfərdə yeri varsa silmək olmaz. */
async function assertNoStartedBooking(customerId) {
  const live = await IntercityBooking.find({ customerId, status: { $in: LIVE_BOOKING } }).select('tripId').lean();
  if (live.length && await IntercityTrip.exists({ _id: { $in: live.map((b) => b.tripId) }, status: 'STARTED' })) {
    throw new AppError('ACTIVE_ORDER', 'Davam edən şəhərlərarası səfəriniz var. Səfər bitəndən sonra hesabı silin', 409);
  }
}

/** Hesabını silən müştərinin tutduğu yerlər boşaldılır, sürücüyə bildiriş gedir, sərnişin adları silinir. */
async function releaseCustomerBookings(customerId) {
  const live = await IntercityBooking.find({ customerId, status: { $in: LIVE_BOOKING } }).lean();
  for (const b of live) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { trip } = await releaseBooking(b, 'CUSTOMER', 'Müştəri hesabını sildi');
      if (b.status === 'CONFIRMED' && trip) {
        notifyDriver(trip, 'Rezervasiya ləğv edildi', `${routeText(trip)} · ${whenText(trip)}: müştəri ${b.seatCount} yeri ləğv etdi. Boş yer: ${S.freeSeatsCount(trip, new Date())}`, 'booking_cancelled');
        notifyAdmins(trip);
      }
    } catch (e) {
      console.error('[intercity] hesab silinməsi: yer boşaldılmadı', String(b._id), e && e.message);
    }
  }
  await IntercityBooking.updateMany({ customerId }, { $set: { 'passengers.$[].name': '' } }).catch(() => {});
  return live.length;
}

async function cancelTripByDriver(driver, tripId, reason) {
  const trip = await loadOwnTrip(driver, tripId);
  const saved = await cancelTripCore(trip, 'DRIVER', reason);
  return driverTripDetail(driver, saved._id);
}

async function startTrip(driver, tripId) {
  const cfg = await getConfig();
  const trip = await loadOwnTrip(driver, tripId);
  const now = new Date();
  const { trip: saved } = await setTripStatus(trip, 'STARTED', 'DRIVER', {
    from: OPEN_TRIP,
    check: (t) => {
      if (new Date(t.departAt).getTime() - now.getTime() > cfg.startEarlyMinutes * 60000) {
        throw new AppError('TOO_EARLY_TO_START', `Səfəri yola düşmədən ən çox ${cfg.startEarlyMinutes} dəqiqə əvvəl başlatmaq olar`, 409);
      }
    },
    // müvəqqəti seçimlər silinir — yalnız təsdiqlənmiş sərnişinlər qalır
    set: (t) => ({ startedAt: now, seats: S.normalize(t.seats, now).map((s) => (s.state === 'HELD' ? { ...s, state: 'FREE', bookingId: null, holdUntil: null } : s)) }),
  });
  await IntercityBooking.updateMany(
    { tripId: saved._id, status: 'PENDING' },
    { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: 'SYSTEM', cancelReason: 'Səfər başladı' } }
  );
  const confirmed = await IntercityBooking.find({ tripId: saved._id, status: 'CONFIRMED' }).lean();
  await Promise.all(confirmed.map((b) => notifyCustomer(b, saved, 'tripStarted')));
  notifyAdmins(saved);
  return driverTripDetail(driver, saved._id);
}

/** Səfəri bitirir; sifarişlər COMPLETED, komissiya (ayarda varsa) sürücünün balansından tutulur. */
async function completeTripCore(trip, by) {
  const cfg = await getConfig();
  const now = new Date();
  const { trip: saved } = await setTripStatus(trip, 'COMPLETED', by, { from: ['STARTED'], set: () => ({ completedAt: now }) });
  const confirmed = await IntercityBooking.find({ tripId: saved._id, status: 'CONFIRMED' }).lean();
  await IntercityBooking.updateMany({ tripId: saved._id, status: 'CONFIRMED' }, { $set: { status: 'COMPLETED', completedAt: now } });
  const gross = confirmed.reduce((sum, b) => sum + (b.totalMinor || 0), 0);
  const commission = cfg.commissionPercent > 0 ? Math.round((gross * cfg.commissionPercent) / 100) : 0;
  if (commission > 0) {
    try {
      // eslint-disable-next-line global-require
      await require('../wallet.service').applyTransaction({
        driverId: saved.driverId,
        type: 'TRIP_COMMISSION',
        amountMinor: -commission,
        referenceType: 'IntercityTrip',
        referenceId: saved._id,
        idempotencyKey: `intercity:${saved._id}:commission`,
        note: `Şəhərlərarası səfər: ${routeText(saved)} (${cfg.commissionPercent}%)`,
        allowNegative: true,
      });
      await IntercityTrip.updateOne({ _id: saved._id }, { $set: { commissionMinor: commission } });
      saved.commissionMinor = commission;
    } catch (e) {
      console.error('[intercity] komissiya tutulmadı', String(saved._id), e && e.message);
    }
  }
  await Promise.all(confirmed.map((b) => notifyCustomer({ ...b, status: 'COMPLETED' }, saved, 'tripCompleted')));
  notifyAdmins(saved);
  return saved;
}

async function completeTrip(driver, tripId) {
  const trip = await loadOwnTrip(driver, tripId);
  const saved = await completeTripCore(trip, 'DRIVER');
  return driverTripDetail(driver, saved._id);
}

// ------------------------------------------------------------------ MÜŞTƏRİ

async function searchTrips(customer, query = {}) {
  const cfg = await getConfig();
  if (!cfg.enabled) return { enabled: false, trips: [] };
  const from = oid(query.fromCityId);
  const to = oid(query.toCityId);
  if (!from || !to) throw new AppError('VALIDATION_ERROR', 'Haradan və hara getdiyinizi seçin', 400);
  const seats = Math.max(1, Math.min(20, Number(query.seats) || 1));
  const gender = ['female', 'male'].includes(query.gender) ? query.gender : 'any';
  const now = new Date();
  let range;
  if (query.date) {
    range = localDayRange(String(query.date));
    if (!range) throw new AppError('INVALID_DATETIME', 'Tarix düzgün deyil', 400);
  } else {
    range = [now, new Date(now.getTime() + 7 * 86400000)];
  }
  const startAt = new Date(Math.max(range[0].getTime(), now.getTime()));
  const list = await IntercityTrip.find({
    status: 'ACTIVE',
    fromCityId: from,
    toCityId: to,
    departAt: { $gte: startAt, $lt: range[1] },
  }).sort({ departAt: 1 }).limit(100).lean();

  const fits = list.filter((t) => S.freeSeatsCount(t, now) >= seats && S.matchesGender(S.genderSummary(t.seats), gender));
  const cards = await loadDriverCards(fits.map((t) => t.driverId));
  const mine = await IntercityBooking.find({ customerId: customer._id, tripId: { $in: fits.map((t) => t._id) }, status: { $in: LIVE_BOOKING } }).select('_id tripId').lean();
  const durationMin = fits.length ? await routeInfo(fits[0]) : null;
  return {
    enabled: true,
    filter: { seats, gender, date: query.date || null },
    trips: fits.map((t) => customerTripView(t, cards.get(String(t.driverId)), now, {
      viewerBookingIds: mine.filter((b) => String(b.tripId) === String(t._id)).map((b) => b._id),
      durationMin,
    })),
  };
}

async function customerTripDetail(customer, tripId) {
  const id = oid(tripId);
  const trip = id ? await IntercityTrip.findById(id).lean() : null;
  if (!trip) throw notFoundTrip();
  const mine = await IntercityBooking.find({ tripId: trip._id, customerId: customer._id, status: { $in: LIVE_BOOKING } }).lean();
  // Elan müştəriyə yalnız aktiv olanda və ya onun sifarişi varsa görünür
  if (!mine.length && trip.status !== 'ACTIVE' && trip.status !== 'FULLY_BOOKED') throw notFoundTrip();
  const cards = await loadDriverCards([trip.driverId]);
  const now = new Date();
  const confirmed = mine.some((b) => b.status === 'CONFIRMED');
  const pending = mine.find((b) => b.status === 'PENDING' && b.holdUntil && new Date(b.holdUntil) > now);
  return {
    trip: customerTripView(trip, cards.get(String(trip.driverId)), now, {
      viewerBookingIds: mine.map((b) => b._id),
      showPhone: confirmed,
      durationMin: await routeInfo(trip),
    }),
    bookings: mine.map(bookingView),
    hold: pending ? bookingView(pending) : null,
  };
}

/** Müştərinin başqa səfərlərdəki gözləyən seçimləri boşaldılır (eyni anda bir seçim). */
async function releaseOtherHolds(customer, exceptTripId) {
  const others = await IntercityBooking.find({ customerId: customer._id, status: 'PENDING', tripId: { $ne: exceptTripId } }).lean();
  for (const b of others) {
    await releaseBooking(b, 'CUSTOMER', 'Başqa səfər seçildi').catch(() => {});
  }
}

/**
 * Oturacaq(lar)ı müvəqqəti seçir (holdSeconds müddətinə). Əvvəlki seçim əvəz olunur.
 * Hamısı birlikdə tutulur; biri tutulubsa heç biri (SEAT_TAKEN).
 */
async function holdSeats(customer, user, tripId, codes) {
  const cfg = await requireEnabled();
  const id = oid(tripId);
  const pre = id ? await IntercityTrip.findById(id).select('status departAt driverId seatPriceMinor fromName toName').lean() : null;
  if (!pre) throw notFoundTrip();
  if (pre.status === 'FULLY_BOOKED') throw new AppError('TRIP_FULL', 'Bu səfərdə boş yer qalmayıb', 409, { freeSeats: 0 });
  if (pre.status !== 'ACTIVE') throw new AppError('TRIP_NOT_AVAILABLE', 'Bu səfərə artıq yer sifariş etmək olmaz', 409);
  if (new Date(pre.departAt) <= new Date()) throw new AppError('TRIP_NOT_AVAILABLE', 'Yola düşmə vaxtı keçib', 409);

  await releaseOtherHolds(customer, pre._id);

  let booking = await IntercityBooking.findOne({ tripId: pre._id, customerId: customer._id, status: 'PENDING' }).lean();
  let created = false;
  if (!booking) {
    try {
      booking = (await IntercityBooking.create({
        tripId: pre._id,
        driverId: pre.driverId,
        customerId: customer._id,
        userId: user._id,
        status: 'PENDING',
        fromName: pre.fromName,
        toName: pre.toName,
        departAt: pre.departAt,
      })).toObject();
      created = true;
    } catch (e) {
      if (e && e.code === 11000) {
        // paralel sorğu artıq yaradıb
        booking = await IntercityBooking.findOne({ tripId: pre._id, customerId: customer._id, status: 'PENDING' }).lean();
      }
      if (!booking) throw e;
    }
  }

  const now = new Date();
  let result;
  try {
    result = await casTrip(pre._id, (t) => {
      if (t.status !== 'ACTIVE') {
        throw t.status === 'FULLY_BOOKED'
          ? new AppError('TRIP_FULL', 'Bu səfərdə boş yer qalmayıb', 409, { freeSeats: 0 })
          : new AppError('TRIP_NOT_AVAILABLE', 'Bu səfərə artıq yer sifariş etmək olmaz', 409);
      }
      const plan = S.planHold(t, codes, booking._id, now, cfg.holdSeconds * 1000);
      return { set: { seats: plan.seats }, result: plan };
    });
  } catch (e) {
    if (created) await IntercityBooking.deleteOne({ _id: booking._id, status: 'PENDING' }).catch(() => {});
    throw e;
  }

  const trip = result.trip;
  const seatCodes = [...new Set(codes.map(String))];
  const saved = await IntercityBooking.findOneAndUpdate(
    { _id: booking._id, status: 'PENDING' },
    { $set: {
      seatCodes,
      seatCount: seatCodes.length,
      seatPriceMinor: trip.seatPriceMinor,
      totalMinor: trip.seatPriceMinor * seatCodes.length,
      holdUntil: result.result.holdUntil,
      departAt: trip.departAt,
    } },
    { new: true }
  ).lean();
  if (!saved) {
    // Bu arada süpürgə seçimi ləğv edib (çox nadir) — yerlər boşaldılır
    await casTrip(trip._id, (t) => {
      const r = S.planRelease(t, booking._id, new Date());
      return r.released ? { set: { seats: r.seats } } : null;
    }).catch(() => {});
    throw new AppError('HOLD_EXPIRED', 'Seçim vaxtı bitdi. Yenidən seçin', 409);
  }
  const cards = await loadDriverCards([trip.driverId]);
  return {
    hold: bookingView(saved),
    trip: customerTripView(trip, cards.get(String(trip.driverId)), new Date(), { viewerBookingIds: [booking._id] }),
  };
}

async function releaseHold(customer, tripId) {
  const id = oid(tripId);
  if (!id) throw notFoundTrip();
  const booking = await IntercityBooking.findOne({ tripId: id, customerId: customer._id, status: 'PENDING' }).lean();
  if (booking) await releaseBooking(booking, 'CUSTOMER', 'Seçim ləğv edildi');
  return { released: !!booking };
}

/** Sifarişin yerlərini boşaldıb onu CANCELLED edir (gözləyən və ya təsdiqlənmiş). */
async function releaseBooking(booking, by, reason) {
  const now = new Date();
  const { trip } = await casTrip(booking.tripId, (t) => {
    if (t.status === 'STARTED' || t.status === 'COMPLETED') {
      throw new AppError('BOOKING_NOT_CANCELLABLE', 'Səfər başlayıb — sifarişi ləğv etmək olmaz', 409);
    }
    const r = S.planRelease(t, booking._id, now);
    if (!r.released) return null;
    if (!OPEN_TRIP.includes(t.status)) return { set: { seats: r.seats, bookedCount: S.bookedCountOf(r.seats) } };
    return seatChange(t, r.seats, by);
  });
  const saved = await IntercityBooking.findOneAndUpdate(
    { _id: booking._id, status: { $in: LIVE_BOOKING } },
    { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: by, cancelReason: String(reason || '').slice(0, 300), holdUntil: null } },
    { new: true }
  ).lean();
  return { trip, booking: saved || { ...booking, status: 'CANCELLED' } };
}

/**
 * Təsdiq: müştərinin seçdiyi yerlər + hər sərnişinin cinsi (və istəyə görə adı).
 * expectedTotalMinor (istəyə bağlı): tətbiqin göstərdiyi məbləğ; serverdəki fərqlidirsə PRICE_CHANGED.
 */
async function confirmBooking(customer, input) {
  await requireEnabled();
  const tripId = oid(input.tripId);
  if (!tripId) throw notFoundTrip();
  const booking = await IntercityBooking.findOne({ tripId, customerId: customer._id, status: 'PENDING' }).lean();
  const now = new Date();
  if (!booking || !booking.holdUntil || new Date(booking.holdUntil) <= now) {
    throw new AppError('HOLD_EXPIRED', 'Oturacaq seçiminin vaxtı bitdi. Yenidən seçin', 409);
  }
  const passengers = (Array.isArray(input.passengers) ? input.passengers : []).map((p) => ({
    seat: String((p && p.seat) || ''),
    gender: p && p.gender,
    name: trimName(p && p.name),
  }));

  const { trip } = await casTrip(tripId, (t) => {
    if (t.status !== 'ACTIVE') throw new AppError('TRIP_NOT_AVAILABLE', 'Bu səfərə artıq yer sifariş etmək olmaz', 409);
    const total = t.seatPriceMinor * passengers.length;
    if (input.expectedTotalMinor != null && Number(input.expectedTotalMinor) !== total) {
      throw new AppError('PRICE_CHANGED', 'Qiymət dəyişib', 409, { seatPriceMinor: t.seatPriceMinor, totalMinor: total });
    }
    const plan = S.planConfirm(t, booking._id, passengers, now);
    return seatChange(t, plan.seats, 'CUSTOMER');
  });

  const saved = await IntercityBooking.findOneAndUpdate(
    { _id: booking._id, status: 'PENDING' },
    { $set: {
      status: 'CONFIRMED',
      passengers,
      seatCodes: passengers.map((p) => p.seat),
      seatCount: passengers.length,
      seatPriceMinor: trip.seatPriceMinor,
      totalMinor: trip.seatPriceMinor * passengers.length,
      confirmedAt: now,
      holdUntil: null,
      departAt: trip.departAt,
    } },
    { new: true }
  ).lean();
  if (!saved) {
    // Sifariş bu arada ləğv olunub: yerlər geri qaytarılır
    await casTrip(tripId, (t) => {
      const r = S.planRelease(t, booking._id, new Date());
      return r.released ? seatChange(t, r.seats, 'SYSTEM') : null;
    }).catch(() => {});
    throw new AppError('HOLD_EXPIRED', 'Oturacaq seçiminin vaxtı bitdi. Yenidən seçin', 409);
  }

  const g = passengers.reduce((acc, p) => { acc[p.gender] += 1; return acc; }, { F: 0, M: 0 });
  const who = [g.F ? `${g.F} qadın` : '', g.M ? `${g.M} kişi` : ''].filter(Boolean).join(', ');
  notifyDriver(
    trip,
    'Yeni rezervasiya',
    `${routeText(trip)} · ${whenText(trip)}: ${passengers.length} yer (${who}). Boş yer: ${S.freeSeatsCount(trip, new Date())}`,
    'booking_confirmed'
  );
  notifyAdmins(trip);
  realtime.toCustomer(customer._id, 'intercity_booking_updated', { bookingId: idStr(saved._id), tripId: idStr(trip._id), status: saved.status, tripStatus: trip.status });
  return customerBookingDetail(customer, saved._id);
}

async function loadOwnBooking(customer, bookingId) {
  const id = oid(bookingId);
  const b = id ? await IntercityBooking.findOne({ _id: id, customerId: customer._id }).lean() : null;
  if (!b) throw notFoundBooking();
  return b;
}

async function customerBookingDetail(customer, bookingId) {
  const b = await loadOwnBooking(customer, bookingId);
  const trip = await IntercityTrip.findById(b.tripId).lean();
  const cards = trip ? await loadDriverCards([trip.driverId]) : new Map();
  return {
    booking: bookingView(b),
    trip: trip ? customerTripView(trip, cards.get(String(trip.driverId)), new Date(), {
      viewerBookingIds: [b._id],
      showPhone: b.status === 'CONFIRMED',
      durationMin: await routeInfo(trip),
    }) : null,
  };
}

async function customerBookings(customer, { scope = 'active', page = 1, limit = 20 } = {}) {
  const now = new Date();
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const pg = Math.max(1, Number(page) || 1);
  const filter = { customerId: customer._id };
  if (scope === 'history') filter.status = { $in: ['CANCELLED', 'COMPLETED'] };
  else filter.$or = [{ status: 'CONFIRMED' }, { status: 'PENDING', holdUntil: { $gt: now } }];
  const sort = scope === 'history' ? { createdAt: -1 } : { departAt: 1 };
  const [list, total] = await Promise.all([
    IntercityBooking.find(filter).sort(sort).skip((pg - 1) * lim).limit(lim).lean(),
    IntercityBooking.countDocuments(filter),
  ]);
  const trips = await IntercityTrip.find({ _id: { $in: list.map((b) => b.tripId) } }).lean();
  const tMap = new Map(trips.map((t) => [String(t._id), t]));
  const cards = await loadDriverCards(trips.map((t) => t.driverId));
  return {
    bookings: list.map((b) => {
      const t = tMap.get(String(b.tripId));
      const card = t ? cards.get(String(t.driverId)) : null;
      const driver = card ? { ...card } : null;
      if (driver && b.status !== 'CONFIRMED') delete driver.phone;
      return {
        ...bookingView(b),
        trip: t ? {
          id: idStr(t._id), status: t.status, date: t.localDate, time: t.localTime, vehicle: t.vehicle, driver,
        } : null,
      };
    }),
    total,
    page: pg,
    limit: lim,
  };
}

async function cancelBookingByCustomer(customer, bookingId, reason) {
  const b = await loadOwnBooking(customer, bookingId);
  if (!LIVE_BOOKING.includes(b.status)) throw new AppError('BOOKING_NOT_CANCELLABLE', 'Bu sifarişi ləğv etmək olmaz', 409);
  const { trip } = await releaseBooking(b, 'CUSTOMER', reason || 'Müştəri ləğv etdi');
  if (b.status === 'CONFIRMED' && trip) {
    notifyDriver(trip, 'Rezervasiya ləğv edildi', `${routeText(trip)} · ${whenText(trip)}: müştəri ${b.seatCount} yeri ləğv etdi. Boş yer: ${S.freeSeatsCount(trip, new Date())}`, 'booking_cancelled');
    notifyAdmins(trip);
  }
  return customerBookingDetail(customer, b._id);
}

// ------------------------------------------------------------------ ADMIN

function adminTripFilter(req, q = {}) {
  const f = {};
  const { isSuper, cityId } = scopeOf(req);
  if (!isSuper) f.cityId = new mongoose.Types.ObjectId(cityId);
  else if (oid(q.cityId)) f.cityId = oid(q.cityId);
  if (q.status) {
    const st = String(q.status).split(',').filter((s) => IntercityTrip.STATUSES.includes(s));
    if (st.length) f.status = { $in: st };
  }
  if (oid(q.driverId)) f.driverId = oid(q.driverId);
  if (oid(q.fromCityId)) f.fromCityId = oid(q.fromCityId);
  if (oid(q.toCityId)) f.toCityId = oid(q.toCityId);
  const from = q.dateFrom ? localDayRange(String(q.dateFrom)) : null;
  const to = q.dateTo ? localDayRange(String(q.dateTo)) : null;
  if (from || to) {
    f.departAt = {};
    if (from) f.departAt.$gte = from[0];
    if (to) f.departAt.$lt = to[1];
  }
  return f;
}

async function adminLoadTrip(req, tripId) {
  const id = oid(tripId);
  const trip = id ? await IntercityTrip.findById(id).lean() : null;
  const { isSuper, cityId } = scopeOf(req);
  if (!trip || (!isSuper && String(trip.cityId) !== cityId)) throw notFoundTrip();
  return trip;
}

async function adminTrips(req, q = {}) {
  const filter = adminTripFilter(req, q);
  const lim = Math.max(1, Math.min(200, Number(q.limit) || 50));
  const pg = Math.max(1, Number(q.page) || 1);
  const [list, total] = await Promise.all([
    IntercityTrip.find(filter).sort({ departAt: -1 }).skip((pg - 1) * lim).limit(lim).lean(),
    IntercityTrip.countDocuments(filter),
  ]);
  const cards = await loadDriverCards(list.map((t) => t.driverId));
  const now = new Date();
  return {
    trips: list.map((t) => ({ ...driverTripView(t, now), driver: cards.get(String(t.driverId)) || null, maxPassengersLocked: true })),
    total,
    page: pg,
    limit: lim,
  };
}

async function adminTripDetail(req, tripId) {
  const trip = await adminLoadTrip(req, tripId);
  const cards = await loadDriverCards([trip.driverId]);
  const all = await IntercityBooking.find({ tripId: trip._id }).sort({ createdAt: 1 }).lean();
  const users = await User.find({ _id: { $in: all.map((b) => b.userId) } }).select('firstName lastName username phone').lean();
  const uMap = new Map(users.map((u) => [String(u._id), u]));
  return {
    ...driverTripView(trip, new Date(), []),
    driver: cards.get(String(trip.driverId)) || null,
    statusHistory: trip.statusHistory || [],
    commissionMinor: trip.commissionMinor || 0,
    bookings: all.map((b) => {
      const u = uMap.get(String(b.userId)) || {};
      return { ...bookingView(b), customer: { id: idStr(b.customerId), name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '', phone: u.phone || null } };
    }),
  };
}

/** Admin: elan üzrə maksimum sərnişin sayı (qanuni tutumdan çox, tutulmuş yerlərdən az ola bilməz). */
async function adminSetTripMaxPassengers(req, tripId, value) {
  const trip = await adminLoadTrip(req, tripId);
  const n = Number(value);
  const layout = L.getLayout(trip.layout);
  const vehicle = await Vehicle.findById(trip.vehicleId).lean();
  const cap = L.legalCapacity(layout, vehicle);
  if (!Number.isInteger(n) || n < 1 || n > cap) {
    throw new AppError('VALIDATION_ERROR', `Maksimum sərnişin sayı 1–${cap} arası olmalıdır (avtomobilin tutumu)`, 400, { legalCapacity: cap });
  }
  const { trip: saved } = await casTrip(trip._id, (t) => {
    if (!OPEN_TRIP.includes(t.status)) throw new AppError('TRIP_NOT_EDITABLE', 'Bu səfəri artıq dəyişmək olmaz', 409);
    const occupied = S.occupiedCount(t.seats, new Date(), null);
    if (n < occupied) throw new AppError('BELOW_OCCUPIED', `Artıq ${occupied} yer tutulub — limit bundan az ola bilməz`, 409, { occupied });
    const status = S.statusAfter(t.status, t.seats, n);
    return { set: { maxPassengers: n, status }, push: status !== t.status ? { statusHistory: { status, at: new Date(), by: 'ADMIN' } } : undefined };
  });
  notifyDriver(saved, null, null, 'limit_changed');
  notifyAdmins(saved);
  return { old: trip.maxPassengers, trip: await adminTripDetail(req, saved._id) };
}

async function adminCancelTrip(req, tripId, reason) {
  const trip = await adminLoadTrip(req, tripId);
  const saved = await cancelTripCore(trip, 'ADMIN', reason);
  notifyDriver(saved, 'Səfər ləğv edildi', `${routeText(saved)} · ${whenText(saved)} elanınız administrator tərəfindən ləğv edildi${saved.cancelReason ? `: ${saved.cancelReason}` : ''}`, 'trip_cancelled');
  return adminTripDetail(req, saved._id);
}

async function adminBookings(req, q = {}) {
  const f = {};
  if (q.status) {
    const st = String(q.status).split(',').filter((s) => IntercityBooking.STATUSES.includes(s));
    if (st.length) f.status = { $in: st };
  }
  if (oid(q.tripId)) f.tripId = oid(q.tripId);
  if (oid(q.customerId)) f.customerId = oid(q.customerId);
  if (oid(q.driverId)) f.driverId = oid(q.driverId);
  const { isSuper, cityId } = scopeOf(req);
  if (!isSuper) {
    const trips = await IntercityTrip.find({ cityId: new mongoose.Types.ObjectId(cityId) }).distinct('_id');
    f.tripId = f.tripId ? (trips.some((t) => String(t) === String(f.tripId)) ? f.tripId : null) : { $in: trips };
  }
  const lim = Math.max(1, Math.min(200, Number(q.limit) || 50));
  const pg = Math.max(1, Number(q.page) || 1);
  const [list, total] = await Promise.all([
    IntercityBooking.find(f).sort({ createdAt: -1 }).skip((pg - 1) * lim).limit(lim).lean(),
    IntercityBooking.countDocuments(f),
  ]);
  const users = await User.find({ _id: { $in: list.map((b) => b.userId) } }).select('firstName lastName username phone').lean();
  const uMap = new Map(users.map((u) => [String(u._id), u]));
  return {
    bookings: list.map((b) => {
      const u = uMap.get(String(b.userId)) || {};
      return { ...bookingView(b), driverId: idStr(b.driverId), customer: { id: idStr(b.customerId), name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '', phone: u.phone || null } };
    }),
    total,
    page: pg,
    limit: lim,
  };
}

async function adminStats(req) {
  const match = adminTripFilter(req, {});
  const rows = await IntercityTrip.aggregate([{ $match: match }, { $group: { _id: '$status', n: { $sum: 1 }, seats: { $sum: '$bookedCount' } } }]);
  const out = {};
  IntercityTrip.STATUSES.forEach((s) => { out[s] = 0; });
  let bookedSeats = 0;
  rows.forEach((r) => { out[r._id] = r.n; bookedSeats += r.seats || 0; });
  return { trips: out, bookedSeats };
}

/** Admin: sürücünün avtomobili üçün sxem + maksimum sərnişin sayı (+ istəyə görə yer sayı). */
async function adminVehicleConfig(driver) {
  const cfg = await getConfig();
  if (!driver.vehicleId) throw new AppError('VEHICLE_REQUIRED', 'Sürücünün avtomobili yoxdur', 400);
  const vehicle = await Vehicle.findById(driver.vehicleId).lean();
  if (!vehicle) throw new AppError('VEHICLE_REQUIRED', 'Sürücünün avtomobili yoxdur', 400);
  const m = vehicleMaxPassengers(vehicle, cfg);
  return {
    vehicleId: idStr(vehicle._id),
    seats: vehicle.seats,
    layout: m.layout.id,
    layoutChosen: (vehicle.intercity && vehicle.intercity.layout) || null,
    maxPassengers: m.maxPassengers,
    maxPassengersSet: (vehicle.intercity && vehicle.intercity.maxPassengers) || null,
    defaultMaxPassengers: cfg.defaultMaxPassengers,
    legalCapacity: m.cap,
    layouts: Object.values(L.LAYOUTS).map((l) => ({ id: l.id, title: l.title, passengerSeats: L.passengerSeatCodes(l).length })),
  };
}

async function adminSetVehicleConfig(driver, body = {}) {
  if (!driver.vehicleId) throw new AppError('VEHICLE_REQUIRED', 'Sürücünün avtomobili yoxdur', 400);
  const vehicle = await Vehicle.findById(driver.vehicleId).lean();
  if (!vehicle) throw new AppError('VEHICLE_REQUIRED', 'Sürücünün avtomobili yoxdur', 400);
  const set = {};
  const next = { ...vehicle, intercity: { ...(vehicle.intercity || {}) } };
  if (body.layout !== undefined) {
    if (body.layout !== null && !L.LAYOUTS[body.layout]) throw new AppError('VALIDATION_ERROR', 'Naməlum oturacaq sxemi', 400);
    set['intercity.layout'] = body.layout;
    next.intercity.layout = body.layout;
  }
  if (body.seats !== undefined) {
    const s = Number(body.seats);
    if (!Number.isInteger(s) || s < 1 || s > 20) throw new AppError('VALIDATION_ERROR', 'Yer sayı 1–20 arası olmalıdır', 400);
    set.seats = s;
    next.seats = s;
  }
  const cap = L.legalCapacity(L.layoutForVehicle(next), next);
  if (body.maxPassengers !== undefined) {
    if (body.maxPassengers === null) {
      set['intercity.maxPassengers'] = null;
    } else {
      const n = Number(body.maxPassengers);
      if (!Number.isInteger(n) || n < 1 || n > cap) {
        throw new AppError('VALIDATION_ERROR', `Maksimum sərnişin sayı 1–${cap} arası olmalıdır (avtomobilin qanuni tutumu)`, 400, { legalCapacity: cap });
      }
      set['intercity.maxPassengers'] = n;
    }
  }
  if (!Object.keys(set).length) return adminVehicleConfig(driver);
  await Vehicle.updateOne({ _id: vehicle._id }, { $set: set });
  // Açıq elanlar da yeni limitə keçir (elanın öz sxeminin tutumundan çox, tutulmuş yerlərdən az olmamaqla)
  const cfg = await getConfig();
  if (body.maxPassengers !== undefined) {
    next.intercity.maxPassengers = set['intercity.maxPassengers'];
  }
  const newMax = vehicleMaxPassengers(next, cfg).maxPassengers;
  const open = await IntercityTrip.find({ vehicleId: vehicle._id, status: { $in: OPEN_TRIP } }).select('_id').lean();
  for (const t of open) {
    await casTrip(t._id, (tr) => {
      const layoutCap = L.legalCapacity(L.getLayout(tr.layout), next);
      const want = Math.min(newMax, layoutCap);
      const n = Math.max(want, S.occupiedCount(tr.seats, new Date(), null));
      if (n === tr.maxPassengers) return null;
      return { set: { maxPassengers: n, status: S.statusAfter(tr.status, tr.seats, n) } };
    }).catch(() => {});
  }
  return adminVehicleConfig(driver);
}

async function adminRoutes() {
  const cfg = await getConfig();
  const routes = await IntercityRoute.find().sort({ createdAt: -1 }).lean();
  const cities = await City.find({ _id: { $in: routes.flatMap((r) => [r.fromCityId, r.toCityId]) } }).select('name isActive').lean();
  const cMap = new Map(cities.map((c) => [String(c._id), c]));
  return routes.map((r) => ({
    id: idStr(r._id),
    from: { id: idStr(r.fromCityId), name: (cMap.get(String(r.fromCityId)) || {}).name || '' },
    to: { id: idStr(r.toCityId), name: (cMap.get(String(r.toCityId)) || {}).name || '' },
    bothWays: r.bothWays,
    isActive: r.isActive,
    minSeatPriceMinor: r.minSeatPriceMinor,
    maxSeatPriceMinor: r.maxSeatPriceMinor,
    effectiveLimits: priceLimits(cfg, r),
    durationMin: r.durationMin,
    note: r.note || '',
  }));
}

function routeInput(body, partial) {
  const out = {};
  const num = (k) => {
    if (body[k] === undefined) return;
    if (body[k] === null || body[k] === '') { out[k] = null; return; }
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < 0) throw new AppError('VALIDATION_ERROR', `${k}: müsbət tam ədəd`, 400);
    out[k] = n;
  };
  if (!partial || body.fromCityId !== undefined) out.fromCityId = oid(body.fromCityId);
  if (!partial || body.toCityId !== undefined) out.toCityId = oid(body.toCityId);
  if ((!partial && (!out.fromCityId || !out.toCityId)) || (partial && ('fromCityId' in out && !out.fromCityId)) || (partial && ('toCityId' in out && !out.toCityId))) {
    throw new AppError('VALIDATION_ERROR', 'Şəhərləri seçin', 400);
  }
  if (body.bothWays !== undefined) out.bothWays = !!body.bothWays;
  if (body.isActive !== undefined) out.isActive = !!body.isActive;
  num('minSeatPriceMinor');
  num('maxSeatPriceMinor');
  num('durationMin');
  if (body.note !== undefined) out.note = String(body.note || '').slice(0, 200);
  return out;
}

async function adminCreateRoute(body) {
  const data = routeInput(body || {}, false);
  if (String(data.fromCityId) === String(data.toCityId)) throw new AppError('SAME_CITY', 'Şəhərlər eyni ola bilməz', 400);
  const n = await City.countDocuments({ _id: { $in: [data.fromCityId, data.toCityId] } });
  if (n !== 2) throw new AppError('CITY_NOT_FOUND', 'Şəhər tapılmadı', 400);
  if (data.minSeatPriceMinor != null && data.maxSeatPriceMinor != null && data.minSeatPriceMinor > data.maxSeatPriceMinor) {
    throw new AppError('VALIDATION_ERROR', 'Minimum qiymət maksimumdan böyük ola bilməz', 400);
  }
  const r = await IntercityRoute.create(data);
  return r.toObject();
}

async function adminUpdateRoute(id, body) {
  const rid = oid(id);
  const cur = rid ? await IntercityRoute.findById(rid).lean() : null;
  if (!cur) throw new AppError('ROUTE_NOT_FOUND', 'İstiqamət tapılmadı', 404);
  const data = routeInput(body || {}, true);
  const merged = { ...cur, ...data };
  if (String(merged.fromCityId) === String(merged.toCityId)) throw new AppError('SAME_CITY', 'Şəhərlər eyni ola bilməz', 400);
  if (merged.minSeatPriceMinor != null && merged.maxSeatPriceMinor != null && merged.minSeatPriceMinor > merged.maxSeatPriceMinor) {
    throw new AppError('VALIDATION_ERROR', 'Minimum qiymət maksimumdan böyük ola bilməz', 400);
  }
  await IntercityRoute.updateOne({ _id: rid }, { $set: data });
  return { old: cur, route: await IntercityRoute.findById(rid).lean() };
}

async function adminDeleteRoute(id) {
  const rid = oid(id);
  const cur = rid ? await IntercityRoute.findById(rid).lean() : null;
  if (!cur) throw new AppError('ROUTE_NOT_FOUND', 'İstiqamət tapılmadı', 404);
  await IntercityRoute.deleteOne({ _id: rid });
  return cur;
}

// ------------------------------------------------------------------ adi sifarişlərlə əlaqə

/**
 * Şəhərlərarası səfəri yaxınlaşan (və ya artıq yolda olan) sürücülər: onlara adi sifariş göndərilmir və qəbul etdirilmir.
 *  - STARTED səfər → bloklu
 *  - ACTIVE / FULLY_BOOKED səfər, yola düşməyə blockOrdersBeforeMinutes-dən az qalıb (gecikmiş, amma hələ
 *    bağlanmamış səfər də daxil) → bloklu
 * DRAFT (deaktiv) elan bloklamır. Xəta olsa sifariş axını pozulmasın deyə heç kim bloklanmır.
 * @returns {Promise<Set<string>>} bloklu sürücülərin id-ləri
 */
async function driversBlockedByIntercity(driverIds, now = new Date()) {
  const out = new Set();
  const ids = (driverIds || []).map((x) => oid(x)).filter(Boolean);
  if (!ids.length || !IntercityTrip || typeof IntercityTrip.find !== 'function') return out;
  try {
    const cfg = await getConfig();
    if (!cfg.blockOrdersBeforeMinutes) return out;
    const until = new Date(now.getTime() + cfg.blockOrdersBeforeMinutes * 60000);
    const since = new Date(now.getTime() - cfg.expireAfterHours * 3600000);
    const list = await IntercityTrip.find({
      driverId: { $in: ids },
      $or: [
        { status: 'STARTED' },
        { status: { $in: ['ACTIVE', 'FULLY_BOOKED'] }, departAt: { $lte: until, $gte: since } },
      ],
    }).select('driverId').lean();
    (list || []).forEach((t) => out.add(String(t.driverId)));
  } catch (e) {
    console.error('[intercity] blok yoxlaması', e && e.message);
  }
  return out;
}

async function isDriverBlockedByIntercity(driverId, now = new Date()) {
  return (await driversBlockedByIntercity([driverId], now)).has(String(driverId));
}

function isNightTime(localTime, cfg) {
  const h = Number(String(localTime || '').slice(0, 2));
  if (!Number.isInteger(h)) return false;
  const { nightStartHour: a, nightEndHour: b } = cfg;
  return a === b ? false : a < b ? h >= a && h < b : h >= a || h < b;
}

/**
 * Sürücü tətbiqi üçün: adi sifarişlər hazırda bloklanıbmı, hansı səfərə görə; gecə yola düşmədirsə istirahət xəbərdarlığı.
 * { blocked, reason: 'SOON'|'ON_TRIP'|null, trip, night, minutesLeft, blockMinutes, message, restMessage }
 */
async function driverIntercityStatus(driver, now = new Date()) {
  const cfg = await getConfig();
  const next = await IntercityTrip.findOne({
    driverId: driver._id,
    $or: [
      { status: 'STARTED' },
      { status: { $in: ['ACTIVE', 'FULLY_BOOKED'] }, departAt: { $gte: new Date(now.getTime() - cfg.expireAfterHours * 3600000) } },
    ],
  }).sort({ departAt: 1 }).lean();
  if (!next) return { blocked: false, reason: null, trip: null, night: false, minutesLeft: null, blockMinutes: cfg.blockOrdersBeforeMinutes };
  const minutesLeft = Math.round((new Date(next.departAt).getTime() - now.getTime()) / 60000);
  const onTrip = next.status === 'STARTED';
  const blocked = cfg.blockOrdersBeforeMinutes > 0 && (onTrip || minutesLeft <= cfg.blockOrdersBeforeMinutes);
  const night = isNightTime(next.localTime, cfg);
  return {
    blocked,
    reason: blocked ? (onTrip ? 'ON_TRIP' : 'SOON') : null,
    trip: { id: idStr(next._id), from: next.fromName, to: next.toName, date: next.localDate, time: next.localTime, departAt: next.departAt, status: next.status },
    night,
    minutesLeft,
    blockMinutes: cfg.blockOrdersBeforeMinutes,
    message: !blocked ? null : onTrip
      ? 'Şəhərlərarası səfərdəsiniz — adi sifarişlər göndərilmir.'
      : `Şəhərlərarası səfərinizə ${Math.max(0, minutesLeft)} dəqiqə qalıb — yeni sifarişlər göndərilmir.`,
    restMessage: night && blocked && !onTrip ? 'Sizin və müştərilərin təhlükəsizliyi bizim üçün önəmlidir, istirahət edin.' : null,
  };
}

// ------------------------------------------------------------------ planlaşdırıcı (yalnız lider instansiya)

const TICK_MS = 60 * 1000;
const HOLD_GRACE_MS = 60 * 1000;
let timer = null;
let running = false;

async function sweep(now = new Date()) {
  const cfg = await getConfig();
  // 1) Vaxtı bitmiş seçimlər (yerlər artıq boş sayılır, sifariş qeydi bağlanır)
  await IntercityBooking.updateMany(
    { status: 'PENDING', holdUntil: { $lt: new Date(now.getTime() - HOLD_GRACE_MS) } },
    { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: 'SYSTEM', cancelReason: 'Seçim vaxtı bitdi', holdUntil: null } }
  );
  // Yaranıb, amma heç vaxt yer tutmamış (holdUntil = null) köhnə qeydlər
  await IntercityBooking.updateMany(
    { status: 'PENDING', holdUntil: null, createdAt: { $lt: new Date(now.getTime() - 10 * 60 * 1000) } },
    { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: 'SYSTEM', cancelReason: 'Seçim tamamlanmadı' } }
  );

  // 2) Başlanmamış elanlar: yola düşmədən expireAfterHours sonra EXPIRED
  const stale = await IntercityTrip.find({
    status: { $in: OPEN_TRIP },
    departAt: { $lt: new Date(now.getTime() - cfg.expireAfterHours * 3600000) },
  }).limit(200).lean();
  for (const t of stale) {
    try {
      const { trip } = await setTripStatus(t, 'EXPIRED', 'SYSTEM', { from: OPEN_TRIP });
      const affected = await IntercityBooking.find({ tripId: t._id, status: { $in: LIVE_BOOKING } }).lean();
      await IntercityBooking.updateMany(
        { tripId: t._id, status: { $in: LIVE_BOOKING } },
        { $set: { status: 'CANCELLED', cancelledAt: now, cancelledBy: 'SYSTEM', cancelReason: 'Səfər baş tutmadı' } }
      );
      await Promise.all(affected.map((b) => notifyCustomer({ ...b, status: 'CANCELLED' }, trip, b.status === 'CONFIRMED' ? 'tripExpired' : null)));
      notifyDriver(trip, 'Elanın vaxtı bitdi', `${routeText(trip)} · ${whenText(trip)} səfəri başladılmadığı üçün bağlandı`, 'trip_expired');
      notifyAdmins(trip);
    } catch (e) {
      if (!(e instanceof AppError)) console.error('[intercity] expire', String(t._id), e && e.message);
    }
  }

  // 3) Unudulmuş (başlanmış, bitirilməmiş) səfərlər avtomatik başa çatır
  const forgotten = await IntercityTrip.find({
    status: 'STARTED',
    startedAt: { $lt: new Date(now.getTime() - cfg.autoCompleteHours * 3600000) },
  }).limit(200).lean();
  for (const t of forgotten) {
    try {
      await completeTripCore(t, 'SYSTEM');
    } catch (e) {
      if (!(e instanceof AppError)) console.error('[intercity] auto-complete', String(t._id), e && e.message);
    }
  }
}

function startScheduler(intervalMs = TICK_MS, { isLeader = () => true } = {}) {
  if (timer) return;
  const tick = async () => {
    if (running || !isLeader()) return;
    running = true;
    try {
      await sweep(new Date());
    } catch (e) {
      console.error('[intercity] planlaşdırıcı xətası', e && e.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  tick();
}

function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  DEFAULTS,
  getConfig,
  updateConfig,
  localToUtc,
  utcToLocal,
  casTrip,
  // apps
  listCitiesForApps,
  // driver
  driverConfig,
  createTrip,
  driverTrips,
  driverTripDetail,
  updateTrip,
  activateTrip,
  deactivateTrip,
  cancelTripByDriver,
  assertNoStartedTrip,
  cancelOpenTripsOfDriver,
  assertNoStartedBooking,
  releaseCustomerBookings,
  startTrip,
  completeTrip,
  // customer
  searchTrips,
  customerTripDetail,
  holdSeats,
  releaseHold,
  confirmBooking,
  customerBookings,
  customerBookingDetail,
  cancelBookingByCustomer,
  // admin
  adminTrips,
  adminTripDetail,
  adminSetTripMaxPassengers,
  adminCancelTrip,
  adminBookings,
  adminStats,
  adminVehicleConfig,
  adminSetVehicleConfig,
  adminRoutes,
  adminCreateRoute,
  adminUpdateRoute,
  adminDeleteRoute,
  // adi sifarişlərlə əlaqə
  driversBlockedByIntercity,
  isDriverBlockedByIntercity,
  driverIntercityStatus,
  isNightTime,
  // scheduler
  sweep,
  startScheduler,
  stopScheduler,
};
