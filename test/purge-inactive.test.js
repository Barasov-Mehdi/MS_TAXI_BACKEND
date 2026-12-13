/** Gizli (active: false) evlərin birdəfəlik silinməsi: sahə / bütün baza, say və silmə, tək ev. */
const mockCalls = [];
jest.mock('../src/models', () => ({
  KnownPlace: {
    countDocuments: jest.fn(async (f) => {
      mockCalls.push(['count', f]);
      return 7;
    }),
    deleteMany: jest.fn(async (f) => {
      mockCalls.push(['deleteMany', f]);
      return { deletedCount: 7 };
    }),
    findById: jest.fn((id) => ({
      select: () => ({
        lean: async () => (id === '65a000000000000000000001'
          ? { _id: id, active: false, kind: 'address', location: { coordinates: [46.6, 41.6] } }
          : id === '65a000000000000000000002' ? { _id: id, active: true, kind: 'address', location: { coordinates: [46.6, 41.6] } } : null),
      }),
    })),
    deleteOne: jest.fn(async (f) => mockCalls.push(['deleteOne', f])),
    find: jest.fn((f) => {
      mockCalls.push(['find', f]);
      const o = { select: () => o, limit: () => o, lean: async () => [{ _id: 'x1', name: 'Həzi Aslanov küç. 37', address: 'Zaqatala', source: 'auto', active: false, edited: true, osmId: 'auto:ms-46.64304_41.63065', location: { coordinates: [46.64304, 41.630655] } }] };
      return o;
    }),
  },
  StreetLine: {},
}));
jest.mock('../src/services/knownPlace.service', () => ({
  clearHouseCache: jest.fn(),
  clearSearchCache: jest.fn(),
  forgetHouseTileAt: jest.fn(),
  validPoint: jest.fn(),
  SETTLEMENT_MAX_M: {},
}));

const houses = require('../src/services/houseAdmin.service');
const box = { minLat: 41.6, minLng: 46.6, maxLat: 41.65, maxLng: 46.65 };

beforeEach(() => {
  mockCalls.length = 0;
});

test('sahə: əvvəl yalnız say, silinmir', async () => {
  const r = await houses.purgeInactive({ scope: 'box', box });
  expect(r).toEqual({ count: 7, deleted: 0 });
  expect(mockCalls.map((c) => c[0]).sort()).toEqual(['count', 'find']);
  expect(mockCalls[0][1]).toMatchObject({ active: false, kind: 'address' });
  expect(mockCalls[0][1].location.$geoWithin).toBeTruthy();
});

test('sahə: apply → yalnız gizli evlər silinir', async () => {
  const r = await houses.purgeInactive({ scope: 'box', box, apply: true });
  expect(r.deleted).toBe(7);
  const del = mockCalls.find((c) => c[0] === 'deleteMany')[1];
  expect(del.active).toBe(false);
  expect(del.kind).toBe('address');
});

test('bütün baza: sahə filtri yoxdur', async () => {
  await houses.purgeInactive({ scope: 'all', apply: true });
  expect(mockCalls.find((c) => c[0] === 'deleteMany')[1].location).toBeUndefined();
});

test('çox böyük / yanlış sahə rədd edilir', async () => {
  await expect(houses.purgeInactive({ scope: 'box', box: { minLat: 40, minLng: 46, maxLat: 41, maxLng: 47 } })).rejects.toMatchObject({ code: 'AREA_TOO_LARGE' });
});

test('tək ev: yalnız gizli ev silinir', async () => {
  await expect(houses.removeInactiveHouse('65a000000000000000000001')).resolves.toMatchObject({ deleted: true });
  await expect(houses.removeInactiveHouse('65a000000000000000000002')).rejects.toMatchObject({ code: 'HOUSE_ACTIVE' });
  await expect(houses.removeInactiveHouse('65a000000000000000000003')).rejects.toMatchObject({ code: 'PLACE_NOT_FOUND' });
});

test('filtr: Microsoft + avtomatik + admin düzəldib + gizli + küçə adı (Az hərfləri)', async () => {
  const r = await houses.purgeHouses({
    scope: 'box',
    box,
    filters: { state: 'hidden', source: 'auto', origin: 'ms', street: 'Hezi Aslanov', address: 'Zaqatala', edited: 'yes' },
  });
  expect(r.count).toBe(7);
  expect(r.sample[0]).toMatchObject({ name: 'Həzi Aslanov küç. 37', osmId: 'auto:ms-46.64304_41.63065', active: false });
  const q = mockCalls.find((c) => c[0] === 'count')[1];
  expect(q).toMatchObject({ kind: 'address', active: false, source: 'auto', edited: true, osmId: { $regex: '^auto:ms-' } });
  const re = new RegExp(q.$and[0].$or[0].street.$regex, 'i');
  expect(re.test('Həzi Aslanov küç.')).toBe(true);
  expect(re.test('Nizami küç.')).toBe(false);
  expect(new RegExp(q.address.$regex, 'i').test('Zaqatala')).toBe(true);
});

test('filtr: görünən evlər / hamısı', () => {
  expect(houses.houseFilter({ state: 'visible' }).q.active).toEqual({ $ne: false });
  expect(houses.houseFilter({ state: 'any' }).q.active).toBeUndefined();
  expect(houses.houseFilter({}).q.active).toBe(false); // standart: yalnız gizli
  expect(houses.houseFilter({ edited: 'no' }).q.edited).toEqual({ $ne: true });
});

test('filtr: nömrəsiz ("?") evlər', () => {
  const q = houses.houseFilter({ state: 'any', numbered: 'no' }).q;
  expect(q.active).toBeUndefined();
  expect(q.$and).toEqual([{ $or: [{ houseNumber: { $exists: false } }, { houseNumber: null }, { houseNumber: '' }] }]);
  expect(houses.houseFilter({ numbered: 'yes' }).q.$and).toEqual([{ houseNumber: { $type: 'string', $ne: '' } }]);
});

test('xəritədə seçilmiş evlər birdəfəlik silinir (hər mənbə: əl ilə, avtomatik); səhv id atılır', async () => {
  mockCalls.length = 0;
  const r = await houses.deleteHouses(['65a000000000000000000001', '65a000000000000000000002', 'səhv', '65a000000000000000000001']);
  expect(r.requested).toBe(2);
  expect(r.deleted).toBe(7);
  const del = mockCalls.find((c) => c[0] === 'deleteMany')[1];
  expect(del.kind).toBe('address');
  // aktiv / gizli fərq etmir
  expect(del.active).toBeUndefined();
  await expect(houses.deleteHouses([])).rejects.toThrow('Ev seçilməyib');
});
