/** Bölgə tarifi: hər bölgənin öz km qiyməti, yoxdursa ümumi tarif. */
process.env.PRICING_CACHE_MS = '5000';
const ZAQ = '6b0000000000000000000001';
const BAL = '6b0000000000000000000002';
let mockRules = [];
const mockMatch = (r, f) => Object.entries(f).every(([k, v]) => {
  if (k === '$or') return v.some((x) => mockMatch(r, x));
  if (v && typeof v === 'object' && '$exists' in v) return (r[k] !== undefined) === v.$exists;
  if (v === null) return r[k] == null;
  return String(r[k]) === String(v);
});
jest.mock('../src/models', () => ({
  PricingRule: { findOne: jest.fn((f) => ({ sort: async () => mockRules.filter((r) => mockMatch(r, f)).sort((a, b) => b.updatedAt - a.updatedAt)[0] || null })) },
}));
jest.mock('../src/services/route.service', () => ({}));
const { PricingRule } = require('../src/models');
const pricing = require('../src/services/pricing.service');
const fees = require('../src/services/fees.service');

const rule = (vehicleType, cityId, perKmMinor, extra = {}) => ({ _id: `${vehicleType}-${cityId}`, active: true, version: 1, vehicleType, cityId, perKmMinor, bands: [], updatedAt: 1, ...extra });
const price = async (vehicleType, cityId) => (await pricing.calculateTripPrice({ distanceMeters: 10000, vehicleType, cityId })).finalPriceMinor;

beforeEach(() => {
  mockRules = [rule('basic', undefined, 50), rule('premium', null, 80), rule('basic', ZAQ, 70), rule('premium', ZAQ, 100), rule('basic', BAL, 60, { updatedAt: 9 })];
  pricing.invalidateRuleCache();
  PricingRule.findOne.mockClear();
});

test('hər bölgə öz km qiyməti ilə', async () => {
  expect(await price('basic', ZAQ)).toBe(700);
  expect(await price('basic', BAL)).toBe(600);
  expect(await price('premium', ZAQ)).toBe(1000);
});
test('bölgədə tarif yoxdursa ümumi tarif (cityId sahəsi olmayan köhnə tarif də)', async () => {
  expect(await price('basic', '6b0000000000000000000009')).toBe(500);
  expect(await price('basic', null)).toBe(500);
  expect(await price('premium', BAL)).toBe(800);
});
test('başqa bölgənin tarifi ümumi yerə keçmir (daha yeni olsa belə)', async () => {
  mockRules = [rule('basic', BAL, 60, { updatedAt: 99 })];
  await expect(price('basic', ZAQ)).rejects.toMatchObject({ code: 'PRICING_NOT_CONFIGURED' });
});
test('deaktiv bölgə tarifi işləmir', async () => {
  mockRules[2].active = false;
  expect(await price('basic', ZAQ)).toBe(500);
});
test('köhnə "city" sinfi bölgənin Standart tarifini götürür', async () => {
  expect(await price('city', ZAQ)).toBe(700);
});
test('keş bölgələri qarışdırmır və təkrar oxumur', async () => {
  await price('basic', ZAQ); const n = PricingRule.findOne.mock.calls.length;
  expect(await price('basic', ZAQ)).toBe(700);
  expect(PricingRule.findOne.mock.calls.length).toBe(n);
  expect(await price('basic', BAL)).toBe(600);
});
test('ləğv haqqı da sifarişin bölgəsindən', async () => {
  mockRules[2].cancellationFeeMinor = 150;
  const f = await fees.cancellationFeeFor({ driverId: 'd', status: 'DRIVER_ARRIVED', vehicleType: 'basic', cityId: ZAQ, acceptedAt: new Date() });
  expect(f.amountMinor).toBe(150);
});
