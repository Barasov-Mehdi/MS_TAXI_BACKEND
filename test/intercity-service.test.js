/**
 * Şəhərlərarası modul: tam ssenarilər (yaddaşdaxili baza ilə — paralel sorğular real kimi qarışır).
 */
jest.mock('../src/models', () => {
  const { makeModel } = require('./helpers/memoryModel');
  return {
    IntercityTrip: makeModel('IntercityTrip', {
      defaults: { version: 0, bookedCount: 0, statusHistory: [], note: '', commissionMinor: 0 },
      statics: { STATUSES: ['DRAFT', 'ACTIVE', 'FULLY_BOOKED', 'STARTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] },
    }),
    IntercityBooking: makeModel('IntercityBooking', {
      defaults: { status: 'PENDING', seatCodes: [], passengers: [], seatCount: 0, seatPriceMinor: 0, totalMinor: 0, paymentMethod: 'CASH', holdUntil: null },
      unique: [{ fields: ['tripId', 'customerId'], partial: { status: 'PENDING' } }],
      statics: { STATUSES: ['PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED'] },
    }),
    IntercityRoute: makeModel('IntercityRoute', { defaults: { bothWays: true, isActive: true, minSeatPriceMinor: null, maxSeatPriceMinor: null } }),
    City: makeModel('City'),
    Vehicle: makeModel('Vehicle'),
    Driver: makeModel('Driver'),
    User: makeModel('User'),
    Customer: makeModel('Customer'),
    Order: makeModel('Order'),
  };
});
let mockCfg = {};
jest.mock('../src/services/settings.service', () => ({
  getSettings: jest.fn(async () => ({ intercity: mockCfg })),
  setSetting: jest.fn(async (k, v) => { mockCfg = v; return { intercity: v }; }),
}));
jest.mock('../src/websocket/emitter', () => ({ toCustomer: jest.fn(), toDriver: jest.fn(), toAdminsFor: jest.fn() }));
jest.mock('../src/services/push.service', () => ({ sendToCustomer: jest.fn(async () => true), sendNotification: jest.fn(async () => true) }));
jest.mock('../src/services/customerNotify', () => ({ languageOf: jest.fn(async () => 'az') }));
jest.mock('../src/services/wallet.service', () => ({ applyTransaction: jest.fn(async () => ({})) }));

const M = require('../src/models');
const push = require('../src/services/push.service');
const wallet = require('../src/services/wallet.service');
const svc = require('../src/services/intercity/intercity.service');

const DAY = 24 * 3600 * 1000;
const tomorrow = svc.utcToLocal(new Date(Date.now() + DAY)).date;

let zaq; let gan; let bak;
let driver; let driver2;
const customers = [];
const custUsers = [];

async function makeDriver(name, seats = 4) {
  const u = M.User._insert({ role: 'DRIVER', firstName: name, lastName: 'Məmmədov', phone: `+99450${Math.floor(Math.random() * 1e7)}` });
  const v = M.Vehicle._insert({ make: 'Toyota', model: 'Prius', color: 'white', plateNumber: `10-AA-${Math.floor(Math.random() * 999)}`, seats, isActive: true });
  const d = M.Driver._insert({ userId: u._id, vehicleId: v._id, cityId: zaq._id, isVerified: true, isActive: true, ratingAvg: 4.9, ratingCount: 12 });
  return d;
}

beforeEach(async () => {
  Object.values(M).forEach((m) => m._reset && m._reset());
  mockCfg = {};
  jest.clearAllMocks();
  zaq = M.City._insert({ name: 'Zaqatala', isActive: true, sortOrder: 1 });
  gan = M.City._insert({ name: 'Gəncə', isActive: true, sortOrder: 2 });
  bak = M.City._insert({ name: 'Bakı', isActive: true, sortOrder: 3 });
  driver = await makeDriver('Elvin');
  driver2 = await makeDriver('Rəşad');
  customers.length = 0;
  custUsers.length = 0;
  for (let i = 0; i < 4; i += 1) {
    const u = M.User._insert({ role: 'CUSTOMER', firstName: `Müştəri${i}`, phone: `+99455000000${i}` });
    custUsers.push(u);
    customers.push(M.Customer._insert({ userId: u._id }));
  }
});

const newTrip = (d = driver, over = {}) => svc.createTrip(d, {
  fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow, time: '09:30', seatPriceMinor: 1000, note: 'Baqaj yeri var', ...over,
});
const hold = (i, tripId, seats) => svc.holdSeats(customers[i], custUsers[i], tripId, seats);
const confirm = (i, tripId, passengers, extra = {}) => svc.confirmBooking(customers[i], { tripId, passengers, ...extra });

describe('sürücü elanı', () => {
  test('elan yaradılır: standart limit 3, sxem sedan, qiymət serverdə', async () => {
    const t = await newTrip();
    expect(t.status).toBe('ACTIVE');
    expect(t.maxPassengers).toBe(3);
    expect(t.layout.id).toBe('SEDAN_5');
    expect(t.seats.map((s) => s.code)).toEqual(['FR', 'RL', 'RM', 'RR']);
    expect(t.vehicle.plateNumber).toMatch(/^10-AA-/);
    expect(t.from.name).toBe('Zaqatala');
  });
  test('yoxlamalar: eyni şəhər, keçmiş vaxt, qiymət həddi, təsdiqsiz sürücü', async () => {
    await expect(newTrip(driver, { toCityId: String(zaq._id) })).rejects.toMatchObject({ code: 'SAME_CITY' });
    await expect(newTrip(driver, { date: '2020-01-01' })).rejects.toMatchObject({ code: 'DEPART_TOO_SOON' });
    await expect(newTrip(driver, { seatPriceMinor: 50 })).rejects.toMatchObject({ code: 'PRICE_OUT_OF_RANGE' });
    await expect(newTrip(driver, { seatPriceMinor: 12.5 })).rejects.toMatchObject({ code: 'PRICE_INVALID' });
    await expect(newTrip({ ...driver, isVerified: false })).rejects.toMatchObject({ code: 'DRIVER_NOT_VERIFIED' });
  });
  test('istiqamət deaktivdirsə və ya qiyməti həddən kənardırsa elan verilmir', async () => {
    await svc.adminCreateRoute({ fromCityId: String(gan._id), toCityId: String(zaq._id), bothWays: true, minSeatPriceMinor: 800, maxSeatPriceMinor: 1500 });
    await expect(newTrip(driver, { seatPriceMinor: 2000 })).rejects.toMatchObject({ code: 'PRICE_OUT_OF_RANGE' });
    const routes = await svc.adminRoutes();
    await svc.adminUpdateRoute(routes[0].id, { isActive: false });
    await expect(newTrip()).rejects.toMatchObject({ code: 'ROUTE_NOT_ALLOWED' });
  });
  test('sürücü maxPassengers göndərsə də nəzərə alınmır (yalnız admin)', async () => {
    const t = await newTrip(driver, { maxPassengers: 6 });
    expect(t.maxPassengers).toBe(3);
    const u = await svc.updateTrip(driver, t.id, { note: 'yeni', maxPassengers: 4 });
    expect(u.maxPassengers).toBe(3);
    expect(u.note).toBe('yeni');
  });
  test('sürücü başqasının elanını görə / dəyişə bilməz', async () => {
    const t = await newTrip();
    await expect(svc.driverTripDetail(driver2, t.id)).rejects.toMatchObject({ code: 'TRIP_NOT_FOUND' });
    await expect(svc.cancelTripByDriver(driver2, t.id)).rejects.toMatchObject({ code: 'TRIP_NOT_FOUND' });
  });
  test('deaktiv elan axtarışda görünmür, yenidən aktivləşir', async () => {
    const t = await newTrip();
    await svc.deactivateTrip(driver, t.id);
    let r = await svc.searchTrips(customers[0], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow });
    expect(r.trips).toHaveLength(0);
    await svc.activateTrip(driver, t.id);
    r = await svc.searchTrips(customers[0], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow });
    expect(r.trips).toHaveLength(1);
  });
});

