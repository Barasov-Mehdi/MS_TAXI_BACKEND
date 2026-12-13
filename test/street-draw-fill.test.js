/**
 * "Küçə" rejimi — küçəni xəritədə çəkmək, REAL Zaqatala məlumatı ilə (Yuxarı Tala):
 *  - baza boşdur: küçə boyu bütün binalar (yerli xəritə faylları) önbaxışda görünür, tətbiqdə yeni ev kimi yazılır;
 *  - admin-in yazdığı şəhər / kənd ünvana düşür;
 *  - həyətdəki kiçik tikililər nömrələnmir;
 *  - əl ilə əlavə olunan ev toxunulmur, köhnə avtomatik nömrə (edited: true) yenidən verilir;
 *  - gizlədilmiş bina geri gəlmir; çəkilmiş küçə StreetLine kimi yadda qalır.
 */
const mockState = { existing: [], hiddenOsm: new Set(), writes: [], hidden: [], lines: [], deleted: [] };
jest.mock('../src/models', () => {
  const q = (rows) => {
    const o = { select: () => o, limit: () => o, lean: async () => rows };
    return o;
  };
  return {
    StreetLine: {
      find: jest.fn(() => q([])),
      deleteMany: jest.fn(async (f) => mockState.deleted.push(f)),
      create: jest.fn(async (d) => mockState.lines.push(d)),
    },
    KnownPlace: {
      find: jest.fn((f) => {
        if (f.osmId && f.osmId.$in) return q(f.osmId.$in.filter((id) => mockState.hiddenOsm.has(id)).map((osmId) => ({ osmId })));
        if (f.kind && f.kind.$in) return q([]);
        return q(mockState.existing);
      }),
      findOne: jest.fn(() => {
        const o = { select: () => o, lean: () => Promise.resolve(null) };
        return o;
      }),
      bulkWrite: jest.fn(async (ops) => mockState.writes.push(...ops)),
      updateMany: jest.fn(async (f) => mockState.hidden.push(f)),
    },
  };
});
jest.mock('../src/services/houseAdmin.service', () => ({
  settlementName: jest.fn(async () => []),
  areaAt: jest.fn(async () => ({ village: 'Səhv kənd', city: 'Zaqatala' })),
  addressOf: ({ village, city }) => [village, city].filter(Boolean).join(', '),
}));
jest.mock('../src/services/osmStreetImport.service', () => ({
  TOTAL_BUDGET_MS: 1000,
  importStreetFromOsm: jest.fn(async () => ({ ways: 0, places: 0 })),
  importBuildingsAlong: jest.fn(async () => {
    throw new Error('yerli məlumat olanda OSM-dən yüklənməməlidir');
  }),
}));
jest.mock('../src/services/knownPlace.service', () => ({ forgetHouseTileAt: jest.fn(), clearSearchCache: jest.fn() }));

const localOsm = require('../src/services/localOsm.service');
const { renumberStreet } = require('../src/services/streetRenumber.service');

// Yuxarı Tala-da binası ən çox olan adlı küçə — admin onu xəritədə "çəkir"
let LINE;
let NAME;
beforeAll(async () => {
  const c = [46.666107, 41.623385];
  const d = 0.02;
  const data = await localOsm.areaData([c[0] - d, c[1] - d, c[0] + d, c[1] + d]);
  const counts = new Map();
  data.buildings.forEach((b) => b.street && counts.set(b.street, (counts.get(b.street) || 0) + 1));
  const streets = data.streets.filter((s) => s.lines.some((l) => l.length >= 3));
  streets.sort((a, b) => b.lines.flat().length - a.lines.flat().length);
  const s = streets[0];
  NAME = s.name;
  LINE = s.lines.reduce((a, l) => (l.length > a.length ? l : a), []);
}, 120000);

beforeEach(() => {
  mockState.existing = [];
  mockState.hiddenOsm = new Set();
  mockState.writes = [];
  mockState.hidden = [];
  mockState.lines = [];
  mockState.deleted = [];
});

