const mockRows = [];
const mockCalls = { deleteMany: [], updateMany: [] };
jest.mock('../src/models', () => {
  const chain = (rows) => ({ select: () => ({ limit: () => ({ lean: async () => rows }) }) });
  return {
    KnownPlace: {
      find: jest.fn(() => chain(mockRows)),
      deleteMany: jest.fn(async (q) => { mockCalls.deleteMany.push(q); return { deletedCount: q._id.$in.length }; }),
      updateMany: jest.fn(async (q, u) => { mockCalls.updateMany.push([q, u]); return { modifiedCount: q._id.$in.length }; }),
    },
    StreetLine: {},
  };
});
jest.mock('../src/services/localOsm.service', () => ({ nearestArea: jest.fn(async () => ({ village: 'Yuxarı Tala', city: 'Zaqatala', villages: [] })) }));
jest.mock('../src/services/knownPlace.service', () => ({ clearHouseCache: jest.fn(), clearSearchCache: jest.fn() }));

const { findDuplicates, resolveDuplicates } = require('../src/services/houseDuplicates.service');

const oid = (n) => `64b000000000000000000${String(n).padStart(3, '0')}`;
const doc = (n, extra) => ({ _id: oid(n), kind: 'address', location: { coordinates: [46.64 + n * 0.0001, 41.63] }, ...extra });

beforeEach(() => {
  mockRows.length = 0;
  mockCalls.deleteMany.length = 0;
  mockCalls.updateMany.length = 0;
});

test('eyni kənd + küçə + nömrə təkrar sayılır; "küç." / "küçəsi" və ə/e fərqi nəzərə alınmır', async () => {
  mockRows.push(
    doc(1, { street: 'Aydın Muradov küç.', houseNumber: '13', village: 'Yuxarı Tala', city: 'Zaqatala', source: 'auto', numberedBy: 'village', edited: true, estimated: false }),
    doc(2, { street: 'Aydin Muradov küçəsi', houseNumber: '13', village: 'Yuxarı Tala', city: 'Zaqatala', source: 'admin' }),
    // başqa kənddə eyni küçə və nömrə — təkrar deyil
    doc(3, { street: 'Aydın Muradov küç.', houseNumber: '13', village: 'Zilban', city: 'Zaqatala', source: 'auto' }),
    // köhnə qeyd: village sahəsi yoxdur, ünvan sətrindən oxunur
    doc(4, { street: 'Aydın Muradov küç.', houseNumber: '13', address: 'Yuxarı Tala, Zaqatala', source: 'auto' }),
    doc(5, { street: 'Aydın Muradov küç.', houseNumber: '15', village: 'Yuxarı Tala', city: 'Zaqatala', source: 'auto' })
  );
  // köhnə qeyd: ünvan yalnız "Zaqatala" — kənd yerinə görə tapılır (Yuxarı Tala) → 15 təkrardır
  mockRows.push(doc(6, { street: 'Aydın Muradov', houseNumber: '15', address: 'Zaqatala', source: 'auto' }));
  const r = await findDuplicates({ scope: 'all' });
  expect(r.totalGroups).toBe(2);
  expect(r.extra).toBe(3);
  const g = r.groups.find((x) => x.houseNumber === '13');
  const g15 = r.groups.find((x) => x.houseNumber === '15');
  expect(g15.items.map((i) => i.id).sort()).toEqual([oid(5), oid(6)]);
  expect(g15.village).toBe('Yuxarı Tala');
  expect(g.items.map((i) => i.id).sort()).toEqual([oid(1), oid(2), oid(4)].sort());
  expect(g.keepId).toBe(oid(2)); // əl ilə əlavə edilən saxlanılır
  expect(g.spreadM).toBeGreaterThan(0);
});

test('artıqlar silinir və ya gizlədilir', async () => {
  const d = await resolveDuplicates({ removeIds: [oid(1), oid(4), 'yanlis'], mode: 'delete' });
  expect(d.changed).toBe(2);
  expect(mockCalls.deleteMany[0]._id.$in).toEqual([oid(1), oid(4)]);
  const h = await resolveDuplicates({ removeIds: [oid(1)], mode: 'hide' });
  expect(h.mode).toBe('hide');
  expect(mockCalls.updateMany[0][1].$set.active).toBe(false);
  await expect(resolveDuplicates({ removeIds: [] })).rejects.toThrow();
});