describe('müştəri: axtarış və rezervasiya', () => {
  test('müştəri elanı tapır: sürücü, avtomobil, nömrə, qiymət, boş yer', async () => {
    await newTrip();
    const r = await svc.searchTrips(customers[0], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow, seats: 1 });
    expect(r.trips).toHaveLength(1);
    const t = r.trips[0];
    expect(t.driver.name).toBe('Elvin Məmmədov');
    expect(t.driver.phone).toBeUndefined(); // telefon yalnız təsdiqdən sonra
    expect(t.vehicle).toMatchObject({ make: 'Toyota', model: 'Prius' });
    expect(t.seatPriceMinor).toBe(1000);
    expect(t.freeSeats).toBe(3);
    expect(t.passengers).toMatchObject({ total: 0, empty: true });
    expect(t.seats.D).toBe('driver');
  });

  test('bir oturacaq: seçim → təsdiq; qiymət serverdə hesablanır', async () => {
    const t = await newTrip();
    const h = await hold(0, t.id, ['FR']);
    expect(h.hold.totalMinor).toBe(1000);
    expect(h.trip.seats.FR).toBe('mine');
    const res = await confirm(0, t.id, [{ seat: 'FR', gender: 'M', name: 'Mən' }], { totalMinor: 1 });
    expect(res.booking.status).toBe('CONFIRMED');
    expect(res.booking.totalMinor).toBe(1000);
    expect(res.trip.driver.phone).toBeTruthy(); // təsdiqdən sonra sürücünün nömrəsi görünür
    expect(push.sendNotification).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: 'Yeni rezervasiya' }));
  });

  test('özü + 2 dostu: 3 yer, hər sərnişinin cinsi ayrıca; elan dolur', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['RL', 'RM', 'RR']);
    const res = await confirm(0, t.id, [
      { seat: 'RL', gender: 'F', name: 'Aynur' }, { seat: 'RM', gender: 'M', name: 'Kamran' }, { seat: 'RR', gender: 'M' },
    ], { expectedTotalMinor: 3000 });
    expect(res.booking.seatCount).toBe(3);
    expect(res.booking.totalMinor).toBe(3000);
    expect(res.trip.status).toBe('FULLY_BOOKED');
    // Başqa müştəri: adlar görünmür, yalnız rənglər
    const other = await svc.customerTripDetail(customers[0], t.id);
    expect(other.trip.seats).toMatchObject({ RL: 'mine', RM: 'mine', RR: 'mine' });
    const driverView = await svc.driverTripDetail(driver, t.id);
    expect(driverView.seats.filter((s) => s.state !== 'free').map((s) => `${s.code}:${s.state}`)).toEqual(['RL:female', 'RM:male', 'RR:male']);
    expect(driverView.bookings[0].passengers.map((p) => p.name)).toEqual(['Aynur', 'Kamran', '']);
    expect(driverView.expectedIncomeMinor).toBe(3000);
  });

  test('limit dolanda yeni sifariş qəbul edilmir; elan axtarışdan çıxır', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['RL', 'RM', 'RR']);
    await confirm(0, t.id, [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'M' }, { seat: 'RR', gender: 'M' }]);
    await expect(hold(1, t.id, ['FR'])).rejects.toMatchObject({ code: 'TRIP_FULL' });
    const r = await svc.searchTrips(customers[1], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow });
    expect(r.trips).toHaveLength(0);
  });

  test('tutulmuş oturacaq yenidən seçilə bilmir; başqasının ictimai görünüşü', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'F', name: 'Gizli Ad' }]);
    await expect(hold(1, t.id, ['FR'])).rejects.toMatchObject({ code: 'SEAT_TAKEN' });
    const view = await svc.customerTripDetail(customers[1], t.id);
    expect(view.trip.seats.FR).toBe('female');
    expect(JSON.stringify(view)).not.toContain('Gizli Ad');
    expect(view.bookings).toHaveLength(0);
  });

  test('PARALEL: iki müştəri eyni anda eyni yeri — yalnız biri alır', async () => {
    const t = await newTrip();
    const results = await Promise.allSettled([hold(0, t.id, ['RL']), hold(1, t.id, ['RL'])]);
    const okN = results.filter((r) => r.status === 'fulfilled').length;
    expect(okN).toBe(1);
    expect(results.find((r) => r.status === 'rejected').reason.code).toBe('SEAT_TAKEN');
    const doc = M.IntercityTrip._all()[0];
    expect(doc.seats.filter((s) => s.state === 'HELD')).toHaveLength(1);
  });

  test('PARALEL: üst-üstə düşən çoxlu seçim — qismən tutulma olmur', async () => {
    const t = await newTrip();
    const results = await Promise.allSettled([hold(0, t.id, ['RL', 'RM']), hold(1, t.id, ['RM', 'RR'])]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    const doc = M.IntercityTrip._all()[0];
    const held = doc.seats.filter((s) => s.state === 'HELD').map((s) => s.code).sort();
    expect(held).toEqual(winner === 0 ? ['RL', 'RM'] : ['RM', 'RR']);
    // uduzanın gözləyən qeydi qalmır
    expect(M.IntercityBooking._all().filter((b) => b.status === 'PENDING')).toHaveLength(1);
  });

  test('PARALEL: 4 müştəri 1-er yer (limit 3) — ən çox 3 nəfər', async () => {
    const t = await newTrip();
    const seats = ['FR', 'RL', 'RM', 'RR'];
    const r = await Promise.allSettled(seats.map((s, i) => hold(i, t.id, [s])));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
    expect(r.find((x) => x.status === 'rejected').reason.code).toBe('TRIP_FULL');
  });

  test('PARALEL: iki təsdiq eyni anda — hər ikisi öz yerini alır, sayğac düzgündür', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    await hold(1, t.id, ['RL', 'RM']);
    await Promise.all([
      confirm(0, t.id, [{ seat: 'FR', gender: 'M' }]),
      confirm(1, t.id, [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'F' }]),
    ]);
    const doc = M.IntercityTrip._all()[0];
    expect(doc.bookedCount).toBe(3);
    expect(doc.status).toBe('FULLY_BOOKED');
  });

  test('seçimin vaxtı bitəndə təsdiq olmur, yer başqasına açılır', async () => {
    mockCfg = { holdSeconds: 60 };
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    // vaxtı əl ilə keçmişə çəkirik
    const doc = M.IntercityTrip._docs.values().next().value;
    doc.seats.find((s) => s.code === 'FR').holdUntil = new Date(Date.now() - 1000);
    const b = [...M.IntercityBooking._docs.values()][0];
    b.holdUntil = new Date(Date.now() - 1000);
    await expect(confirm(0, t.id, [{ seat: 'FR', gender: 'M' }])).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
    await expect(hold(1, t.id, ['FR'])).resolves.toBeTruthy();
  });

  test('qiymət dəyişibsə (expectedTotalMinor fərqli) təsdiq olmur', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR', 'RL']);
    await expect(confirm(0, t.id, [{ seat: 'FR', gender: 'M' }, { seat: 'RL', gender: 'F' }], { expectedTotalMinor: 1000 }))
      .rejects.toMatchObject({ code: 'PRICE_CHANGED', details: { totalMinor: 2000 } });
  });

  test('sifariş ləğv olunanda yerlər boşalır, sürücüyə bildiriş gedir', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['RL', 'RM', 'RR']);
    const c = await confirm(0, t.id, [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'M' }, { seat: 'RR', gender: 'M' }]);
    const res = await svc.cancelBookingByCustomer(customers[0], c.booking.id, 'planım dəyişdi');
    expect(res.booking.status).toBe('CANCELLED');
    expect(res.trip.status).toBe('ACTIVE');
    expect(res.trip.freeSeats).toBe(3);
    expect(push.sendNotification).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ title: 'Rezervasiya ləğv edildi' }));
    await expect(hold(1, t.id, ['RL'])).resolves.toBeTruthy();
  });

  test('müştəri başqasının sifarişini görə / ləğv edə bilməz', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    const c = await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }]);
    await expect(svc.customerBookingDetail(customers[1], c.booking.id)).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND' });
    await expect(svc.cancelBookingByCustomer(customers[1], c.booking.id)).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND' });
  });

  test('başqa səfərdə yer seçmək əvvəlki gözləyən seçimi boşaldır', async () => {
    const a = await newTrip();
    const b = await newTrip(driver2);
    await hold(0, a.id, ['FR']);
    await hold(0, b.id, ['RL']);
    const docA = M.IntercityTrip._all().find((t) => String(t._id) === a.id);
    expect(docA.seats.find((s) => s.code === 'FR').state).toBe('FREE');
  });
});

