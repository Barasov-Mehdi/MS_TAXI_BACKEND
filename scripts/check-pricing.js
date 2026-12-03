/**
 * Tarif və promo yoxlaması (heç nəyi dəyişmir):
 *   node scripts/check-pricing.js
 * Göstərir: son zolağı uzun olub km haqqı olmayan tariflər (uzun səfər sabit qiymətə gedir), aktiv PULSUZ səfər promoları,
 * və nümunə qiymətlər (1, 3, 5, 10, 25, 50 km).
 *
 * Düzəliş nümunəsi (admin API): PATCH /admin/pricing-rules/:id
 *   { "bands": [ ... son zolaq 4–5 km ... ], "perKmMinor": 50 }   → 5 km-dən sonra hər km 0.50 AZN
 */
require('dotenv').config();
const mongoose = require('mongoose');
const config = require('../src/config');
const pricing = require('../src/services/pricing.service');

(async () => {
  await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 10000 });
  const warnings = await pricing.auditPricingConfig();
  console.log(warnings.length ? `\nXƏBƏRDARLIQLAR (${warnings.length}):` : '\nXəbərdarlıq yoxdur.');
  warnings.forEach((w) => console.log(` - ${w}`));
  console.log('\nNümunə qiymətlər (surge 1, endirimsiz, 0 dəq):');
  for (const vt of pricing.VEHICLE_TYPES) {
    const row = [];
    for (const km of [1, 3, 5, 10, 25, 50]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const q = await pricing.calculateTripPrice({ distanceMeters: km * 1000, durationMin: 0, vehicleType: vt });
        row.push(`${km} km=${(q.finalPriceMinor / 100).toFixed(2)}`);
      } catch (e) {
        row.push(`${km} km=XƏTA(${e.code || e.message})`);
      }
    }
    console.log(` ${vt.padEnd(8)} ${row.join('  ')}`);
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
