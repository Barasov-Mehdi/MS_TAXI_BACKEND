/**
 * Admin "Küçəni nömrələ": küçə boyu bütün evlər, adsız yol səhvi, başqa küçənin evləri, əl ilə verilmiş nömrələr.
 *
 * Ərazi (Zilban): "Aydın Muradov küçəsi" qərbdən şərqə düz xətt (lat 41.6300). Şimal tərəfdə 3 ev, cənubda 3 ev.
 * Biri əvvəlki idxalda səhvən "Zilban kəndi" yazılıb (yanında adsız cığır var idi). 90 m şimalda "Nizami küçəsi" —
 * onun yanındakı ev Aydın Muradov küçəsinə aid edilməməlidir. Admin bir evə əl ilə 3 nömrəsi verib.
 */
const LAT = 41.63;
const LNG0 = 46.63;
const dLng = (m) => m / (111320 * Math.cos((LAT * Math.PI) / 180));
const dLat = (m) => m / 110540;

const mockLines = [
  // İki parça, biri tərs istiqamətdə (OSM-də belə olur): birləşdirilməlidir
  { _id: 'l1', name: 'Aydın Muradov küçəsi', address: 'Zilban, Zaqatala', geometry: { type: 'LineString', coordinates: [[LNG0, LAT], [LNG0 + dLng(150), LAT]] } },
  { _id: 'l2', name: 'Aydın Muradov küçəsi', address: 'Zilban, Zaqatala', geometry: { type: 'LineString', coordinates: [[LNG0 + dLng(300), LAT], [LNG0 + dLng(150), LAT]] } },
  { _id: 'l3', name: 'Nizami küçəsi', address: 'Zilban, Zaqatala', geometry: { type: 'LineString', coordinates: [[LNG0, LAT + dLat(90)], [LNG0 + dLng(300), LAT + dLat(90)]] } },
];

const house = (id, x, y, extra = {}) => ({
  _id: id,
  kind: 'address',
  active: true,
  source: 'auto',
  estimated: true,
  street: 'Aydın Muradov küçəsi',
  houseNumber: '99',
  location: { type: 'Point', coordinates: [LNG0 + dLng(x), LAT + dLat(y)] },
  ...extra,
});

const mockHouses = [
  house('n1', 30, 20),
  house('n2', 120, 22, { street: 'Zilban kəndi', houseNumber: '17' }), // səhv yazılmış ev
  house('n3', 260, 18),
  house('s1', 40, -20),
  house('s2', 140, -25, { source: 'admin', estimated: undefined, houseNumber: '4' }), // admin əl ilə
  house('s3', 250, -20),
  house('far', 200, 65, { street: 'Nizami küçəsi', houseNumber: '8' }), // Nizami küçəsinə daha yaxındır
];

const mockWrites = [];
jest.mock('../src/models', () => {
  const q = (rows) => {
    const o = { select: () => o, limit: () => o, lean: async () => rows.map((r) => ({ ...r })) };
    return o;
  };
  return {
    StreetLine: {
      find: jest.fn((f) => {
        if (f.name && f.name.$regex) {
          const re = new RegExp(f.name.$regex, f.name.$options);
          return q(mockLines.filter((l) => re.test(l.name)));
        }
        return q(mockLines); // $geoIntersects: hamısı çərçivədədir
      }),
    },
    KnownPlace: {
      find: jest.fn(() => q(mockHouses)),
      findOne: jest.fn(() => {
        // Kənd mərkəzi küçənin QƏRB başına yaxındır → nömrələr qərbdən başlayır
        const o = { select: () => o, lean: () => Promise.resolve({ location: { coordinates: [LNG0 - dLng(50), LAT] } }) };
        return o;
      }),
      bulkWrite: jest.fn(async (ops) => {
        mockWrites.push(...ops);
        return {};
      }),
    },
  };
});
jest.mock('../src/services/houseAdmin.service', () => ({ settlementName: jest.fn(async () => ['Zilban', 'Zaqatala']), areaAt: jest.fn(async () => ({ village: 'Zilban', city: 'Zaqatala' })), addressOf: ({ village, city }) => [village, city].filter(Boolean).join(', ') }));
jest.mock('../src/services/osmStreetImport.service', () => ({
  TOTAL_BUDGET_MS: 1000,
  importStreetFromOsm: jest.fn(async () => ({ ways: 0, places: 0 })),
  importBuildingsAlong: jest.fn(async () => 0),
}));
jest.mock('../src/services/knownPlace.service', () => ({ forgetHouseTileAt: jest.fn(), clearSearchCache: jest.fn() }));

