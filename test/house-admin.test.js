/** Admin "Ev nömrələri": əlavə, təkrar yoxlaması, düzəliş, sahə siyahısı. */
const mockDocs = [];
let mockId = 0;

jest.mock('../src/models', () => {
  const near = (doc, c) => {
    const [[lng, lat], rad] = c;
    const [dl, da] = doc.location.coordinates;
    const R = 6378100;
    const d = Math.hypot((dl - lng) * Math.cos((lat * Math.PI) / 180), da - lat) * (Math.PI / 180) * R;
    return d <= rad * R;
  };
  const inBox = (doc, geom) => {
    const ring = geom.coordinates[0];
    const [lng, lat] = doc.location.coordinates;
    return lng >= ring[0][0] && lng <= ring[1][0] && lat >= ring[0][1] && lat <= ring[2][1];
  };
  const match = (doc, f) => {
    if (f.active !== undefined && doc.active !== f.active) return false;
    if (f.houseNumber !== undefined && doc.houseNumber !== f.houseNumber) return false;
    if (f.$or && !(typeof doc.houseNumber === 'string' || doc.kind === 'address')) return false;
    const g = f.location && f.location.$geoWithin;
    if (g && g.$centerSphere && !near(doc, g.$centerSphere)) return false;
    if (g && g.$geometry && !inBox(doc, g.$geometry)) return false;
    return true;
  };
  const q = (rows) => {
    const o = { select: () => o, limit: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  const wrap = (doc) => ({
    ...doc,
    async save() {
      const i = mockDocs.findIndex((d) => d._id === this._id);
      const { save, toObject, ...plain } = this;
      mockDocs[i] = plain;
      return this;
    },
    toObject() {
      const { save, toObject, ...plain } = this;
      return plain;
    },
  });
  return {
    KnownPlace: {
      find: jest.fn((f) => q(mockDocs.filter((d) => match(d, f)))),
      findById: jest.fn(async (id) => {
        const d = mockDocs.find((x) => x._id === id);
        return d ? wrap({ ...d }) : null;
      }),
      create: jest.fn(async (doc) => {
        mockId += 1;
        const saved = { ...doc, _id: `65a00000000000000000000${mockId}`.slice(-24) };
        mockDocs.push(saved);
        return wrap({ ...saved });
      }),
      aggregate: jest.fn(async () => [{ name: 'Zaqatala', kind: 'city', distanceM: 800 }]),
    },
  };
});

const svc = require('../src/services/houseAdmin.service');

beforeEach(() => {
  mockDocs.length = 0;
  mockId = 0;
});

test('ev əlavə olunur: ad "Küçə Nömrə", alt sətir şəhər, axtarış sözləri', async () => {
  const h = await svc.createHouse({ street: 'Nizami küçəsi', houseNumber: '12a', lat: 41.632, lng: 46.641 });
  expect(h.houseNumber).toBe('12A');
  expect(h.street).toBe('Nizami küçəsi');
  expect(mockDocs[0].name).toBe('Nizami küçəsi 12A');
  expect(mockDocs[0].address).toBe('Zaqatala');
  expect(mockDocs[0].kind).toBe('address');
  expect(mockDocs[0].tokens).toEqual(expect.arrayContaining(['nizami', '12a', 'zaqatala']));
});

test('eyni küçədə eyni nömrə yaxında varsa 409', async () => {
  await svc.createHouse({ street: 'Nizami küçəsi', houseNumber: '12', lat: 41.632, lng: 46.641 });
  await expect(svc.createHouse({ street: 'Nizami küçəsi', houseNumber: '12', lat: 41.6322, lng: 46.6412 }))
    .rejects.toMatchObject({ code: 'HOUSE_EXISTS', status: 409 });
  // başqa küçədə eyni nömrə — olar
  await expect(svc.createHouse({ street: 'Azadlıq küçəsi', houseNumber: '12', lat: 41.6322, lng: 46.6412 })).resolves.toBeTruthy();
});

test('yanlış nömrə və küçəsiz ev qəbul olunmur', async () => {
  await expect(svc.createHouse({ street: 'Nizami', houseNumber: 'abc', lat: 41.6, lng: 46.6 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(svc.createHouse({ street: '', houseNumber: '5', lat: 41.6, lng: 46.6 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(svc.createHouse({ street: 'Nizami', houseNumber: '5' })).rejects.toMatchObject({ code: 'INVALID_LOCATION' });
});

test('düzəliş: nömrə dəyişir, ad yenilənir; OSM evi "redaktə edilib" olur', async () => {
  mockDocs.push({
    _id: '65a000000000000000000099', kind: 'address', source: 'osm', active: true, name: 'Nizami küçəsi 3',
    address: 'Zaqatala', location: { type: 'Point', coordinates: [46.641, 41.632] }, tokens: [],
  });
  const h = await svc.updateHouse('65a000000000000000000099', { houseNumber: '5' });
  expect(h.houseNumber).toBe('5');
  const doc = mockDocs.find((d) => d._id === '65a000000000000000000099');
  expect(doc.name).toBe('Nizami küçəsi 5');
  expect(doc.street).toBe('Nizami küçəsi'); // köhnə importdan addan çıxarılıb
  expect(doc.edited).toBe(true);
});

test('məkanın (aptek) adı nömrə dəyişəndə saxlanılır', async () => {
  mockDocs.push({
    _id: '65a000000000000000000098', kind: 'poi', source: 'osm', active: true, name: 'Zeytun Aptek',
    street: 'Nizami küçəsi', houseNumber: '7', address: 'Zaqatala',
    location: { type: 'Point', coordinates: [46.641, 41.632] }, tokens: ['zeytun', 'aptek'],
  });
  await svc.updateHouse('65a000000000000000000098', { houseNumber: '9' });
  const doc = mockDocs.find((d) => d._id === '65a000000000000000000098');
  expect(doc.name).toBe('Zeytun Aptek');
  expect(doc.houseNumber).toBe('9');
  expect(doc.tokens).toEqual(expect.arrayContaining(['zeytun', 'aptek', '9']));
});

test('sahə siyahısı: çox böyük sahə rədd olunur', async () => {
  await expect(svc.housesInBox({ minLat: 41, minLng: 46, maxLat: 42, maxLng: 47 })).rejects.toMatchObject({ code: 'AREA_TOO_LARGE' });
  await svc.createHouse({ street: 'Nizami küçəsi', houseNumber: '1', lat: 41.632, lng: 46.641 });
  const r = await svc.housesInBox({ minLat: 41.62, minLng: 46.63, maxLat: 41.64, maxLng: 46.65 });
  expect(r.houses).toHaveLength(1);
  expect(r.houses[0]).toMatchObject({ houseNumber: '1', street: 'Nizami küçəsi', active: true });
});
