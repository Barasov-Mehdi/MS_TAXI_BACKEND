/**
 * Rəqabət hazırlığı düzəlişləri:
 *  #1 yol vaxtı (ETA) ilə sürücü seçimi — eta.service + matching.rankByRoadEta
 *  #2 SMS qoruması — smsGuard (gündəlik/dəqiqəlik limitlər) + Play Integrity (integrity.service, middleware)
 *  #3 server marşrutu: OSRM əvvəl, Mapbox ehtiyat — route.service
 *  #4 tarif: son zolaqdan sonra km haqqı — pricing.priceFromBands
 */
const ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ENV };
  jest.restoreAllMocks();
});

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

// ---------------------------------------------------------------- #1 ETA
describe('eta.service', () => {
  const eta = require('../src/services/eta.service');
  beforeEach(() => eta.reset());

  test('provayder seçimi: OSRM_URL varsa osrm, yoxsa off; mapbox yalnız açıq seçimlə', () => {
    delete process.env.OSRM_URL;
    delete process.env.ETA_PROVIDER;
    expect(eta.provider()).toBe(null);
    process.env.OSRM_URL = 'http://osrm:5000/';
    expect(eta.provider()).toBe('osrm');
    process.env.ETA_PROVIDER = 'off';
    expect(eta.provider()).toBe(null);
    process.env.ETA_PROVIDER = 'mapbox';
    process.env.MAPBOX_TOKEN = 'pk.x';
    expect(eta.provider()).toBe('mapbox');
  });

  test('OSRM table URL: götürmə nöqtəsi təyinat (0), sürücülər mənbə', () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    const url = eta.buildUrl('osrm', [{ lat: 41.6, lng: 46.6 }, { lat: 41.61, lng: 46.61 }, { lat: 41.62, lng: 46.62 }], 2);
    expect(url).toBe('http://osrm:5000/table/v1/driving/46.600000,41.600000;46.610000,41.610000;46.620000,41.620000?sources=1;2&destinations=0&annotations=duration,distance');
  });

  test('matris cavabı oxunur və keşlənir', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(okJson({ code: 'Ok', durations: [[300], [90]], distances: [[4200], [800]] }));
    const pickup = { lat: 41.63, lng: 46.64 };
    const origins = [{ lat: 41.64, lng: 46.65 }, { lat: 41.631, lng: 46.641 }];
    const r = await eta.durationsToPickup(origins, pickup);
    expect(r).toEqual([{ durationSec: 300, distanceM: 4200 }, { durationSec: 90, distanceM: 800 }]);
    const again = await eta.durationsToPickup(origins, pickup);
    expect(again).toEqual(r);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('yol tapılmayan sürücü üçün null; xətada null (dispatch gözləmir)', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(okJson({ code: 'Ok', durations: [[null], [60]], distances: [[null], [500]] }));
    const r = await eta.durationsToPickup([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }], { lat: 3, lng: 3 });
    expect(r[0]).toBe(null);
    expect(r[1].durationSec).toBe(60);

    global.fetch.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await eta.durationsToPickup([{ lat: 5, lng: 5 }], { lat: 6, lng: 6 })).toBe(null);
  });

  test('ardıcıl 3 xətadan sonra 30 san sorğu atılmır (circuit breaker)', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await eta.durationsToPickup([{ lat: 10 + i, lng: 10 }], { lat: 1, lng: 1 });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await eta.durationsToPickup([{ lat: 20, lng: 20 }], { lat: 1, lng: 1 })).toBe(null);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(eta.getStats().breakerOpen).toBe(true);
  });
});

