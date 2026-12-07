const S = require('../src/services/intercity/seats');
const L = require('../src/services/intercity/layouts');

const NOW = new Date('2026-12-10T08:00:00Z');
const later = (min) => new Date(NOW.getTime() + min * 60000);
const trip = (over = {}) => ({
  maxPassengers: 3,
  status: 'ACTIVE',
  seats: L.passengerSeatCodes(L.LAYOUTS.SEDAN_5).map((code) => ({ code, state: 'FREE' })),
  ...over,
});

describe('oturacaq sxemləri', () => {
  test('sedan: sürücü xaric 4 sərnişin yeri, qanuni tutum yer sayı ilə məhdudlaşır', () => {
    expect(L.passengerSeatCodes(L.LAYOUTS.SEDAN_5)).toEqual(['FR', 'RL', 'RM', 'RR']);
    expect(L.legalCapacity(L.LAYOUTS.SEDAN_5, { seats: 4 })).toBe(4);
    expect(L.legalCapacity(L.LAYOUTS.SEDAN_5, { seats: 3 })).toBe(3);
    expect(L.legalCapacity(L.LAYOUTS.MINIVAN_7, { seats: 6 })).toBe(6);
  });
  test('sxem yer sayına görə seçilir, admin seçimi üstündür', () => {
    expect(L.layoutForVehicle({ seats: 4 }).id).toBe('SEDAN_5');
    expect(L.layoutForVehicle({ seats: 7 }).id).toBe('MINIVAN_8');
    expect(L.layoutForVehicle({ seats: 4, intercity: { layout: 'MINIVAN_7' } }).id).toBe('MINIVAN_7');
  });
});

describe('müvəqqəti seçim (hold)', () => {
  test('boş yerlər seçilir, vaxt qoyulur', () => {
    const r = S.planHold(trip(), ['RL', 'RR'], 'b1', NOW, 300000);
    expect(r.seats.filter((s) => s.state === 'HELD').map((s) => s.code)).toEqual(['RL', 'RR']);
    expect(r.holdUntil.getTime()).toBe(NOW.getTime() + 300000);
  });
  test('sürücü oturacağı seçilə bilməz', () => {
    expect(() => S.planHold(trip(), ['D'], 'b1', NOW, 1000)).toThrow(expect.objectContaining({ code: 'SEAT_NOT_AVAILABLE' }));
  });
  test('tutulmuş yer seçilə bilməz və heç biri tutulmur (atomik)', () => {
    const t = trip({ seats: trip().seats.map((s) => (s.code === 'RM' ? { ...s, state: 'BOOKED', bookingId: 'x', gender: 'F' } : s)) });
    try {
      S.planHold(t, ['RL', 'RM'], 'b1', NOW, 1000);
      throw new Error('keçməməli idi');
    } catch (e) {
      expect(e.code).toBe('SEAT_TAKEN');
      expect(e.details.seats).toEqual(['RM']);
    }
  });
  test('başqasının aktiv seçimi tutulmuş sayılır, vaxtı keçmiş seçim boşdur', () => {
    const active = trip({ seats: trip().seats.map((s) => (s.code === 'FR' ? { ...s, state: 'HELD', bookingId: 'x', holdUntil: later(2) } : s)) });
    expect(() => S.planHold(active, ['FR'], 'b1', NOW, 1000)).toThrow(expect.objectContaining({ code: 'SEAT_TAKEN' }));
    const expired = trip({ seats: trip().seats.map((s) => (s.code === 'FR' ? { ...s, state: 'HELD', bookingId: 'x', holdUntil: later(-1) } : s)) });
    expect(S.planHold(expired, ['FR'], 'b1', NOW, 1000).seats.find((s) => s.code === 'FR').bookingId).toBe('b1');
  });
  test('yeni seçim əvvəlkini əvəz edir (köhnə yerlər boşalır)', () => {
    const first = S.planHold(trip(), ['RL', 'RM'], 'b1', NOW, 1000);
    const second = S.planHold({ ...trip(), seats: first.seats }, ['FR'], 'b1', NOW, 1000);
    expect(second.seats.filter((s) => s.state === 'HELD').map((s) => s.code)).toEqual(['FR']);
  });
  test('admin limiti: sedan 4 yerlidir, amma limit 3 → 4-cü yer verilmir', () => {
    const t = trip({ seats: trip().seats.map((s) => (['FR', 'RL'].includes(s.code) ? { ...s, state: 'BOOKED', bookingId: 'x', gender: 'M' } : s)) });
    expect(S.planHold(t, ['RM'], 'b1', NOW, 1000).seats.find((s) => s.code === 'RM').state).toBe('HELD');
    expect(() => S.planHold(t, ['RM', 'RR'], 'b1', NOW, 1000)).toThrow(expect.objectContaining({ code: 'TRIP_FULL' }));
    expect(() => S.planHold(trip(), ['FR', 'RL', 'RM', 'RR'], 'b1', NOW, 1000)).toThrow(expect.objectContaining({ code: 'SEAT_LIMIT' }));
  });
});

