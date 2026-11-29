/** Öz ünvan bazası: OSM çevirmə qaydaları və axtarış sıralaması. */
const mockPlaces = [];

jest.mock('../src/models', () => {
  const matches = (doc, filter) =>
    doc.active !== false &&
    (filter.$and || []).every((c) => doc.tokens.some((t) => new RegExp(c.tokens.$regex).test(t)));
  const query = (rows) => {
    const q = {
      select: () => q,
      sort: () => q,
      limit: (n) => { rows = rows.slice(0, n); return q; },
      lean: async () => rows,
    };
    return q;
  };
  return {
    KnownPlace: {
      find: jest.fn((filter) => query(mockPlaces.filter((d) => matches(d, filter)))),
    },
  };
});

const { tokensOf, queryTokens, normalizeText } = require('../src/utils/placeText');
const osm = require('../src/utils/osmPlaces');
const svc = require('../src/services/knownPlace.service');

const place = (id, name, address, kind, lat, lng, extra = {}) => ({
  _id: id,
  name,
  address,
  kind,
  category: extra.category || '',
  location: { type: 'Point', coordinates: [lng, lat] },
  tokens: tokensOf(name, address, extra.words || ''),
  rank: extra.rank || 0,
  active: extra.active !== false,
});

beforeEach(() => {
  mockPlaces.length = 0;
  mockPlaces.push(
    place('a1', 'Zeytun Aptek', 'Heydər Əliyev prospekti 12, Zaqatala', 'poi', 41.632, 46.644, { category: 'pharmacy', words: 'aptek apteka', rank: 2 }),
    place('a2', 'Zeytun Aptek', 'Bakı', 'poi', 40.41, 49.868, { category: 'pharmacy', words: 'aptek apteka', rank: 2 }),
    place('h1', 'Zaqatala Mərkəzi Rayon Xəstəxanası', 'Zaqatala', 'poi', 41.633, 46.64, { words: 'xəstəxana', rank: 6 }),
    place('s1', 'Nizami küçəsi', 'Zaqatala', 'street', 41.632, 46.641),
    place('s2', 'Nizami küçəsi', 'Bakı', 'street', 40.38, 49.85),
    place('c1', 'Zaqatala', '', 'city', 41.6316, 46.6433, { rank: 14 }),
    place('x1', 'Köhnə Aptek', 'Zaqatala', 'poi', 41.63, 46.64, { words: 'aptek', active: false }),
  );
});

const ZAQATALA = { lat: 41.631, lng: 46.643 };

test('mətn sadələşdirilməsi: ə/ş/ç → latın, qısaltmalar açılır', () => {
  expect(normalizeText('Şəhid Əliyev küç.')).toBe('sehid eliyev kuc');
  expect(queryTokens('nizami küç')).toEqual(['nizami']);
  expect(queryTokens('xəst')).toEqual(['xestexana']);
});

test('"aptek" Zaqatalada → əvvəl yaxındakı aptek, deaktiv yer çıxmır', async () => {
  const r = await svc.search('aptek', ZAQATALA);
  expect(r.map((x) => x.id)).toEqual(['kp:a1', 'kp:a2']);
  expect(r[0]).toMatchObject({ title: 'Zeytun Aptek', provider: 'own', type: 'poi', lat: 41.632, lng: 46.644 });
  expect(r[0].distanceM).toBeLessThan(500);
});

test('hərf səhvsiz yazılmayıb ("xestexana") → tapılır', async () => {
  const r = await svc.search('xestexana', ZAQATALA);
  expect(r[0].id).toBe('kp:h1');
});

test('yarımçıq söz ("niza") → öz bölgəsindəki küçə birinci', async () => {
  const r = await svc.search('niza', ZAQATALA);
  expect(r[0]).toMatchObject({ id: 'kp:s1', type: 'street', subtitle: 'Zaqatala' });
});

test('boş / çox qısa sorğu → nəticə yoxdur', async () => {
  expect(await svc.search('', ZAQATALA)).toEqual([]);
  expect(await svc.search('a', null)).toEqual([]);
});

test('OSM: skamya, adsız yol, Azərbaycandan kənar yer götürülmür', () => {
  expect(osm.classify({ amenity: 'bench', name: 'X' })).toBeNull();
  expect(osm.classify({ highway: 'residential' }, { isWay: true })).toBeNull();
  expect(osm.classify({ highway: 'footway', name: 'Yol' }, { isWay: true })).toBeNull();
  expect(osm.inAz(55.75, 37.61)).toBe(false);
  expect(osm.classify({ amenity: 'pharmacy', name: 'Zeytun' })).toMatchObject({ kind: 'poi', category: 'pharmacy' });
  expect(osm.classify({ place: 'town', name: 'Zaqatala', population: '31000' })).toMatchObject({ kind: 'city' });
  expect(osm.classify({ 'addr:street': 'Nizami küçəsi', 'addr:housenumber': '5' })).toMatchObject({ kind: 'address' });
});

test('OSM: aptekin ünvanı və axtarış sözləri (kateqoriya adı ilə)', () => {
  const grid = osm.buildSettlementIndex([{ name: 'Zaqatala', place: 'town', lat: 41.6316, lng: 46.6433 }]);
  const f = {
    osmId: 'n3', name: 'Zeytun', lat: 41.632, lng: 46.644, kind: 'poi', category: 'pharmacy', rank: 2,
    tags: { amenity: 'pharmacy', name: 'Zeytun', 'addr:street': 'Nizami küçəsi', 'addr:housenumber': '12' },
  };
  const doc = osm.toKnownPlace(f, osm.buildAddress(f, osm.nearestSettlements(grid, f.lat, f.lng)));
  expect(doc.address).toBe('Nizami küçəsi 12, Zaqatala');
  expect(doc.tokens).toEqual(expect.arrayContaining(['zeytun', 'aptek', 'nizami', 'zaqatala']));
  expect(doc.location.coordinates).toEqual([46.644, 41.632]);
});

test('admin: koordinatsız və ya adsız yer qəbul edilmir', async () => {
  await expect(svc.adminCreate({ name: '', lat: 41, lng: 46 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(svc.adminCreate({ name: 'Kafe', lat: 'x', lng: 46 })).rejects.toMatchObject({ code: 'INVALID_LOCATION' });
});
