#!/usr/bin/env node
/**
 * Son yük testi və ssenari (E2E) testinin nəticələrini staging Redis-dən oxuyur (7 gün saxlanılır).
 *   heroku run -a baras-staging-us -- node scripts/e2e/results.js
 * Testlər çox dynolu yükdə işləyəndə Heroku logu saniyələr içində dolur — nəticə buradan oxunur.
 */
const url = process.env.REDIS_URL;
if (!url) { console.error('REDIS_URL yoxdur'); process.exit(1); }

// İlk arqument: RUN_ID — YALNIZ həmin testin nəticəsi (köhnə testin PASS-ı yeni testin yerinə göstərilməsin).
// --durum RUN_ID: testin mərhələsi (bir sətir).
const args = process.argv.slice(2);
const durum = args[0] === '--durum';
const RUN = durum ? args[1] : args[0];
setTimeout(() => { console.error('REDIS-BAGLANTI: Redis-ə qoşulmaq olmadı (bağlantı limiti dolu?)'); process.exit(3); }, 60000).unref();

(async () => {
  const { createClient } = require('redis');
  const c = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
  c.on('error', () => {});
  await c.connect();
  if (durum) {
    console.log(`DURUM: ${(await c.get(`lt:${RUN}:durum`)) || 'YOX'}`);
    await c.quit();
    return;
  }
  const load = JSON.parse((await c.get(RUN ? `results:load:${RUN}` : 'results:load:last')) || 'null');
  const state = RUN ? await c.get(`lt:${RUN}:durum`) : null;
  const e2e = JSON.parse((await c.get('results:e2e:last')) || 'null');
  const maps = [];
  for (const k of RUN ? [`results:map:${RUN}`] : await c.keys('results:map:*')) maps.push(JSON.parse((await c.get(k)) || 'null'));
  await c.quit();

  console.log('==================== YÜK TESTİ ====================');
  if (!load) console.log(`Nəticə yoxdur.${RUN ? ` NETICE-YOX ${RUN} | son mərhələ: ${state || 'yoxdur'}` : ''}`);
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

  console.log('\n==================== XƏRİTƏ TESTİ ====================');
  if (!maps.length) console.log('Nəticə yoxdur.');
  for (const m of maps.filter(Boolean).sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    console.log(`${m.label} | bitdi: ${m.at} | problemsiz ən yüksək: ${m.maxOkRps} sorğu/san`);
    for (const st of m.steps || []) console.log(`${st.pass ? '  OK ' : '  XX '} ${st.targetRps}/san | göndərildi ${st.sentRps}/san | sorğu ${st.n} | xəta ${st.errPct}% | p50 ${st.p50} / p95 ${st.p95} / p99 ${st.p99} ms | xətalar ${JSON.stringify(st.errors)}${st.badMin && Object.keys(st.badMin).length ? ` | dəqiqə üzrə (UTC) ${JSON.stringify(st.badMin)}` : ''} | test maşınının donması ${st.testFreezeMs == null ? '?' : st.testFreezeMs} ms`);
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
