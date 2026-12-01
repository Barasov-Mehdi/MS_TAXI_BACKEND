/**
 * Köhnə sifarişlərin arxivi: köçür → sil, təkrar işə salmada dublikat xətası atlanır, sönülü halda heç nə etmir.
 */
function mockColl(initial = []) {
  const docs = new Map(initial.map((d) => [String(d._id), { ...d }]));
  const match = (d, f) => Object.entries(f).every(([k, v]) => {
    if (v && v.$in) return v.$in.map(String).includes(String(d[k]));
    if (v && v.$lt) return d[k] < v.$lt;
    return String(d[k]) === String(v);
  });
  return {
    docs,
    find: jest.fn((f) => {
      let rows = [...docs.values()].filter((d) => match(d, f));
      const cur = {
        sort: () => cur,
        limit: (n) => { rows = rows.slice(0, n); return cur; },
        toArray: async () => rows.map((r) => ({ ...r })),
      };
      return cur;
    }),
    insertMany: jest.fn(async (list) => {
      const dup = [];
      let inserted = 0;
      for (const d of list) {
        if (docs.has(String(d._id))) dup.push({ code: 11000 });
        else { docs.set(String(d._id), { ...d }); inserted += 1; }
      }
      if (dup.length) throw Object.assign(new Error('dup'), { code: 11000, writeErrors: dup, result: { insertedCount: inserted } });
      return { insertedCount: inserted };
    }),
    deleteMany: jest.fn(async (f) => {
      let n = 0;
      for (const [k, d] of docs) if (match(d, f)) { docs.delete(k); n += 1; }
      return { deletedCount: n };
    }),
    createIndex: jest.fn(async () => 'ok'),
  };
}

const OLD = new Date('2024-01-01T00:00:00Z');
const NEW = new Date('2026-11-30T00:00:00Z');
const mockOrders = mockColl([
  { _id: 'o1', status: 'COMPLETED', createdAt: OLD },
  { _id: 'o2', status: 'EXPIRED', createdAt: OLD },
  { _id: 'o3', status: 'TRIP_STARTED', createdAt: OLD }, // bitməyib: toxunulmur
  { _id: 'o4', status: 'COMPLETED', createdAt: NEW }, // təzədir: toxunulmur
]);
const mockHistory = mockColl([{ _id: 'h1', orderId: 'o1' }, { _id: 'h2', orderId: 'o4' }]);
const mockMessages = mockColl([{ _id: 'm1', orderId: 'o2' }]);
const mockArchive = { orders: mockColl(), history: mockColl(), messages: mockColl() };

jest.mock('../src/models', () => ({
  Order: { collection: mockOrders },
  OrderStatusHistory: { collection: mockHistory },
  Message: { collection: mockMessages },
}));

const archive = require('../src/services/archive.service');

afterEach(() => { delete process.env.ORDER_ARCHIVE_AFTER_DAYS; });

test('sönülü (ORDER_ARCHIVE_AFTER_DAYS yoxdur): heç nə etmir', async () => {
  const r = await archive.runOnce({ now: new Date('2026-12-01') });
  expect(r).toEqual({ enabled: false, archived: 0 });
  expect(mockOrders.find).not.toHaveBeenCalled();
  expect(archive.startScheduler()).toBeNull();
});

test('yalnız bitmiş və köhnə sifarişlər, əlaqəli qeydlərlə birlikdə köçürülür', async () => {
  const cutoff = new Date('2025-12-01');
  const n = await archive.archiveBatch(cutoff, 100, mockArchive);
  expect(n).toBe(2);
  expect([...mockOrders.docs.keys()].sort()).toEqual(['o3', 'o4']);
  expect([...mockArchive.orders.docs.keys()].sort()).toEqual(['o1', 'o2']);
  expect([...mockHistory.docs.keys()]).toEqual(['h2']);
  expect([...mockArchive.history.docs.keys()]).toEqual(['h1']);
  expect(mockMessages.docs.size).toBe(0);
  expect([...mockArchive.messages.docs.keys()]).toEqual(['m1']);
});

test('ortada dayanıbsa təkrar işə salmada dublikatlar atlanır, sonra silinir', async () => {
  // Sifariş arxivə köçürülüb, amma mənbədən silinməmiş (proses dayanıb)
  mockOrders.docs.set('o5', { _id: 'o5', status: 'CUSTOMER_CANCELLED', createdAt: OLD });
  mockArchive.orders.docs.set('o5', { _id: 'o5', status: 'CUSTOMER_CANCELLED', createdAt: OLD });
  const n = await archive.archiveBatch(new Date('2025-12-01'), 100, mockArchive);
  expect(n).toBe(1);
  expect(mockOrders.docs.has('o5')).toBe(false);
  expect(mockArchive.orders.docs.has('o5')).toBe(true);
});

test('dublikat olmayan yazı xətası ötürülür (sifariş silinmir)', async () => {
  mockOrders.docs.set('o6', { _id: 'o6', status: 'COMPLETED', createdAt: OLD });
  const failing = { ...mockArchive, orders: { ...mockColl(), insertMany: jest.fn(async () => { throw Object.assign(new Error('disk'), { code: 14031 }); }) } };
  await expect(archive.archiveBatch(new Date('2025-12-01'), 100, failing)).rejects.toThrow('disk');
  expect(mockOrders.docs.has('o6')).toBe(true);
});
