/**
 * Şəhərlərarası səfər: oturacaq məntiqi (təmiz funksiyalar — baza yoxdur, test olunur).
 *
 * Oturacaqlar səfər sənədinin içində saxlanılır (IntercityTrip.seats). Bütün dəyişikliklər səfər sənədinə
 * version şərti ilə (compare-and-set) yazılır: iki müştəri eyni anda eyni oturacağı tuta bilməz, bir neçə
 * oturacaq isə ya hamısı birlikdə, ya heç biri tutulur (bir sənəd = atomik yazı).
 *
 * Oturacağın vəziyyəti (state):
 *   FREE   — boş
 *   HELD   — müvəqqəti seçilib (bookingId, holdUntil); vaxtı keçəndə avtomatik FREE sayılır
 *   BOOKED — təsdiqlənib (bookingId, gender: 'F' | 'M')
 */
const { AppError } = require('../../utils/errors');
const { DRIVER_SEAT } = require('./layouts');

const FREE = 'FREE';
const HELD = 'HELD';
const BOOKED = 'BOOKED';
const GENDERS = ['F', 'M'];

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/** Vaxtı keçmiş müvəqqəti seçim boş sayılır. */
function effectiveState(seat, now) {
  if (seat.state === HELD && !(seat.holdUntil && new Date(seat.holdUntil) > now)) return FREE;
  return seat.state || FREE;
}

/** Vaxtı keçmiş seçimləri FREE edir (yazıdan əvvəl sənədi təmizləmək üçün). */
function normalize(seats, now) {
  return seats.map((s) => (effectiveState(s, now) === FREE
    ? { code: s.code, state: FREE, bookingId: null, gender: null, holdUntil: null }
    : { code: s.code, state: s.state, bookingId: s.bookingId || null, gender: s.gender || null, holdUntil: s.holdUntil || null }));
}

/** Tutulmuş yer sayı (təsdiqlənmiş + aktiv seçimlər). exceptBookingId-nin yerləri sayılmır. */
function occupiedCount(seats, now, exceptBookingId) {
  return seats.filter((s) => {
    const st = effectiveState(s, now);
    return st !== FREE && !sameId(s.bookingId, exceptBookingId);
  }).length;
}

const bookedCountOf = (seats) => seats.filter((s) => s.state === BOOKED).length;

function checkCodes(trip, codes) {
  if (!Array.isArray(codes) || !codes.length) throw new AppError('SEATS_REQUIRED', 'Ən azı bir oturacaq seçin', 400);
  const uniq = [...new Set(codes.map(String))];
  if (uniq.length !== codes.length) throw new AppError('SEATS_DUPLICATE', 'Eyni oturacaq iki dəfə seçilib', 400);
  const known = new Set(trip.seats.map((s) => s.code));
  for (const c of uniq) {
    if (c === DRIVER_SEAT) throw new AppError('SEAT_NOT_AVAILABLE', 'Sürücü oturacağı seçilə bilməz', 400);
    if (!known.has(c)) throw new AppError('SEAT_NOT_FOUND', `Oturacaq tapılmadı: ${c}`, 400);
  }
  return uniq;
}

/**
 * Müvəqqəti seçim. Müştərinin həmin səfərdəki əvvəlki seçimi (eyni bookingId) bununla ƏVƏZ olunur.
 * Seçilən oturacaqlardan biri tutulubsa heç biri seçilmir (SEAT_TAKEN, details.seats).
 * @returns {{seats, holdUntil}}
 */
function planHold(trip, codes, bookingId, now, holdMs) {
  const list = checkCodes(trip, codes);
  if (list.length > trip.maxPassengers) {
    throw new AppError('SEAT_LIMIT', `Bu səfərdə ən çox ${trip.maxPassengers} yer seçmək olar`, 400, { maxPassengers: trip.maxPassengers });
  }
  const seats = normalize(trip.seats, now);
  const taken = list.filter((c) => {
    const s = seats.find((x) => x.code === c);
    return s.state !== FREE && !(s.state === HELD && sameId(s.bookingId, bookingId));
  });
  if (taken.length) throw new AppError('SEAT_TAKEN', 'Seçdiyiniz oturacaq artıq tutulub', 409, { seats: taken });
  const others = occupiedCount(seats, now, bookingId);
  if (others + list.length > trip.maxPassengers) {
    const left = Math.max(0, trip.maxPassengers - others);
    throw new AppError('TRIP_FULL', left ? `Bu səfərdə yalnız ${left} boş yer qalıb` : 'Bu səfərdə boş yer qalmayıb', 409, { freeSeats: left });
  }
  const holdUntil = new Date(now.getTime() + holdMs);
  const next = seats.map((s) => {
    if (list.includes(s.code)) return { ...s, state: HELD, bookingId, gender: null, holdUntil };
    // bu müştərinin əvvəlki (artıq seçilməyən) yerləri boşalır
    if (s.state === HELD && sameId(s.bookingId, bookingId)) return { code: s.code, state: FREE, bookingId: null, gender: null, holdUntil: null };
    return s;
  });
  return { seats: next, holdUntil };
}

