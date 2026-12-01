/**
 * Canlı testdə tapılan xəta: sürücü rədd etdi / cavab vermədi → müştəri yenidən sifariş verəndə qiymət
 * 2.00 → 2.20 oldu. Səbəb: müştərinin ÖZ axtarılan sifarişi "tələb" sayılırdı (yaxında boş sürücü yox → ×1.1).
 */
const mockGroups = [];
let mockSupply = 0;
const mockSettings = {
  autoSurgeEnabled: true, autoSurgeThreshold: 1.5, autoSurgeSlope: 0.25, autoSurgeMax: 1.8,
  autoSurgeRadiusMeters: 3000, autoSurgeWindowMinutes: 10, autoSurgeMinDemand: 3,
};
jest.mock('../src/models', () => ({
  Order: { aggregate: async () => mockGroups.slice() },
  Driver: { countDocuments: async () => mockSupply },
}));
jest.mock('../src/services/settings.service', () => ({ getSettings: async () => mockSettings }));

const surge = require('../src/services/surge.service');
const P = [40.4093, 49.8671];

beforeEach(() => {
  surge.clearCache();
  mockGroups.length = 0;
  mockSupply = 0;
  mockSettings.autoSurgeMinDemand = 3;
});

test('canlı testin ssenarisi: yalnız müştərinin öz sifarişi var, boş sürücü yox → qiymət artmır', async () => {
  mockGroups.push({ _id: 'me', n: 1 });
  const r = await surge.getDemandInfo(...P, { customerId: 'me' });
  expect(r.multiplier).toBe(1);
  expect(r.demand).toBe(0);
});

test('əvvəlki davranış (öz sifariş sayılsaydı və minimum olmasaydı) ×1.1 verərdi', () => {
  expect(surge.multiplierFor(1, 0, { ...mockSettings, autoSurgeMinDemand: 0 })).toBe(1.1);
});

test('başqa müştərilərin 1–2 sifarişi surge başlatmır (kiçik şəhər)', async () => {
  mockGroups.push({ _id: 'a', n: 1 }, { _id: 'b', n: 1 });
  expect((await surge.getDemandInfo(...P, { customerId: 'me' })).multiplier).toBe(1);
});

test('real tələb: başqa müştərilərin 3+ sifarişi, boş sürücü yoxdur → surge işləyir', async () => {
  mockGroups.push({ _id: 'a', n: 1 }, { _id: 'b', n: 1 }, { _id: 'c', n: 1 }, { _id: 'me', n: 1 });
  const r = await surge.getDemandInfo(...P, { customerId: 'me' });
  expect(r.demand).toBe(3); // öz sifarişi çıxıldı
  expect(r.multiplier).toBeGreaterThan(1); // (3+1)/(0+1)=4 → 1.6
});

test('keş paylaşılır, amma çarpan hər müştəri üçün ayrıca hesablanır', async () => {
  mockSettings.autoSurgeMinDemand = 0;
  mockGroups.push({ _id: 'me', n: 2 });
  const mine = await surge.getDemandInfo(...P, { customerId: 'me' });
  const other = await surge.getDemandInfo(...P, { customerId: 'someone' });
  expect(mine.demand).toBe(0);
  expect(other.demand).toBe(2);
});
