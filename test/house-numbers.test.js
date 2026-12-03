/** Xəritədə ev nömrələri: OSM çevirmə, kafel sorğusu, "küçə + nömrə" təxmini axtarış. */
const mockRows = [];
const mockFinds = [];

jest.mock('../src/models', () => {
  const query = (rows) => {
    const q = {
      select: () => q,
      sort: () => q,
      limit: (n) => { rows = rows.slice(0, n); return q; },
      lean: async () => rows,
    };
    return q;
  };
  const tokenMatch = (doc, filter) =>
    (filter.$and || []).every((c) => doc.tokens.some((t) => new RegExp(c.tokens.$regex).test(t)));
  return {
    KnownPlace: {
      find: jest.fn((filter) => {
        mockFinds.push(filter);
        let rows = mockRows.filter((d) => d.active !== false);
        if (filter.kind) rows = rows.filter((d) => d.kind === filter.kind);
        if (filter.$and) rows = rows.filter((d) => tokenMatch(d, filter));
        if (filter.$or) rows = rows.filter((d) => typeof d.houseNumber === 'string' || d.kind === 'address');
        if (filter.location && filter.location.$geoWithin && filter.location.$geoWithin.$geometry) {
          const ring = filter.location.$geoWithin.$geometry.coordinates[0];
          const lngs = ring.map((p) => p[0]);
          const lats = ring.map((p) => p[1]);
          rows = rows.filter((d) => {
            const [lng, lat] = d.location.coordinates;
            return lng >= Math.min(...lngs) && lng <= Math.max(...lngs) && lat >= Math.min(...lats) && lat <= Math.max(...lats);
          });
        }
        return query(rows);
      }),
      aggregate: jest.fn(async () => []),
    },
  };
});

const { tokensOf } = require('../src/utils/placeText');
const osm = require('../src/utils/osmPlaces');
const svc = require('../src/services/knownPlace.service');

const row = (id, name, kind, lat, lng, extra = {}) => ({
  _id: id,
  name,
  address: extra.address || 'Zaqatala',
  kind,
  category: '',
  location: { type: 'Point', coordinates: [lng, lat] },
  tokens: tokensOf(name, extra.address || 'Zaqatala'),
  rank: 0,
  active: extra.active !== false,
  houseNumber: extra.houseNumber,
  street: extra.street,
});

const ZAQATALA = { lat: 41.631, lng: 46.643 };

beforeEach(() => {
  mockRows.length = 0;
  mockFinds.length = 0;
});

describe('OSM → ev nömrəsi', () => {
  test('küçəli ev: houseNumber və street yazılır', () => {
    const tags = { 'addr:street': 'Nizami küçəsi', 'addr:housenumber': '12A', building: 'house' };
    const cls = osm.classify(tags, { isWay: true });
    expect(cls.kind).toBe('address');
    const name = osm.displayName(tags, cls.kind);
    expect(name).toBe('Nizami küçəsi 12A');
    const kp = osm.toKnownPlace({ osmId: 'w1', name, lat: 41.63, lng: 46.64, tags, ...cls }, 'Zaqatala');
    expect(kp.houseNumber).toBe('12A');
    expect(kp.street).toBe('Nizami küçəsi');
  });

  test('kənd evi (addr:place) də ünvan olur', () => {
    const tags = { 'addr:place': 'Car', 'addr:housenumber': '7' };
    const cls = osm.classify(tags);
    expect(cls && cls.kind).toBe('address');
    expect(osm.displayName(tags, 'address')).toBe('Car 7');
  });

  test('nömrəsiz yerdə sahələr boş qalır', () => {
    const tags = { amenity: 'pharmacy', name: 'Zeytun Aptek' };
    const cls = osm.classify(tags);
    const kp = osm.toKnownPlace({ osmId: 'n2', name: 'Zeytun Aptek', lat: 41.63, lng: 46.64, tags, ...cls }, '');
    expect(kp.houseNumber).toBeUndefined();
    expect(kp.street).toBeUndefined();
  });

  test('köhnə importda addan nömrə çıxarılır', () => {
    expect(osm.houseNumberFromName('Nizami küçəsi 12')).toBe('12');
    expect(osm.houseNumberFromName('Aptek, Nizami küçəsi 12A')).toBe('12A');
    expect(osm.houseNumberFromName('Azadlıq prospekti 45/3')).toBe('45/3');
    expect(osm.houseNumberFromName('Nizami küçəsi')).toBe('');
  });
});

