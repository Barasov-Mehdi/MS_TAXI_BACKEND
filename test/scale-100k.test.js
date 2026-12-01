/**
 * 100 000 açıq tətbiq üçün düzəlişlər:
 *  #1 admin canlı xəritəsi: ümumi limit + paket
 *  #2/#3 sürücü və sifariş keşi (Mongo dəyişiklik axını ilə ləğv)
 *  #4 dispatch hissələri (hər server öz hissəsinə baxır)
 */
const { EventEmitter } = require('events');

// ---------------- saxta modellər ----------------
const mockFinds = [];
const mockStreams = [];
const mockDriverReads = jest.fn();
const mockOrderReads = jest.fn();
let mockDriverDoc = { _id: 'd1', userId: 'u1', currentOrderId: null, isOnline: true };

function mockQuery(result) {
  const q = Promise.resolve(result);
  q.select = () => q; q.lean = () => q; q.sort = () => q; q.limit = () => q;
  return q;
}
function mockStream() {
  const s = new EventEmitter();
  s.close = jest.fn();
  mockStreams.push(s);
  return s;
}

jest.mock('../src/models', () => ({
  Driver: {
    findOne: () => { mockDriverReads(); return mockQuery({ ...mockDriverDoc }); },
    watch: () => mockStream(),
  },
  Order: {
    find: (filter) => { mockFinds.push(filter); return mockQuery([]); },
    findById: () => { mockOrderReads(); return mockQuery({ _id: 'o1', customerId: 'c1', status: 'TRIP_STARTED' }); },
    updateOne: async () => ({ modifiedCount: 1 }),
    watch: () => mockStream(),
  },
  OrderStatusHistory: {},
}));
jest.mock('../src/services/liveLocation.service', () => ({ ready: () => true }));
jest.mock('../src/services/settings.service', () => ({ getSettings: jest.fn(async () => ({})) }));

const mockSent = [];
jest.mock('../src/websocket/emitter', () => ({
  toAdminCity: (cityId, event, payload) => mockSent.push({ cityId, event, payload }),
}));

const instances = require('../src/utils/instances');

// ---------------- #4 dispatch hissələri ----------------
describe('dispatch hissələri', () => {
  test('64 hissə serverlər arasında boşluqsuz və təkrarsız bölünür', () => {
    for (const n of [1, 2, 3, 7, 30]) {
      const all = [];
      for (let i = 0; i < n; i += 1) all.push(...instances.partitionsFor(i, n));
      expect(all.sort((a, b) => a - b)).toEqual([...Array(64).keys()]);
    }
  });

  test('server yalnız öz hissələrini + gecikmiş sifarişləri sorğulayır', async () => {
    const dispatch = require('../src/services/dispatch.service');
    mockFinds.length = 0;
    await dispatch.processDueOrders({ claim: true, partitions: [0, 2, 4] });
    const own = mockFinds.find((f) => f.dispatchPartition);
    expect(own.dispatchPartition.$in).toEqual([0, 2, 4, null]); // köhnə sifarişlər (null) 0-cı hissədə
    const rescue = mockFinds.find((f) => !f.dispatchPartition && f.dispatchDueAt && f.dispatchDueAt.$lte);
    expect(rescue).toBeTruthy(); // sahibsiz qalan gecikmiş sifarişlər xilas olunur
  });

  test('0-cı hissə bu serverdə deyilsə null əlavə olunmur', async () => {
    const dispatch = require('../src/services/dispatch.service');
    mockFinds.length = 0;
    await dispatch.processDueOrders({ claim: true, partitions: [1, 3] });
    expect(mockFinds.find((f) => f.dispatchPartition).dispatchPartition.$in).toEqual([1, 3]);
  });

  test('server siyahısı: sıra nömrəsi və say', () => {
    instances._setMembers(['a', instances.ID, 'z']);
    expect(instances.count()).toBe(3);
    expect(instances.partitionsFor()).toEqual(instances.partitionsFor(instances.index(), 3));
    instances._setMembers([instances.ID]);
  });
});