describe('cins filtri', () => {
  test('qadın / kişi / fərqi yoxdur; boş avtomobil ayrıca işarələnir', async () => {
    const onlyWomen = await newTrip(driver, { time: '08:00' });
    const mixed = await newTrip(driver2, { time: '10:00' });
    const d3 = await makeDriver('Orxan');
    const empty = await newTrip(d3, { time: '12:00' });
    await hold(0, onlyWomen.id, ['RL']);
    await confirm(0, onlyWomen.id, [{ seat: 'RL', gender: 'F' }]);
    await hold(1, mixed.id, ['RL', 'RR']);
    await confirm(1, mixed.id, [{ seat: 'RL', gender: 'F' }, { seat: 'RR', gender: 'M' }]);
    const q = (gender) => svc.searchTrips(customers[2], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow, gender })
      .then((r) => r.trips.map((t) => t.id));
    expect(await q('female')).toEqual([onlyWomen.id, empty.id]);
    expect(await q('male')).toEqual([empty.id]);
    expect(await q('any')).toEqual([onlyWomen.id, mixed.id, empty.id]);
    const all = await svc.searchTrips(customers[2], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow });
    expect(all.trips.find((t) => t.id === empty.id).passengers.empty).toBe(true);
    expect(all.trips.find((t) => t.id === mixed.id).passengers).toMatchObject({ female: 1, male: 1, total: 2 });
  });
  test('yer sayı filtri: 2 nəfər axtaranda 1 boş yeri olan avtomobil görünmür', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR', 'RL']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }, { seat: 'RL', gender: 'M' }]);
    const r = await svc.searchTrips(customers[1], { fromCityId: String(zaq._id), toCityId: String(gan._id), date: tomorrow, seats: 2 });
    expect(r.trips).toHaveLength(0);
  });
});

