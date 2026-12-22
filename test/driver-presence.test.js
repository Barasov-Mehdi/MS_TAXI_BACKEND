/**
 * Sürücünün onlayn sessiyası ≠ bağlantısı (services/driverPresence.service.js, dispatch.sweepStaleDrivers).
 * Əvvəl 45 san siqnal kəsilməsi kalıcı OFFLINE demək idi: telefon mövqe göndərməyə davam etsə də geri qayıtmırdı.
 */
process.env.SWEEP_BOOT_MARGIN_MS = '30000';
const mockDb = { drivers: new Map(), deletePending: false };
const mockEvents = [];
const mockSettings = { driverLocationStaleSeconds: 45, driverDisconnectGraceSeconds: 600, driverResumeWindowMinutes: 120, minimumDriverBalance: 0 };

const mockMatch = (d, f) => Object.entries(f).every(([k, c]) => {
  if (k === '$or') return c.some((x) => mockMatch(d, x));
  const v = d[k] === undefined ? null : d[k];
  const n = (x) => (x instanceof Date ? x.getTime() : x);
  if (c && typeof c === 'object' && !(c instanceof Date)) {
    return Object.entries(c).every(([op, a]) => {
      if (op === '$lt') return v != null && n(v) < n(a);
      if (op === '$ne') return n(v) !== n(a);
      if (op === '$in') return a.map(String).includes(String(v));
      throw new Error(op);
    });
  }
  return n(v) === n(c);
});
jest.mock('../src/models', () => {
  const q = (val) => { const p = Promise.resolve(val); p.select = () => p; p.lean = () => p; return p; };
  const upd = (f, u, many) => {
    let n = 0;
    for (const d of mockDb.drivers.values()) if (mockMatch(d, f) && (many || !n)) { Object.assign(d, u.$set); n += 1; }
    return Promise.resolve({ modifiedCount: n });
  };
  return {
    Driver: {
      find: (f) => q([...mockDb.drivers.values()].filter((d) => mockMatch(d, f)).map((d) => ({ ...d }))),
      findById: (id) => q(mockDb.drivers.get(String(id)) ? { ...mockDb.drivers.get(String(id)) } : null),
      updateOne: (f, u) => upd(f, u, false),
      updateMany: (f, u) => upd(f, u, true),
    },
    Order: { find: () => q([]) },
    OrderStatusHistory: {},
    DriverDeleteRequest: { exists: async () => mockDb.deletePending },
  };
});
jest.mock('../src/services/settings.service', () => ({ getSettings: async () => mockSettings }));
jest.mock('../src/websocket/emitter', () => ({ toDriver: (id, ev, p) => mockEvents.push([String(id), ev, p]) }));
jest.mock('../src/websocket/adminFeed', () => ({ driverChanged: () => {} }));
jest.mock('../src/services/push.service', () => ({ notifyConnectionLost: async () => mockEvents.push(['push']) }));
jest.mock('../src/services/matching.service', () => ({}));
jest.mock('../src/services/promo.service', () => ({}));

const { sweepStaleDrivers } = require('../src/services/dispatch.service');
const presence = require('../src/services/driverPresence.service');

const T0 = Date.parse('2026-12-22T10:00:00Z');
const sec = (n) => T0 + n * 1000;
const sweep = (s, upSince = T0 - 3600e3) => sweepStaleDrivers({ now: sec(s), upSince });
const get = (id = 'd1') => mockDb.drivers.get(id);
const add = (o = {}) => {
  const d = { _id: 'd1', isOnline: true, isActive: true, isVerified: true, walletBalanceMinor: 500, currentOrderId: null, connectionLostAt: null, autoOfflineAt: null, offlineReason: null, onlineSince: new Date(T0), locationUpdatedAt: new Date(T0), ...o };
  mockDb.drivers.set(d._id, d);
  return d;
};
const alive = async (s, id = 'd1') => {
  const r = await presence.onAlive({ ...get(id) }, new Date(sec(s)));
  if (get(id).isOnline) get(id).locationUpdatedAt = new Date(sec(s));
  return r;
};
beforeEach(() => { mockDb.drivers.clear(); mockDb.deletePending = false; mockEvents.length = 0; mockSettings.minimumDriverBalance = 0; jest.spyOn(console, 'log').mockImplementation(() => {}); });

