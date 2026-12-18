/**
 * Yüksək yük: canlı konum Redis-də (liveLocation.service) + Redis-dən "yaxın sürücülər" + dispatch namizədləri.
 * Real Redis tələb olunmur: yaddaşda işləyən saxta Redis (yalnız istifadə olunan əmrlər).
 */
const { haversineMeters } = require('../src/utils/geo');

// ---------------- saxta Redis ----------------
const mockStore = { geo: new Map(), hashes: new Map(), zsets: new Map(), kv: new Map(), fail: false };
function mockZ(key) {
  if (!mockStore.zsets.has(key)) mockStore.zsets.set(key, new Map());
  return mockStore.zsets.get(key);
}
const mockClient = {
  isReady: true,
  async sendCommand(args) {
    if (mockStore.fail) throw new Error('redis down');
    const [cmd, key, ...rest] = args;
    switch (cmd) {
      case 'INFO': return 'redis_version:7.2.4\r\n';
      case 'GEOADD': mockStore.geo.set(rest[2], { lng: Number(rest[0]), lat: Number(rest[1]) }); return 1;
      case 'GEOSEARCH': {
        const lng = Number(rest[1]); const lat = Number(rest[2]); const r = Number(rest[4]); const count = Number(rest[8]);
        return [...mockStore.geo.entries()]
          .map(([m, p]) => [m, haversineMeters(lat, lng, p.lat, p.lng), p])
          .filter((x) => x[1] <= r)
          .sort((a, b) => a[1] - b[1])
          .slice(0, count)
          .map(([m, d, p]) => [m, String(d), [String(p.lng), String(p.lat)]]);
      }
      case 'HSET': {
        const h = mockStore.hashes.get(key) || {};
        for (let i = 0; i < rest.length; i += 2) h[rest[i]] = rest[i + 1];
        mockStore.hashes.set(key, h);
        return 1;
      }
      case 'HMGET': { const h = mockStore.hashes.get(key) || {}; return rest.map((f) => (h[f] === undefined ? null : h[f])); }
      case 'EXPIRE': return 1;
      case 'ZADD': {
        const z = mockZ(key);
        if (rest[0] === 'XX') { if (z.has(rest[2])) z.set(rest[2], Number(rest[1])); return 0; }
        z.set(rest[1], Number(rest[0])); return 1;
      }
      case 'ZMSCORE': { const z = mockZ(key); return rest.map((m) => (z.has(m) ? String(z.get(m)) : null)); }
      case 'ZRANGEBYSCORE': { const z = mockZ(key); const max = Number(rest[1]); return [...z.entries()].filter(([, sc]) => sc <= max).map(([m]) => m); }
      case 'ZREM': { const z = key.endsWith(':geo') ? null : mockZ(key); rest.forEach((m) => (z ? z.delete(m) : mockStore.geo.delete(m))); return rest.length; }
      case 'INCRBY': { const v = Number(mockStore.kv.get(key) || 0) + Number(rest[0]); mockStore.kv.set(key, String(v)); return v; }
      case 'GETDEL': { const v = mockStore.kv.get(key); mockStore.kv.delete(key); return v === undefined ? null : v; }
      case 'GET': { const v = mockStore.kv.get(key); return v === undefined ? null : v; }
      case 'SET': mockStore.kv.set(key, rest[0]); return 'OK';
      default: throw new Error(`fake redis: ${cmd}`);
    }
  },
};
jest.mock('../src/utils/redis', () => ({
  enabled: () => true,
  getClient: () => mockClient,
  isReady: () => true,
  close: async () => {},
}));