describe('matching.rankByRoadEta', () => {
  const eta = require('../src/services/eta.service');
  const { rankByRoadEta } = require('../src/services/matching.service');
  const cand = (id, lat, lng, dist, busy = false) => ({
    driver: { _id: id, location: { coordinates: [lng, lat] } },
    distanceMeters: dist,
    hasActiveOrder: busy,
  });
  beforeEach(() => eta.reset());

  test('kuş uçuşu yaxın, amma yolla uzaq sürücü geri düşür; məşğul sürücü sonda qalır', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    // A: 700 m kuş uçuşu, çayın o tayı → 9 dəq; B: 1.5 km, eyni sahildə → 3 dəq
    jest.spyOn(global, 'fetch').mockResolvedValue(okJson({ code: 'Ok', durations: [[540], [180]], distances: [[6200], [1900]] }));
    const list = [cand('A', 41.64, 46.65, 700), cand('B', 41.62, 46.63, 1500), cand('Q', 41.63, 46.64, 300, true)];
    const ranked = await rankByRoadEta(list, 41.63, 46.64);
    expect(ranked.map((c) => c.driver._id)).toEqual(['B', 'A', 'Q']);
    expect(ranked[0].etaSeconds).toBe(180);
    expect(ranked[0].roadDistanceMeters).toBe(1900);
  });

  test('ETA söndürülübsə və ya xəta olarsa sıra dəyişmir', async () => {
    delete process.env.OSRM_URL;
    delete process.env.ETA_PROVIDER;
    const list = [cand('A', 1, 1, 100), cand('B', 2, 2, 200)];
    expect((await rankByRoadEta(list, 0, 0)).map((c) => c.driver._id)).toEqual(['A', 'B']);

    process.env.OSRM_URL = 'http://osrm:5000';
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
    expect((await rankByRoadEta(list, 0, 0)).map((c) => c.driver._id)).toEqual(['A', 'B']);
  });

  test('ETA_MAX_PICKUP_SECONDS: çox uzaq sürücü ETA-lı digərlərindən sonra', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    process.env.ETA_MAX_PICKUP_SECONDS = '600';
    jest.spyOn(global, 'fetch').mockResolvedValue(okJson({ code: 'Ok', durations: [[200], [900], [400]], distances: [[1], [2], [3]] }));
    const list = [cand('A', 1, 1, 100), cand('B', 2, 2, 200), cand('C', 3, 3, 300)];
    expect((await rankByRoadEta(list, 0, 0)).map((c) => c.driver._id)).toEqual(['A', 'C', 'B']);
  });
});

// ---------------------------------------------------------------- #3 server marşrutu
describe('route.service', () => {
  const route = require('../src/services/route.service');
  beforeEach(() => route.clearCache());
  const pts = [{ lat: 41.6, lng: 46.6 }, { lat: 41.7, lng: 46.7 }];

  test('OSRM əvvəl soruşulur (Mapbox çağırılmır)', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    process.env.MAPBOX_TOKEN = 'pk.x';
    const f = jest.spyOn(global, 'fetch').mockResolvedValue(okJson({ code: 'Ok', routes: [{ distance: 15234, duration: 1260 }] }));
    const r = await route.routeMetrics(pts);
    expect(r).toEqual({ distanceMeters: 15234, durationMin: 21, source: 'osrm' });
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toContain('http://osrm:5000/route/v1/driving/');
  });

  test('OSRM cavab vermirsə Mapbox ehtiyatdır; ROUTE_MAPBOX_FALLBACK=false → null', async () => {
    process.env.OSRM_URL = 'http://osrm:5000';
    process.env.MAPBOX_TOKEN = 'pk.x';
    const f = jest.spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(okJson({ routes: [{ distance: 1000, duration: 120 }] }));
    expect((await route.routeMetrics(pts)).source).toBe('mapbox');
    expect(String(f.mock.calls[1][0])).toContain('api.mapbox.com');

    route.clearCache();
    process.env.ROUTE_MAPBOX_FALLBACK = 'false';
    f.mockReset().mockRejectedValue(new Error('down'));
    expect(await route.routeMetrics(pts)).toBe(null);
  });
});

// ---------------------------------------------------------------- #4 tarif
describe('pricing.priceFromBands: son zolaqdan sonra km haqqı', () => {
  const { priceFromBands } = require('../src/services/pricing.service');
  const bands = [
    { fromKm: 0, toKm: 1, fareMinor: 120 },
    { fromKm: 1, toKm: 5, fareMinor: 280 },
  ];

  test('perKmMinor yoxdursa köhnə davranış (geri uyğunluq)', () => {
    expect(priceFromBands(3, { bands })).toBe(280);
    expect(priceFromBands(40, { bands })).toBe(280);
  });

  test('perKmMinor varsa 5 km-dən sonrakı hər km əlavə olunur', () => {
    const rule = { bands, perKmMinor: 50 };
    expect(priceFromBands(4.9, rule)).toBe(280);
    expect(priceFromBands(5, rule)).toBe(280);
    expect(priceFromBands(10, rule)).toBe(280 + 250);
    expect(priceFromBands(40, rule)).toBe(280 + 1750);
  });
});

