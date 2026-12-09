// /geo/route marşrut servisi: OSRM əsas, Mapbox yalnız gündəlik limitlə ehtiyat.
const route = require('../src/services/route.service');

const ok = (extra = {}) => ({
  code: 'Ok',
  routes: [{ distance: 5780, duration: 384, geometry: { type: 'LineString', coordinates: [[49.86, 40.40], [49.85, 40.37]] },
    legs: [{ distance: 5780, duration: 384, steps: [{ distance: 100, duration: 10, maneuver: { type: 'depart', location: [49.86, 40.40] }, name: 'Nizami' }],
      annotation: { distance: [5780], duration: [384] } }], ...extra }],
});
const P = [{ lat: 40.4093, lng: 49.8671 }, { lat: 40.3777, lng: 49.8531 }];
let calls;
const respond = (map) => {
  global.fetch = jest.fn(async (url) => {
    calls.push(url);
    const r = map(url);
    return { status: r.status, json: async () => r.body };
  });
};

beforeEach(() => {
  calls = [];
  route.clearCache();
  route._resetBudget();
  process.env.OSRM_URL = 'http://osrm:5000';
  process.env.MAPBOX_TOKEN = 'pk.test';
  delete process.env.OSRM_DURATION_FACTOR;
  delete process.env.MAPBOX_FALLBACK_DAILY_MAX;
  delete process.env.REDIS_URL;
});

test('OSRM əsas mənbədir; Mapbox çağırılmır; steps + annotation istənir', async () => {
  respond(() => ({ status: 200, body: ok() }));
  const r = await route.directions(P, { steps: true, heading: 90 });
  expect(r.source).toBe('osrm');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatch(/^http:\/\/osrm:5000\/route\/v1\/driving\//);
  expect(calls[0]).toMatch(/steps=true/);
  expect(calls[0]).toMatch(/annotations=distance,duration/);
  expect(calls[0]).toMatch(/bearings=90,60;/);
  expect(calls[0]).toMatch(/approaches=unrestricted;curb/);
  expect(r.routes[0].legs[0].steps[0].maneuver.type).toBe('depart');
});

test('OSRM_DURATION_FACTOR vaxtlara (marşrut, ayaq, addım, annotasiya) vurulur, məsafəyə yox', async () => {
  process.env.OSRM_DURATION_FACTOR = '1.5';
  respond(() => ({ status: 200, body: ok() }));
  const r = await route.directions(P, { steps: true });
  const x = r.routes[0];
  expect(x.duration).toBeCloseTo(576);
  expect(x.legs[0].duration).toBeCloseTo(576);
  expect(x.legs[0].steps[0].duration).toBeCloseTo(15);
  expect(x.legs[0].annotation.duration[0]).toBeCloseTo(576);
  expect(x.distance).toBe(5780);
});

test('istiqamətlə yol yoxdursa (NoSegment) istiqamətsiz təkrar cəhd', async () => {
  respond((u) => (u.includes('bearings=') ? { status: 400, body: { code: 'NoSegment' } } : { status: 200, body: ok() }));
  const r = await route.directions(P, { heading: 180 });
  expect(r.source).toBe('osrm');
  expect(calls).toHaveLength(2);
  expect(calls[1]).not.toMatch(/bearings=/);
});

test('OSRM düşübsə Mapbox ehtiyatı (açarla), cavab eyni formatda', async () => {
  respond((u) => (u.startsWith('http://osrm') ? { status: 0, body: null } : { status: 200, body: ok() }));
  const r = await route.directions(P, {});
  expect(r.source).toBe('mapbox');
  expect(calls[1]).toMatch(/api\.mapbox\.com\/directions\/v5\/mapbox\/driving\//);
  expect(calls[1]).toMatch(/access_token=pk\.test/);
});

test('gündəlik Mapbox limiti dolubsa ehtiyat çağırılmır → null (503)', async () => {
  process.env.MAPBOX_FALLBACK_DAILY_MAX = '2';
  respond((u) => (u.startsWith('http://osrm') ? { status: 0, body: null } : { status: 200, body: ok() }));
  const a = await route.directions(P, {});
  const b = await route.directions([P[0], { lat: 40.38, lng: 49.84 }], {});
  const c = await route.directions([P[0], { lat: 40.39, lng: 49.83 }], {});
  expect(a && b).toBeTruthy();
  expect(c).toBeNull();
  expect(calls.filter((u) => u.includes('mapbox.com'))).toHaveLength(2);
});

test('eyni marşrut (≈11 m) keşdən qayıdır, ikinci sorğu getmir', async () => {
  respond(() => ({ status: 200, body: ok() }));
  await route.directions(P, { steps: true });
  const r = await route.directions([{ lat: 40.40931, lng: 49.86712 }, P[1]], { steps: true });
  expect(r.cached).toBe(true);
  expect(calls).toHaveLength(1);
});

test('nöqtə sayı 2–25 xaricində → null', async () => {
  respond(() => ({ status: 200, body: ok() }));
  expect(await route.directions([P[0]], {})).toBeNull();
  expect(calls).toHaveLength(0);
});

test('routeMetrics (qiymət) da OSRM əmsalını tətbiq edir', async () => {
  process.env.OSRM_DURATION_FACTOR = '2';
  respond(() => ({ status: 200, body: ok() }));
  const m = await route.routeMetrics(P);
  expect(m).toMatchObject({ distanceMeters: 5780, durationMin: 12.8, source: 'osrm' });
});

test('OSRM_KEY təyin olunubsa açar yalnız OSRM sorğusuna əlavə olunur (Mapbox-a yox)', async () => {
  process.env.OSRM_KEY = 'secret-123';
  const seen = [];
  global.fetch = jest.fn(async (url, init) => {
    seen.push({ url, key: init && init.headers && init.headers['x-osrm-key'] });
    return url.startsWith('http://osrm') ? { status: 0, json: async () => null } : { status: 200, json: async () => ok() };
  });
  await route.directions(P, {});
  expect(seen[0]).toMatchObject({ key: 'secret-123' });
  expect(seen[1].url).toMatch(/mapbox\.com/);
  expect(seen[1].key).toBeUndefined();
  delete process.env.OSRM_KEY;
});
