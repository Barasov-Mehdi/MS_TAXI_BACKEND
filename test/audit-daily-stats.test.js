// AUDIT: günlük xülasə köməkçiləri — Bakı (+04:00) gün sərhədləri və toplama.
// (Canlı aqreqasiya ilə tam bərabərlik real bazada ayrıca yoxlanılıb: audit/scripts/rollup-equivalence.js)
const svc = require('../src/services/dailyStats.service');

test('Bakı günü: 23:30 UTC növbəti yerli günə düşür', () => {
  expect(svc.dayKey(new Date('2026-12-08T19:59:59Z'))).toBe('2026-12-08');
  expect(svc.dayKey(new Date('2026-12-08T20:00:00Z'))).toBe('2026-12-09');
  expect(svc.dayStart(new Date('2026-12-09T10:00:00Z')).toISOString()).toBe('2026-12-08T20:00:00.000Z');
});

test('regroup: eyni açarlı sətirlər toplanır', () => {
  const rows = [
    { driverId: 'a', day: '2026-12-01', trips: 2, grossMinor: 1000, commissionMinor: 100, netMinor: 900, distanceMeters: 5000 },
    { driverId: 'a', day: '2026-12-02', trips: 1, grossMinor: 500, commissionMinor: 50, netMinor: 450, distanceMeters: 2000 },
    { driverId: 'b', day: '2026-12-01', trips: 3, grossMinor: 1500, commissionMinor: 150, netMinor: 1350, distanceMeters: 9000 },
  ];
  const byDay = Object.fromEntries(svc.regroup(rows.map((r) => ({ ...r, gross: r.grossMinor, commission: r.commissionMinor, net: r.netMinor, distance: r.distanceMeters })), (r) => r.day).map((g) => [g._id, g]));
  expect(byDay['2026-12-01']).toMatchObject({ trips: 5, gross: 2500, commission: 250, net: 2250, distance: 14000 });
  const byDriver = Object.fromEntries(svc.regroup(rows.map((r) => ({ ...r, gross: r.grossMinor })), (r) => r.driverId).map((g) => [g._id, g]));
  expect(byDriver.a).toMatchObject({ trips: 3, gross: 1500 });
});

test('rollupDay bitməmiş günü qəbul etmir', async () => {
  await expect(svc.rollupDay(svc.dayKey(new Date()))).rejects.toThrow(/bitməyib/);
});