// ---------------------------------------------------------------- #2 Play Integrity
describe('integrity.service', () => {
  const integrity = require('../src/services/integrity.service');
  const crypto = require('crypto');
  beforeEach(() => integrity.reset());

  test('nonce: nömrənin son 9 rəqəmi, formatdan asılı deyil (Kotlin ilə eyni)', () => {
    const expected = crypto.createHash('sha256').update('baras-sms:501234567').digest('base64url');
    expect(integrity.nonceFor('+994501234567')).toBe(expected);
    expect(integrity.nonceFor('050 123 45 67')).toBe(expected);
    expect(expected).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  const good = (phone, extra = {}) => ({
    requestDetails: { requestPackageName: 'com.barastaxi', nonce: integrity.nonceFor(phone), timestampMillis: String(Date.now()) },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
    ...extra,
  });

  test('düzgün token keçir; saxta tətbiq / emulyator / başqa nömrə / köhnə token keçmir', () => {
    const phone = '+994501234567';
    const opts = { pkg: 'com.barastaxi', expectedNonce: integrity.nonceFor(phone) };
    expect(integrity.judge(good(phone), opts)).toEqual({ ok: true });
    expect(integrity.judge(good(phone, { appIntegrity: { appRecognitionVerdict: 'UNRECOGNIZED_VERSION' } }), opts).reason).toBe('APP_UNRECOGNIZED_VERSION');
    expect(integrity.judge(good(phone, { deviceIntegrity: { deviceRecognitionVerdict: [] } }), opts).reason).toBe('DEVICE_NOT_TRUSTED');
    expect(integrity.judge(good('+994509999999'), opts).reason).toBe('NONCE_MISMATCH');
    const old = good(phone);
    old.requestDetails.timestampMillis = String(Date.now() - 60 * 60 * 1000);
    expect(integrity.judge(old, opts).reason).toBe('TOKEN_EXPIRED');
    expect(integrity.judge(good(phone), { ...opts, pkg: 'com.barasdrivers' }).reason).toBe('PACKAGE_MISMATCH');
  });

  test('verify: token yoxdur / tanınmayan paket / açar yoxdur (infra)', async () => {
    ['PLAY_INTEGRITY_SERVICE_ACCOUNT_B64', 'PLAY_INTEGRITY_SERVICE_ACCOUNT', 'FIREBASE_SERVICE_ACCOUNT_B64', 'FIREBASE_SERVICE_ACCOUNT',
      'FIREBASE_DRIVER_SERVICE_ACCOUNT_B64', 'FIREBASE_CUSTOMER_SERVICE_ACCOUNT_B64'].forEach((k) => delete process.env[k]);
    expect((await integrity.verify({ token: '', pkg: 'com.barastaxi', phone: '+994501234567' })).reason).toBe('MISSING_TOKEN');
    expect((await integrity.verify({ token: 't1', pkg: 'com.evil', phone: '+994501234567' })).reason).toBe('UNKNOWN_PACKAGE');
    const r = await integrity.verify({ token: 't2', pkg: 'com.barastaxi', phone: '+994501234567' });
    expect(r).toMatchObject({ ok: false, infra: true, reason: 'NO_SERVICE_ACCOUNT' });
  });

  test('verify: Google OAuth + decode axını, eyni token təkrar istifadə olunmur', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = { client_email: 'x@y.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    // Heroku-dakı kimi: mövcud Firebase dəyişənində DÜZ JSON (base64 deyil)
    delete process.env.PLAY_INTEGRITY_SERVICE_ACCOUNT_B64;
    process.env.FIREBASE_DRIVER_SERVICE_ACCOUNT_B64 = JSON.stringify(sa);
    const phone = '+994501234567';
    const f = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('oauth2')) return okJson({ access_token: 'at', expires_in: 3600 });
      return okJson({ tokenPayloadExternal: good(phone) });
    });
    expect(await integrity.verify({ token: 'tok', pkg: 'com.barastaxi', phone })).toEqual({ ok: true });
    expect(String(f.mock.calls[1][0])).toBe('https://playintegrity.googleapis.com/v1/com.barastaxi:decodeIntegrityToken');
    expect((await integrity.verify({ token: 'tok', pkg: 'com.barastaxi', phone })).reason).toBe('TOKEN_REUSED');
  });
});

