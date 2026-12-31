/** Bölgə endirimi: hansı bölgədə, neçə faiz, kim ödəyir. */
process.env.PRICING_CACHE_MS = '0';
const ZAQ = '6b0000000000000000000001';
const BAL = '6b0000000000000000000002';
const mockState = { discounts: [], promo: null, tx: [] };
const mockRule = { _id: 'r', version: 1, baseFareMinor: 0, perKmMinor: 100, bands: [], minFareMinor: 0, surgeMultiplier: 1 };
jest.mock('../src/models', () => ({
  PricingRule: { findOne: () => ({ sort: async () => mockRule }) },
  RegionDiscount: { find: () => ({ lean: async () => mockState.discounts }) },
  PromoCode: { findOne: async () => mockState.promo },
  PromoUsage: { countDocuments: async () => 0 },
  Driver: {
    findById: () => ({ session: async () => ({ ratingAvg: 5 }) }),
    findOneAndUpdate: async (f, u) => ({ walletBalanceMinor: mockState.tx.push(u.$inc.walletBalanceMinor) && 0 }),
  },
  WalletTransaction: { findOne: () => ({ session: async () => null }), create: async ([d]) => [d] },
}));
jest.mock('../src/services/route.service', () => ({}));
jest.mock('../src/services/settings.service', () => ({ getSettings: async () => ({ tripCommission: 10, tripCommissionType: 'PERCENTAGE' }) }));
const pricing = require('../src/services/pricing.service');
const promo = require('../src/services/promo.service');
const wallet = require('../src/services/wallet.service');

const quote = (extra = {}) => pricing.calculateTripPrice({ distanceMeters: 5000, vehicleType: 'basic', cityId: ZAQ, ...extra });
const D = (percent, extra = {}) => ({ _id: `d${percent}`, percent, cityIds: [ZAQ], vehicleTypes: [], payer: 'platform', ...extra });
const day = 86400000;
beforeEach(() => { mockState.discounts = []; mockState.promo = null; mockState.tx = []; });