// ---------------- saxta modellər ----------------
const mockDrivers = new Map(); // id -> doc
const mockOrderUpdates = [];
const mockDriverUpdates = [];
function mockQuery(result) {
  const q = Promise.resolve(result);
  q.select = () => q; q.lean = () => q; q.limit = () => q; q.maxTimeMS = () => q;
  return q;
}
function mockMatch(doc, filter) {
  return Object.entries(filter).every(([k, v]) => {
    if (k === '_id' && v && v.$in) return v.$in.map(String).includes(String(doc._id));
    if (k === '$or') return true; // təklif kilidi testdə yoxdur
    if (v === null) return doc[k] == null;
    return doc[k] === v;
  });
}
jest.mock('../src/models', () => ({
  Driver: {
    find: (filter) => mockQuery([...mockDrivers.values()].filter((d) => mockMatch(d, filter)).map((d) => ({ ...d }))),
    findById: (id) => mockQuery(mockDrivers.get(String(id)) ? { ...mockDrivers.get(String(id)) } : null),
    updateOne: (filter, update) => { mockDriverUpdates.push({ filter, update }); return mockQuery({ modifiedCount: 1 }); },
  },
  Customer: { updateOne: () => mockQuery({}) },
  Order: {
    findById: () => mockQuery(null),
    find: () => mockQuery([]),
    updateOne: (filter, update) => { mockOrderUpdates.push({ filter, update }); return mockQuery({ modifiedCount: 1 }); },
  },
}));
jest.mock('../src/services/settings.service', () => ({
  getSettings: jest.fn(async () => ({ maxDriverRadius: 5000, maxLocationAccuracyMeters: 80, driverLocationStaleSeconds: 45, driverFixMaxAgeSeconds: 60, orderQueueActivationDistance: 300 })),
}));
jest.mock('../src/websocket/emitter', () => ({ toCustomer: jest.fn(), toOrder: jest.fn(), toDriver: jest.fn(), toCustomerAndOrder: jest.fn() }));
jest.mock('../src/websocket/adminFeed', () => ({ driverLocation: jest.fn() }));

const live = require('../src/services/liveLocation.service');
const location = require('../src/services/location.service');

const BAKU = { lat: 40.4093, lng: 49.8671 };
const addDriver = (id, extra = {}) => mockDrivers.set(id, { _id: id, isOnline: true, isActive: true, isVerified: true, deletedAt: null, currentOrderId: null, ...extra });
const send = (id, lat, lng, extra = {}) =>
  location.updateDriverLocation({ _id: id, currentOrderId: null, ...extra }, { latitude: lat, longitude: lng, accuracy: 8, timestamp: new Date().toISOString(), fixAgeMs: 100 });

beforeAll(async () => {
  live.ready(); // versiya yoxlaması başlayır
  await new Promise((r) => setImmediate(r));
});
beforeEach(() => {
  mockStore.geo.clear(); mockStore.hashes.clear(); mockStore.zsets.clear(); mockStore.kv.clear(); mockStore.fail = false;
  live._resetBackoff();
  mockDrivers.clear(); mockOrderUpdates.length = 0; mockDriverUpdates.length = 0;
});

describe('canlı konum Redis-də', () => {
  test('hazırdır (Redis 7)', () => {
    expect(live.ready()).toBe(true);
  });

  test('ilk konum: Redis + Mongo-ya yazılır; 30 san ərzində ikincisi yalnız Redis-ə', async () => {
    await send('d1', BAKU.lat, BAKU.lng);
    expect(mockStore.geo.has('d1')).toBe(true);
    expect(mockDriverUpdates).toHaveLength(1); // ilk dəfə Mongo-ya
    await new Promise((r) => setTimeout(r, 5));
    await send('d1', BAKU.lat + 0.001, BAKU.lng);
    expect(mockDriverUpdates).toHaveLength(1); // ikinci dəfə Mongo-ya getmədi
    const l = await live.get('d1');
    expect(l.lat).toBeCloseTo(BAKU.lat + 0.001, 6);
  });

  test('30 san keçəndə yenidən Mongo-ya yazılır', async () => {
    await send('d1', BAKU.lat, BAKU.lng);
    await live.markPersisted('d1', Date.now() - live.PERSIST_MS - 1);
    await new Promise((r) => setTimeout(r, 5));
    await send('d1', BAKU.lat + 0.001, BAKU.lng);
    expect(mockDriverUpdates).toHaveLength(2);
  });

  test('Redis düşəndə konum Mongo-ya yazılır (heç nə itmir)', async () => {
    mockStore.fail = true;
    await send('d1', BAKU.lat, BAKU.lng);
    expect(mockDriverUpdates).toHaveLength(1);
    expect(mockDriverUpdates[0].update.$set.location.coordinates).toEqual([BAKU.lng, BAKU.lat]);
  });

  test('odometr Redis-də toplanır və flushTripMeters ilə Mongo-ya köçür', async () => {
    await live.addTripMeters('o1', 120);
    await live.addTripMeters('o1', 80);
    expect(await live.flushTripMeters('o1')).toBe(200);
    expect(mockOrderUpdates[0].update).toEqual({ $inc: { tripMeters: 200 } });
    expect(await live.flushTripMeters('o1')).toBe(0); // təkrar köçürülmür
  });
});