describe('middleware/integrity rejimləri', () => {
  const integrity = require('../src/services/integrity.service');
  const { requireIntegrity } = require('../src/middleware/integrity');
  const run = async (mw) => {
    const req = { method: 'POST', originalUrl: '/auth/otp/request', ip: '1.2.3.4', body: { phone: '+994501234567' }, get: () => '' };
    let arg = 'not-called';
    await mw(req, {}, (e) => { arg = e; });
    return arg;
  };

  test('off → yoxlanılmır; monitor → buraxılır; enforce → 403; enforce + infra xətası → buraxılır (fail-open)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PLAY_INTEGRITY_MODE = 'off';
    const spy = jest.spyOn(integrity, 'verify');
    expect(await run(requireIntegrity())).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();

    spy.mockResolvedValue({ ok: false, reason: 'MISSING_TOKEN' });
    process.env.PLAY_INTEGRITY_MODE = 'monitor';
    expect(await run(requireIntegrity())).toBeUndefined();

    process.env.PLAY_INTEGRITY_MODE = 'enforce';
    const err = await run(requireIntegrity());
    expect(err).toMatchObject({ code: 'INTEGRITY_FAILED', status: 403 });

    spy.mockResolvedValue({ ok: false, reason: 'DECODE_HTTP_503', infra: true });
    expect(await run(requireIntegrity())).toBeUndefined();
    process.env.PLAY_INTEGRITY_FAIL_OPEN = 'false';
    expect(await run(requireIntegrity())).toMatchObject({ code: 'INTEGRITY_FAILED' });
  });
});

// ---------------------------------------------------------------- #2 SMS limitləri
describe('smsGuard', () => {
  const mongoose = require('mongoose');
  let store;
  beforeEach(() => {
    store = new Map();
    jest.spyOn(mongoose.connection, 'collection').mockReturnValue({
      createIndex: async () => 'ok',
      findOneAndUpdate: async ({ _id }, update) => {
        const doc = store.get(_id) || { _id, n: 0, ...(update.$setOnInsert || {}) };
        doc.n += update.$inc.n;
        store.set(_id, doc);
        return doc;
      },
      findOne: async ({ _id }) => store.get(_id) || null,
    });
  });
  const guard = () => {
    jest.isolateModules(() => {});
    return require('../src/services/smsGuard.service');
  };

  test('nömrə üzrə gündəlik limit', async () => {
    process.env.SMS_PHONE_DAILY_LIMIT = '2';
    const g = guard();
    await g.check('+994501234567', '1.1.1.1');
    await g.check('+994501234567', '1.1.1.2');
    await expect(g.check('+994501234567', '1.1.1.3')).rejects.toMatchObject({ code: 'SMS_LIMIT', status: 429, details: { scope: 'phone' } });
    await expect(g.check('+994507654321', '1.1.1.4')).resolves.toBeUndefined();
  });

  test('IP üzrə gündəlik limit (çox nömrəyə bir IP-dən) və allowlist', async () => {
    process.env.SMS_IP_DAILY_LIMIT = '3';
    const g = guard();
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await g.check(`+99450000000${i}`, '9.9.9.9');
    }
    await expect(g.check('+994500000009', '9.9.9.9')).rejects.toMatchObject({ details: { scope: 'ip' } });
    process.env.SMS_IP_ALLOWLIST = '9.9.9.9';
    await expect(g.check('+994500000008', '9.9.9.9')).resolves.toBeUndefined();
  });

  test('sistem üzrə gündəlik tavan (paylanmış bot hücumu) xəbərdarlıq ilə', async () => {
    process.env.SMS_DAILY_LIMIT = '5';
    process.env.SMS_MINUTE_LIMIT = '1000';
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const g = guard();
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await g.check(`+99455000000${i}`, `10.0.0.${i}`);
    }
    await expect(g.check('+994550000009', '10.0.0.9')).rejects.toMatchObject({ details: { scope: 'global' } });
    expect(err.mock.calls.some((c) => String(c[0]).includes('GÜNDƏLİK SMS LİMİTİ'))).toBe(true);
    expect(await g.todayCount()).toBe(6);
  });

  test('baza xətası SMS-i bloklamır (fail-open)', async () => {
    mongoose.connection.collection.mockReturnValue({ createIndex: async () => 'ok', findOneAndUpdate: async () => { throw new Error('down'); } });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(guard().check('+994501234567', '1.1.1.1')).resolves.toBeUndefined();
  });

  test('Bakı günü: UTC 20:00-dan sonra yeni gün başlayır', () => {
    const g = guard();
    expect(g.bakuDay(Date.UTC(2026, 11, 3, 19, 59)).key).toBe('20261203');
    expect(g.bakuDay(Date.UTC(2026, 11, 3, 20, 0)).key).toBe('20261204');
    expect(g.bakuDay(Date.UTC(2026, 11, 3, 20, 0)).endsAt.toISOString()).toBe('2026-12-04T20:00:00.000Z');
  });
});

