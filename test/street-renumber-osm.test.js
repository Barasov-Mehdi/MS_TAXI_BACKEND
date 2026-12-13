/**
 * Baza BOŞDUR: admin "Aydın Muradov küçəsi, Zilban" yazır → kənd, küçə və küçə boyu binalar OpenStreetMap-dən
 * (Overpass — burada saxta cavab) yüklənir, bazaya yazılır və evlər nömrələnir.
 * Qaraj / kiçik tövlə atılır, OSM-də real nömrəsi olan bina toxunulmur və onun nömrəsi təkrar verilmir.
 */
process.env.REGION_DATA_DIR = '/nonexistent-region-dir'; // bu testdə yalnız Overpass yolu yoxlanılır
const LAT = 41.63;
const LNG0 = 46.63;
const dLng = (m) => m / (111320 * Math.cos((LAT * Math.PI) / 180));
const dLat = (m) => m / 110540;
const ll = (x, y) => ({ lat: LAT + dLat(y), lon: LNG0 + dLng(x) });
/** x,y mərkəzli, w×h metrlik bina (qapalı çoxbucaqlı). */
const box = (x, y, w = 10, h = 10) => [ll(x - w / 2, y - h / 2), ll(x + w / 2, y - h / 2), ll(x + w / 2, y + h / 2), ll(x - w / 2, y + h / 2), ll(x - w / 2, y - h / 2)];

// ---- yaddaşda "baza"
const mockDb = { places: [], lines: [] };
const mockQueries = [];

