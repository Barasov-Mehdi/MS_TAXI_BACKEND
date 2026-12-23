/** 2-ci audit: ümumi IP (CGNAT) limitləri, planlı sifariş növbəsi, çatın bağlanması. */
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret';
jest.mock('../src/models', () => ({
  ScheduledRide: { find: jest.fn(), findOneAndUpdate: jest.fn(async (q) => ({ _id: q._id })), updateOne: jest.fn(async () => ({ modifiedCount: 1 })) },
  Customer: { findById: jest.fn(async () => ({ _id: 'c' })) },
  User: { findById: jest.fn(async () => ({ _id: 'u', isActive: true })) },
  Order: { exists: jest.fn(async () => null) },
}));
jest.mock('../src/services/order.service', () => ({ createOrder: jest.fn() }));
jest.mock('../src/websocket/emitter', () => ({ toCustomer: jest.fn() }));
jest.mock('../src/services/push.service', () => ({ sendToCustomer: jest.fn(async () => true) }));
jest.mock('../src/services/customerNotify', () => ({ languageOf: jest.fn(async () => 'az') }));

const jwt = require('jsonwebtoken');
const config = require('../src/config');
const models = require('../src/models');
const orderService = require('../src/services/order.service');
const { globalKey, globalMax, USER_MAX, IP_MAX } = require('../src/utils/globalLimit');
const { chatClosed } = require('../src/services/chat.service');
const scheduled = require('../src/services/scheduledRide.service');

const req = (token) => ({ ip: '1.2.3.4', headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('ümumi limit açarı', () => {
  test('vaxtı bitmiş, imzası düzgün token hesab üzrə sayılır', () => {
    const t = jwt.sign({ sub: 'u77', exp: Math.floor(Date.now() / 1000) - 60 }, config.jwt.accessSecret);
    expect(globalKey(req(t))).toBe('u:u77');
    expect(globalMax(req(t))).toBe(USER_MAX);
  });
  test('saxta imzalı token və tokensiz sorğu IP üzrə sayılır', () => {
    const fake = jwt.sign({ sub: 'u77' }, 'basqa-acar');
    expect(globalKey(req(fake))).toBe('ip:1.2.3.4');
    expect(globalKey(req())).toBe('ip:1.2.3.4');
    expect(globalMax(req())).toBe(IP_MAX);
  });
  test('vaxtı bitmiş token girişdə QƏBUL OLUNMUR (yalnız limit açarı üçündür)', () => {
    const { verifyAccess } = require('../src/utils/jwtKeys');
    const t = jwt.sign({ sub: 'u77', exp: Math.floor(Date.now() / 1000) - 60 }, config.jwt.accessSecret);
    expect(() => verifyAccess(t)).toThrow(/expired/);
  });
});

describe('çat', () => {
  const now = Date.now();
  const h = 3600 * 1000;
  test('aktiv və təzə bitmiş sifarişdə açıqdır, 24 saatdan sonra bağlıdır', () => {
    expect(chatClosed({ status: 'TRIP_STARTED', updatedAt: new Date(now - 90 * h) }, now)).toBe(false);
    expect(chatClosed({ status: 'RATING_PENDING', completedAt: new Date(now - 2 * h) }, now)).toBe(false);
    expect(chatClosed({ status: 'RATING_PENDING', completedAt: new Date(now - 25 * h) }, now)).toBe(true);
    expect(chatClosed({ status: 'CUSTOMER_CANCELLED', cancelledAt: new Date(now - 25 * h) }, now)).toBe(true);
  });
});

test('eyni vaxta yığılmış 1000 plan bir dövrədə icra olunur (əvvəl 50)', async () => {
  const runAt = new Date('2026-11-02T04:00:00Z');
  let queue = Array.from({ length: 1000 }, (_, i) => ({
    _id: `r${i}`, customerId: `c${i}`, userId: `u${i}`, repeat: 'once', nextRunAt: runAt, pickup: { lat: 40, lng: 49 }, stops: [{ lat: 40.1, lng: 49.1 }],
  }));
  models.ScheduledRide.find.mockImplementation(() => ({ sort: () => ({ limit: (n) => ({ lean: async () => queue.slice(0, n) }) }) }));
  models.ScheduledRide.findOneAndUpdate.mockImplementation(async (q) => { queue = queue.filter((r) => r._id !== q._id); return { _id: q._id }; });
  let active = 0;
  let peak = 0;
  orderService.createOrder.mockImplementation(async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((r) => setImmediate(r));
    active -= 1;
    return { _id: 'o' };
  });
  const res = await scheduled.processDue(new Date('2026-11-02T04:00:10Z'));
  expect(res.filter((x) => x === 'CREATED')).toHaveLength(1000);
  expect(peak).toBeLessThanOrEqual(10);
});
