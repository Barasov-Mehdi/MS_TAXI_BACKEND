/**
 * Baza BOŞDUR və Overpass 504 qaytarır: küçə, kənd və binalar backend-in öz rayon faylından
 * (scripts/data/regions/zaqatala.json + zaqatala-houses.jsonl — REAL məlumat) götürülür.
 */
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


global.fetch = jest.fn(async () => ({ ok: false, status: 504, json: async () => ({}) }));

const { renumberStreet } = require('../src/services/streetRenumber.service');

test('Overpass işləmir: "Aydın Muradov küçəsi, Zilban" yerli fayldan tapılır və nömrələnir', async () => {
  const r = await renumberStreet({ street: 'Aydın Muradov küçəsi', area: 'Zilban' });
  expect(r.notFound).toBeUndefined();
  expect(r.needChoice).toBe(false);
  expect(r.street.name).toBe('Aydın Muradov küç.');
  expect(r.osmNote).toMatch(/rayon faylı/);
  expect(global.fetch).not.toHaveBeenCalled();
  expect(r.counts.total).toBeGreaterThan(3);
  // Nömrələr təkrarlanmır
  const nums = r.houses.map((h) => h.newNumber);
  expect(new Set(nums).size).toBe(nums.length);
  // Kənd bazaya yazıldı, küçənin ünvanı "Zilban, Zaqatala"
  expect(mockDb.lines[0].address).toBe('Zilban, Zaqatala');
  // eslint-disable-next-line no-console
  console.log(`küçə ${r.street.lengthM} m, ${r.counts.total} ev:`, r.houses.slice(0, 12).map((h) => `${h.side}${h.newNumber}`).join(' '));
}, 60000);

test('rayon adı ilə də tapılır ("Zaqatala")', async () => {
  const r = await renumberStreet({ street: 'Fazil Muradov', area: 'Zaqatala' });
  expect(r.notFound).toBeUndefined();
  expect(r.street.name).toBe('Fazil Muradov küç.');
}, 60000);
