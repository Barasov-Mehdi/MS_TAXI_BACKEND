/** Svetoforlar: sürücü siyahısı (ETag / 304 / keş), admin əlavə / təkrar / gizlətmə, sürücülərə xəbər. */
const express = require('express');
const request = require('supertest');

const mockRows = [];
let mockFindCalls = 0;
const mockEmits = [];
let mockNext = 1;

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => { req.user = { _id: 'admin1', role: 'ADMIN' }; next(); },
  requireRoles: () => (req, res, next) => next(),
}));
jest.mock('../src/websocket/emitter', () => ({ toDrivers: (city, ev, p) => mockEmits.push([city, ev, p]) }));
jest.mock('../src/models', () => {
  const dist = (a, b) => {
    const k = Math.cos((a[1] * Math.PI) / 180) * 111320;
    return Math.hypot((a[0] - b[0]) * k, (a[1] - b[1]) * 111320);
  };
  const q = (rows) => {
    const o = { select: () => o, sort: () => o, limit: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  const doc = (r) => ({
    ...r,
    toObject() { return { ...this, save: undefined, toObject: undefined }; },
    async save() { const i = mockRows.findIndex((x) => x._id === this._id); mockRows[i] = { ...this, save: undefined, toObject: undefined }; },
  });
  return {
    AuditLog: { create: async () => ({}) },
    TrafficLight: {
      find: jest.fn((f) => { mockFindCalls++; return q(mockRows.filter((r) => (f.active === true ? r.active : true))); }),
      findOne: jest.fn((f) => {
        const near = f.location && f.location.$nearSphere;
        const hit = mockRows.find((r) => r.active && (!near || dist(r.location.coordinates, near.$geometry.coordinates) <= near.$maxDistance));
        return { lean: async () => hit || null };
      }),
      findById: jest.fn(async (id) => { const r = mockRows.find((x) => x._id === id); return r ? doc(r) : null; }),
      create: jest.fn(async (d) => { const r = { _id: `6560000000000000000000${String(mockNext++).padStart(2, '0')}`, active: true, ...d }; mockRows.push(r); return doc(r); }),
      deleteOne: jest.fn(async ({ _id }) => { const i = mockRows.findIndex((x) => x._id === _id); if (i >= 0) mockRows.splice(i, 1); }),
      countDocuments: jest.fn(async () => 0),
    },
  };
});

const svc = require('../src/services/trafficLight.service');
const { errorHandler } = require('../src/utils/errors');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/admin/traffic-lights', require('../src/routes/admin.trafficLights.routes'));
  a.get('/drivers/traffic-lights', (req, res, next) => svc.sendPayload(req, res).catch(next));
  a.use(errorHandler);
  return a;
}

const row = (id, lng, lat, extra = {}) => ({ _id: id, location: { type: 'Point', coordinates: [lng, lat] }, source: 'osm', active: true, ...extra });

beforeEach(() => {
  mockRows.length = 0;
  mockEmits.length = 0;
  mockFindCalls = 0;
  svc._resetForTests();
  mockRows.push(row('655000000000000000000001', 49.8671234567, 40.4093), row('655000000000000000000002', 46.644, 41.632));
});

test('sürücü siyahısı: yığcam format, ETag, təkrar sorğuda 304', async () => {
  const a = app();
  const r1 = await request(a).get('/drivers/traffic-lights');
  expect(r1.status).toBe(200);
  expect(r1.body.data.items).toEqual([['00000001', 49.867123, 40.4093], ['00000002', 46.644, 41.632]]);
  const etag = r1.headers.etag;
  expect(etag).toMatch(/^"tl-/);
  const r2 = await request(a).get('/drivers/traffic-lights').set('If-None-Match', etag);
  expect(r2.status).toBe(304);
  expect(r2.text).toBe('');
});

test('keş: minlərlə sorğu bir Mongo sorğusu paylaşır', async () => {
  await Promise.all(Array.from({ length: 200 }, () => svc.getPayload()));
  await svc.getPayload();
  expect(mockFindCalls).toBe(1);
});

test('admin əlavə edir → siyahı dərhal yenilənir, ETag dəyişir, sürücülərə bir xəbər gedir', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  try {
    const a = app();
    const before = (await svc.getPayload()).etag;
    const r = await request(a).post('/admin/traffic-lights').send({ lat: 40.38, lng: 49.85 });
    expect(r.status).toBe(201);
    await request(a).post('/admin/traffic-lights').send({ lat: 40.39, lng: 49.86 });
    const after = await svc.getPayload();
    expect(after.etag).not.toBe(before);
    expect(JSON.parse(after.body).data.items).toHaveLength(4);
    expect(mockEmits).toHaveLength(0);
    jest.advanceTimersByTime(svc.BROADCAST_DELAY_MS + 10);
    expect(mockEmits).toEqual([[null, 'traffic_lights_changed', expect.any(Object)]]);
  } finally {
    jest.useRealTimers();
  }
});

test('eyni yerə (8 m) təkrar əlavə → 409, Azərbaycan xaricində → 400', async () => {
  const a = app();
  const dup = await request(a).post('/admin/traffic-lights').send({ lat: 40.40932, lng: 49.86712 });
  expect(dup.status).toBe(409);
  const out = await request(a).post('/admin/traffic-lights').send({ lat: 0, lng: 0 });
  expect(out.status).toBe(400);
});

test('OSM svetoforu silinmir, gizlədilir (sürücü siyahısından çıxır); admin svetoforu silinir', async () => {
  const a = app();
  const del = await request(a).delete('/admin/traffic-lights/655000000000000000000001');
  expect(del.body.data).toEqual({ removed: true, hidden: true });
  expect(mockRows.find((r) => r._id === '655000000000000000000001')).toMatchObject({ active: false, edited: true });
  const items = JSON.parse((await svc.getPayload()).body).data.items;
  expect(items.map((i) => i[0])).toEqual(['00000002']);

  const add = await request(a).post('/admin/traffic-lights').send({ lat: 40.5, lng: 49.9 });
  const id = add.body.data.item._id;
  const del2 = await request(a).delete(`/admin/traffic-lights/${id}`);
  expect(del2.body.data).toEqual({ removed: true, hidden: false });
  expect(mockRows.find((r) => r._id === id)).toBeUndefined();
});

test('yerini dəyişmək (sürükləmək)', async () => {
  const a = app();
  const r = await request(a).patch('/admin/traffic-lights/655000000000000000000002').send({ lat: 41.6321, lng: 46.6441 });
  expect(r.status).toBe(200);
  expect(r.body.data.item).toMatchObject({ lat: 41.6321, lng: 46.6441 });
});
