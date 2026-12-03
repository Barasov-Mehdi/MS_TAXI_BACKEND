/** Küçə xətləri: evə klik → küçə avtomatik; "olduğum yer" küçə xəttindən. */
let mockLines = [];
let mockPlaces = [];

jest.mock('../src/models', () => ({
  StreetLine: {
    aggregate: jest.fn(async (pipeline) => {
      const g = pipeline[0].$geoNear;
      let rows = mockLines.filter((l) => l.distanceM <= g.maxDistance);
      if (g.query && g.query.name) rows = rows.filter((l) => new RegExp(g.query.name.$regex, 'i').test(l.name));
      return rows.sort((a, b) => a.distanceM - b.distanceM);
    }),
  },
  KnownPlace: {
    aggregate: jest.fn(async (pipeline) => {
      const g = pipeline[0].$geoNear;
      const kinds = (g.query && g.query.kind && g.query.kind.$in) || null;
      const needStreet = g.query && g.query.street;
      return mockPlaces
        .filter((p) => p.distanceM <= g.maxDistance && (!kinds || kinds.includes(p.kind)) && (!needStreet || p.street))
        .sort((a, b) => a.distanceM - b.distanceM);
    }),
    find: jest.fn(() => ({ select: () => ({ limit: () => ({ lean: async () => [] }) }) })),
  },
}));

const houses = require('../src/services/houseAdmin.service');
const places = require('../src/services/knownPlace.service');

const PT = { lat: 41.632, lng: 46.641 };

beforeEach(() => {
  mockLines = [];
  mockPlaces = [];
});

describe('evə klik → küçə', () => {
  test('ən yaxın küçə xətti birinci, eyni adlı parçalar bir dəfə', async () => {
    mockLines = [
      { name: 'Azadlıq küç.', address: 'Zaqatala', distanceM: 41 },
      { name: 'Aydın Muradov küç.', address: 'Zaqatala', distanceM: 12 },
      { name: 'Aydın Muradov küç.', address: 'Zaqatala', distanceM: 30 },
    ];
    const list = await houses.streetsNear(PT);
    expect(list.map((s) => s.name)).toEqual(['Aydın Muradov küç.', 'Azadlıq küç.']);
    expect(list[0].distanceM).toBe(12);
  });

  test('150 m-dən uzaq xətt götürülmür → köhnə üsula keçir (küçə nöqtələri / kəndlər)', async () => {
    mockLines = [{ name: 'Uzaq küç.', distanceM: 400 }];
    mockPlaces = [{ name: 'Car', kind: 'village', distanceM: 900 }];
    const list = await houses.streetsNear(PT);
    expect(list[0].name).toBe('Car');
  });

  test('ad yazılanda 15 km-ə qədər ada görə', async () => {
    mockLines = [{ name: 'Nizami küç.', distanceM: 3000 }, { name: 'Azadlıq küç.', distanceM: 20 }];
    const list = await houses.streetsNear({ ...PT, q: 'niza' });
    expect(list.map((s) => s.name)).toEqual(['Nizami küç.']);
  });
});

describe('"olduğum yer"', () => {
  test('ev / məkan yoxdursa küçə xətti (küçə nöqtəsindən üstün)', async () => {
    mockLines = [{ name: 'Aydın Muradov küç.', address: 'Zaqatala', distanceM: 15 }];
    mockPlaces = [{ name: 'Azadlıq küç.', kind: 'street', address: 'Zaqatala', distanceM: 60 }];
    const r = await places.reverse(PT);
    expect(r.label).toBe('Aydın Muradov küç.');
    expect(r.address).toBe('Aydın Muradov küç., Zaqatala');
  });

  test('yaxında ev varsa ev nömrəsi qalır', async () => {
    mockLines = [{ name: 'Aydın Muradov küç.', distanceM: 10 }];
    mockPlaces = [{ name: 'Aydın Muradov küç. 12', kind: 'address', distanceM: 8 }];
    const r = await places.reverse(PT);
    expect(r.label).toBe('Aydın Muradov küç. 12');
  });

  test('xətlər import olunmayıbsa köhnə qayda', async () => {
    mockPlaces = [{ name: 'Azadlıq küç.', kind: 'street', distanceM: 60 }];
    const r = await places.reverse(PT);
    expect(r.label).toBe('Azadlıq küç.');
  });
});

describe('admin-in yazdığı küçələr öyrənilir', () => {
  test('OSM-də olmayan küçə: yaxındakı evlərin küçəsi birinci', async () => {
    mockLines = [{ name: 'Azadlıq küç.', distanceM: 60 }];
    mockPlaces = [
      { kind: 'address', street: 'Çökək oba küç.', distanceM: 14 },
      { kind: 'address', street: 'Çökək oba küç.', distanceM: 25 },
    ];
    const list = await houses.streetsNear(PT);
    expect(list.map((s) => s.name)).toEqual(['Çökək oba küç.', 'Azadlıq küç.']);
    expect(list[0].distanceM).toBe(14);
  });

  test('eyni küçə həm xətt, həm evlərdən: bir dəfə, ən yaxın məsafə ilə', async () => {
    mockLines = [{ name: 'Aydın Muradov küç.', address: 'Zaqatala', distanceM: 30 }];
    mockPlaces = [{ kind: 'address', street: 'Aydın Muradov küç.', distanceM: 8 }];
    const list = await houses.streetsNear(PT);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Aydın Muradov küç.', distanceM: 8, address: 'Zaqatala' });
  });
});
