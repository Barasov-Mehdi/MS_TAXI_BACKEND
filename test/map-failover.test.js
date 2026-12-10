/**
 * MapLibre → Mapbox avtomatik ehtiyat keçid (sağlamlıq monitoru):
 *  - server ardıcıl FAIL_THRESHOLD (2) dəfə cavab vermirsə tətbiqlərə 'mapbox' gedir, socket yayımı olur
 *  - adminin seçimi (mapProvider) dəyişmir
 *  - bir təsadüfi xəta keçid etdirmir
 *  - bərpa: ardıcıl RECOVER_THRESHOLD (3) uğurlu yoxlamadan sonra yenidən 'maplibre'
 *  - MAP_AUTO_FAILOVER=false → keçid yoxdur
 *  - admin 'maplibre'-ni yenidən seçəndə köhnə bayraq silinir
 */
const mockStore = {};
const mockEmits = [];

jest.mock('../src/services/settings.service', () => ({
  getSettings: jest.fn(async () => ({ ...mockStore })),
  setSetting: jest.fn(async (k, v) => { mockStore[k] = v; }),
}));
jest.mock('../src/websocket/emitter', () => ({
  toCustomers: (event, payload) => mockEmits.push({ to: 'customers', event, payload }),
  toDrivers: (city, event, payload) => mockEmits.push({ to: 'drivers', city, event, payload }),
}));

const http = require('http');
const express = require('express');
const mapService = require('../src/services/map.service');

let mapServer;
let mapUrl;
let mode = 'ok';
beforeAll((done) => {
  const m = express();
  m.get('/styles/:name.json', (req, res) => {
    if (mode === 'down') return res.status(503).end();
    res.json({ version: 8, sources: { baras: { type: 'vector', tiles: [`${mapUrl}/tiles/v1/{z}/{x}/{y}.pbf`] } }, layers: [] });
  });
  m.get('/tiles/v1/14/10461/6178.pbf', (req, res) => (mode === 'notile' ? res.status(500).end() : res.send(Buffer.from([1, 2, 3]))));
  mapServer = http.createServer(m).listen(0, () => {
    mapUrl = `http://127.0.0.1:${mapServer.address().port}`;
    done();
  });
});
afterAll((done) => {
  mapServer.closeAllConnections();
  mapServer.close(done);
});

beforeEach(async () => {
  Object.keys(mockStore).forEach((k) => delete mockStore[k]);
  mode = 'ok';
  process.env.MAP_SERVER_URL = mapUrl;
  delete process.env.MAP_AUTO_FAILOVER;
  mapService._resetHealth();
  await mapService.setProvider('maplibre');
  mockEmits.length = 0;
});

const provider = async () => (await mapService.getStatus()).provider;

test('server düşür → 2 ardıcıl xətadan sonra mapbox, admin seçimi qalır, yayım olur', async () => {
  mode = 'down';
  expect(await mapService.healthTick()).toBeNull(); // 1-ci xəta: hələ keçid yoxdur
  expect(await provider()).toBe('maplibre');
  expect(await mapService.healthTick()).toBe('down');
  expect(await provider()).toBe('mapbox');
  expect((await mapService.getStatus()).styles).toBeNull();
  expect(mockStore.mapProvider).toBe('maplibre');
  expect(mockStore.mapServerDown.down).toBe(true);
  expect(mockEmits.map((e) => `${e.to}:${e.event}:${e.payload.provider}`)).toEqual([
    'customers:map_provider_changed:mapbox',
    'drivers:map_provider_changed:mapbox',
  ]);
  const admin = await mapService.getAdminStatus();
  expect(admin.selected).toBe('maplibre');
  expect(admin.provider).toBe('mapbox');
  expect(admin.serverDown.reason).toMatch(/503/);
});

test('karo gəlmir (stil açılır) da xəta sayılır', async () => {
  mode = 'notile';
  await mapService.healthTick();
  expect(await mapService.healthTick()).toBe('down');
  expect(await provider()).toBe('mapbox');
});

test('bir təsadüfi xəta keçid etdirmir (sayğac uğurla sıfırlanır)', async () => {
  mode = 'down';
  await mapService.healthTick();
  mode = 'ok';
  await mapService.healthTick();
  mode = 'down';
  expect(await mapService.healthTick()).toBeNull();
  expect(await provider()).toBe('maplibre');
  expect(mockEmits).toHaveLength(0);
});

test('bərpa: 3 ardıcıl uğurlu yoxlamadan sonra yenidən maplibre', async () => {
  mode = 'down';
  await mapService.healthTick();
  await mapService.healthTick();
  expect(await provider()).toBe('mapbox');
  mockEmits.length = 0;
  mode = 'ok';
  expect(await mapService.healthTick()).toBeNull();
  expect(await mapService.healthTick()).toBeNull();
  expect(await provider()).toBe('mapbox');
  expect(await mapService.healthTick()).toBe('recovered');
  expect(await provider()).toBe('maplibre');
  expect(mockStore.mapServerDown).toBeNull();
  expect(mockEmits[0].payload.provider).toBe('maplibre');
});

test('MAP_AUTO_FAILOVER=false → keçid yoxdur', async () => {
  process.env.MAP_AUTO_FAILOVER = 'false';
  mode = 'down';
  await mapService.healthTick();
  await mapService.healthTick();
  await mapService.healthTick();
  expect(await provider()).toBe('maplibre');
  expect(mockStore.mapServerDown).toBeFalsy();
});

test('admin mapbox seçibsə monitor heç nə etmir', async () => {
  await mapService.setProvider('mapbox');
  mockEmits.length = 0;
  mode = 'down';
  await mapService.healthTick();
  await mapService.healthTick();
  expect(mockStore.mapServerDown).toBeFalsy();
  expect(mockEmits).toHaveLength(0);
});

test('admin maplibre-ni yenidən seçəndə (server sağlam) köhnə bayraq silinir', async () => {
  mode = 'down';
  await mapService.healthTick();
  await mapService.healthTick();
  expect(await provider()).toBe('mapbox');
  mode = 'ok';
  await mapService.setProvider('maplibre');
  expect(mockStore.mapServerDown).toBeNull();
  expect(await provider()).toBe('maplibre');
});

describe('OSRM əlçatmaz: qiymət ehtiyat hesabında müddət manipulyasiyası', () => {
  const pricing = jest.requireActual('../src/services/pricing.service');
  const points = [{ lat: 40.4093, lng: 49.8671 }, { lat: 40.3777, lng: 49.8531 }]; // ~3.7 km düz xətt
  test('real görünən müddət qəbul olunur', () => {
    const r = pricing.resolveTripMetrics({ points, distanceMeters: 5000, durationMin: 14 });
    expect(r.durationMin).toBe(14);
  });
  test('5 km-i 0.1 dəqiqəyə (3000 km/s) qəbul etmir → təxmin', () => {
    const r = pricing.resolveTripMetrics({ points, distanceMeters: 5000, durationMin: 0.1 });
    expect(r.durationMin).toBe(10); // 5 km / 30 km/s
  });
});