describe('kafel', () => {
  test('yalnız z = 15 qəbul olunur', () => {
    expect(svc.validTile(14, 1, 1)).toBeNull();
    expect(svc.validTile(15, -1, 1)).toBeNull();
    expect(svc.validTile(15, 'a', 1)).toBeNull();
  });

  test('Azərbaycandan kənar kafel bazaya getmir', async () => {
    const t = svc.validTile(15, 0, 0);
    expect(t.empty).toBe(true);
    const data = await svc.houseNumbersInTile(t);
    expect(data.features).toEqual([]);
    expect(mockFinds.length).toBe(0);
  });

  test('kafeldəki evlər nömrə ilə qaytarılır, təkrar və nömrəsizlər atılır', async () => {
    // Zaqatala mərkəzini əhatə edən kafel
    const n = 2 ** 15;
    const x = Math.floor(((46.643 + 180) / 360) * n);
    const rad = (41.631 * Math.PI) / 180;
    const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
    const b = svc.tileBounds(15, x, y);
    const midLat = (b.minLat + b.maxLat) / 2;
    const midLng = (b.minLng + b.maxLng) / 2;
    mockRows.push(
      row('h1', 'Nizami küçəsi 12', 'address', midLat, midLng, { houseNumber: '12', street: 'Nizami küçəsi' }),
      row('h1b', 'Nizami küçəsi 12', 'address', midLat + 0.00001, midLng, { houseNumber: '12', street: 'Nizami küçəsi' }), // eyni ev (bina)
      row('h2', 'Nizami küçəsi 14', 'address', midLat + 0.0005, midLng), // köhnə import: nömrə addan
      row('h3', 'Nizami küçəsi', 'address', midLat, midLng + 0.0005), // nömrə yoxdur
      row('h4', 'Uzaq küçə 1', 'address', b.maxLat + 0.01, midLng, { houseNumber: '1' }), // kafeldən kənar
    );
    const data = await svc.houseNumbersInTile(svc.validTile(15, x, y));
    const nums = data.features.map((f) => f.properties.n).sort();
    expect(nums).toEqual(['12', '14']);
    expect(data.features[0].geometry.type).toBe('Point');
    expect(data.features.find((f) => f.properties.n === '12').properties.s).toBe('Nizami küçəsi');
  });
});

describe('"küçə + ev nömrəsi" axtarışı', () => {
  test('bazada ev yoxdursa küçə nömrə ilə təxmini təklif olunur', async () => {
    mockRows.push(row('s1', 'Nizami küçəsi', 'street', 41.632, 46.641));
    const res = await svc.search('Nizami 12', ZAQATALA);
    expect(res.length).toBe(1);
    expect(res[0].title).toBe('Nizami küçəsi 12');
    expect(res[0].approximate).toBe(true);
    expect(res[0].houseNumber).toBe('12');
    expect(res[0].score).toBeLessThan(55); // tətbiq Mapbox-u da soruşsun
  });

  test('ev bazada varsa təxmini nəticə əlavə olunmur', async () => {
    mockRows.push(
      row('s1', 'Nizami küçəsi', 'street', 41.632, 46.641),
      row('h1', 'Nizami küçəsi 12', 'address', 41.6321, 46.6412, { houseNumber: '12' }),
    );
    const res = await svc.search('Nizami 12', ZAQATALA);
    expect(res[0].title).toBe('Nizami küçəsi 12');
    expect(res[0].approximate).toBeUndefined();
    expect(res.some((r) => r.approximate)).toBe(false);
  });

  test('yalnız rəqəm yazılanda təxmini küçə axtarılmır', async () => {
    mockRows.push(row('s1', 'Nizami küçəsi', 'street', 41.632, 46.641));
    const res = await svc.search('12', ZAQATALA);
    expect(res).toEqual([]);
  });
});

describe('ortaq axtarış (/geo/search)', () => {
  test('poi=1: yalnız məkanlar, təxmini küçə əlavə olunmur', async () => {
    mockRows.push(
      row('p1', 'Zeytun Aptek', 'poi', 41.632, 46.644),
      row('s1', 'Zeytun küçəsi', 'street', 41.633, 46.645),
    );
    const res = await svc.search('zeytun 5', ZAQATALA, { kinds: ['poi'] });
    expect(res.every((r) => r.type === 'poi')).toBe(true);
    expect(res.some((r) => r.approximate)).toBe(false);
  });

  test('keşli axtarış: ikinci sorğu bazaya getmir, məsafə dəqiq nöqtəyə görə', async () => {
    mockRows.push(row('s1', 'Nizami küçəsi', 'street', 41.632, 46.641));
    const a = await svc.searchCached('nizami', { lat: 41.6311, lng: 46.6431 });
    const calls = mockFinds.length;
    const b = await svc.searchCached('Nizami', { lat: 41.6349, lng: 46.6449 });
    expect(mockFinds.length).toBe(calls);
    expect(a[0].title).toBe('Nizami küçəsi');
    expect(b[0].distanceM).not.toBe(a[0].distanceM);
  });
});
