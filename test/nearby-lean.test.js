// "Yaxın sürücülər": namizədlərin yalnız lazım olan hissəsi oxunur, nəticə isə dəyişmir.
const mockHits = Array.from({ length: 80 }, (_, i) => ({ id: `d${i}`, distanceMeters: i, lat: 40, lng: 49 }));
let mockBad = new Set();
const mockAsked = [];
const mockUpdates = [];
jest.mock('../src/services/liveLocation.service', () => ({
  ready: () => true,
  search: async (a, b, c, n) => mockHits.slice(0, n),
  getMany: async (ids) => { mockAsked.push(ids.length); return new Map(ids.map((id) => [id, { lat: 40, lng: 49, heading: 0, updatedAt: Date.now(), fixAt: Date.now() }])); },
  sharedGet: async () => null,
  sharedSet: async () => {},
}));
jest.mock('../src/models', () => ({
  Driver: { find: (q) => ({ select: () => ({ lean: async () => q._id.$in.filter((id) => !mockBad.has(id)).map((id) => ({ _id: id, currentOrderId: null })) }) }) },
  Customer: { updateOne: (f, u) => { mockUpdates.push(u); return Promise.resolve({}); } },
  Order: {},
  DriverDeleteRequest: {},
}));
jest.mock('../src/services/settings.service', () => ({ getSettings: async () => ({ maxDriverRadius: 5000 }) }));
const crypto = require('crypto');
const location = require('../src/services/location.service');
const pub = (id) => crypto.createHash('sha1').update(id).digest('hex').slice(0, 12);
beforeEach(() => { mockAsked.length = 0; mockUpdates.length = 0; });

test('siyahı ilk hissədən dolur: 80 yox, 30 namizəd oxunur; ən yaxın 20 sıra ilə', async () => {
  mockBad = new Set();
  const r = await location.findNearbyDrivers({ latitude: 40.1, longitude: 49.1, includeBusy: true });
  expect(mockAsked).toEqual([30]);
  expect(r.map((x) => x.id)).toEqual(mockHits.slice(0, 20).map((h) => pub(h.id)));
});
test('ilk hissədə uyğun sürücü azdırsa qalanı da yoxlanılır (heç kim itmir)', async () => {
  mockBad = new Set(mockHits.slice(0, 25).map((h) => h.id));
  const r = await location.findNearbyDrivers({ latitude: 40.2, longitude: 49.2, includeBusy: true });
  expect(mockAsked).toEqual([30, 50]);
  expect(r.map((x) => x.id)).toEqual(mockHits.slice(25, 45).map((h) => pub(h.id)));
});
test('duran müştərinin konumu təkrar yazılmır, yerini dəyişəndə dərhal yazılır', async () => {
  const c = { _id: 'c1' };
  await location.updateCustomerLocation(c, { latitude: 40.4, longitude: 49.8 });
  await location.updateCustomerLocation(c, { latitude: 40.4001, longitude: 49.8 });
  expect(mockUpdates).toHaveLength(1);
  await location.updateCustomerLocation(c, { latitude: 40.41, longitude: 49.8 });
  expect(mockUpdates).toHaveLength(2);
});
