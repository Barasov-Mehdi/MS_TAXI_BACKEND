/**
 * Küçə OSM-də yoxdur (StreetLine boşdur): xətt admin-in "Aydın Muradov küçəsi" adı ilə yazdığı evlərdən qurulur,
 * yanındakı "Zilban kəndi" yazılmış ev də bu küçəyə keçir. Bölgə adı ("Zilban") yaxınlıqla tapılır.
 */
const LAT = 41.63;
const LNG0 = 46.63;
const dLng = (m) => m / (111320 * Math.cos((LAT * Math.PI) / 180));
const dLat = (m) => m / 110540;
const pt = (x, y) => [LNG0 + dLng(x), LAT + dLat(y)];

const mockHouses = [
  { _id: 'a1', kind: 'address', active: true, source: 'admin', street: 'Aydın Muradov küçəsi', houseNumber: '1', address: 'Zaqatala', location: { coordinates: pt(20, 18) } },
  { _id: 'a2', kind: 'address', active: true, source: 'admin', street: 'Aydın Muradov küçəsi', houseNumber: '2', address: 'Zaqatala', location: { coordinates: pt(30, -18) } },
  { _id: 'a3', kind: 'address', active: true, source: 'auto', estimated: true, street: 'Aydın Muradov küçəsi', houseNumber: '7', address: 'Zaqatala', location: { coordinates: pt(140, 20) } },
  { _id: 'z1', kind: 'address', active: true, source: 'auto', estimated: true, street: 'Zilban kəndi', houseNumber: '17', address: 'Zilban kəndi, Zaqatala', location: { coordinates: pt(80, 19) } },
  { _id: 'z2', kind: 'address', active: true, source: 'auto', estimated: true, street: 'Zilban kəndi', houseNumber: '18', address: 'Zilban kəndi, Zaqatala', location: { coordinates: pt(90, -21) } },
  { _id: 'far', kind: 'address', active: true, source: 'auto', estimated: true, street: 'Zilban kəndi', houseNumber: '30', address: 'Zilban kəndi, Zaqatala', location: { coordinates: pt(90, 300) } },
];
const mockVillage = { _id: 'v', kind: 'village', name: 'Zilban', active: true, location: { coordinates: pt(-200, 0) } };

const mockWrites = [];
jest.mock('../src/models', () => {
  const q = (rows) => {
    const o = { select: () => o, limit: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  return {
    StreetLine: { find: jest.fn(() => q([])) },
    KnownPlace: {
      find: jest.fn((f) => {
        if (f.kind && f.kind.$in) return q([mockVillage]);
        if (f.street && f.street.$regex) {
          const re = new RegExp(f.street.$regex, f.street.$options);
          return q(mockHouses.filter((h) => re.test(h.street)));
        }
        return q(mockHouses); // sahədəki evlər
      }),
      findOne: jest.fn(() => {
        const o = { select: () => o, lean: () => Promise.resolve(mockVillage) };
        return o;
      }),
      bulkWrite: jest.fn(async (ops) => {
        mockWrites.push(...ops);
        return {};
      }),
    },
  };
});
jest.mock('../src/services/houseAdmin.service', () => ({ settlementName: jest.fn(async () => ['Zilban', 'Zaqatala']) }));
jest.mock('../src/services/knownPlace.service', () => ({ forgetHouseTileAt: jest.fn(), clearSearchCache: jest.fn() }));

const { renumberStreet } = require('../src/services/streetRenumber.service');

test('OSM-də olmayan küçə: evlərdən qurulur, "Zilban kəndi" evləri küçəyə keçir', async () => {
  const r = await renumberStreet({ street: 'Aydın Muradov', area: 'Zilban' });
  expect(r.needChoice).toBe(false);
  expect(r.street.fromHouses).toBe(true);
  expect(r.street.name).toBe('Aydın Muradov küçəsi');
  const ids = r.houses.map((h) => h.id).sort();
  // Əl ilə yazılmışlar (a1, a2) toxunulmur; uzaqdakı ev (300 m) götürülmür
  expect(ids).toEqual(['a3', 'z1', 'z2']);
  expect(r.kept.map((k) => k.id).sort()).toEqual(['a1', 'a2']);
  const by = Object.fromEntries(r.houses.map((h) => [h.id, h.newNumber]));
  // Şimal: 1 (tutulub) → z1 = 3, a3 = 5; cənub: 2 (tutulub) → z2 = 4
  expect(by).toEqual({ z1: '3', a3: '5', z2: '4' });
  expect(r.counts.wrongStreetFixed).toBe(2);
});

test('bölgə adı uyğun gəlmirsə tapılmır', async () => {
  await expect(renumberStreet({ street: 'Aydın Muradov', area: 'Qax' })).rejects.toMatchObject({ code: 'STREET_NOT_FOUND' });
});
