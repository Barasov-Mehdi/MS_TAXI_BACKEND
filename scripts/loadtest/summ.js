/**
 * Yük testi nəticəsinin xülasəsi (Python lazım deyil):
 *   node scripts/loadtest/summ.js B [C ...]
 * Hər nəticə üçün: sayğaclar, xətalar, gecikmələr (p50/p95/p99) və sadə QİYMƏT (KEÇDİ / DİQQƏT / KEÇMƏDİ).
 */
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, 'results');
const labels = process.argv.slice(2);
if (!labels.length) {
  console.log('İstifadə: node scripts/loadtest/summ.js ETİKET');
  process.exit(1);
}

for (const label of labels) {
  const raw = fs.readFileSync(path.join(base, `${label}.json`), 'utf8').replace(/^﻿/, '');
  const d = JSON.parse(raw.slice(raw.indexOf('{')));
  console.log(`== ${label}`, JSON.stringify(d.config));
  console.log(' sayğaclar', JSON.stringify(d.counters));
  const errors = d.errors && Object.keys(d.errors).length ? d.errors : null;
  console.log(' xətalar  ', errors ? JSON.stringify(errors) : 'yoxdur');
  let worstP95 = 0;
  for (const [k, v] of Object.entries(d.latencyMs || {})) {
    worstP95 = Math.max(worstP95, v.p95 || 0);
    console.log(`  ${k.padEnd(36)} n=${String(v.n).padEnd(6)} p50=${String(v.p50).padEnd(6)} p95=${String(v.p95).padEnd(6)} p99=${v.p99}`);
  }
  const c = d.counters || {};
  const created = c.created || c.ordersCreated || 0;
  const done = c.completed || 0;
  const ratio = created ? done / created : 0;
  const errCount = errors ? Object.values(errors).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
  let verdict = 'KEÇDİ';
  if (ratio < 0.9 || worstP95 > 2000 || (errors && Object.keys(errors).some((e) => /TIMEOUT/i.test(e)))) verdict = 'KEÇMƏDİ';
  else if (ratio < 0.97 || worstP95 > 1000 || errCount > 0) verdict = 'DİQQƏT';
  console.log(`\n QİYMƏT: ${verdict}  (tamamlanan ${done}/${created || '?'}, ən pis p95 ${worstP95} ms, xəta ${errCount})`);
  console.log('   KEÇDİ: sifarişlərin ≥97%-i tamamlanıb, p95 < 1000 ms, xəta yoxdur\n');
}
