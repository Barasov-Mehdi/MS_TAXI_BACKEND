/** Səhv koordinatlı sifariş bazaya düşmür. Ayarların tipi yoxlanılır. */
jest.mock('../src/models', () => ({ SystemSetting: {} }));
const { tripPoint, assertDistinctLegs } = require('../src/utils/tripPoints');
const { settingError } = require('../src/services/settings.service');
const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
afterEach(() => { delete process.env.SERVICE_BOUNDS; });

test('boş / yanlış koordinat (0,0)-a çevrilmir', () => {
  for (const p of [null, {}, { lat: null, lng: null }, { lat: '', lng: '' }, { lat: 0, lng: 0 }, { lat: 'a', lng: 1 }, { lat: true, lng: 47 }, { lat: [40], lng: [47] }, { lat: 95, lng: 47 }]) {
    expect(code(() => tripPoint(p))).toBe('INVALID_POINTS');
  }
});
test('yerini dəyişmiş enlik/uzunluq və başqa ölkə rədd olunur; Azərbaycanın uc nöqtələri keçir', () => {
  expect(code(() => tripPoint({ lat: 49.86, lng: 40.41 }))).toBe('OUT_OF_SERVICE_AREA');
  expect(code(() => tripPoint({ lat: 41.0, lng: 29.0 }))).toBe('OUT_OF_SERVICE_AREA');
  for (const [lat, lng] of [[40.41, 49.87], [41.63, 46.64], [39.21, 45.41], [38.45, 48.87], [41.9, 48.4], [40.36, 50.83]]) {
    expect(tripPoint({ lat: String(lat), lng })).toEqual({ lat, lng });
  }
  process.env.SERVICE_BOUNDS = 'off';
  expect(tripPoint({ lat: 41, lng: 29 })).toEqual({ lat: 41, lng: 29 });
});
test('götürülmə = təyinat rədd olunur, gediş-gəliş (A→B→A) icazəlidir', () => {
  const A = { lat: 40.41, lng: 49.87 };
  const B = { lat: 40.42, lng: 49.88 };
  expect(code(() => assertDistinctLegs([A, { lat: 40.41005, lng: 49.87005 }]))).toBe('SAME_POINTS');
  expect(code(() => assertDistinctLegs([A, B, A]))).toBe(null);
});
test('ayar tipi: rəqəm əvəzinə mətn / NaN / mənfi / 100%-dən çox qəbul edilmir', () => {
  for (const v of ['', 'on', NaN, -5, null, 150]) expect(settingError('tripCommission', v)).toBeTruthy();
  expect(settingError('tripCommission', 15)).toBe(null);
  expect(settingError('tripCommission', 150, { tripCommissionType: 'FIXED' })).toBe(null);
  expect(settingError('tipsEnabled', 'yes')).toBeTruthy();
  expect(settingError('tripCommissionType', 'x')).toBeTruthy();
  expect(settingError('naməlumAçar', 'x')).toBe(null);
});
