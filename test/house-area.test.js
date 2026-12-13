/**
 * Ev ünvanı hissə-hissə: şəhər (rayon) + kənd + küçə + nömrə. Eyni adlı küçə ("Aydın Muradov") müxtəlif kəndlərdə
 * ola bilər — alt sətir "Yuxarı Tala, Zaqatala" olur və axtarışda kənd adı ilə ayrılır.
 * Kənd / rayon bazada yoxdursa (baza boş) serverdəki OSM rayon faylından (REAL Zaqatala məlumatı) tapılır.
 */
const mockSaved = [];
jest.mock('../src/models', () => ({
  KnownPlace: {
    aggregate: jest.fn(async () => []), // baza boşdur
    find: jest.fn(() => {
      const o = { select: () => o, limit: () => o, lean: async () => [] };
      return o;
    }),
    updateMany: jest.fn(async () => ({})),
    create: jest.fn(async (doc) => {
      const d = { _id: '65a0000000000000000000aa', ...doc };
      mockSaved.push(d);
      return d;
    }),
  },
  StreetLine: {},
}));
jest.mock('../src/services/knownPlace.service', () => ({
  clearHouseCache: jest.fn(),
  clearSearchCache: jest.fn(),
  forgetHouseTileAt: jest.fn(),
  validPoint: (lat, lng) => ({ lat: Number(lat), lng: Number(lng) }),
  SETTLEMENT_MAX_M: { village: 2500, district: 4000, city: 15000 },
}));

const houses = require('../src/services/houseAdmin.service');

// Yuxarı Tala kəndinin mərkəzindən ~150 m
const PT = { lat: 41.6241, lng: 46.6675 };

test('nöqtənin kəndi və rayonu yerli fayldan tapılır', async () => {
  const a = await houses.areaAt(PT);
  expect(a.city).toBe('Zaqatala');
  expect(a.village).toBe('Yuxarı Tala');
  expect(a.villages).toContain('Yuxarı Tala');
});

test('ev: kənd / şəhər avtomatik, alt sətir "Yuxarı Tala, Zaqatala", axtarış sözlərində kənd var', async () => {
  const h = await houses.createHouse({ street: 'Aydın Muradov', houseNumber: '1', lat: PT.lat, lng: PT.lng });
  expect(h).toMatchObject({ street: 'Aydın Muradov', houseNumber: '1', village: 'Yuxarı Tala', city: 'Zaqatala', address: 'Yuxarı Tala, Zaqatala' });
  const doc = mockSaved[mockSaved.length - 1];
  expect(doc.name).toBe('Aydın Muradov 1');
  expect(doc.tokens).toEqual(expect.arrayContaining(['aydin', 'muradov', '1', 'yuxari', 'tala', 'zaqatala']));
});

test('admin kəndi özü yazıb: avtomatik tapılanın yerinə o', async () => {
  const h = await houses.createHouse({ street: 'Aydın Muradov', houseNumber: '2', village: 'Aşağı Tala', city: 'Zaqatala', lat: PT.lat, lng: PT.lng });
  expect(h).toMatchObject({ village: 'Aşağı Tala', city: 'Zaqatala', address: 'Aşağı Tala, Zaqatala' });
});

test('köhnə qeyd: kənd / şəhər alt sətirdən oxunur', () => {
  expect(houses.areaOfDoc({ address: 'Yuxarı Tala, Zaqatala' })).toEqual({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  expect(houses.areaOfDoc({ address: 'Zaqatala' })).toEqual({ village: '', city: 'Zaqatala' });
});
