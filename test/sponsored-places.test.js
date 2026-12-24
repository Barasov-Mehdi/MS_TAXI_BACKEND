/** Sponsorlu məkanlar: doğrulama, müştəri siyahısı (müddət, ETag / 304), hadisələrin yığılıb yazılması, admin CRUD. */
const express = require('express');
const request = require('supertest');

const mockRows = [];
const mockEmits = [];
const mockBulk = [];
let mockNext = 1;
let mockRole = 'ADMIN';

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => { req.user = { _id: '650000000000000000000001', role: mockRole }; next(); },
  requireRoles: (...roles) => (req, res, next) => (roles.includes(mockRole) ? next() : res.status(403).json({ success: false })),
}));
jest.mock('../src/websocket/emitter', () => ({ toCustomers: (ev, p) => mockEmits.push([ev, p]) }));
jest.mock('../src/models', () => {
  const match = (r, f) => {
    if (f.active === true && r.active === false) return false;
    if (f.startAt && f.startAt.$lte && !(r.startAt <= f.startAt.$lte)) return false;
    if (f.endAt && f.endAt.$gte && !(r.endAt >= f.endAt.$gte)) return false;
    return true;
  };
  const q = (rows) => {
    const o = { sort: () => o, limit: () => o, select: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  const doc = (r) => ({
    ...r,
    set(k, v) { this[k] = v; },
    toObject() { const o = { ...this }; delete o.set; delete o.save; delete o.toObject; return o; },
    async save() { const i = mockRows.findIndex((x) => x._id === this._id); mockRows[i] = this.toObject(); },
  });
  return {
    AuditLog: { create: async () => ({}) },
    SponsoredPlace: {
      find: jest.fn((f) => q(mockRows.filter((r) => match(r, f)))),
      findById: jest.fn(async (id) => { const r = mockRows.find((x) => x._id === String(id)); return r ? doc(r) : null; }),
      create: jest.fn(async (d) => {
        const r = { _id: `6560000000000000000000${String(mockNext++).padStart(2, '0')}`, active: true, rotation: 0, heightBoost: 3, ...d };
        mockRows.push(r);
        return doc(r);
      }),
      deleteOne: jest.fn(async ({ _id }) => {
        const i = mockRows.findIndex((x) => x._id === String(_id));
        if (i < 0) return { deletedCount: 0 };
        mockRows.splice(i, 1);
        return { deletedCount: 1 };
      }),
    },
    SponsoredPlaceStat: {
      bulkWrite: jest.fn(async (ops) => { mockBulk.push(...ops); return {}; }),
      aggregate: jest.fn(async () => []),
      find: jest.fn(() => q([])),
    },
  };
});

const svc = require('../src/services/sponsoredPlace.service');
const { customerRouter, adminRouter } = require('../src/routes/sponsoredPlaces.routes');
const { errorHandler } = require('../src/utils/errors');

const app = express();
app.use(express.json());
app.use('/customers/sponsored-places', customerRouter);
app.use('/admin/sponsored-places', adminRouter);
app.use(errorHandler);

const DAY = 86400000;
const base = () => ({
  name: 'Kontakt Home',
  logoUrl: 'https://api.example.com/app/news-images/abc',
  brandColor: '#e6194b',
  lat: 40.4093,
  lng: 49.8671,
  startAt: new Date(Date.now() - DAY).toISOString(),
  endAt: new Date(Date.now() + 30 * DAY).toISOString(),
  address: 'Nizami küç. 10',
  hours: 'Hər gün 10:00–22:00',
});

beforeEach(() => {
  mockRows.length = 0;
  mockBulk.length = 0;
  mockEmits.length = 0;
  mockRole = 'ADMIN';
  svc._resetForTests();
});

test('doğrulama: rəng, loqo, yer, tarix, kontur', () => {
  expect(() => svc.clean({ ...base(), brandColor: 'red' })).toThrow(svc.Invalid);
  expect(() => svc.clean({ ...base(), logoUrl: 'http://x' })).toThrow(/Loqo/);
  expect(svc.clean({ ...base(), logoUrl: '' }).logoUrl).toBe(''); // yalnız ad göstərilə bilər
  expect(() => svc.clean({ ...base(), lat: 0, lng: 0 })).toThrow(/yeri/);
  expect(() => svc.clean({ ...base(), endAt: base().startAt })).toThrow(/Bitmə/);
  expect(() => svc.clean({ ...base(), footprint: [[49.86, 40.40], [49.87, 40.40]] })).toThrow(/3–60/);
  const ok = svc.clean({ ...base(), footprint: [[49.86, 40.40], [49.87, 40.40], [49.87, 40.41]] });
  expect(ok.brandColor).toBe('#E6194B');
  expect(ok.footprint.coordinates[0]).toHaveLength(4); // halqa bağlanır
  expect(ok.location.coordinates).toEqual([49.8671, 40.4093]);
  expect(() => svc.clean({ ...base(), tint: 'qırmızı' })).toThrow(/Bina rəngi/);
  expect(svc.clean({ ...base(), tint: 'none', logoAspect: 3.5 })).toMatchObject({ tint: 'none', logoAspect: 3.5 });
  expect(svc.clean({ ...base(), showRoof: false, showPin: 0 })).toMatchObject({ showRoof: false, showPin: false, showSign: true, roofName: false, signName: true });
  expect(svc.clean({ ...base(), roofName: true, signName: false })).toMatchObject({ roofName: true, signName: false });
});

test('admin: yaradır, siyahıda status = running; müştəriyə daxili qeyd getmir', async () => {
  const r = await request(app).post('/admin/sponsored-places').send({ ...base(), note: 'müqavilə #12' });
  expect(r.status).toBe(201);
  const list = await request(app).get('/admin/sponsored-places');
  expect(list.body.data.items[0]).toMatchObject({ name: 'Kontakt Home', status: 'running', brandColor: '#E6194B' });

  mockRole = 'CUSTOMER';
  const c = await request(app).get('/customers/sponsored-places');
  expect(c.status).toBe(200);
  const item = c.body.data.items[0];
  expect(item).toMatchObject({ name: 'Kontakt Home', color: '#E6194B', lat: 40.4093, lng: 49.8671, addr: 'Nizami küç. 10', tint: 'brand', asp: 1, show: { roof: true, roofName: false, sign: true, signName: true, pin: true } });
  expect(JSON.stringify(c.body)).not.toContain('müqavilə');
});

test('müştəri: müddəti bitmiş / dayandırılmış məkan göstərilmir; ETag uyğun gəlirsə 304', async () => {
  await request(app).post('/admin/sponsored-places').send(base());
  await request(app).post('/admin/sponsored-places').send({ ...base(), name: 'Köhnə', startAt: new Date(Date.now() - 40 * DAY).toISOString(), endAt: new Date(Date.now() - DAY).toISOString() });
  const off = await request(app).post('/admin/sponsored-places').send({ ...base(), name: 'Dayanıb' });
  await request(app).patch(`/admin/sponsored-places/${off.body.data.item._id}`).send({ active: false });

  mockRole = 'CUSTOMER';
  const r = await request(app).get('/customers/sponsored-places');
  expect(r.body.data.items.map((i) => i.name)).toEqual(['Kontakt Home']);
  const r2 = await request(app).get('/customers/sponsored-places').set('If-None-Match', r.headers.etag);
  expect(r2.status).toBe(304);
});

test('admin dəyişəndə müştəri siyahısı dərhal yenilənir (keş təmizlənir)', async () => {
  const a = await request(app).post('/admin/sponsored-places').send(base());
  mockRole = 'CUSTOMER';
  const r1 = await request(app).get('/customers/sponsored-places');
  mockRole = 'ADMIN';
  await request(app).patch(`/admin/sponsored-places/${a.body.data.item._id}`).send({ brandColor: '#0055ff' });
  mockRole = 'CUSTOMER';
  const r2 = await request(app).get('/customers/sponsored-places');
  expect(r2.headers.etag).not.toBe(r1.headers.etag);
  expect(r2.body.data.items[0].color).toBe('#0055FF');
});

test('hadisələr: yalnız aktiv id-lər, yaddaşda toplanır, bir bulkWrite ilə yazılır', async () => {
  const a = await request(app).post('/admin/sponsored-places').send(base());
  const id = String(a.body.data.item._id);
  mockRole = 'CUSTOMER';
  const r = await request(app)
    .post('/customers/sponsored-places/events')
    .send({ events: [{ id, t: 'v' }, { id, t: 'v' }, { id, t: 't' }, { id, t: 'n' }, { id: '650000000000000000000099', t: 'v' }, { id, t: 'x' }] });
  expect(r.status).toBe(204);
  await svc.recordEvents([{ id, t: 'v' }]);
  expect(mockBulk).toHaveLength(0); // hələ yazılmayıb (toplanır)
  await svc.flush();
  expect(mockBulk).toHaveLength(1);
  expect(mockBulk[0].updateOne.update.$inc).toEqual({ views: 3, taps: 1, navs: 1 });
  expect(mockBulk[0].updateOne.filter.day).toBe(svc.dayOf());
  expect(mockBulk[0].updateOne.upsert).toBe(true);
});

test('hadisələr: bir sorğuda ən çox MAX_EVENTS', async () => {
  const a = await request(app).post('/admin/sponsored-places').send(base());
  const id = String(a.body.data.item._id);
  const many = Array.from({ length: 500 }, () => ({ id, t: 'v' }));
  const r = await svc.recordEvents(many);
  expect(r.accepted).toBe(svc.MAX_EVENTS);
});

test('müştəri admin route-una girə bilmir', async () => {
  mockRole = 'CUSTOMER';
  const r = await request(app).get('/admin/sponsored-places');
  expect(r.status).toBe(403);
});

test('səhv məlumat → 400 VALIDATION_ERROR (sahə adı ilə)', async () => {
  const r = await request(app).post('/admin/sponsored-places').send({ ...base(), brandColor: 'qırmızı' });
  expect(r.status).toBe(400);
  expect(r.body.error.code).toBe('VALIDATION_ERROR');
});

test('divar lövhəsi: şəkil yoxlanır, yalnız seçiləndə müştəriyə gedir, köhnə qeydlər dəyişmir', async () => {
  const art = '20.8.e6194b-ffffff.000005081000500080';
  const good = '20.8.e6194b-ffffff.000005080' + '050005081';
  expect(() => svc.clean({ ...base(), wallSign: true })).toThrow(/Divar/);
  expect(() => svc.clean({ ...base(), wallSign: true, wallArt: `${art}x` })).toThrow(svc.Invalid);
  expect(() => svc.clean({ ...base(), wallArt: '20.8.e6194b.' + '000005080'.repeat(901) })).toThrow(svc.Invalid);
  expect(() => svc.clean({ ...base(), wallPlate: 'qara' })).toThrow(/fonu/);
  expect(() => svc.clean({ ...base(), wallWidthM: 41 })).toThrow(/wallWidthM/);
  expect(() => svc.clean({ ...base(), wallSides: 3 })).toThrow(/divarda/);
  expect(svc.clean({ name: 'X' }, { partial: true })).toEqual({ name: 'X' });

  const id = (await request(app).post('/admin/sponsored-places').send(base())).body.data.item._id;
  const list = async () => { mockRole = 'CUSTOMER'; const r = await request(app).get('/customers/sponsored-places'); mockRole = 'ADMIN'; return r.body.data.items[0]; };
  expect(await list()).not.toHaveProperty('wall');
  const p = await request(app).patch(`/admin/sponsored-places/${id}`).send({ wallSign: true, wallArt: good, wallPlate: 'brand', wallSides: 4, wallWidthM: 12, wallBottomM: 3.5 });
  expect(p.status).toBe(200);
  expect(p.body.data.item).toMatchObject({ wallSign: true, wallArt: good, wallText: true });
  expect((await list()).wall).toEqual({ art: good, plate: 'brand', w: 12, z: 3.5, sides: 4 });
  await request(app).patch(`/admin/sponsored-places/${id}`).send({ wallSign: false });
  expect(await list()).not.toHaveProperty('wall');
});

test('Bakı günü: UTC 21:00 → növbəti gün', () => {
  expect(svc.dayOf(Date.UTC(2026, 11, 21, 21, 0))).toBe('2026-12-22');
  expect(svc.dayOf(Date.UTC(2026, 11, 21, 19, 59))).toBe('2026-12-21');
});

test('admin dəyişəndə müştərilərə bir hadisə gedir (ardıcıl redaktələr yığılır)', async () => {
  jest.useFakeTimers();
  try {
    const a = await request(app).post('/admin/sponsored-places').send(base());
    await request(app).patch(`/admin/sponsored-places/${a.body.data.item._id}`).send({ name: 'Yeni ad' });
    expect(mockEmits).toHaveLength(0);
    jest.advanceTimersByTime(svc.BROADCAST_DELAY_MS + 10);
    expect(mockEmits).toHaveLength(1);
    expect(mockEmits[0][0]).toBe('sponsored_places_changed');
  } finally {
    jest.useRealTimers();
  }
});