describe('yaxın sürücülər Redis-dən', () => {
  test('yalnız onlayn və təzə sürücülər, məsafəyə görə; məşğul bayrağı', async () => {
    addDriver('near'); addDriver('busy', { currentOrderId: 'o9' }); addDriver('off', { isOnline: false });
    await send('near', BAKU.lat + 0.001, BAKU.lng);
    await send('busy', BAKU.lat + 0.002, BAKU.lng);
    await send('off', BAKU.lat + 0.0015, BAKU.lng);
    const res = await location.findNearbyDrivers({ latitude: BAKU.lat, longitude: BAKU.lng, radiusM: 3000, includeBusy: true });
    expect(res).toHaveLength(2);
    expect(res[0].busy).toBe(false);
    expect(res[1].busy).toBe(true);
    expect(res[0].latitude).toBeCloseTo(BAKU.lat + 0.001, 6);
  });

  test('nəticə bütün serverlər üçün Redis keşinə yazılır', async () => {
    addDriver('a');
    await send('a', BAKU.lat + 0.001, BAKU.lng + 0.3); // başqa xana
    await location.findNearbyDrivers({ latitude: BAKU.lat, longitude: BAKU.lng + 0.3, radiusM: 3000 });
    const keys = [...mockStore.kv.keys()].filter((k) => k.includes(':c:nb:'));
    expect(keys.length).toBe(1);
  });
});

describe('dispatch namizədləri Redis-dən', () => {
  test('ən yaxın təzə sürücü birinci, konum canlıdır', async () => {
    const matching = require('../src/services/matching.service');
    // radiusMeters açıq verilir: əvvəl radius yox idi və NaN müqayisəsi hər məsafəni keçirirdi
    addDriver('far', { walletBalanceMinor: 1000, ratingAvg: 5, radiusMeters: 3000 });
    addDriver('close', { walletBalanceMinor: 1000, ratingAvg: 5, radiusMeters: 3000 });
    await send('far', BAKU.lat + 0.02, BAKU.lng);
    await send('close', BAKU.lat + 0.003, BAKU.lng);
    const list = await matching.findEligibleDrivers(BAKU.lng, BAKU.lat, {});
    expect(list.map((c) => String(c.driver._id))).toEqual(['close', 'far']);
    expect(list[0].driver.location.coordinates[1]).toBeCloseTo(BAKU.lat + 0.003, 6);
  });

  test('ən yaxın 60 sürücü məşğuldursa bir az uzaqdakı BOŞ sürücü yenə tapılır', async () => {
    const matching = require('../src/services/matching.service');
    for (let i = 0; i < 60; i++) {
      addDriver(`b${i}`, { walletBalanceMinor: 1000, currentOrderId: `o${i}` });
      // eslint-disable-next-line no-await-in-loop
      await send(`b${i}`, BAKU.lat + 0.0001 * (i + 1), BAKU.lng, { currentOrderId: `o${i}` });
    }
    addDriver('free', { walletBalanceMinor: 1000, radiusMeters: 3000 });
    await send('free', BAKU.lat + 0.008, BAKU.lng);
    const list = await matching.findEligibleDrivers(BAKU.lng, BAKU.lat, {});
    expect(list.map((c) => String(c.driver._id))).toEqual(['free']);
  });

  test('istisna edilən sürücü (artıq təklif alıb) seçilmir', async () => {
    const matching = require('../src/services/matching.service');
    addDriver('x', { walletBalanceMinor: 1000 });
    await send('x', BAKU.lat + 0.001, BAKU.lng);
    const list = await matching.findEligibleDrivers(BAKU.lng, BAKU.lat, { excludeIds: ['x'] });
    expect(list).toHaveLength(0);
  });
});

describe('canlılıq və təmizlik', () => {
  test('aliveSince: yalnız cutoff-dan sonra konum göndərənlər', async () => {
    await send('a', BAKU.lat, BAKU.lng);
    mockZ('ll:alive').set('old', Date.now() - 120000);
    const alive = await live.aliveSince(['a', 'old', 'none'], Date.now() - 45000);
    expect([...alive]).toEqual(['a']);
  });

  test('cleanup: 10 dəq-dən köhnə sürücü GEO-dan silinir', async () => {
    await send('a', BAKU.lat, BAKU.lng);
    mockStore.geo.set('old', { lat: BAKU.lat, lng: BAKU.lng });
    mockZ('ll:alive').set('old', Date.now() - 11 * 60 * 1000);
    expect(await live.cleanup()).toBe(1);
    expect(mockStore.geo.has('old')).toBe(false);
    expect(mockStore.geo.has('a')).toBe(true);
  });
});
