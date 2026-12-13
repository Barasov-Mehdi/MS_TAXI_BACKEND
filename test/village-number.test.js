/**
 * Bütün kəndi bir kliklə nömrələ — REAL Zaqatala məlumatı ilə (scripts/data/regions): "Yuxarı Tala".
 * Baza boşdur; admin-in əl ilə yazdığı bir ev var (Aydın Muradov 1) — toxunulmur, 1 nömrəsi təkrar verilmir.
 */
const mockWrites = { places: [], lines: [], houses: [] };
let mockExisting = [];
jest.mock('../src/models', () => ({
  KnownPlace: {
    find: jest.fn(() => {
      const o = { select: () => o, limit: () => o, lean: async () => mockExisting };
      return o;
    }),
    updateOne: jest.fn(async (f, u) => mockWrites.places.push(u)),
    bulkWrite: jest.fn(async (ops) => mockWrites.houses.push(...ops)),
  },
  StreetLine: { bulkWrite: jest.fn(async (ops) => mockWrites.lines.push(...ops)) },
}));
jest.mock('../src/services/knownPlace.service', () => ({
  clearHouseCache: jest.fn(),
  clearSearchCache: jest.fn(),
  forgetHouseTileAt: jest.fn(),
  validPoint: (lat, lng) => ({ lat: Number(lat), lng: Number(lng) }),
  SETTLEMENT_MAX_M: { village: 2500, district: 4000, city: 15000 },
}));

const { numberVillage } = require('../src/services/villageNumber.service');

test('Yuxarı Tala: bütün kənd nömrələnir, küçə üzrə nömrələr təkrarsız', async () => {
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(r.needChoice).toBe(false);
  expect(r.village).toMatchObject({ name: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(r.counts.buildings).toBeGreaterThan(100);
  expect(r.counts.numbered).toBeGreaterThan(20);
  expect(r.counts.streets).toBeGreaterThan(0);
  const per = new Map();
  r.houses.forEach((h) => {
    if (!per.has(h.street)) per.set(h.street, []);
    per.get(h.street).push(h.number);
  });
  per.forEach((nums) => expect(new Set(nums).size).toBe(nums.length));
  // eslint-disable-next-line no-console
  console.log(
    `bina ${r.counts.buildings}, nömrələnən ${r.counts.numbered}, küçəsiz ${r.counts.unassigned}, küçələr:`,
    r.streets.map((s) => `${s.name} (${s.count})`).join(', ')
  );
  expect(mockWrites.houses).toHaveLength(0); // önbaxış — yazılmır
}, 120000);

test('əl ilə yazılmış ev toxunulmur, nömrəsi təkrar verilmir; apply bazaya yazır', async () => {
  const first = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  const st = first.streets[0];
  const h1 = first.houses.find((h) => h.street === st.name && h.number === '1');
  // Admin bu binanın yanında (3 m) əl ilə "1" yazıb
  mockExisting = [{ _id: 'm1', source: 'admin', active: true, street: st.name, houseNumber: '1', location: { coordinates: [h1.lng + 0.00003, h1.lat] } }];
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', apply: true });
  expect(r.applied).toBe(true);
  const nums = r.houses.filter((h) => h.street === st.name).map((h) => h.number);
  expect(nums).not.toContain('1');
  expect(r.houses.find((h) => h.id === h1.id)).toBeUndefined();
  const w = mockWrites.houses[0].updateOne.update.$set;
  expect(w).toMatchObject({ village: 'Yuxarı Tala', city: 'Zaqatala', estimated: false, edited: true });
  expect(w.address).toBe('Yuxarı Tala, Zaqatala');
  expect(mockWrites.lines.length).toBeGreaterThan(0);
  mockExisting = [];
}, 120000);

test('küçəsiz evlər kənd adı ilə nömrələnə bilər', async () => {
  const r = await numberVillage({ village: 'Yuxarı Tala', city: 'Zaqatala', noStreet: 'village' });
  expect(r.counts.unassigned).toBe(0);
  const v = r.houses.filter((h) => h.street === 'Yuxarı Tala');
  expect(v.length).toBeGreaterThan(0);
  expect(v[0].number).toBe('1');
}, 120000);
