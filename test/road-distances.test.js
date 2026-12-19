// Ünvan axtarışında yol məsafəsi: öz OSRM /table (Mapbox Matrix əvəzinə), keş, Mapbox-a getmir.
const route = require('../src/services/route.service');

const O = { lat: 40.4093, lng: 49.8671 };
const A = { lat: 40.3777, lng: 49.8531 };
const B = { lat: 40.42, lng: 49.9 };
let calls;
const respond = (fn) => {
  global.fetch = jest.fn(async (url) => {
    calls.push(url);
    const r = fn(url);
    return { status: r.status, json: async () => r.body };
  });
};

beforeEach(() => {
  calls = [];
  route.clearCache();
  process.env.OSRM_URL = 'http://osrm:5000';
  process.env.MAPBOX_TOKEN = 'pk.test';
  delete process.env.OSRM_DURATION_FACTOR;
});

test('bir OSRM /table sorğusu; nəticələr sıra ilə; ikinci dəfə keşdən', async () => {
  respond(() => ({ status: 200, body: { code: 'Ok', distances: [[2416, 3500]], durations: [[338, 420]] } }));
  const r = await route.roadDistances(O, [A, B]);
  expect(r).toEqual([{ distanceM: 2416, durationMin: 5.6 }, { distanceM: 3500, durationMin: 7 }]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatch(/^http:\/\/osrm:5000\/table\/v1\/driving\//);
  expect(calls[0]).toMatch(/sources=0&destinations=1;2/);
  await route.roadDistances(O, [B, A]);
  expect(calls).toHaveLength(1);
});

test('yol tapılmayan ünvan null; OSRM xətası → null (Mapbox çağırılmır)', async () => {
  respond(() => ({ status: 200, body: { code: 'Ok', distances: [[null]], durations: [[null]] } }));
  expect(await route.roadDistances(O, [A])).toEqual([null]);
  route.clearCache();
  respond(() => ({ status: 503, body: null }));
  expect(await route.roadDistances(O, [A])).toBe(null);
  expect(calls.every((u) => !u.includes('mapbox'))).toBe(true);
});

test('25-dən çox ünvan rədd edilir', async () => {
  expect(await route.roadDistances(O, Array.from({ length: 25 }, () => A))).toBe(null);
});