/**
 * Təsdiq: müştərinin seçdiyi BÜTÜN yerlər hələ onundursa, hər biri sərnişinin cinsi ilə BOOKED olur.
 * passengers: [{seat, gender: 'F'|'M', name?}] — seçilmiş yerlərin hər biri üçün düz bir dəfə.
 */
function planConfirm(trip, bookingId, passengers, now) {
  const seats = normalize(trip.seats, now);
  const mine = seats.filter((s) => s.state === HELD && sameId(s.bookingId, bookingId)).map((s) => s.code);
  if (!mine.length) throw new AppError('HOLD_EXPIRED', 'Oturacaq seçiminin vaxtı bitdi. Yenidən seçin', 409);
  if (!Array.isArray(passengers) || passengers.length !== mine.length) {
    throw new AppError('PASSENGERS_MISMATCH', 'Hər seçilmiş oturacaq üçün sərnişin məlumatı lazımdır', 400, { seats: mine });
  }
  const byCode = new Map();
  for (const p of passengers) {
    const code = p && String(p.seat);
    if (!mine.includes(code) || byCode.has(code)) {
      throw new AppError('PASSENGERS_MISMATCH', 'Sərnişin məlumatı seçilmiş oturacaqlara uyğun deyil', 400, { seats: mine });
    }
    if (!GENDERS.includes(p.gender)) throw new AppError('GENDER_REQUIRED', 'Hər sərnişinin cinsini seçin', 400, { seat: code });
    byCode.set(code, p);
  }
  const next = seats.map((s) => (byCode.has(s.code)
    ? { code: s.code, state: BOOKED, bookingId, gender: byCode.get(s.code).gender, holdUntil: null }
    : s));
  return { seats: next, codes: mine };
}

/** Sifarişin bütün yerlərini (seçilmiş və ya təsdiqlənmiş) boşaldır. */
function planRelease(trip, bookingId, now) {
  const seats = normalize(trip.seats, now);
  let released = 0;
  const next = seats.map((s) => {
    if (sameId(s.bookingId, bookingId)) {
      released += 1;
      return { code: s.code, state: FREE, bookingId: null, gender: null, holdUntil: null };
    }
    return s;
  });
  return { seats: next, released };
}

/** Elanın statusu oturacaqlara görə: dolu → FULLY_BOOKED, yer açıldı → ACTIVE. Digər statuslara toxunulmur. */
function statusAfter(status, seats, maxPassengers) {
  if (status !== 'ACTIVE' && status !== 'FULLY_BOOKED') return status;
  return bookedCountOf(seats) >= maxPassengers ? 'FULLY_BOOKED' : 'ACTIVE';
}

/** Avtomobildəki təsdiqlənmiş sərnişinlərin cins üzrə sayı (adlar YOX). */
function genderSummary(seats) {
  let female = 0;
  let male = 0;
  seats.forEach((s) => {
    if (s.state === BOOKED) {
      if (s.gender === 'F') female += 1;
      else if (s.gender === 'M') male += 1;
    }
  });
  return { female, male, total: female + male, empty: female + male === 0 };
}

/**
 * Müştərinin cins filtri (məcburi deyil, yalnız seçim):
 *   any    — bütün uyğun avtomobillər
 *   female — avtomobildəki BÜTÜN sərnişinlər qadındır və ya hələ heç kim yoxdur
 *   male   — avtomobildəki BÜTÜN sərnişinlər kişidir və ya hələ heç kim yoxdur
 * Boş avtomobillər hər filtrdə görünür, amma ayrıca "Hələ sərnişin yoxdur" kimi işarələnir (summary.empty).
 */
function matchesGender(summary, filter) {
  if (filter === 'female') return summary.male === 0;
  if (filter === 'male') return summary.female === 0;
  return true;
}

/**
 * Oturacaqların ictimai görünüşü — başqa sərnişinlərin adı / id-si VERİLMİR:
 *   free | female | male | held (başqası seçib) | mine (bu müştərinin seçimi/rezervi) | driver
 */
function publicSeats(trip, now, viewerBookingIds = []) {
  const mineIds = viewerBookingIds.map(String);
  const out = { [DRIVER_SEAT]: 'driver' };
  normalize(trip.seats, now).forEach((s) => {
    if (s.bookingId && mineIds.includes(String(s.bookingId))) out[s.code] = 'mine';
    else if (s.state === BOOKED) out[s.code] = s.gender === 'F' ? 'female' : 'male';
    else if (s.state === HELD) out[s.code] = 'held';
    else out[s.code] = 'free';
  });
  return out;
}

function freeSeatsCount(trip, now) {
  return Math.max(0, trip.maxPassengers - occupiedCount(trip.seats, now, null));
}

module.exports = {
  FREE,
  HELD,
  BOOKED,
  GENDERS,
  effectiveState,
  normalize,
  occupiedCount,
  bookedCountOf,
  planHold,
  planConfirm,
  planRelease,
  statusAfter,
  genderSummary,
  matchesGender,
  publicSeats,
  freeSeatsCount,
};