test('45 san siqnal yoxdur → "bağlantı itib", amma sessiya OFFLINE edilmir', async () => {
  add();
  await sweep(60);
  expect(get().isOnline).toBe(true);
  expect(presence.presenceOf(get())).toBe('RECONNECTING');
  expect(presence.isReachable(get())).toBe(false);
  expect(mockEvents).toEqual([]);
});

test('siqnal qayıdanda dərhal ONLINE', async () => {
  add();
  await sweep(60);
  expect(await alive(130)).toBe('restored');
  expect(presence.presenceOf(get())).toBe('ONLINE');
  await sweep(140);
  expect(presence.presenceOf(get())).toBe('ONLINE');
});

test('güzəşt müddətində siqnal yoxdur (tətbiq zorla bağlanıb) → OFFLINE + bildiriş', async () => {
  add();
  await sweep(60);
  await sweep(300);
  expect(get().isOnline).toBe(true);
  await sweep(700);
  expect(get()).toMatchObject({ isOnline: false, offlineReason: 'CONNECTION_LOST', connectionLostAt: null });
  expect(mockEvents.map((e) => e[1] || e[0])).toEqual(['driver_offline', 'push']);
});

test('CONNECTION_LOST ilə bağlanmış sessiya siqnal gələndə davam edir, vaxt pəncərəsindən sonra yox', async () => {
  add();
  await sweep(60); await sweep(700);
  expect(await alive(900)).toBe('resumed');
  expect(get().isOnline).toBe(true);
  expect(mockEvents.some((e) => e[1] === 'driver_online')).toBe(true);
  add({ isOnline: false, offlineReason: 'CONNECTION_LOST', autoOfflineAt: new Date(T0) });
  expect(await alive(3 * 3600)).toBe(null);
  expect(get().isOnline).toBe(false);
});

test('əllə OFFLINE: gecikmiş heartbeat sürücünü geri qaytarmır', async () => {
  add();
  const cached = { ...get() }; // köhnə keş qeydi: hələ onlayn görünür
  Object.assign(get(), presence.offlineSet(presence.REASON.MANUAL, new Date(sec(5))));
  expect(await presence.onAlive(cached, new Date(sec(6)))).toBe(null);
  expect(await presence.onAlive({ ...cached, connectionLostAt: new Date(T0) }, new Date(sec(7)))).toBe(null);
  expect(await alive(8)).toBe(null);
  expect(get().isOnline).toBe(false);
});

test('blok / balans çatmır / silmə sorğusu: avtomatik bərpa yoxdur', async () => {
  for (const [o, pre] of [[{ isActive: false }], [{ isVerified: false }], [{ walletBalanceMinor: 10 }, () => { mockSettings.minimumDriverBalance = 100; }], [{}, () => { mockDb.deletePending = true; }]]) {
    mockSettings.minimumDriverBalance = 0; mockDb.deletePending = false;
    add({ isOnline: false, offlineReason: 'CONNECTION_LOST', autoOfflineAt: new Date(T0), ...o });
    if (pre) pre();
    expect(await alive(30)).toBe(null);
    expect(get().isOnline).toBe(false);
    expect(get().autoOfflineAt).toBe(null);
  }
});

test('server yenicə açılıb: hamının siqnalı "köhnədir", heç kimə toxunulmur', async () => {
  add({ locationUpdatedAt: new Date(T0 - 3600e3) });
  expect(await sweep(15, sec(0))).toBe(0);
  expect(await sweep(74, sec(0))).toBe(0);
  expect(presence.presenceOf(get())).toBe('ONLINE');
  await sweep(76, sec(0));
  expect(presence.presenceOf(get())).toBe('RECONNECTING');
});

test('heç vaxt siqnal göndərməyən sürücü həmişəlik "onlayn" qalmır; yeni açılmış sessiya isə vaxt alır', async () => {
  add({ locationUpdatedAt: null, onlineSince: new Date(sec(50)) });
  await sweep(60);
  expect(presence.presenceOf(get())).toBe('ONLINE');
  await sweep(120);
  expect(presence.presenceOf(get())).toBe('RECONNECTING');
});

test('aktiv sifarişi olan sürücüyə toxunulmur', async () => {
  add({ currentOrderId: 'o1' });
  await sweep(5000);
  expect(presence.presenceOf(get())).toBe('ONLINE');
});
