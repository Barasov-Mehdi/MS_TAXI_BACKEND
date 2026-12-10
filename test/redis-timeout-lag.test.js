/**
 * Yük testi B-dəki REDIS_TIMEOUT spiralı:
 *  - event loop bloklananda soketdə gözləyən cavab yalançı LIVE_TIMEOUT sayılmır
 *  - tək xəta instansiyanı Mongo rejiminə keçirmir; 5 san-də 3 xəta keçirir (real kəsinti)
 */
process.env.LIVE_LOCATION_TIMEOUT_MS = '100';
const mockState = { mode: 'ok', sock: null, waiters: [] };
const mockClient = {
  isReady: true,
  sendCommand(args) {
    if (args[0] === 'INFO') return Promise.resolve('redis_version:7.2.4\r\n');
    if (mockState.mode === 'fail') return Promise.reject(new Error('redis down'));
    if (mockState.mode === 'hang') return new Promise(() => {}); // cavab heç gəlmir
    if (mockState.mode === 'hangBlocked') {
      // Cavab gəlmir VƏ proses doyub (event loop 400 ms bloklanır) — gecikmə prosesin özündəndir
      process.nextTick(() => { const end = Date.now() + 400; while (Date.now() < end); });
      return new Promise(() => {});
    }
    if (mockState.mode === 'lagged') {
      // Cavab AYRI prosesdən (real Redis kimi) TCP ilə dərhal gəlir, amma bu prosesin event loop-u 300 ms bloklanır
      return new Promise((resolve) => {
        mockState.waiters.push(resolve);
        mockState.sock.write('x');
        process.nextTick(() => { const end = Date.now() + 300; while (Date.now() < end); });
      });
    }
    return Promise.resolve('OK');
  },
};
jest.mock('../src/utils/redis', () => ({ enabled: () => true, getClient: () => mockClient, isReady: () => true, close: async () => {} }));

const net = require('net');
const { spawn } = require('child_process');
const live = require('../src/services/liveLocation.service');

let child;
beforeAll(async () => {
  expect(await live.init(1000)).toBe(true);
  // Xarici "Redis": ayrı prosesdə echo serveri
  child = spawn(process.execPath, ['-e', "const s=require('net').createServer(c=>c.on('data',d=>c.write(d))).listen(0,()=>console.log(s.address().port))"]);
  const port = await new Promise((r) => child.stdout.once('data', (d) => r(Number(String(d).trim()))));
  mockState.sock = net.connect(port, '127.0.0.1');
  await new Promise((r) => mockState.sock.once('connect', r));
  mockState.sock.on('data', (d) => { for (let i = 0; i < d.length; i += 1) { const w = mockState.waiters.shift(); if (w) w('OK'); } });
});
afterAll(() => {
  mockState.sock.destroy();
  child.kill();
});
beforeEach(() => {
  mockState.mode = 'ok';
  live._resetBackoff();
});

test('event loop 300 ms bloklanır, cavab hazırdır → timeout YOX, Redis rejimi qalır', async () => {
  mockState.mode = 'lagged';
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await expect(live.sharedGet('k')).resolves.toBe(null); // 'OK' JSON deyil → null, amma timeout olmamalıdır
  }
  expect(live.ready()).toBe(true);
});

test('tək xəta Mongo rejiminə keçirmir', async () => {
  mockState.mode = 'fail';
  await live.sharedGet('x');
  expect(live.ready()).toBe(true);
});

test('real kəsinti: 3 xəta → Mongo rejimi', async () => {
  mockState.mode = 'fail';
  await live.sharedGet('a');
  await live.sharedGet('b');
  await live.sharedGet('c');
  expect(live.ready()).toBe(false);
});

test('proses doyub (event loop bloklanır): timeout-lar Mongo rejiminə keçirmir', async () => {
  mockState.mode = 'hangBlocked';
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    expect(await live.sharedGet('h')).toBe(null);
  }
  expect(live.ready()).toBe(true);
});

test('Redis cavab vermir, proses sağlam: 3 timeout → Mongo rejimi', async () => {
  mockState.mode = 'hang';
  await live.sharedGet('a');
  await live.sharedGet('b');
  await live.sharedGet('c');
  expect(live.ready()).toBe(false);
});