const { renumberStreet, coreTokens } = require('../src/services/streetRenumber.service');

const byId = (r) => Object.fromEntries(r.houses.map((h) => [h.id, h]));

describe('küçəni nömrələ', () => {
  beforeEach(() => {
    mockWrites.length = 0;
  });

  test('küçə adının qısa və fərqli yazılışları eyni küçədir', () => {
    expect(coreTokens('Aydın Muradov küçəsi')).toEqual(['aydin', 'muradov']);
    expect(coreTokens('A. Muradov küç.')).toEqual(['a', 'muradov']);
  });

  test('önbaxış: küçə boyu tək / cüt, səhv küçəli ev düzəlir, başqa küçənin evi və əl ilə nömrə toxunulmaz', async () => {
    const r = await renumberStreet({ fill: false, street: 'aydin muradov', area: 'Zilban' });
    expect(r.needChoice).toBe(false);
    expect(r.applied).toBe(false);
    expect(mockWrites).toHaveLength(0);
    const h = byId(r);
    // Nizami küçəsinin evi götürülmür
    expect(h.far).toBeUndefined();
    // Admin evi saxlanılır, onun "4" nömrəsi təkrar verilmir
    expect(h.s2).toBeUndefined();
    expect(r.kept.map((k) => k.id)).toEqual(['s2']);
    // Qərbdən şərqə: şimal (sol) 1, 3, 5; cənub (sağ) 2, 6 (4 tutulub)
    expect([h.n1.newNumber, h.n2.newNumber, h.n3.newNumber]).toEqual(['1', '3', '5']);
    expect([h.s1.newNumber, h.s3.newNumber]).toEqual(['2', '6']);
    // "Zilban kəndi" yazılmış ev indi bu küçədədir
    expect(h.n2.oldStreet).toBe('Zilban kəndi');
    expect(r.counts.wrongStreetFixed).toBe(1);
  });

  test('əks istiqamət və ardıcıl nömrələmə', async () => {
    const r = await renumberStreet({ fill: false, street: 'Aydın Muradov küçəsi', reverse: true, scheme: 'sequential' });
    const h = byId(r);
    // Şərqdən başlayır: s3(250) / n3(260) əvvəl, 4 tutulub → atlanır
    const order = r.houses.map((x) => x.newNumber);
    expect(order).toEqual(['1', '2', '3', '5', '6']);
    expect(Number(h.n1.newNumber)).toBeGreaterThan(Number(h.n3.newNumber));
  });

  test('işarəsi götürülən evlər nömrələnmir və yazılmır, qalanlar ardıcıl nömrələnir', async () => {
    const r = await renumberStreet({ fill: false, street: 'Aydın Muradov küçəsi', excludeIds: ['n2'] });
    const h = byId(r);
    expect(h.n2).toBeUndefined();
    expect(r.excluded.map((x) => x.id)).toEqual(['n2']);
    expect(r.counts.excluded).toBe(1);
    // Şimal: n1 = 1, n3 = 3 (n2 çıxarıldı — boşluq qalmır)
    expect([h.n1.newNumber, h.n3.newNumber]).toEqual(['1', '3']);
    const a = await renumberStreet({ fill: false, street: 'Aydın Muradov küçəsi', excludeIds: ['n2'], apply: true });
    expect(a.applied).toBe(true);
    expect(mockWrites.map((op) => op.updateOne.filter._id)).not.toContain('n2');
    expect(mockWrites).toHaveLength(4);
  });

  test('tətbiq: bazaya yazılır, ev təsdiqlənmiş olur', async () => {
    const r = await renumberStreet({ fill: false, street: 'Aydın Muradov küçəsi', apply: true });
    expect(r.applied).toBe(true);
    expect(mockWrites).toHaveLength(5);
    const w = mockWrites.find((op) => op.updateOne.filter._id === 'n2').updateOne.update.$set;
    expect(w).toMatchObject({ street: 'Aydın Muradov küçəsi', houseNumber: '3', name: 'Aydın Muradov küçəsi 3', estimated: false, edited: true });
  });

  test('küçə tapılmadı: xəta yox, notFound + təkliflər', async () => {
    const r = await renumberStreet({ fill: false, street: 'Olmayan küçə' });
    expect(r.notFound).toBe(true);
  });
});
