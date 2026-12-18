/**
 * Xəritə / canlı izləmə təkmilləşdirmələri (Dekabr 2026):
 *  - server tərəfi GPS sıçrayış süzgəci (location.service isSpike)
 *  - canlı konum yalnız aktiv və HƏMİN sürücüyə aid sifarişin müştərisinə (isTrackable)
 *  - OSRM dövrə açarı (circuit breaker) və eyni marşrutun paralel sorğularının birləşdirilməsi (route.service)
 */
const loc = require('../src/services/location.service');
const route = require('../src/services/route.service');

const BAKU = [49.8671, 40.4093]; // [lng, lat]
const fix = (lat, lng, tsMs) => ({ latitude: lat, longitude: lng, ts: new Date(tsMs) });

describe('GPS sıçrayış süzgəci (server)', () => {
  beforeEach(() => loc._resetSpikes());

  test('normal hərəkət (3 san-də 40 m) qəbul olunur', () => {
    expect(loc._isSpike('d1', BAKU, 1000, fix(40.4093 + 0.00036, 49.8671, 4000))).toBe(false);
  });

  test('2 san-də 1 km tullanma rədd olunur, sonra yaxın nöqtə normal', () => {
    expect(loc._isSpike('d1', BAKU, 1000, fix(40.4183, 49.8671, 3000))).toBe(true);
    expect(loc._isSpike('d1', BAKU, 1000, fix(40.40935, 49.8671, 3500))).toBe(false);
  });

  test('ardıcıl ölçmələr yeni yeri təsdiqləyirsə üçüncüdə qəbul olunur (sürücü ilişib qalmır)', () => {
    const far = (t) => fix(40.4183, 49.8671, t);
    expect(loc._isSpike('d1', BAKU, 1000, far(3000))).toBe(true);
    expect(loc._isSpike('d1', BAKU, 1000, far(4000))).toBe(true);
    expect(loc._isSpike('d1', BAKU, 1000, far(5000))).toBe(false);
  });

  test('uzun fasilədən sonra (tunel, GPS itməsi) uzaq nöqtə qəbul olunur', () => {
    // 2 dəq-də 1 km ≈ 8 m/san — real sürət
    expect(loc._isSpike('d1', BAKU, 0, fix(40.4183, 49.8671, 120000))).toBe(false);
  });

  test('əvvəlki konum yoxdursa qəbul olunur', () => {
    expect(loc._isSpike('d1', null, null, fix(40.4, 49.8, 1000))).toBe(false);
    expect(loc._isSpike('d1', [0, 0], 1000, fix(40.4, 49.8, 2000))).toBe(false);
  });
});

describe('canlı konum kimə göndərilir', () => {
  const driver = { _id: 'D1' };
  test('aktiv statuslar', () => {
    ['DRIVER_ASSIGNED', 'DRIVER_ON_THE_WAY', 'DRIVER_ARRIVED', 'TRIP_STARTED'].forEach((status) => {
      expect(loc._isTrackable({ status, driverId: 'D1' }, driver)).toBe(true);
    });
  });
  test('bitmiş / ləğv olunmuş sifarişə göndərilmir', () => {
    ['COMPLETED', 'CANCELLED', 'EXPIRED', 'SEARCHING_DRIVER'].forEach((status) => {
      expect(loc._isTrackable({ status, driverId: 'D1' }, driver)).toBe(false);
    });
  });
  test('sifariş başqa sürücüyə keçibsə (qəbul edib imtina) əvvəlki sürücünün konumu getmir', () => {
    expect(loc._isTrackable({ status: 'DRIVER_ON_THE_WAY', driverId: 'D2' }, driver)).toBe(false);
  });
  test('driverId sahəsi olmayan köhnə keş qeydi yalnız statusla yoxlanılır', () => {
    expect(loc._isTrackable({ status: 'TRIP_STARTED' }, driver)).toBe(true);
    expect(loc._isTrackable(null, driver)).toBe(false);
  });
});