describe('admin', () => {
  const superReq = { user: { adminCityId: null } };
  test('admin sərnişin limitini dəyişir (qanuni tutumdan çox olmaz)', async () => {
    const d = await M.Driver.findById(driver._id);
    let cfg = await svc.adminSetVehicleConfig(d, { maxPassengers: 4 });
    expect(cfg.maxPassengers).toBe(4);
    await expect(svc.adminSetVehicleConfig(d, { maxPassengers: 5 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    cfg = await svc.adminSetVehicleConfig(d, { layout: 'MINIVAN_7', seats: 6, maxPassengers: 6 });
    expect(cfg).toMatchObject({ layout: 'MINIVAN_7', maxPassengers: 6, legalCapacity: 6 });
    const t = await newTrip();
    expect(t.maxPassengers).toBe(6);
    expect(t.seats).toHaveLength(6);
  });
  test('avtomobilin yeni limiti açıq elanlara da tətbiq olunur (artım və azalma)', async () => {
    const t = await newTrip();
    const d = await M.Driver.findById(driver._id);
    await svc.adminSetVehicleConfig(d, { maxPassengers: 4 });
    expect((await svc.driverTripDetail(driver, t.id)).maxPassengers).toBe(4);
    await hold(0, t.id, ['FR', 'RL']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }, { seat: 'RL', gender: 'M' }]);
    await svc.adminSetVehicleConfig(d, { maxPassengers: 1 });
    expect((await svc.driverTripDetail(driver, t.id)).maxPassengers).toBe(2); // tutulmuş yerlərdən az olmur
    await svc.adminSetVehicleConfig(d, { maxPassengers: null });
    expect((await svc.driverTripDetail(driver, t.id)).maxPassengers).toBe(3); // standart
  });
  test('admin elan üzrə limiti dəyişir; tutulmuş yerlərdən az ola bilməz; dolanda FULLY_BOOKED', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR', 'RL']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }, { seat: 'RL', gender: 'M' }]);
    await expect(svc.adminSetTripMaxPassengers(superReq, t.id, 1)).rejects.toMatchObject({ code: 'BELOW_OCCUPIED' });
    await expect(svc.adminSetTripMaxPassengers(superReq, t.id, 9)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const r = await svc.adminSetTripMaxPassengers(superReq, t.id, 2);
    expect(r.trip.status).toBe('FULLY_BOOKED');
    const r2 = await svc.adminSetTripMaxPassengers(superReq, t.id, 4);
    expect(r2.trip.status).toBe('ACTIVE');
  });
  test('xidmət deaktiv: axtarış boş, yeni elan və rezervasiya bağlıdır', async () => {
    const t = await newTrip();
    await svc.updateConfig({ enabled: false });
    expect((await svc.searchTrips(customers[0], { fromCityId: String(zaq._id), toCityId: String(gan._id) })).enabled).toBe(false);
    await expect(newTrip(driver2)).rejects.toMatchObject({ code: 'INTERCITY_DISABLED' });
    await expect(hold(0, t.id, ['FR'])).rejects.toMatchObject({ code: 'INTERCITY_DISABLED' });
  });
  test('regional admin başqa şəhərin elanını görmür', async () => {
    const t = await newTrip();
    await expect(svc.adminTripDetail({ user: { adminCityId: String(bak._id) } }, t.id)).rejects.toMatchObject({ code: 'TRIP_NOT_FOUND' });
    await expect(svc.adminTripDetail({ user: { adminCityId: String(zaq._id) } }, t.id)).resolves.toBeTruthy();
  });
  test('ayar həddləri yoxlanılır', async () => {
    await expect(svc.updateConfig({ defaultMaxPassengers: 0 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(svc.updateConfig({ minSeatPriceMinor: 5000, maxSeatPriceMinor: 1000 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect((await svc.updateConfig({ defaultMaxPassengers: 4, unknown: 1 })).defaultMaxPassengers).toBe(4);
  });
});

describe('səfərin həyat dövrü', () => {
  test('sürücü ləğv edir → bütün sifarişlər ləğv, müştərilərə bildiriş', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }]);
    await hold(1, t.id, ['RL']);
    await confirm(1, t.id, [{ seat: 'RL', gender: 'F' }]);
    const r = await svc.cancelTripByDriver(driver, t.id, 'Maşın xarab oldu');
    expect(r.status).toBe('CANCELLED');
    expect(M.IntercityBooking._all().every((b) => b.status === 'CANCELLED' && b.cancelledBy === 'DRIVER')).toBe(true);
    expect(push.sendToCustomer).toHaveBeenCalledTimes(2);
    expect(push.sendToCustomer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: 'Səfər ləğv edildi', type: 'intercity' }));
  });
  test('başlat → bitir: sifarişlər COMPLETED, komissiya (ayarda varsa) tutulur', async () => {
    mockCfg = { commissionPercent: 10, startEarlyMinutes: 3 * 24 * 60 };
    const t = await newTrip();
    await hold(0, t.id, ['RL', 'RM']);
    await confirm(0, t.id, [{ seat: 'RL', gender: 'F' }, { seat: 'RM', gender: 'M' }]);
    await hold(1, t.id, ['FR']); // gözləyən seçim başlayanda silinir
    const s = await svc.startTrip(driver, t.id);
    expect(s.status).toBe('STARTED');
    expect(M.IntercityBooking._all().find((b) => String(b.customerId) === String(customers[1]._id)).status).toBe('CANCELLED');
    const c = await svc.completeTrip(driver, t.id);
    expect(c.status).toBe('COMPLETED');
    expect(wallet.applyTransaction).toHaveBeenCalledWith(expect.objectContaining({ amountMinor: -200, idempotencyKey: `intercity:${t.id}:commission` }));
    expect(M.IntercityBooking._all().filter((b) => b.status === 'COMPLETED')).toHaveLength(1);
  });
  test('çox tez başlatmaq olmaz; başlamış səfərdə müştəri ləğv edə bilməz', async () => {
    const t = await newTrip();
    await expect(svc.startTrip(driver, t.id)).rejects.toMatchObject({ code: 'TOO_EARLY_TO_START' });
    mockCfg = { startEarlyMinutes: 3 * 24 * 60 };
    await hold(0, t.id, ['FR']);
    const c = await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }]);
    await svc.startTrip(driver, t.id);
    await expect(svc.cancelBookingByCustomer(customers[0], c.booking.id)).rejects.toMatchObject({ code: 'BOOKING_NOT_CANCELLABLE' });
  });
  test('qiymət/vaxt yalnız heç kim yer tutmayanda dəyişir', async () => {
    const t = await newTrip();
    const u = await svc.updateTrip(driver, t.id, { seatPriceMinor: 1200, time: '11:00' });
    expect(u).toMatchObject({ seatPriceMinor: 1200, time: '11:00' });
    await hold(0, t.id, ['FR']);
    await expect(svc.updateTrip(driver, t.id, { seatPriceMinor: 1500 })).rejects.toMatchObject({ code: 'TRIP_HAS_BOOKINGS' });
  });
  test('süpürgə: vaxtı keçmiş başlanmamış elan EXPIRED, təsdiqli müştəriyə bildiriş', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    await confirm(0, t.id, [{ seat: 'FR', gender: 'M' }]);
    await svc.sweep(new Date(Date.now() + 3 * DAY));
    expect(M.IntercityTrip._all()[0].status).toBe('EXPIRED');
    expect(M.IntercityBooking._all()[0]).toMatchObject({ status: 'CANCELLED', cancelledBy: 'SYSTEM' });
    expect(push.sendToCustomer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: 'Səfər baş tutmadı' }));
  });
  test('süpürgə: vaxtı bitmiş gözləyən seçim bağlanır', async () => {
    const t = await newTrip();
    await hold(0, t.id, ['FR']);
    await svc.sweep(new Date(Date.now() + 10 * 60 * 1000));
    expect(M.IntercityBooking._all()[0]).toMatchObject({ status: 'CANCELLED', cancelledBy: 'SYSTEM' });
  });
});

