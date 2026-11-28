const rule = { _id: 'r1', version: 1, baseFareMinor: 100, perKmMinor: 50, bands: [], minFareMinor: 200, surgeMultiplier: 1 };
jest.mock('../src/models', () => ({ PricingRule: { findOne: () => ({ sort: async () => rule }) } }));
jest.mock('../src/services/route.service', () => ({}));
const { calculateTripPrice } = require('../src/services/pricing.service');

describe('Qiymət: avtomatik tələb çarpanı', () => {
  test('çarpan yoxdursa əvvəlki kimi', async () => {
    const q = await calculateTripPrice({ distanceMeters: 4000 });
    expect(q.finalPriceMinor).toBe(300); // 100 + 4×50
    expect(q.demandMultiplier).toBe(1);
  });
  test('×1.5 tələb çarpanı qiymətə və snapshot-a yazılır', async () => {
    const q = await calculateTripPrice({ distanceMeters: 4000, demandMultiplier: 1.5 });
    expect(q.finalPriceMinor).toBe(450);
    expect(q.demandMultiplier).toBe(1.5);
    expect(q.surgeMultiplier).toBe(1.5);
  });
  test('tarifin əl çarpanı ilə vurulur', async () => {
    rule.surgeMultiplier = 1.2;
    const q = await calculateTripPrice({ distanceMeters: 4000, demandMultiplier: 1.5 });
    expect(q.finalPriceMinor).toBe(540); // 300 × 1.8
    expect(q.surgeMultiplier).toBe(1.8);
    rule.surgeMultiplier = 1;
  });
  test('1-dən kiçik / etibarsız çarpan qiyməti endirmir', async () => {
    expect((await calculateTripPrice({ distanceMeters: 4000, demandMultiplier: 0.5 })).finalPriceMinor).toBe(300);
    expect((await calculateTripPrice({ distanceMeters: 4000, demandMultiplier: 'x' })).finalPriceMinor).toBe(300);
  });
});
