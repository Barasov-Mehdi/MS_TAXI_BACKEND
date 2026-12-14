#!/usr/bin/env node
/**
 * MongoDB gecikmə diaqnostikası.
 *   heroku run -a <app> node scripts/loadtest/dbping.js      (dyno → Atlas)
 *   node scripts/loadtest/dbping.js "<uri>"                   (bu kompüter → Atlas)
 * Çıxış: cluster regionu (Atlas teqləri), ping / oxu / yazı (w:majority) gecikməsi, paralel ötürmə.
 * Yalnız `dbping_tmp` kolleksiyasına yazır və sonda onu silir. Parol çap olunmur.
 */
const mongoose = require('mongoose');

const uri = process.argv[2] || process.env.MONGODB_URI;
if (!uri) { console.error('MONGODB_URI yoxdur'); process.exit(1); }

const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const fmt = (name, arr) => console.log(`${name.padEnd(28)} p50 ${pct(arr, 0.5).toFixed(1)} ms | p95 ${pct(arr, 0.95).toFixed(1)} ms | max ${Math.max(...arr).toFixed(1)} ms`);
async function timed(fn) { const t = process.hrtime.bigint(); await fn(); return Number(process.hrtime.bigint() - t) / 1e6; }

(async () => {
  const t0 = Date.now();
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000, maxPoolSize: 30 });
  console.log(`qoşulma: ${Date.now() - t0} ms`);
  const db = mongoose.connection.db;

  const hello = await db.admin().command({ hello: 1 });
  console.log('Atlas teqləri (region):', JSON.stringify(hello.tags || {}));
  console.log('primary:', (hello.primary || '').replace(/:.*/, ''), '| setName:', hello.setName);
  console.log('Heroku region (dyno):', process.env.DYNO ? (process.env.HEROKU_REGION || 'bilinmir') : '(dyno deyil — bu kompüter)');

  const ping = []; for (let i = 0; i < 20; i++) ping.push(await timed(() => db.admin().command({ ping: 1 })));
  fmt('ping', ping);

  const col = db.collection('dbping_tmp');
  const write = []; for (let i = 0; i < 15; i++) write.push(await timed(() => col.insertOne({ i, at: new Date() }, { writeConcern: { w: 'majority' } })));
  fmt('yazı (w:majority)', write);

  const read = []; for (let i = 0; i < 20; i++) read.push(await timed(() => col.findOne({ i: i % 15 })));
  fmt('oxu (findOne)', read);

  const upd = []; for (let i = 0; i < 15; i++) upd.push(await timed(() => col.updateOne({ i }, { $set: { at: new Date() } })));
  fmt('yeniləmə (updateOne)', upd);

  // Paralel: 30 bağlantı ilə 600 oxu — saniyədə neçə əməliyyat?
  const N = 600; const tp = Date.now();
  let k = 0;
  await Promise.all(Array.from({ length: 30 }, async () => { while (k < N) { k += 1; await col.findOne({ i: k % 15 }); } }));
  const secs = (Date.now() - tp) / 1000;
  console.log(`paralel oxu (30 bağlantı):   ${Math.round(N / secs)} əməliyyat/san`);

  await col.drop().catch(() => {});
  const p50 = pct(ping, 0.5);
  console.log('\nNƏTİCƏ:', p50 < 5 ? 'eyni regiondadır (gecikmə normal)'
    : p50 < 30 ? 'yaxın region (qəbul olunar)'
      : 'FƏRQLİ REGİON — hər sorğuya böyük gecikmə əlavə olunur');
  await mongoose.disconnect();
})().catch((e) => { console.error('XƏTA:', e.message); process.exit(1); });