jest.mock('../src/models', () => {
  const q = (rows) => {
    const o = { select: () => o, limit: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  const apply = (store, ops) => {
    ops.forEach(({ updateOne: { filter, update } }) => {
      const i = store.findIndex((d) => d.osmId === filter.osmId);
      if (i >= 0) {
        if (update.$set) Object.assign(store[i], update.$set);
      } else store.push({ _id: filter.osmId, osmId: filter.osmId, ...(update.$setOnInsert || {}), ...(update.$set || {}) });
    });
  };
  const reOf = (f) => new RegExp(f.$regex, f.$options);
  return {
    StreetLine: {
      find: jest.fn((f) => q(f.name ? mockDb.lines.filter((l) => reOf(f.name).test(l.name)) : mockDb.lines)),
      bulkWrite: jest.fn(async (ops) => apply(mockDb.lines, ops)),
    },
    KnownPlace: {
      find: jest.fn((f) => {
        if (f.$or) {
          const re = reOf(f.$or[0].street);
          return q(mockDb.places.filter((p) => p.kind === 'address' && (re.test(p.street || '') || re.test(p.name || ''))));
        }
        if (f.kind && f.kind.$in) return q(mockDb.places.filter((p) => f.kind.$in.includes(p.kind) && (!f.name || reOf(f.name).test(p.name))));
        return q(mockDb.places.filter((p) => p.kind === 'address' && p.active));
      }),
      findOne: jest.fn(() => {
        const o = { select: () => o, lean: () => Promise.resolve(mockDb.places.find((p) => p.kind === 'village') || null) };
        return o;
      }),
      bulkWrite: jest.fn(async (ops) => {
        if (ops[0] && ops[0].updateOne.update.$setOnInsert) apply(mockDb.places, ops);
        else {
          // nömrələmə yazısı: _id üzrə $set
          ops.forEach(({ updateOne: { filter, update } }) => Object.assign(mockDb.places.find((p) => p._id === filter._id), update.$set));
        }
      }),
    },
  };
});
jest.mock('../src/services/houseAdmin.service', () => ({ settlementName: jest.fn(async () => ['Zilban']), areaAt: jest.fn(async () => ({ village: 'Zilban', city: '' })), addressOf: ({ village, city }) => [village, city].filter(Boolean).join(', ') }));
jest.mock('../src/services/knownPlace.service', () => ({ forgetHouseTileAt: jest.fn(), clearSearchCache: jest.fn() }));

// ---- saxta Overpass
global.fetch = jest.fn(async (url, opts) => {
  const query = decodeURIComponent(String(opts.body).replace(/^data=/, ''));
  mockQueries.push(query);
  let elements = [];
  if (query.includes('node["place"')) {
    elements = [{ type: 'node', id: 1, lat: LAT, lon: LNG0 - dLng(300), tags: { place: 'village', name: 'Zilban' } }];
  } else if (query.includes('way["highway"]')) {
    elements = [
      { type: 'way', id: 10, tags: { highway: 'residential', name: 'Aydın Muradov küçəsi' }, geometry: [ll(0, 0), ll(150, 0)] },
      { type: 'way', id: 11, tags: { highway: 'residential', name: 'Aydın Muradov küçəsi' }, geometry: [ll(300, 0), ll(150, 0)] },
    ];
  } else if (query.includes('way["building"]')) {
    elements = [
      { type: 'way', id: 100, tags: { building: 'house' }, geometry: box(30, 20) },
      { type: 'way', id: 101, tags: { building: 'yes' }, geometry: box(120, 22) },
      { type: 'way', id: 102, tags: { building: 'yes', 'addr:housenumber': '5', 'addr:street': 'Aydın Muradov küçəsi' }, geometry: box(260, 18) },
      { type: 'way', id: 103, tags: { building: 'yes' }, geometry: box(40, -20) },
      { type: 'way', id: 104, tags: { building: 'yes' }, geometry: box(250, -20) },
      { type: 'way', id: 105, tags: { building: 'garage' }, geometry: box(140, -25) }, // qaraj — atılır
      { type: 'way', id: 106, tags: { building: 'yes' }, geometry: box(200, -22, 4, 4) }, // 16 m² tövlə — atılır
    ];
  }
  return { ok: true, json: async () => ({ elements }) };
});

const { renumberStreet } = require('../src/services/streetRenumber.service');

test('boş baza: küçə və binalar OSM-dən yüklənir, evlər nömrələnir', async () => {
  const r = await renumberStreet({ street: 'Aydın Muradov küçəsi', area: 'Zilban' });
  expect(r.notFound).toBeUndefined();
  expect(r.needChoice).toBe(false);
  expect(r.street.name).toBe('Aydın Muradov küçəsi');
  expect(r.osmNote).toMatch(/OpenStreetMap/);
  // Kənd və küçə bazaya yazıldı
  expect(mockDb.places.find((p) => p.kind === 'village').name).toBe('Zilban');
  expect(mockDb.lines).toHaveLength(2);
  // Qaraj və kiçik tövlə yoxdur; OSM nömrəli bina (5) toxunulmur
  expect(r.kept.map((k) => k.houseNumber)).toEqual(['5']);
  const byId = Object.fromEntries(r.houses.map((h) => [h.id, h.newNumber]));
  // Qərbdən (kənd tərəfi): şimal 1, 3 (5 tutulub → növbəti 7); cənub 2, 4
  expect(byId).toEqual({ 'auto:w100': '1', 'auto:w101': '3', 'auto:w103': '2', 'auto:w104': '4' });

  // Təsdiq: bazaya yazılır
  const a = await renumberStreet({ street: 'Aydın Muradov küçəsi', area: 'Zilban', apply: true });
  expect(a.applied).toBe(true);
  const h = mockDb.places.find((p) => p._id === 'auto:w101');
  expect(h).toMatchObject({ houseNumber: '3', name: 'Aydın Muradov küçəsi 3', estimated: false });
  // İkinci dəfə OSM-ə getmir (baza artıq doludur)
  const before = mockQueries.length;
  await renumberStreet({ street: 'Aydın Muradov küçəsi', area: 'Zilban' });
  expect(mockQueries.length).toBe(before);
});

test('kənd OSM-də yoxdursa — aydın mesaj', async () => {
  global.fetch.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ elements: [] }) }));
  const r = await renumberStreet({ street: 'Nizami küçəsi', area: 'Olmayankənd' });
  expect(r.notFound).toBe(true);
  expect(r.message).toMatch(/Olmayankənd/);
});
