/**
 * Soket qatının audit düzəlişləri (real socket.io server + client):
 *  - regional admin başqa şəhərin sifariş otağına qoşula bilmir; öz şəhərininkinə və baş admin hamısına qoşulur
 *  - səhv sifariş id-si 500 deyil ORDER_NOT_FOUND
 *  - customer_location_update saniyədə 1 dəfədən artıq bazaya yazılmır
 *  - message_send 250 ms-dən tez təkrarlananda TOO_MANY_REQUESTS
 */
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test-access-secret-0123456789abcdef';

const ids = {
  cityA: '64b000000000000000000a01',
  cityB: '64b000000000000000000b01',
  order: '64b0000000000000000000f1',
  cust: '64b0000000000000000000c1',
  custUser: '64b0000000000000000000c2',
  regAdminA: '64b0000000000000000000a2',
  regAdminB: '64b0000000000000000000b2',
  superAdmin: '64b000000000000000000099',
};
const mockIds = ids;
const mockCounters = { custLocWrites: 0, messages: 0 };

jest.mock('../src/models', () => {
  const users = {
    [mockIds.custUser]: { _id: mockIds.custUser, role: 'CUSTOMER', isActive: true },
    [mockIds.regAdminA]: { _id: mockIds.regAdminA, role: 'ADMIN', isActive: true, adminCityId: mockIds.cityA },
    [mockIds.regAdminB]: { _id: mockIds.regAdminB, role: 'ADMIN', isActive: true, adminCityId: mockIds.cityB },
    [mockIds.superAdmin]: { _id: mockIds.superAdmin, role: 'ADMIN', isActive: true, adminCityId: null },
  };
  const q = (v) => ({ select: () => ({ lean: async () => v }), lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) });
  return {
    User: { findById: (id) => q(users[String(id)] || null) },
    Customer: { findOne: () => q({ _id: mockIds.cust, userId: mockIds.custUser }) },
    Driver: { findOne: () => q(null), findById: async () => null, countDocuments: async () => 0 },
    Order: {
      findById: async (id) => (String(id) === mockIds.order
        ? { _id: mockIds.order, cityId: mockIds.cityA, customerId: mockIds.cust, driverId: null, status: 'SEARCHING_DRIVER' }
        : null),
    },
  };
});
jest.mock('../src/services/location.service', () => ({
  updateCustomerLocation: async () => { mockCounters.custLocWrites += 1; },
  updateDriverLocation: async () => {},
  findNearbyDrivers: async () => [],
}));
jest.mock('../src/services/hotCache.service', () => ({ driverForLocation: async () => null }));
jest.mock('../src/services/chat.service', () => ({ sendMessage: async () => { mockCounters.messages += 1; return { ok: 1 }; } }));
jest.mock('../src/services/dispatch.service', () => ({ getPendingOfferForDriver: async () => null }));

const http = require('http');
const jwt = require('jsonwebtoken');
const { io: ioc } = require('socket.io-client');
const config = require('../src/config');
const { secretKey } = require('../src/utils/jwtKeys');
const { attachWebsocket } = require('../src/websocket');

let server;
let url;
let io;
const clients = [];
beforeAll((done) => {
  server = http.createServer();
  io = attachWebsocket(server);
  server.listen(0, () => {
    url = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => {
  clients.forEach((c) => c.close());
  io.close();
  server.close(() => done());
});

function connect(sub, role) {
  const token = jwt.sign({ sub, role }, secretKey(config.jwt.accessSecret), { expiresIn: '5m' });
  const c = ioc(url, { auth: { token }, transports: ['websocket'], reconnection: false });
  clients.push(c);
  return new Promise((resolve, reject) => {
    c.on('connect', () => resolve(c));
    c.on('connect_error', reject);
  });
}
const ask = (c, ev, payload) => new Promise((resolve) => c.emit(ev, payload, resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('regional admin: başqa şəhərin sifarişi FORBIDDEN (tapılmadı), öz şəhəri və baş admin OK', async () => {
  const b = await connect(ids.regAdminB, 'ADMIN');
  expect(await ask(b, 'join_order', ids.order)).toEqual({ error: 'ORDER_NOT_FOUND' });
  const a = await connect(ids.regAdminA, 'ADMIN');
  expect((await ask(a, 'join_order', ids.order)).ok).toBe(true);
  const s = await connect(ids.superAdmin, 'ADMIN');
  expect((await ask(s, 'join_order', ids.order)).ok).toBe(true);
});

test('səhv id → ORDER_NOT_FOUND (500 deyil)', async () => {
  const c = await connect(ids.custUser, 'CUSTOMER');
  expect(await ask(c, 'join_order', { $ne: null })).toEqual({ error: 'ORDER_NOT_FOUND' });
});

test('customer_location_update: 20 sürətli hadisə → 1 yazı', async () => {
  const c = await connect(ids.custUser, 'CUSTOMER');
  mockCounters.custLocWrites = 0;
  const acks = await Promise.all(Array.from({ length: 20 }, () => ask(c, 'customer_location_update', { latitude: 40.4, longitude: 49.8 })));
  expect(acks.every((a) => a.ok)).toBe(true);
  expect(mockCounters.custLocWrites).toBe(1);
  await sleep(1050);
  await ask(c, 'customer_location_update', { latitude: 40.4, longitude: 49.8 });
  expect(mockCounters.custLocWrites).toBe(2);
});

test('message_send: sürətli təkrar TOO_MANY_REQUESTS, 250 ms sonra keçir', async () => {
  const c = await connect(ids.custUser, 'CUSTOMER');
  mockCounters.messages = 0;
  expect((await ask(c, 'message_send', { orderId: ids.order, message: 'a' })).ok).toBe(true);
  expect(await ask(c, 'message_send', { orderId: ids.order, message: 'b' })).toEqual({ error: 'TOO_MANY_REQUESTS' });
  await sleep(260);
  expect((await ask(c, 'message_send', { orderId: ids.order, message: 'c' })).ok).toBe(true);
  expect(mockCounters.messages).toBe(2);
});
