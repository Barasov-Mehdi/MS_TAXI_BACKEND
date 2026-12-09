// Günlük xülasəni (DriverDailyStat) TripEarning-dən qurur / yenidən qurur. İdempotentdir, istənilən vaxt işlədilə bilər.
// İstifadə: node scripts/rollup-daily.js [--from 2026-01-01] [--to 2026-12-08]
// Default: son 400 gün (bu gün xaric). Production-da: heroku run node scripts/rollup-daily.js
require('dotenv').config();
const mongoose = require('mongoose');
const svc = require('../src/services/dailyStats.service');
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await require('../src/models').DriverDailyStat.syncIndexes();
  const today = svc.dayStart(new Date());
  const to = arg('--to') ? new Date(`${arg('--to')}T00:00:00+04:00`) : new Date(today.getTime() - 86400000);
  const from = arg('--from') ? new Date(`${arg('--from')}T00:00:00+04:00`) : new Date(today.getTime() - 400 * 86400000);
  let days = 0; let rows = 0; const t0 = Date.now();
  for (let t = to.getTime(); t >= from.getTime(); t -= 86400000) {
    rows += await svc.rollupDay(svc.dayKey(new Date(t)));
    days += 1;
  }
  console.log(`rollup: ${days} gün, ${rows} sürücü-gün qeydi, ${Math.round((Date.now() - t0) / 1000)} san`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