describe('adi sifarişlərlə əlaqə (3 saat qalmış blok)', () => {
  const inMin = (m) => svc.utcToLocal(new Date(Date.now() + m * 60000));
  test('yola düşməyə 3 saatdan az qalıbsa sürücü bloklanır, çox qalıbsa yox', async () => {
    const soon = inMin(120);
    await newTrip(driver, { date: soon.date, time: soon.time });
    const later = inMin(6 * 60);
    await newTrip(driver2, { date: later.date, time: later.time });
    const blocked = await svc.driversBlockedByIntercity([driver._id, driver2._id]);
    expect(blocked.has(String(driver._id))).toBe(true);
    expect(blocked.has(String(driver2._id))).toBe(false);
    const st = await svc.driverIntercityStatus(driver);
    expect(st).toMatchObject({ blocked: true, reason: 'SOON' });
    expect(st.message).toMatch(/dəqiqə qalıb/);
    expect((await svc.driverIntercityStatus(driver2)).blocked).toBe(false);
  });
  test('deaktiv / ləğv edilmiş elan bloklamır; səfər başlayanda bloklanır', async () => {
    mockCfg = { startEarlyMinutes: 300 };
    const soon = inMin(60);
    const t = await newTrip(driver, { date: soon.date, time: soon.time });
    await svc.deactivateTrip(driver, t.id);
    expect(await svc.isDriverBlockedByIntercity(driver._id)).toBe(false);
    await svc.activateTrip(driver, t.id);
    expect(await svc.isDriverBlockedByIntercity(driver._id)).toBe(true);
    await svc.startTrip(driver, t.id);
    expect((await svc.driverIntercityStatus(driver)).reason).toBe('ON_TRIP');
    await svc.completeTrip(driver, t.id);
    expect(await svc.isDriverBlockedByIntercity(driver._id)).toBe(false);
  });
  test('ayarda 0 → blok söndürülüb', async () => {
    mockCfg = { blockOrdersBeforeMinutes: 0 };
    const soon = inMin(30);
    await newTrip(driver, { date: soon.date, time: soon.time });
    expect(await svc.isDriverBlockedByIntercity(driver._id)).toBe(false);
  });
  test('gecə yola düşmə: istirahət xəbərdarlığı', () => {
    const cfg = { nightStartHour: 22, nightEndHour: 6 };
    expect(svc.isNightTime('23:30', cfg)).toBe(true);
    expect(svc.isNightTime('02:00', cfg)).toBe(true);
    expect(svc.isNightTime('06:00', cfg)).toBe(false);
    expect(svc.isNightTime('14:00', cfg)).toBe(false);
  });
});

describe('vaxt (UTC+4)', () => {
  test('yerli tarix/saat ↔ UTC', () => {
    expect(svc.localToUtc('2026-12-20', '09:30').toISOString()).toBe('2026-12-20T05:30:00.000Z');
    expect(svc.utcToLocal(new Date('2026-12-20T21:30:00Z'))).toEqual({ date: '2026-12-21', time: '01:30' });
    expect(svc.localToUtc('2026-02-31', '09:00')).toBeNull();
    expect(svc.localToUtc('2026-12-20', '25:00')).toBeNull();
  });
});