// ---------------------------------------------------------------- Sürücü radiusu: minimum 1.5 km (admin ayarı)
describe('driverRadius', () => {
  const { radiusLimits, effectiveDriverRadius } = require('../src/utils/driverRadius');

  test('köhnə 500 m seçimi minimuma qaldırılır, böyük dəyər maksimuma endirilir', () => {
    const st = { minDriverRadius: 1500, maxDriverRadius: 5000, defaultDriverRadius: 2000 };
    expect(effectiveDriverRadius(500, st)).toBe(1500);
    expect(effectiveDriverRadius(3000, st)).toBe(3000);
    expect(effectiveDriverRadius(45000, st)).toBe(5000);
    expect(effectiveDriverRadius(null, st)).toBe(2000);
  });

  test('ayar yoxdursa default 1.5–5 km; min > max olarsa max qalib gəlir', () => {
    expect(radiusLimits({})).toEqual({ min: 1500, max: 5000 });
    expect(radiusLimits({ minDriverRadius: 6000, maxDriverRadius: 4000 })).toEqual({ min: 4000, max: 4000 });
  });
});

// ---------------------------------------------------------------- Ünvan təmizliyi (bölgə, seçib silmə, təkrarlar)
describe('placeCleanup', () => {
  const cleanup = require('../src/services/placeCleanup.service');
  const { KnownPlace } = require('../src/models');
  const mongoose = require('mongoose');
  const oid = () => new mongoose.Types.ObjectId();
  const place = (o) => ({ _id: oid(), kind: 'poi', source: 'osm', active: true, rank: 0, createdAt: new Date('2026-01-01'), ...o });
  const at = (lat, lng) => ({ type: 'Point', coordinates: [lng, lat] });

  test('süzgəc: bölgə (mərkəz + radius), mənbə, növ', () => {
    const f = cleanup.buildFilter({ lat: '41.6336', lng: '46.6431', radiusKm: '15', source: 'osm', kind: 'address' });
    expect(f.location.$geoWithin.$centerSphere[0]).toEqual([46.6431, 41.6336]);
    expect(f.location.$geoWithin.$centerSphere[1]).toBeCloseTo(15 / 6378.1, 8);
    expect(f.source).toBe('osm');
    expect(f.kind).toBe('address');
    expect(cleanup.buildFilter({ source: 'xyz', kind: 'bad' })).toEqual({});
  });

  test('təkrar açarı Azərbaycan hərflərini nəzərə alır', () => {
    const a = cleanup.dupKey({ name: 'ƏLİ APTEKİ', address: 'Zaqatala', kind: 'poi' });
    const b = cleanup.dupKey({ name: ' əli  aptеki'.replace('е', 'e'), address: 'zaqatala', kind: 'poi' });
    expect(a).toBe(b);
  });

  test('təkrarlar: eyni məlumat + yaxın → qrup; eyni ad amma uzaq → ayrı; admin yeri saxlanılır', async () => {
    const docs = [
      place({ name: 'Bravo', address: 'Zaqatala', location: at(41.6336, 46.6431) }),
      place({ name: 'bravo', address: 'Zaqatala', location: at(41.6337, 46.6432), source: 'admin' }),
      place({ name: 'Bravo', address: 'Zaqatala', location: at(41.6500, 46.6600) }), // ~2 km uzaqda: başqa filial
      place({ name: 'Aptek', address: 'Zaqatala', location: at(41.6336, 46.6431) }),
    ];
    jest.spyOn(KnownPlace, 'find').mockReturnValue({
      select: () => ({ lean: () => ({ batchSize: () => ({ cursor: () => ({ close: async () => {}, async *[Symbol.asyncIterator]() { yield* docs; } }) }) }) }),
    });
    const r = await cleanup.duplicates({ distanceM: 100 });
    expect(r.totalGroups).toBe(1);
    expect(r.extras).toBe(1);
    expect(r.groups[0].items).toHaveLength(2);
    expect(r.groups[0].keepId).toBe(String(docs[1]._id)); // admin yeri
  });

  test('hamısını sil: say dəyişibsə silinmir (409), süzgəcsiz bütün baza silinmir', async () => {
    jest.spyOn(KnownPlace, 'countDocuments').mockResolvedValue(120);
    const del = jest.spyOn(KnownPlace, 'deleteMany');
    await expect(cleanup.deleteMatching({ source: 'osm', expectedTotal: 100 })).rejects.toMatchObject({ code: 'COUNT_CHANGED', status: 409 });
    await expect(cleanup.deleteMatching({ expectedTotal: 120 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(del).not.toHaveBeenCalled();
  });

  test('seçib silmə: boş / çox böyük siyahı rədd edilir', async () => {
    await expect(cleanup.deleteByIds([])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(cleanup.deleteByIds(Array.from({ length: 2001 }, () => String(oid())))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('bölgələr: admin şəhəri eyni adlı hazır bölgəni əvəz edir', async () => {
    const { City } = require('../src/models');
    jest.spyOn(City, 'find').mockReturnValue({ sort: () => ({ lean: async () => [
      { _id: oid(), name: 'Zaqatala', center: { lat: 41.63, lng: 46.64 }, radiusKm: 20 },
      { _id: oid(), name: 'Mərkəzsiz', center: { lat: null, lng: null } },
    ] }) });
    const list = await cleanup.regions();
    const zaq = list.filter((x) => x.name === 'Zaqatala');
    expect(zaq).toHaveLength(1);
    expect(zaq[0].radiusKm).toBe(20);
    expect(zaq[0].cityId).toBeTruthy();
    expect(list.some((x) => x.name === 'Bakı')).toBe(true);
    expect(list.some((x) => x.name === 'Mərkəzsiz')).toBe(false);
  });
});

// ---------------------------------------------------------------- OSM evinin redaktəsi
describe('houseAdmin.updateHouse: OSM evləri', () => {
  const houses = require('../src/services/houseAdmin.service');
  const { KnownPlace } = require('../src/models');
  const mongoose = require('mongoose');
  const osmHouse = (o = {}) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(), kind: 'address', source: 'osm', active: true, name: '12;14', address: 'Mamrux, Zaqatala',
      houseNumber: '12;14', street: undefined, location: { type: 'Point', coordinates: [46.6431, 41.6336] }, tokens: [], ...o,
    };
    doc.save = jest.fn(async () => doc);
    doc.toObject = () => ({ ...doc });
    return doc;
  };
  beforeEach(() => {
    jest.spyOn(KnownPlace, 'find').mockReturnValue({ select: () => ({ limit: () => ({ lean: async () => [] }) }) });
    jest.spyOn(KnownPlace, 'aggregate').mockResolvedValue([]);
  });

  test('küçəsi olmayan, nömrəsi qeyri-standart OSM evi sürüşdürülə və göstərilə bilir', async () => {
    const doc = osmHouse();
    jest.spyOn(KnownPlace, 'findById').mockResolvedValue(doc);
    const r = await houses.updateHouse(String(doc._id), { lat: 41.6337, lng: 46.6432, street: '', houseNumber: '12;14', active: true });
    expect(doc.save).toHaveBeenCalled();
    expect(doc.edited).toBe(true);
    expect(r.houseNumber).toBe('12;14');
  });

  test('dəyişməyən sahələr göndərilsə təkrar xətası verilmir; yeni nömrə yoxlanılır', async () => {
    const doc = osmHouse({ houseNumber: '7', street: 'Nizami küçəsi', name: 'Nizami küçəsi 7' });
    jest.spyOn(KnownPlace, 'findById').mockResolvedValue(doc);
    const dupSpy = KnownPlace.find;
    await houses.updateHouse(String(doc._id), { street: 'Nizami küçəsi', houseNumber: '7', active: false });
    expect(dupSpy).not.toHaveBeenCalled();
    await expect(houses.updateHouse(String(doc._id), { houseNumber: '7;9' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
