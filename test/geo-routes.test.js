/** /geo marşrutları: müştəri və sürücü üçün ortaq axtarış, reverse, ev nömrələri. */
let mockRole = 'CUSTOMER';
const mockCalls = [];

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    req.user = { _id: 'u1', role: mockRole };
    next();
  },
  requireRoles: (...roles) => (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      const { AppError } = require('../src/utils/errors');
      return next(new AppError('FORBIDDEN', 'İcazə yoxdur', 403));
    }
    return next();
  },
}));

jest.mock('../src/services/knownPlace.service', () => ({
  HOUSE_TILE_ZOOM: 15,
  validPoint: (lat, lng) => {
    const a = Number(lat);
    const b = Number(lng);
    return Number.isFinite(a) && Number.isFinite(b) && lat !== undefined ? { lat: a, lng: b } : null;
  },
  searchCached: jest.fn(async (q, near, opts) => {
    mockCalls.push({ q, near, opts });
    return [{ id: 'kp:1', title: 'Zeytun Aptek', lat: 41.6, lng: 46.6, type: 'poi' }];
  }),
  reverse: jest.fn(async () => ({ label: 'Nizami küçəsi 12', address: 'Nizami küçəsi 12, Zaqatala', kind: 'address' })),
  validTile: (z, x, y) => (Number(z) === 15 ? { z: 15, x: Number(x), y: Number(y) } : null),
  houseNumbersInTile: jest.fn(async () => ({ type: 'FeatureCollection', features: [] })),
}));

const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../src/utils/errors');

const app = express();
app.use('/geo', require('../src/routes/geo.routes'));
app.use(errorHandler);

beforeEach(() => {
  mockRole = 'CUSTOMER';
  mockCalls.length = 0;
});

test('müştəri axtarır', async () => {
  const res = await request(app).get('/geo/search').query({ q: 'aptek', lat: 41.63, lng: 46.64 });
  expect(res.status).toBe(200);
  expect(res.body.data.results[0].title).toBe('Zeytun Aptek');
  expect(mockCalls[0].opts.kinds).toBeNull();
});

test('sürücü də axtarır; poi=1 yalnız məkanlar', async () => {
  mockRole = 'DRIVER';
  const res = await request(app).get('/geo/search').query({ q: 'aptek', poi: '1' });
  expect(res.status).toBe(200);
  expect(mockCalls[0].opts.kinds).toEqual(['poi']);
  expect(mockCalls[0].near).toBeNull();
});

test('admin / başqa rol buranı istifadə edə bilmir', async () => {
  mockRole = 'ADMIN';
  const res = await request(app).get('/geo/search').query({ q: 'aptek' });
  expect(res.status).toBe(403);
});

test('reverse: koordinat yoxdursa 400, varsa ünvan', async () => {
  expect((await request(app).get('/geo/reverse')).status).toBe(400);
  const res = await request(app).get('/geo/reverse').query({ lat: 41.63, lng: 46.64 });
  expect(res.status).toBe(200);
  expect(res.body.data.place.label).toBe('Nizami küçəsi 12');
});

test('ev nömrələri: yalnız z = 15, keş başlığı ilə', async () => {
  expect((await request(app).get('/geo/house-numbers/14/1/1')).status).toBe(400);
  const res = await request(app).get('/geo/house-numbers/15/20628/12016');
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toContain('max-age=600');
  expect(res.body.data.type).toBe('FeatureCollection');
});