describe('route.service: dövrə açarı və paralel sorğular', () => {
  const P = [{ lat: 40.4093, lng: 49.8671 }, { lat: 40.3777, lng: 49.8531 }];
  const okJson = (body) => ({ status: 200, json: async () => ({ code: 'Ok', ...body }) });
  const ROUTE = { routes: [{ distance: 1000, duration: 120, geometry: { type: 'LineString', coordinates: [[49.8671, 40.4093], [49.8531, 40.3777]] }, legs: [] }] };
  let origFetch;
  beforeEach(() => {
    origFetch = global.fetch;
    process.env.OSRM_URL = 'http://osrm:5000';
    process.env.MAPBOX_TOKEN = 'pk.test';
    process.env.OSRM_BREAKER_FAILS = '2';
    process.env.OSRM_BREAKER_OPEN_MS = '60000';
    route.clearCache();
    route._resetBudget();
  });
  afterEach(() => {
    global.fetch = origFetch;
    delete process.env.OSRM_URL;
    delete process.env.MAPBOX_TOKEN;
    delete process.env.OSRM_BREAKER_FAILS;
    delete process.env.OSRM_BREAKER_OPEN_MS;
    route.clearCache();
  });

  test('OSRM ardıcıl düşəndə müvəqqəti soruşulmur — birbaşa Mapbox (gözləmə yoxdur)', async () => {
    const calls = [];
    global.fetch = jest.fn(async (url) => {
      calls.push(String(url));
      if (String(url).startsWith('http://osrm')) throw new Error('down');
      return okJson(ROUTE);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await route.directions(P, {});
    await route.directions([P[0], { lat: 40.38, lng: 49.85 }], {});
    const osrmBefore = calls.filter((u) => u.startsWith('http://osrm')).length;
    expect(osrmBefore).toBe(2);
    const r = await route.directions([P[0], { lat: 40.39, lng: 49.84 }], {});
    expect(r.source).toBe('mapbox');
    expect(calls.filter((u) => u.startsWith('http://osrm')).length).toBe(osrmBefore); // açar açıqdır
    expect(route.getStats().osrmBreakerOpen).toBe(true);
    warn.mockRestore();
  });

  test('eyni marşrut eyni anda 5 dəfə soruşulanda OSRM-ə 1 sorğu gedir', async () => {
    let n = 0;
    global.fetch = jest.fn(async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 20));
      return okJson(ROUTE);
    });
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => route.directions(P, {})));
    expect(n).toBe(1);
    rs.forEach((r) => expect(r.source).toBe('osrm'));
  });

  test('səhv koordinat (NaN, aralıqdan kənar) sorğu göndərmir', async () => {
    global.fetch = jest.fn();
    expect(await route.directions([{ lat: NaN, lng: 1 }, P[1]], {})).toBeNull();
    expect(await route.directions([{ lat: 120, lng: 1 }, P[1]], {})).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Heroku 503 bir dəfə təkrarlanır', async () => {
    const seq = [{ status: 503, json: async () => null }, okJson(ROUTE)];
    global.fetch = jest.fn(async () => seq.shift());
    const r = await route.directions(P, {});
    expect(r.source).toBe('osrm');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('yenidən qoşulanda son konum (lastLocationPayload)', () => {
  const { Driver } = require('../src/models');
  test('bitmiş sifariş üçün null', async () => {
    expect(await loc.lastLocationPayload({ _id: 'o', driverId: 'd', status: 'COMPLETED' })).toBeNull();
    expect(await loc.lastLocationPayload({ _id: 'o', status: 'DRIVER_ARRIVED' })).toBeNull();
  });
  test('Mongo-dakı son konum (Redis yoxdur) — fixAgeMs və timestamp ilə', async () => {
    const fixAt = Date.now() - 4000;
    const spy = jest.spyOn(Driver, 'findById').mockReturnValue({
      select: () => ({ lean: async () => ({
        location: { coordinates: [49.86, 40.40] },
        locationMeta: { heading: 90, speed: 8, accuracy: 6, timestamp: new Date(fixAt) },
        locationFixAt: new Date(fixAt),
      }) }),
    });
    const p = await loc.lastLocationPayload({ _id: 'o1', driverId: 'd1', status: 'TRIP_STARTED' });
    expect(p).toMatchObject({ orderId: 'o1', latitude: 40.40, longitude: 49.86, heading: 90, status: 'TRIP_STARTED', snapshot: true });
    expect(p.fixAgeMs).toBeGreaterThanOrEqual(3900);
    spy.mockRestore();
  });
});

describe('növbəli sifariş: məsafə CANLI konumla (E2E-də tapılan xəta)', () => {
  const matching = require('../src/services/matching.service');
  const live = require('../src/services/liveLocation.service');
  const { Order } = require('../src/models');
  afterEach(() => jest.restoreAllMocks());
  const DEST = { lat: 41.6516, lng: 46.6433 };

  test('Mongo-da köhnə konum (1.2 km), Redis-də təzə (400 m) → 400 m hesablanır', async () => {
    jest.spyOn(Order, 'findById').mockReturnValue({ lean: async () => ({ status: 'TRIP_STARTED', destination: { coordinates: [DEST.lng, DEST.lat] } }) });
    jest.spyOn(live, 'ready').mockReturnValue(true);
    jest.spyOn(live, 'get').mockResolvedValue({ lat: DEST.lat - 400 / 111320, lng: DEST.lng });
    const driver = { _id: 'd1', currentOrderId: 'o1', location: { coordinates: [DEST.lng, DEST.lat - 1200 / 111320] } };
    const d = await matching.distanceToCurrentDestination(driver);
    expect(d).toBeGreaterThan(380);
    expect(d).toBeLessThan(420);
  });

  test('Redis yoxdursa Mongo konumu istifadə olunur', async () => {
    jest.spyOn(Order, 'findById').mockReturnValue({ lean: async () => ({ status: 'TRIP_STARTED', destination: { coordinates: [DEST.lng, DEST.lat] } }) });
    jest.spyOn(live, 'ready').mockReturnValue(false);
    const driver = { _id: 'd1', currentOrderId: 'o1', location: { coordinates: [DEST.lng, DEST.lat - 1200 / 111320] } };
    const d = await matching.distanceToCurrentDestination(driver);
    expect(d).toBeGreaterThan(1150);
  });
});

describe('ayar keşi bütün serverlərdə silinir (dəyişiklik axını)', () => {
  const settings = require('../src/services/settings.service');
  const { SystemSetting } = require('../src/models');
  afterEach(() => { settings.stopWatch(); jest.restoreAllMocks(); });

  test('SystemSetting dəyişəndə keş silinir, axın qırılanda yenidən açılır', async () => {
    const EventEmitter = require('events');
    const streams = [];
    jest.spyOn(SystemSetting, 'watch').mockImplementation(() => { const s = new EventEmitter(); s.close = jest.fn(); streams.push(s); return s; });
    const find = jest.spyOn(SystemSetting, 'find').mockReturnValue({ lean: async () => [{ key: 'mapProvider', value: 'mapbox' }] });
    settings.startWatch();
    expect((await settings.getSettings()).mapProvider).toBe('mapbox');
    find.mockReturnValue({ lean: async () => [{ key: 'mapProvider', value: 'maplibre' }] });
    expect((await settings.getSettings()).mapProvider).toBe('mapbox'); // keşdən
    streams[0].emit('change', {});
    expect((await settings.getSettings()).mapProvider).toBe('maplibre'); // dərhal
    jest.useFakeTimers();
    streams[0].emit('error', new Error('x'));
    jest.advanceTimersByTime(5100);
    jest.useRealTimers();
    expect(streams.length).toBe(2);
  });
});