// ---------------- #2/#3 keş ----------------
describe('sürücü və sifariş keşi', () => {
  const hot = require('../src/services/hotCache.service');

  async function openReady() {
    hot.start();
    const [ds, os] = mockStreams.slice(-2);
    ds.emit('resumeTokenChanged', {});
    os.emit('resumeTokenChanged', {});
    return { ds, os };
  }

  beforeEach(() => {
    hot.stop();
    mockDriverReads.mockClear();
    mockOrderReads.mockClear();
    mockDriverDoc = { _id: 'd1', userId: 'u1', currentOrderId: null, isOnline: true };
  });
  afterAll(() => hot.stop());

  test('axın hazır olmayana qədər keş işləmir (hər dəfə Mongo)', async () => {
    hot.start();
    await hot.driverForLocation('u1');
    await hot.driverForLocation('u1');
    expect(mockDriverReads).toHaveBeenCalledTimes(2);
  });

  test('axın hazırdır: ikinci konum Mongo-ya getmir', async () => {
    await openReady();
    await hot.driverForLocation('u1');
    await hot.driverForLocation('u1');
    await hot.driverForLocation('u1');
    expect(mockDriverReads).toHaveBeenCalledTimes(1);
  });

  test('sürücü sifariş qəbul etdi (axında dəyişiklik) → keşdən silinir, yeni sifariş görünür', async () => {
    const { ds } = await openReady();
    expect((await hot.driverForLocation('u1')).currentOrderId).toBeNull();
    mockDriverDoc.currentOrderId = 'o7';
    ds.emit('change', { operationType: 'update', documentKey: { _id: 'd1' } });
    expect((await hot.driverForLocation('u1')).currentOrderId).toBe('o7');
    expect(mockDriverReads).toHaveBeenCalledTimes(2);
  });

  test('sifariş statusu dəyişdi → sifariş keşi silinir', async () => {
    const { os } = await openReady();
    await hot.orderForLocation('o1');
    await hot.orderForLocation('o1');
    expect(mockOrderReads).toHaveBeenCalledTimes(1);
    os.emit('change', { operationType: 'update', documentKey: { _id: 'o1' } });
    await hot.orderForLocation('o1');
    expect(mockOrderReads).toHaveBeenCalledTimes(2);
  });

  test('axın qopdu → keş dərhal sönür (Mongo-dan oxunur)', async () => {
    const { ds } = await openReady();
    await hot.driverForLocation('u1');
    ds.emit('error', new Error('network'));
    expect(hot.enabled()).toBe(false);
    await hot.driverForLocation('u1');
    expect(mockDriverReads).toHaveBeenCalledTimes(2);
  });

  test('filtr: yalnız izlənən sahələr (konum yazıları hadisə yaratmır)', () => {
    const p = hot._watchPipeline(['currentOrderId', 'isOnline']);
    const or = p[0].$match.$or;
    expect(or).toContainEqual({ 'updateDescription.updatedFields.currentOrderId': { $exists: true } });
    expect(JSON.stringify(or)).not.toContain('location');
  });
});

// ---------------- #1 admin xəritəsi ----------------
describe('admin canlı xəritəsi', () => {
  const feed = require('../src/websocket/adminFeed');
  const drv = (i) => ({ _id: `d${i}`, cityId: 'baku', isOnline: true, location: { coordinates: [49.8, 40.4 + i / 1e4] }, locationMeta: {} });

  beforeEach(() => {
    mockSent.length = 0;
    feed._reset();
    instances._setMembers([instances.ID]);
  });

  test('limit daxilində: tək hadisə (köhnə panel işləyir)', () => {
    for (let i = 0; i < 10; i += 1) feed.driverLocation(drv(i));
    expect(mockSent.filter((e) => e.event === 'admin_driver_location')).toHaveLength(10);
  });

  test('limitdən artığı itmir: paketlə gedir', () => {
    for (let i = 0; i < 250; i += 1) feed.driverLocation(drv(i));
    const singles = mockSent.filter((e) => e.event === 'admin_driver_location');
    expect(singles).toHaveLength(100); // default limit
    feed._flushBatch();
    const batch = mockSent.find((e) => e.event === 'admin_driver_locations');
    expect(batch.cityId).toBe('baku');
    expect(batch.payload.items).toHaveLength(150);
    expect(singles.length + batch.payload.items.length).toBe(250);
  });

  test('limit bütün serverlər arasında bölünür (10 server → hər biri 10/san)', () => {
    instances._setMembers([instances.ID, ...Array.from({ length: 9 }, (_, i) => `x${i}`)]);
    for (let i = 0; i < 50; i += 1) feed.driverLocation(drv(i));
    expect(mockSent.filter((e) => e.event === 'admin_driver_location')).toHaveLength(10);
  });
});