describe('təsdiq', () => {
  const held = () => ({ ...trip(), seats: S.planHold(trip(), ['RL', 'RM', 'RR'], 'b1', NOW, 300000).seats });
  test('hər yer öz sərnişininin cinsi ilə BOOKED olur', () => {
    const r = S.planConfirm(held(), 'b1', [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'M' }, { seat: 'RR', gender: 'M' }], NOW);
    expect(r.seats.filter((s) => s.state === 'BOOKED').map((s) => `${s.code}:${s.gender}`)).toEqual(['RL:F', 'RM:M', 'RR:M']);
    expect(S.genderSummary(r.seats)).toEqual({ female: 1, male: 2, total: 3, empty: false });
    expect(S.statusAfter('ACTIVE', r.seats, 3)).toBe('FULLY_BOOKED');
  });
  test('cins məcburidir, sərnişin sayı yer sayına bərabər olmalıdır', () => {
    expect(() => S.planConfirm(held(), 'b1', [{ seat: 'RL', gender: 'F' }], NOW)).toThrow(expect.objectContaining({ code: 'PASSENGERS_MISMATCH' }));
    expect(() => S.planConfirm(held(), 'b1', [{ seat: 'RL', gender: 'X' }, { seat: 'RM', gender: 'M' }, { seat: 'RR', gender: 'M' }], NOW))
      .toThrow(expect.objectContaining({ code: 'GENDER_REQUIRED' }));
    expect(() => S.planConfirm(held(), 'b1', [{ seat: 'RL', gender: 'F' }, { seat: 'RL', gender: 'M' }, { seat: 'RR', gender: 'M' }], NOW))
      .toThrow(expect.objectContaining({ code: 'PASSENGERS_MISMATCH' }));
  });
  test('seçimin vaxtı keçibsə təsdiq olmur', () => {
    expect(() => S.planConfirm(held(), 'b1', [], later(10))).toThrow(expect.objectContaining({ code: 'HOLD_EXPIRED' }));
  });
  test('ləğv: yerlər boşalır, elan yenidən ACTIVE', () => {
    const booked = S.planConfirm(held(), 'b1', [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'M' }, { seat: 'RR', gender: 'M' }], NOW).seats;
    const r = S.planRelease({ seats: booked }, 'b1', NOW);
    expect(r.released).toBe(3);
    expect(S.bookedCountOf(r.seats)).toBe(0);
    expect(S.statusAfter('FULLY_BOOKED', r.seats, 3)).toBe('ACTIVE');
  });
});

describe('cins filtri və ictimai görünüş', () => {
  const s = (f, m) => ({ female: f, male: m, total: f + m, empty: f + m === 0 });
  test('qadın filtri: yalnız qadınlar və ya boş; kişi filtri əksinə; fərqi yoxdur — hamısı', () => {
    expect(S.matchesGender(s(2, 0), 'female')).toBe(true);
    expect(S.matchesGender(s(1, 1), 'female')).toBe(false);
    expect(S.matchesGender(s(0, 0), 'female')).toBe(true);
    expect(S.matchesGender(s(0, 2), 'male')).toBe(true);
    expect(S.matchesGender(s(1, 0), 'male')).toBe(false);
    expect(S.matchesGender(s(1, 1), 'any')).toBe(true);
  });
  test('başqa sərnişinin adı/id-si görünmür, yalnız rəng; öz yeri "mine"', () => {
    const t = trip({ seats: [
      { code: 'FR', state: 'BOOKED', bookingId: 'x', gender: 'F' },
      { code: 'RL', state: 'BOOKED', bookingId: 'me', gender: 'M' },
      { code: 'RM', state: 'HELD', bookingId: 'y', holdUntil: later(3) },
      { code: 'RR', state: 'FREE' },
    ] });
    expect(S.publicSeats(t, NOW, ['me'])).toEqual({ D: 'driver', FR: 'female', RL: 'mine', RM: 'held', RR: 'free' });
    expect(S.freeSeatsCount(t, NOW)).toBe(0); // limit 3: 2 təsdiqli + 1 aktiv seçim
  });
});
