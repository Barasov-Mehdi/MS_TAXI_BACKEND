/**
 * "Evə gedirəm" avtomatik söndürmə (Dekabr 2026):
 *  - vaxt limiti (destinationFilterMaxHours, default 3 saat) — dispatch dərhal, planlayıcı DB-dən silir
 *  - GPS ilə hədəfə çatma (destinationFilterArriveMeters, default 500 m)
 */
const df = require('../src/services/destinationFilter.service');
const { fitsDestinationFilter } = require('../src/services/matching.service');

const HOME = { lat: 41.6340, lng: 46.6430 }; // Zaqatala
const ST = { destinationFilterEnabled: true, destinationFilterMinProgressPct: 20, destinationFilterMaxHours: 3, destinationFilterArriveMeters: 500 };
const north = (m) => ({ lat: HOME.lat + m / 111000, lng: HOME.lng });
const HOUR = 3600 * 1000;

describe('vaxt limiti', () => {
  test('3 saatdan az — aktiv, çox — vaxtı keçib', () => {
    const now = Date.now();
    expect(df.isActive({ ...HOME, setAt: new Date(now - 2 * HOUR) }, ST, now)).toBe(true);
    expect(df.isExpired({ ...HOME, setAt: new Date(now - 3.1 * HOUR) }, ST, now)).toBe(true);
    expect(df.isActive({ ...HOME, setAt: new Date(now - 3.1 * HOUR) }, ST, now)).toBe(false);
  });

  test('admin ayarı: 1 saat', () => {
    const now = Date.now();
    expect(df.isExpired({ ...HOME, setAt: new Date(now - 1.5 * HOUR) }, { ...ST, destinationFilterMaxHours: 1 }, now)).toBe(true);
  });

  test('dispatch: vaxtı keçmiş filtr sifarişləri süzmür', () => {
    const far = north(10000);
    const driver = { location: { coordinates: [far.lng, far.lat] }, destinationFilter: { ...HOME, setAt: new Date(Date.now() - 4 * HOUR) } };
    const awayFromHome = north(20000); // evdən uzaqlaşdıran sifariş
    expect(fitsDestinationFilter(driver, awayFromHome, ST)).toBe(true);
    driver.destinationFilter.setAt = new Date(Date.now() - HOUR);
    expect(fitsDestinationFilter(driver, awayFromHome, ST)).toBe(false);
  });
});

describe('GPS ilə hədəfə çatma', () => {
  test('500 m daxilində — çatıb, kənarda — yox', () => {
    const f = { ...HOME, setAt: new Date(), startDistM: 8000 };
    const at = north(300);
    const away = north(900);
    expect(df.hasArrived(f, ST, at.lat, at.lng)).toBe(true);
    expect(df.hasArrived(f, ST, away.lat, away.lng)).toBe(false);
  });

  test('filtr evin yanında açılıbsa GPS qaydası işləmir (dərhal sönməsin)', () => {
    const f = { ...HOME, setAt: new Date(), startDistM: 400 };
    const at = north(100);
    expect(df.hasArrived(f, ST, at.lat, at.lng)).toBe(false);
  });

  test('başlanğıc məsafəsi bilinmirsə qayda adi işləyir', () => {
    const at = north(100);
    expect(df.hasArrived({ ...HOME, setAt: new Date() }, ST, at.lat, at.lng)).toBe(true);
  });
});

describe('planlayıcı (runOnce)', () => {
  const { Driver } = require('../src/models');
  const emitter = require('../src/websocket/emitter');
  const live = require('../src/services/liveLocation.service');
  const settings = require('../src/services/settings.service');
  afterEach(() => jest.restoreAllMocks());

  function mockDrivers(list) {
    jest.spyOn(settings, 'getSettings').mockResolvedValue(ST);
    jest.spyOn(live, 'ready').mockReturnValue(false);
    jest.spyOn(Driver, 'find').mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => list }) }) });
    const upd = jest.spyOn(Driver, 'updateOne').mockResolvedValue({ modifiedCount: 1 });
    const sent = jest.spyOn(emitter, 'toDriver').mockImplementation(() => {});
    return { upd, sent };
  }

  test('vaxtı keçən söndürülür (EXPIRED), GPS ilə çatan söndürülür (ARRIVED), qalanına toxunulmur', async () => {
    const now = Date.now();
    const atHome = north(200);
    const onWay = north(6000);
    const { upd, sent } = mockDrivers([
      { _id: 'd1', destinationFilter: { ...HOME, setAt: new Date(now - 5 * HOUR), startDistM: 9000 }, location: { coordinates: [onWay.lng, onWay.lat] } },
      { _id: 'd2', destinationFilter: { ...HOME, setAt: new Date(now - HOUR), startDistM: 9000 }, location: { coordinates: [atHome.lng, atHome.lat] } },
      { _id: 'd3', destinationFilter: { ...HOME, setAt: new Date(now - HOUR), startDistM: 9000 }, location: { coordinates: [onWay.lng, onWay.lat] } },
    ]);
    const r = await df.runOnce(now);
    expect(r).toEqual({ checked: 3, expired: 1, arrived: 1 });
    expect(upd).toHaveBeenCalledTimes(2);
    expect(sent).toHaveBeenCalledWith('d1', 'destination_filter_changed', { destinationFilter: null, reason: 'EXPIRED' });
    expect(sent).toHaveBeenCalledWith('d2', 'destination_filter_changed', { destinationFilter: null, reason: 'ARRIVED' });
  });

  test('sürücü bu arada filtri yenidən qurubsa (yeniləmə 0 sənəd) bildiriş getmir', async () => {
    const { upd, sent } = mockDrivers([
      { _id: 'd1', destinationFilter: { ...HOME, setAt: new Date(Date.now() - 5 * HOUR) }, location: null },
    ]);
    upd.mockResolvedValue({ modifiedCount: 0 });
    const r = await df.runOnce();
    expect(r.expired).toBe(0);
    expect(sent).not.toHaveBeenCalled();
  });
});
