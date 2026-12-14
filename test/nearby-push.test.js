/**
 * Push rejimi (yaxınlıqdakı sürücülər): real Socket.IO serveri, DB-siz (location.service mock).
 *  - push:true → xana otağına qoşulur və dərhal nəticə alır
 *  - tick: nəticə dəyişəndə otağa göndərilir, dəyişməyəndə göndərilmir
 *  - unsubscribe → artıq göndərilmir; köhnə klient (push yox) əvvəlki kimi cavab alır
 */
const http = require('http');
const { Server } = require('socket.io');
const Client = require('socket.io-client');

let mockDrivers = [{ id: 'a', latitude: 40.41, longitude: 49.87, busy: false }];
jest.mock('../src/services/location.service', () => ({
  findNearbyDrivers: jest.fn(async () => mockDrivers),
  nearbyCell: (a) => jest.requireActual('../src/utils/nearbyCell').nearbyCell(a),
}));
const push = require('../src/websocket/nearbyPush');

let io;
let srv;
let url;
beforeAll(async () => {
  srv = http.createServer();
  io = new Server(srv);
  io.on('connection', (socket) => {
    socket.on('subscribe_nearby', async (p) => {
      if (p && p.push === true) return push.subscribe(socket, p);
      socket.emit('nearby_drivers', { drivers: mockDrivers });
    });
    socket.on('unsubscribe_nearby', () => push.unsubscribe(socket));
  });
  await new Promise((r) => srv.listen(0, r));
  url = `http://127.0.0.1:${srv.address().port}`;
  push.start(io);
  push.stop(); // tick-i testdə əl ilə çağırırıq
});
afterAll(async () => {
  io.close();
  await new Promise((r) => srv.close(r));
});

const connect = () => new Promise((resolve) => {
  const c = Client(url, { transports: ['websocket'], forceNew: true });
  c.on('connect', () => resolve(c));
});
const nextEvent = (c, ms = 500) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), ms);
  c.once('nearby_drivers', (p) => { clearTimeout(t); resolve(p); });
});

test('push: dərhal cavab, yalnız dəyişiklikdə yayım, abunədən çıxanda yayım yoxdur', async () => {
  const a = await connect();
  const b = await connect();
  let p = nextEvent(a);
  a.emit('subscribe_nearby', { latitude: 40.4093, longitude: 49.8671, radiusM: 3000, push: true });
  expect((await p).push).toBe(true);
  p = nextEvent(b);
  // Eyni xana (~500 m): eyni otaq
  b.emit('subscribe_nearby', { latitude: 40.4101, longitude: 49.8672, radiusM: 3000, push: true });
  expect((await p).drivers).toHaveLength(1);
  expect(push._rooms.size).toBe(1);

  // İlk tick: imza boşdur → göndərilir; ikinci tick dəyişiklik yoxdur → göndərilmir
  let pa = nextEvent(a);
  await push.tick();
  expect(await pa).not.toBeNull();
  pa = nextEvent(a, 300);
  await push.tick();
  expect(await pa).toBeNull();

  // Sürücü hərəkət etdi → hər iki klient alır
  mockDrivers = [{ id: 'a', latitude: 40.412, longitude: 49.87, busy: false }];
  pa = nextEvent(a);
  const pb = nextEvent(b);
  await push.tick();
  expect((await pa).drivers[0].latitude).toBe(40.412);
  expect((await pb).drivers[0].latitude).toBe(40.412);

  // a abunədən çıxır → yalnız b alır
  a.emit('unsubscribe_nearby');
  await new Promise((r) => setTimeout(r, 50));
  mockDrivers = [];
  pa = nextEvent(a, 300);
  const pb2 = nextEvent(b);
  await push.tick();
  expect(await pa).toBeNull();
  expect((await pb2).drivers).toHaveLength(0);

  // Hamı çıxdı → otaq siyahıdan silinir
  b.close();
  a.close();
  await new Promise((r) => setTimeout(r, 100));
  await push.tick();
  expect(push._rooms.size).toBe(0);
});

test('köhnə klient (push yox) əvvəlki kimi cavab alır', async () => {
  const c = await connect();
  const p = nextEvent(c);
  c.emit('subscribe_nearby', { latitude: 40.4, longitude: 49.8 });
  const r = await p;
  expect(r.push).toBeUndefined();
  c.close();
});
