/* İnternetsiz basılmış ləğv: haqq basılan ana görə hesablanır. */
jest.mock('../src/services/pricing.service', () => ({ normalizeVehicleType: (v) => v, getActiveRule: async () => ({ cancellationFeeMinor: 150 }) }));
const { cancellationFeeFor, cancelPressedAt } = require('../src/services/fees.service');
const NOW = new Date('2026-12-24T10:00:00Z');
const ago = (s) => new Date(NOW.getTime() - s * 1000);
const order = (x) => ({ driverId: 'd', status: 'DRIVER_ON_THE_WAY', createdAt: ago(400), acceptedAt: ago(300), ...x });
const fee = async (o, agoS) => (await cancellationFeeFor(o, { freeCancelSeconds: 120 }, cancelPressedAt(o, agoS * 1000, NOW))).amountMinor;

test('qəbuldan əvvəl və ya pulsuz müddətdə basılıbsa haqq yoxdur', async () => {
  expect(await fee(order(), 350)).toBe(0);
  expect(await fee(order(), 200)).toBe(0);
});
test('pulsuz müddətdən sonra basılıbsa haqq var', async () => {
  expect(await fee(order(), 0)).toBe(150);
  expect(await fee(order(), 100)).toBe(150);
});
test('sürücü basılandan sonra çatıbsa haqq yoxdur, əvvəl çatıbsa var', async () => {
  const o = order({ status: 'DRIVER_ARRIVED', arrivedAt: ago(100) });
  expect(await fee(o, 250)).toBe(0);
  expect(await fee({ ...o, arrivedAt: ago(290) }, 250)).toBe(150);
});
test('geriyə ən çox 10 dəqiqə və sifarişin yaranma vaxtı; səhv dəyər → indi', () => {
  expect(cancelPressedAt({ createdAt: ago(5000) }, 9e9, NOW)).toEqual(ago(600));
  expect(cancelPressedAt({ createdAt: ago(30) }, 9e9, NOW)).toEqual(ago(30));
  expect(cancelPressedAt({ createdAt: ago(30) }, 'x', NOW)).toEqual(NOW);
  expect(cancelPressedAt({ createdAt: ago(30) }, -5000, NOW)).toEqual(NOW);
});