test('baza boşdur: çəkilmiş küçə boyu binalar nömrələnir, ünvan admin-in yazdığıdır', async () => {
  const r = await renumberStreet({ street: 'Test küçəsi', line: LINE, city: 'Zaqatala', village: 'Yuxarı Tala' });
  expect(r.street.drawn).toBe(true);
  expect(r.counts.total).toBeGreaterThan(3);
  expect(r.counts.fresh).toBe(r.counts.total);
  expect(r.houses.every((h) => h.id.startsWith('b:'))).toBe(true);
  expect(r.area).toEqual({ village: 'Yuxarı Tala', city: 'Zaqatala' });
  // eslint-disable-next-line no-console
  console.log(`${NAME}: ${r.counts.total} ev, ${r.counts.small} kiçik tikili`);

  const a = await renumberStreet({ street: 'Test küçəsi', line: LINE, city: 'Zaqatala', village: 'Yuxarı Tala', apply: true });
  expect(a.applied).toBe(true);
  const ins = mockState.writes.filter((op) => op.updateOne.upsert && op.updateOne.update.$set);
  expect(ins.length).toBe(r.counts.total);
  const w = ins[0].updateOne.update.$set;
  expect(w.address).toBe('Yuxarı Tala, Zaqatala');
  expect(w.village).toBe('Yuxarı Tala');
  expect(w.city).toBe('Zaqatala');
  expect(w.numberedBy).toBe('street');
  // Çəkilmiş küçə yadda qalır (köhnə çəkilmiş variant əvəz olunur)
  expect(mockState.lines).toHaveLength(1);
  expect(mockState.lines[0].name).toBe('Test küçəsi');
  expect(mockState.deleted).toHaveLength(1);
}, 120000);

test('kiçik tikili nömrələnmir; "Bu evdir" deyiləndə nömrələnir', async () => {
  const r = await renumberStreet({ street: 'Test küçəsi', line: LINE, maxDistanceM: 120 });
  const off = await renumberStreet({ street: 'Test küçəsi', line: LINE, maxDistanceM: 120, skipSmall: false });
  expect(off.counts.small).toBe(0);
  if (!r.counts.small) return; // bu küçədə kiçik tikili yoxdur
  expect(off.counts.total).toBe(r.counts.total + r.counts.small);
  const one = r.small[0].id;
  const inc = await renumberStreet({ street: 'Test küçəsi', line: LINE, maxDistanceM: 120, includeIds: [one] });
  expect(inc.houses.map((h) => h.id)).toContain(one);
}, 120000);

test('əl ilə əlavə olunan qalır, köhnə avtomatik nömrə yenidən verilir, gizli bina gəlmir, kiçik tikilinin nömrəsi gizlədilir', async () => {
  const base = await renumberStreet({ street: 'Test küçəsi', line: LINE, maxDistanceM: 120 });
  const [h1, h2, h3] = base.houses;
  const osmOf = (id) => id.replace(/^b:/, '');
  mockState.existing = [
    // köhnə zip-in avtomatik nömrəsi (edited: true, estimated: false)
    { _id: 'old', osmId: `auto:${osmOf(h1.id)}`, kind: 'address', active: true, source: 'auto', edited: true, estimated: false, street: 'Səhv küçə', houseNumber: '99', location: { coordinates: [h1.lng, h1.lat] } },
    // əl ilə əlavə olunan
    { _id: 'mine', kind: 'address', active: true, source: 'admin', street: 'Test küçəsi', houseNumber: '1', location: { coordinates: [h3.lng, h3.lat] } },
  ];
  if (base.small.length) {
    const s = base.small[0];
    mockState.existing.push({ _id: 'shed', osmId: `auto:${osmOf(s.id)}`, kind: 'address', active: true, source: 'auto', edited: true, estimated: false, street: 'X', houseNumber: '5', location: { coordinates: [s.lng, s.lat] } });
  }
  mockState.hiddenOsm = new Set([`auto:${osmOf(h2.id)}`]);
  const r = await renumberStreet({ street: 'Test küçəsi', line: LINE, maxDistanceM: 120, apply: true });
  const ids = r.houses.map((h) => h.id);
  expect(ids).toContain('old');
  expect(ids).not.toContain(h2.id); // gizli
  expect(r.kept.map((k) => k.id)).toContain('mine');
  expect(r.houses.map((h) => h.newNumber)).not.toContain('1'); // əl ilə verilmiş nömrə təkrarlanmır
  const w = mockState.writes.find((op) => op.updateOne.filter._id === 'old').updateOne.update.$set;
  expect(w.street).toBe('Test küçəsi');
  expect(w.numberedBy).toBe('street');
  if (base.small.length) expect(mockState.hidden.some((f) => f._id.$in.includes('shed'))).toBe(true);
}, 120000);
