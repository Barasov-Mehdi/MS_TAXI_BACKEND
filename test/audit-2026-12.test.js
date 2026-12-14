/**
 * Dekabr 2026 auditinin regress testləri (DB tələb etmir).
 *  1) Sürücü keçmiş sərnişinlərin nömrəsini tarixçədən toplaya bilmir (yalnız aktiv / yeni bitmiş sifariş).
 *  2) localOsm.areaData binanın sahəsini qaytarır — "kəndi nömrələ" həyətdəki kiçik tikililəri ayıra bilsin.
 */
const { _test } = require('../src/routes/driver.routes');
const localOsm = require('../src/services/localOsm.service');

const { phoneVisibleToDriver } = _test;
const MIN = 60 * 1000;

describe('sürücüyə sərnişin nömrəsi', () => {
  test('aktiv sifarişdə görünür', () => {
    ['DRIVER_ON_THE_WAY', 'DRIVER_ARRIVED', 'TRIP_STARTED', 'QUEUED', 'DRIVER_HEADING_TO_CUSTOMER'].forEach((status) => {
      expect(phoneVisibleToDriver({ status })).toBe(true);
    });
  });

  test('səfər bitəndən qısa müddət sonra görünür, köhnə sifarişdə yox', () => {
    const recent = new Date(Date.now() - 10 * MIN);
    const old = new Date(Date.now() - 3 * 24 * 60 * MIN);
    ['TRIP_COMPLETED', 'RATING_PENDING', 'COMPLETED'].forEach((status) => {
      expect(phoneVisibleToDriver({ status, completedAt: recent })).toBe(true);
      expect(phoneVisibleToDriver({ status, completedAt: old })).toBe(false);
      expect(phoneVisibleToDriver({ status })).toBe(false);
    });
  });

  test('ləğv olunmuş / vaxtı bitmiş sifarişdə görünmür', () => {
    ['CUSTOMER_CANCELLED', 'DRIVER_CANCELLED', 'ADMIN_CANCELLED', 'EXPIRED'].forEach((status) => {
      expect(phoneVisibleToDriver({ status, completedAt: new Date() })).toBe(false);
    });
    expect(phoneVisibleToDriver(null)).toBe(false);
  });
});

test('areaData binaların sahəsini (m²) qaytarır', async () => {
  // Zaqatala mərkəzi ətrafında kiçik sahə
  const bbox = [46.63, 41.62, 46.65, 41.64];
  const d = await localOsm.areaData(bbox);
  expect(d.buildings.length).toBeGreaterThan(50);
  const withArea = d.buildings.filter((b) => b.area > 0);
  // Əvvəl bu 0 idi (sahə hesablanır, amma nəticəyə yazılmırdı)
  expect(withArea.length / d.buildings.length).toBeGreaterThan(0.5);
  withArea.forEach((b) => expect(Number.isFinite(b.area)).toBe(true));
}, 60000);