test('endirim yoxdursa heç nə dəyişmir', async () => {
  const q = await quote();
  expect(q).toMatchObject({ finalPriceMinor: 500, discountMinor: 0, platformDiscountMinor: 0 });
  expect(q.regionDiscount).toBeUndefined();
});
test('yalnız seçilmiş bölgədə; siyahı boşdursa hamısında', async () => {
  mockState.discounts = [D(10)];
  expect((await quote()).finalPriceMinor).toBe(450);
  expect((await quote({ cityId: BAL })).finalPriceMinor).toBe(500);
  expect((await quote({ cityId: null })).finalPriceMinor).toBe(500);
  mockState.discounts = [D(10, { cityIds: [] })];
  expect((await quote({ cityId: BAL })).finalPriceMinor).toBe(450);
});
test('sinif, başlanğıc və son tarix', async () => {
  mockState.discounts = [D(10, { vehicleTypes: ['premium'] })];
  expect((await quote()).finalPriceMinor).toBe(500);
  expect((await quote({ vehicleType: 'premium' })).finalPriceMinor).toBe(450);
  mockState.discounts = [D(10, { startDate: new Date(Date.now() + day) }), D(20, { endDate: new Date(Date.now() - day) })];
  expect((await quote()).finalPriceMinor).toBe(500);
});
test('bir neçə endirim toplanmır, ən böyüyü işləyir', async () => {
  mockState.discounts = [D(10), D(30), D(20)];
  expect(await quote()).toMatchObject({ finalPriceMinor: 350, discountMinor: 150, regionDiscount: { percent: 30, amountMinor: 150 } });
});
test('sifarişin öz endirimi saxlanılır: null → yeni endirim tətbiq olunmur', async () => {
  mockState.discounts = [D(50)];
  expect((await quote({ regionDiscount: null })).finalPriceMinor).toBe(500);
  expect((await quote({ regionDiscount: {} })).finalPriceMinor).toBe(500);
  expect((await quote({ regionDiscount: { percent: 10, payer: 'driver' } })).finalPriceMinor).toBe(450);
});
test('promo kod endirimdən sonrakı qiymətə, kimin ödədiyi ayrı-ayrı', async () => {
  mockState.discounts = [D(10)];
  expect(await quote({ promoDiscountMinor: 100 })).toMatchObject({ finalPriceMinor: 350, discountMinor: 150, platformDiscountMinor: 50 });
  expect(await quote({ promoDiscountMinor: 100, promoPayer: 'platform' })).toMatchObject({ finalPriceMinor: 350, platformDiscountMinor: 150 });
  mockState.discounts = [D(10, { payer: 'driver' })];
  expect((await quote()).platformDiscountMinor).toBe(0);
});
test('promo kod yalnız öz bölgəsində', async () => {
  mockState.promo = { _id: 'p', active: true, discountType: 'PERCENTAGE', discountValue: 20, cityIds: [ZAQ], perUserLimit: 1 };
  expect((await promo.validateAndQuote('A', 'c', 500, 'u', ZAQ)).discountMinor).toBe(100);
  await expect(promo.validateAndQuote('A', 'c', 500, 'u', BAL)).rejects.toMatchObject({ code: 'PROMO_NOT_ELIGIBLE' });
  await expect(promo.validateAndQuote('A', 'c', 500, 'u')).rejects.toMatchObject({ code: 'PROMO_NOT_ELIGIBLE' });
  mockState.promo.cityIds = [];
  expect((await promo.validateAndQuote('A', 'c', 500, 'u', BAL)).discountMinor).toBe(100);
});
describe('sürücünün balansı: 5.00 səfər, 10% endirim, 10% komissiya', () => {
  const session = {};
  const run = (platformDiscountMinor) => wallet.applyTripCommission('d', { _id: 'o', pricingSnapshot: { finalPriceMinor: 450, platformDiscountMinor } }, session);
  test('platforma ödəyir: nağd 4.50 + 0.50 − 0.50 = 4.50 (tam qiymətdən qazandığı qədər)', async () => {
    const r = await run(50);
    expect(mockState.tx).toEqual([50, -50]);
    expect(r.commissionMinor).toBe(0);
  });
  test('sürücü ödəyir: nağd 4.50 − 0.45', async () => {
    const r = await run(0);
    expect(mockState.tx).toEqual([-45]);
    expect(r.commissionMinor).toBe(45);
  });
});
test('5% ən qısa yolda da görünür: endirimli qiymət 5 qəpiyə yuvarlanır', async () => {
  mockState.discounts = [D(5)];
  expect((await quote({ distanceMeters: 1000 })).finalPriceMinor).toBe(95);
  expect((await quote({ distanceMeters: 3500 })).finalPriceMinor).toBe(335);
  expect((await quote({ distanceMeters: 20000 })).finalPriceMinor).toBe(1900);
  mockState.discounts = [];
  expect((await quote({ distanceMeters: 1040 })).finalPriceMinor).toBe(100);
});
test('sürücüyə gedən sifarişdə yalnız yekun qiymət var, endirim və promo yoxdur', () => {
  const { driverOrder } = require('../src/utils/publicOrder');
  const o = driverOrder({ _id: 'o', status: 'COMPLETED', promoCode: 'ZAQ10', pricingSnapshot: {
    finalPriceMinor: 280, vehicleType: 'basic', discountMinor: 70, distanceFareMinor: 350, platformDiscountMinor: 70, regionDiscount: { percent: 20 }, initialFinalPriceMinor: 280, waitingFareMinor: 0 } });
  expect(o).toEqual({ _id: 'o', status: 'COMPLETED', pricingSnapshot: { finalPriceMinor: 280, vehicleType: 'basic', waitingFareMinor: 0 } });
});
