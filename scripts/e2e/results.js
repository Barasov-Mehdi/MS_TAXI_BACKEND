#!/usr/bin/env node
/**
 * Son yük testi və ssenari (E2E) testinin nəticələrini staging Redis-dən oxuyur (7 gün saxlanılır).
 *   heroku run -a baras-staging-us -- node scripts/e2e/results.js
 * Testlər çox dynolu yükdə işləyəndə Heroku logu saniyələr içində dolur — nəticə buradan oxunur.
 */
const url = process.env.REDIS_URL;
if (!url) { console.error('REDIS_URL yoxdur'); process.exit(1); }

(async () => {
  const { createClient } = require('redis');
  const c = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
  c.on('error', () => {});
  await c.connect();
  const load = JSON.parse((await c.get('results:load:last')) || 'null');
  const e2e = JSON.parse((await c.get('results:e2e:last')) || 'null');
  await c.quit();

  console.log('==================== YÜK TESTİ ====================');
  if (!load) console.log('Nəticə yoxdur.');
  else {
    console.log(`RUN_ID: ${load.runId} | bitdi: ${load.finishedAt}`);
    console.log(load.text || '');
    for (const st of load.stages || []) {
      const r = st.summary || {};
      console.log(`--- ${st.label}: ${st.verdict} (yük maşını CPU maks ${st.genCpuMax}%)`);
      if (r.latency) {
        for (const [k, v] of Object.entries(r.latency)) console.log(`   ${k}: p50 ${v.p50} / p95 ${v.p95} / p99 ${v.p99} ms (n=${v.n})`);
      }
      console.log(`SUMMARY_JSON ${st.label} ${JSON.stringify({ verdict: st.verdict, reasons: r.reasons, orders: r.orders, sockets: r.sockets, errors: r.errors, server: r.server, counters: r.counters })}`);
    }
    console.log('CƏDVƏL', JSON.stringify(load.table));
  }

  console.log('\n==================== SSENARİ TESTİ (E2E) ====================');
  if (!e2e) console.log('Nəticə yoxdur.');
  else {
    console.log(`Bitdi: ${e2e.finishedAt} | yük altında: ${e2e.underLoad ? `bəli (${e2e.underLoad})` : 'xeyr'}`);
    let sec = '';
    for (const r of e2e.results || []) {
      if (r.section !== sec) { sec = r.section; console.log(`\n=== ${sec} ===`); }
      console.log(`${r.ok ? '  OK ' : '  XX '} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    }
    console.log(`\nCƏMİ: ${e2e.passed}/${e2e.total} keçdi`);
    console.log(`E2E_JSON ${JSON.stringify({ passed: e2e.passed, total: e2e.total, fails: (e2e.results || []).filter((r) => !r.ok) })}`);
  }
})().catch((e) => { console.error(e && e.message); process.exit(1); });
