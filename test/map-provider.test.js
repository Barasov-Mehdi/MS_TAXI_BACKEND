/**
 * Xəritə mənbəyi (Mapbox ↔ MapLibre):
 *  - default: /app/status → map.provider = 'mapbox', styles = null
 *  - 'maplibre' yalnız xəritə serveri sağlamdırsa yandırılır (stil + karo yoxlanılır), əks halda 409
 *  - server ünvanı yoxdursa tətbiqlərə həmişə 'mapbox' gedir
 *  - dəyişəndə socket yayımı (map_provider_changed)
 */
const mockStore = {};
const mockEmits = [];

jest.mock('../src/services/settings.service', () => ({
  getSettings: jest.fn(async () => ({ maintenanceEnabled: false, maintenanceMessage: '', maintenanceUntil: null, ...mockStore })),
  setSetting: jest.fn(async (k, v) => { mockStore[k] = v; }),
}));
jest.mock('../src/websocket/emitter', () => ({
  toCustomers: (event, payload) => mockEmits.push({ to: 'customers', event, payload }),
  toDrivers: (city, event, payload) => mockEmits.push({ to: 'drivers', city, event, payload }),
  toAdminsFor: () => {},
}));
jest.mock('../src/services/appVersion.service', () => ({}));
jest.mock('../src/services/newsImage.service', () => ({ stream: jest.fn() }));
jest.mock('../src/services/avatar.service', () => ({ stream: jest.fn() }));

const http = require('http');
const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../src/utils/errors');
const mapService = require('../src/services/map.service');

const app = express();
app.use(express.json());
app.use('/app', require('../src/routes/app.routes'));
app.use(errorHandler);

// Saxta xəritə serveri (baras-osrm əvəzinə)
let mapServer;
let mapUrl;
let mode = 'ok';
beforeAll((done) => {
  const m = express();
  m.get('/styles/:name.json', (req, res) => {
    if (mode === 'down') return res.status(503).end();
    const tiles = mode === 'unfilled' ? '${PUBLIC_URL}/tiles/v1/{z}/{x}/{y}.pbf' : `${mapUrl}/tiles/v1/{z}/{x}/{y}.pbf`;
    res.json({ version: 8, sources: { baras: { type: 'vector', tiles: [tiles] } }, layers: [] });
  });
  m.get('/tiles/v1/14/10461/6178.pbf', (req, res) => (mode === 'notile' ? res.status(404).end() : res.send(Buffer.from([1, 2, 3]))));
  mapServer = http.createServer(m).listen(0, () => {
    mapUrl = `http://127.0.0.1:${mapServer.address().port}`;
    done();
  });
});
afterAll((done) => {
  mapServer.closeAllConnections(); // fetch keep-alive bağlantıları serveri açıq saxlamasın
  mapServer.close(done);
});

beforeEach(() => {
  Object.keys(mockStore).forEach((k) => delete mockStore[k]);
  mockEmits.length = 0;
  mode = 'ok';
  process.env.MAP_SERVER_URL = mapUrl;
  delete process.env.OSRM_URL;
});

test('default: mapbox, stil yoxdur', async () => {
  const s = await request(app).get('/app/status');
  expect(s.status).toBe(200);
  expect(s.body.data.map).toEqual({ provider: 'mapbox', styles: null });
  expect(s.body.data.maintenance.enabled).toBe(false);
});

test('server sağlamdır: maplibre yandırılır, stil ünvanları və socket yayımı', async () => {
  const r = await mapService.setProvider('maplibre');
  expect(r).toEqual({ provider: 'maplibre', styles: { day: `${mapUrl}/styles/day.json`, night: `${mapUrl}/styles/night.json` } });
  expect(mockStore.mapProvider).toBe('maplibre');
  expect(mockEmits.map((e) => `${e.to}:${e.event}`)).toEqual(['customers:map_provider_changed', 'drivers:map_provider_changed']);

  const s = await request(app).get('/app/status');
  expect(s.body.data.map.provider).toBe('maplibre');
  expect(s.body.data.map.styles.day).toBe(`${mapUrl}/styles/day.json`);
});

test.each([
  ['down', /HTTP 503/],
  ['notile', /Karo gəlmədi/],
  ['unfilled', /PUBLIC_URL/],
])('server hazır deyil (%s): 409, ayar dəyişmir', async (m, reason) => {
  mode = m;
  await expect(mapService.setProvider('maplibre')).rejects.toMatchObject({ status: 409, code: 'MAP_SERVER_UNAVAILABLE', message: expect.stringMatching(reason) });
  expect(mockStore.mapProvider).toBeUndefined();
  expect(mockEmits).toHaveLength(0);
});

test('server ünvanı yoxdur: maplibre yandırmaq olmur; bazada qalsa da tətbiqə mapbox gedir', async () => {
  delete process.env.MAP_SERVER_URL;
  await expect(mapService.setProvider('maplibre')).rejects.toMatchObject({ status: 409, code: 'MAP_SERVER_NOT_CONFIGURED' });
  mockStore.mapProvider = 'maplibre'; // məs. əvvəl yandırılıb, sonra env silinib
  const s = await request(app).get('/app/status');
  expect(s.body.data.map).toEqual({ provider: 'mapbox', styles: null });
});

test('https OSRM_URL ehtiyat ünvan kimi götürülür, http götürülmür', () => {
  delete process.env.MAP_SERVER_URL;
  process.env.OSRM_URL = 'https://baras-osrm.example.com/';
  expect(mapService.serverUrl()).toBe('https://baras-osrm.example.com');
  process.env.OSRM_URL = 'http://10.0.0.5:5000';
  expect(mapService.serverUrl()).toBe('');
});

test('mapbox-a qayıtmaq həmişə mümkündür (server düşsə belə)', async () => {
  await mapService.setProvider('maplibre');
  mode = 'down';
  const r = await mapService.setProvider('mapbox');
  expect(r).toEqual({ provider: 'mapbox', styles: null });
});

test('səhv dəyər: 400', async () => {
  await expect(mapService.setProvider('google')).rejects.toMatchObject({ status: 400 });
});
