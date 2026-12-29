// Bir neçə generatorun (load.js, GEN_COUNT>1) nəticəsini və server ölçüsünü (capmon.js) birləşdirib qərar verir.
// İstifadə: node scripts/loadtest/merge.js <etiket> <cap.json> <gen0.json> [gen1.json ...]
// Çıxış: ekrana cədvəl + results/<etiket>-summary.json. Qərar: PASS / FAIL (səbəbləri ilə).
const fs = require('fs');
const path = require('path');

const [label, capFile, ...genFiles] = process.argv.slice(2);
if (!label || !genFiles.length) {
  console.error('İstifadə: node scripts/loadtest/merge.js <etiket> <cap.json> <gen0.json> [gen1.json ...]');
  process.exit(1);
}
const readJson = (f) => {
  try {
    // PowerShell Out-File UTF-8 BOM yaza bilər
    return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '').trim().split('\n').filter((l) => l.startsWith('{')).pop());
  } catch (_) { return null; }
};

const gens = genFiles.map(readJson).filter(Boolean);
const cap = capFile && fs.existsSync(capFile) ? readJson(capFile) : null;
if (!gens.length) {
  console.error('Generator nəticəsi oxunmadı (generatorlar çökmüş ola bilər — results qovluğundakı .err fayllarına baxın)');
  process.exit(2);
}

const sum = (k) => gens.reduce((a, g) => a + ((g.counters && g.counters[k]) || 0), 0);
const counters = {};
gens.forEach((g) => Object.keys(g.counters || {}).forEach((k) => { counters[k] = sum(k); }));
const errors = {};
gens.forEach((g) => Object.entries(g.errors || {}).forEach(([k, v]) => { errors[k] = (errors[k] || 0) + v; }));
// Ən pis generatorun faizləri. 23 generatorda hər birində cəmi ~150 sifariş var: "ən pis p95" ümumi p95 DEYİL.
const worst = {};
gens.forEach((g) => Object.entries(g.latencyMs || {}).forEach(([k, v]) => {
  const a = worst[k] || { n: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  worst[k] = { n: a.n + v.n, p50: Math.max(a.p50, v.p50), p95: Math.max(a.p95, v.p95), p99: Math.max(a.p99, v.p99), max: Math.max(a.max, v.max) };
}));

// Ümumi faizlər: histoqramlar toplanır (dəqiqlik 5%). Köhnə generator nəticəsində histoqram yoxdursa ən pisi götürülür.
const latency = {};
Object.keys(worst).forEach((k) => {
  if (!gens.every((g) => !(g.latencyMs || {})[k] || (g.hist || {})[k])) { latency[k] = worst[k]; return; }
  const h = {};
  gens.forEach((g) => Object.entries((g.hist || {})[k] || {}).forEach(([b, n]) => { h[b] = (h[b] || 0) + n; }));
  const bs = Object.keys(h).map(Number).sort((a, b) => a - b);
  const total = bs.reduce((a, b) => a + h[b], 0);
  const at = (p) => { let c = 0; for (const b of bs) { c += h[b]; if (c > (p / 100) * total) return Math.round(1.05 ** (b + 1) - 1); } return worst[k].max; };
  latency[k] = { n: total, p50: at(50), p95: at(95), p99: at(99), max: worst[k].max, worstGenP95: worst[k].p95 };
});
const slow = {};
gens.forEach((g) => Object.entries(g.slowAt || {}).forEach(([w, n]) => { slow[w] = (slow[w] || 0) + n; }));

const cfg = gens[0].config || {};
const drivers = gens.reduce((a, g) => a + ((g.config && g.config.DRIVERS) || 0), 0);
const customers = gens.reduce((a, g) => a + ((g.config && g.config.OPEN_CUSTOMERS) || 0), 0);
const rate = gens.reduce((a, g) => a + ((g.config && g.config.ORDER_RATE) || 0), 0);
const created = counters.ordersCreated || 0;
const cancelled = counters.cancelledByCustomer || 0;
const completed = counters.completed || 0;
const createFail = counters.orderCreateFail || 0;
const completion = created - cancelled > 0 ? completed / (created - cancelled) : 0;
const sockErr = counters.sockErr || 0;
const totalErrors = Object.values(errors).reduce((a, v) => a + v, 0);
const orderP95 = (latency['POST /customers/orders'] || {}).p95 || 0;
const healthP95 = (latency['GET /health (event loop)'] || {}).p95 || 0;

// Qərar meyarları (sınaqlarda müşahidə olunan sağlam vəziyyətə görə; sonda tamamlanmamış səfərlər üçün ehtiyat)
const reasons = [];
const planCfg = cfg.RATE_PLAN && cfg.RATE_PLAN.length ? cfg.RATE_PLAN : null;
const expected = planCfg ? gens.reduce((a, g) => a + g.config.RATE_PLAN.reduce((x, p) => x + p.rate * p.sec, 0), 0) : rate * (cfg.DURATION || 60);
if (created < expected * 0.8) reasons.push(`sifariş az yaradıldı (${created})`);
if (completion < 0.9) reasons.push(`tamamlanma ${Math.round(completion * 100)}% (< 90%)`);
if (createFail > Math.max(2, created * 0.02)) reasons.push(`sifariş yaratma xətası ${createFail}`);
if (orderP95 > 2000) reasons.push(`sifariş yaratma p95 ${orderP95} ms (> 2000)`);
if (healthP95 > 1000) reasons.push(`server cavab gecikməsi p95 ${healthP95} ms (> 1000)`);
if (sockErr > (drivers + customers) * 0.05) reasons.push(`soket xətası ${sockErr} (> 5%)`);
if (cap && cap.peakConnections != null && cap.peakConnections < (drivers + customers) * 0.9) {
  reasons.push(`serverə qoşulan ${cap.peakConnections} / ${drivers + customers} (< 90%)`);
}
/**
 * Pilləli test: hər pillə ayrıca. Səfər uzun olduğundan (məs. 20 dəq) pillənin sifarişləri L saniyə sonra bitir —
 * tamamlanma həmin gecikmə ilə sayılır. Gecikmə (p95) və CPU pillənin SON 1/3-ündə ölçülür (yük artıq oturub).
 */
const stages = [];
if (planCfg) {
  const B = gens[0].bucketS || 10;
  const L = Math.round((Number(cfg.TRIP_S) + Number(cfg.PICKUP_S) + 5) / B);
  const agg = (from, to) => {
    const o = { c: 0, f: 0, x: 0, d: 0, e: 0, q: 0, h: {} };
    gens.forEach((g) => { for (let i = from; i < to; i += 1) { const b = (g.buckets || {})[i]; if (b) { ['c', 'f', 'x', 'd', 'e', 'q'].forEach((k) => { o[k] += b[k]; }); Object.entries(b.h).forEach(([k, h]) => { const t = o.h[k] || (o.h[k] = {}); Object.entries(h).forEach(([j, n]) => { t[j] = (t[j] || 0) + n; }); }); } } });
    return o;
  };
  const p95 = (h) => { if (!h) return null; const ks = Object.keys(h).map(Number).sort((a, b) => a - b); const n = ks.reduce((a, k) => a + h[k], 0); let c = 0; for (const k of ks) { c += h[k]; if (c > 0.95 * n) return Math.round(1.05 ** (k + 1) - 1); } return null; };
  const T0 = Math.min(...gens.map((g) => g.t0));
  let at = 0;
  planCfg.forEach((p, i) => {
    const a = Math.round(at / B); const b = Math.round((at + p.sec) / B); at += p.sec;
    const all = agg(a, b); const end = agg(b - Math.max(1, Math.round((b - a) / 3)), b); const done = agg(a + L, b + L);
    const cs = ((cap && cap.timeline) || []).filter((s) => !s.error && s.t >= T0 + (b - (b - a) / 3) * B * 1000 && s.t < T0 + b * B * 1000);
    const total = Math.round(gens.reduce((x, g) => x + g.config.RATE_PLAN[i].rate, 0) * 100) / 100;
    const s = {
      n: i + 1, rate: total, sec: p.sec, created: all.c, createFail: all.f, cancelled: all.x,
      failPct: all.c + all.f ? Math.round((1000 * all.f) / (all.c + all.f)) / 10 : null,
      completionPct: all.c - all.x > 0 ? Math.min(100, Math.round((1000 * done.d) / (all.c - all.x)) / 10) : null,
      srvErrPct: all.q ? Math.round((10000 * all.e) / all.q) / 100 : null,
      orderP95: p95(end.h.order), acceptP95: p95(end.h.accept), healthP95: p95(end.h.health), locP95: p95(end.h.loc),
      cpuAvg: cs.length ? Math.round(cs.reduce((x, y) => x + (y.avgCpuPct || 0), 0) / cs.length) : null,
      cpuMax: cs.length ? Math.round(Math.max(...cs.map((y) => y.maxCpuPct || 0))) : null,
      sockets: cs.length ? Math.max(...cs.map((y) => y.total || 0)) : null, mongo: cs.length ? Math.max(...cs.map((y) => y.mongoConn || 0)) : null,
      why: [],
    };
    if (s.created < total * p.sec * 0.95) s.why.push(`sifariş az (${s.created})`);
    if (s.failPct > 0.5) s.why.push(`yaratma xətası ${s.failPct}%`);
    if (s.completionPct < 95) s.why.push(`tamamlanma ${s.completionPct}%`);
    if (s.orderP95 == null || s.orderP95 > 1000) s.why.push(`sifariş p95 ${s.orderP95} ms`);
    if (s.healthP95 == null || s.healthP95 > 500) s.why.push(`server p95 ${s.healthP95} ms`);
    if (s.srvErrPct > 0.5) s.why.push(`server xətası ${s.srvErrPct}%`);
    s.pass = !s.why.length;
    stages.push(s);
  });
  const bad = stages.find((s) => !s.pass);
  if (bad) reasons.push(`pillə ${bad.n} (${bad.rate}/san) keçmədi: ${bad.why.join(', ')}`);
}
// Server sağlamdırsa (CPU < 70%, event loop p95 < 200 ms), amma klient tərəfi pisdirsə: problem GENERATORDADIR
// (yük yaradan kompüter yetişmir — server və generator eyni kompüterdədirsə tez-tez olur). Belə nəticə serverə aid deyil.
const serverHealthy = cap && cap.maxLoopP95Ms != null && cap.maxLoopP95Ms < 200 && cap.avgCpuPct < 70
  && cap.peakConnections >= (drivers + customers) * 0.9;
let verdict = reasons.length ? 'FAIL' : 'PASS';
if (verdict === 'FAIL' && serverHealthy) {
  if (healthP95 > 0 && healthP95 < 1000) {
    // Klient /health-i tez alır (generator yetişir), server CPU-su boşdur, amma API yavaşdır:
    // darboğaz serverin gözlədiyi xarici asılılıqdadır (adətən MongoDB: tier limiti, region gecikməsi, kilid).
    reasons.push(`server CPU boşdur və /health tezdir (p95 ${healthP95} ms), amma API sorğuları yavaşdır — server nəyisə GÖZLƏYİR (baza, kilid, ardıcıl sorğular). Atlas Metrics-də CPU/növbə yüksəkdirsə baza, deyilsə tətbiq daxili gözləmə; server logunda "[order] yavaş yaratma" sətirlərinə baxın`);
  } else {
    verdict = 'INVALID';
    reasons.push('server sağlam idi (CPU və gecikmə normal) — yük yaradan kompüter yetişmədi; generator sayını azaldın və ya başqa kompüterdən yük verin');
  }
}

const out = {
  label, verdict, reasons, stages,
  load: { drivers, customers, concurrent: drivers + customers, ordersPerSec: rate, durationSec: cfg.DURATION, client: cfg.CLIENT, generators: gens.length },
  orders: { created, completed, cancelled, createFail, completionPct: Math.round(completion * 1000) / 10 },
  sockets: { errors: sockErr, disconnects: counters.disconnects || 0 },
  totalErrors, errors, latency, server: cap ? { ...cap, timeline: undefined } : null,
};
const dir = path.join(__dirname, 'results');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${label}-summary.json`), JSON.stringify(out, null, 2));

const L = (k) => latency[k] ? `${latency[k].p50} / ${latency[k].p95} / ${latency[k].p99}` : '-';
console.log(`\n===== ${label}: ${verdict} =====`);
console.log(`Yük: ${drivers} sürücü + ${customers} sərnişin = ${drivers + customers} eyni vaxtlı, ${rate}/san sifariş, ${cfg.DURATION}s, ${gens.length} generator`);
console.log(`Sifariş: yaradıldı ${created}, tamamlandı ${completed} (${out.orders.completionPct}%), ləğv ${cancelled}, yaratma xətası ${createFail}`);
if (stages.length) {
  const M = (r, k) => (Math.round((r * 86400 * 30) / k / 1e5) / 10).toFixed(1);
  console.log('--- PILLELER (KADEMELER) ---');
  stages.forEach((s) => console.log(`KADEME ${s.n} | ${s.rate}/s | ${s.pass ? 'GECTI' : 'KALDI'} | siparis ${s.created} | olusturulamayan ${s.failPct}% | tamamlanan ${s.completionPct}% | siparis p95 ${s.orderP95} ms | sunucu hatasi ${s.srvErrPct}% | CPU ${s.cpuAvg}/${s.cpuMax}% | soket ${s.sockets} | Mongo ${s.mongo}${s.why.length ? ` | sebep: ${s.why.join(', ')}` : ''}`));
  let best = null; for (const s of stages) { if (!s.pass) break; best = s; }
  console.log(best ? `KADEME-SONUC: kanitlanan en yuksek hiz ${best.rate} siparis/s | ayda ${M(best.rate, 3)} - ${M(best.rate, 2.5)} milyon (yogun saat ortalamanin 3 - 2.5 kati ise)${best.n === stages.length ? ' | tum kademeler gecti: gercek sinir daha yuksek olabilir' : ` | sinir ${best.rate} ile ${stages[best.n].rate} siparis/s arasinda`}` : 'KADEME-SONUC: ilk kademe bile gecmedi');
}
console.log(`Səfər müddəti ${cfg.TRIP_S} san, eyni anda davam edən səfər: maks ${counters.tripsMax == null ? '?' : counters.tripsMax}, müştərinin sürücünü canlı gördüyü sifariş: ${counters.custSawDriverLocation || 0}`);
console.log(`Gecikmə p50/p95/p99 (ms): sifariş yarat ${L('POST /customers/orders')} | qəbul ${L('POST /drivers/orders/:id/accept')} | konum ${L('ws location ack')} | server ${L('GET /health (event loop)')}`);
console.log(`Soket xətası: ${sockErr}, qopma: ${counters.disconnects || 0}, bütün xətalar: ${totalErrors}`);
console.log(`Sürücülər: onlayn oldu ${counters.wentOnline || 0} / ${drivers}, onlayn xətası ${counters.onlineFail || 0}, server tərəfindən offline edildi ${counters.sweptOffline || 0}`);
if (cap) {
  console.log(`Server: pik bağlantı ${cap.peakConnections}, proses ${cap.processes}, CPU orta/maks ${cap.avgCpuPct}% / ${cap.maxCpuPct}%, event loop p95 maks ${cap.maxLoopP95Ms} ms, RAM ${cap.maxRssMb} MB, Mongo bağlantı ${cap.maxMongoConn}`);
  Object.entries(cap.redisPeak || {}).forEach(([p, r]) => console.log(`Redis (${p}): ${r.mb} MB, ${r.ops} əməliyyat/san, ${r.clients} bağlantı`));
  const d = cap.dispatch;
  if (d) {
    console.log(`Dispatch: cəhd ${d.advances}, təklif ${d.offered}, sürücüsüz ${d.noDriver}, vaxtı bitən ${d.expired}, yarış ${d.lostRace} | axtarışda maks ${d.searchingMax} sifariş, tick maks ${d.tickMaxMs} ms, bir dövrdə maks ${d.dueMax}`);
    console.log(`Dispatch orta ms (cəhd başına): ${Object.entries(d.avgMs || {}).map(([k, v]) => `${k} ${v}`).join(', ')} | maks ${d.maxMs} ms`);
    if (d.topSkip && d.topSkip.length) console.log(`Sürücü atlanma səbəbləri: ${d.topSkip.map(([k, v]) => `${k} ${v}`).join(', ')}`);
    if (d.searchingTimeline) console.log(`Axtarışda olan sifarişlər (5 san-dən bir): ${d.searchingTimeline.filter((_, i) => i % 6 === 0).join(' ')}`);
  }
}
console.log(`Ən pis generatorda p95: sifariş yarat ${(worst['POST /customers/orders'] || {}).p95 || '-'} ms (yuxarıdakı rəqəmlər BÜTÜN sorğular üzrədir)`);
if (cap && (cap.perProcess || []).length) {
  console.log('Server prosesləri (ən uzun donma üzrə): dyno | CPU orta/maks % | CPU növbəsi orta/maks % | RAM MB | soket | 1 san-dən uzun donmalar');
  cap.perProcess.forEach((p) => console.log(`  ${p.id} | ${p.cpuAvg}/${p.cpuMax} | ${p.waitAvg == null ? '-' : `${p.waitAvg}/${p.waitMax}`} | ${p.rssMb} | ${p.sockets} | ${p.freezeCount ? `${p.freezeCount} dəfə: ${p.freezes.map((f) => `${new Date(f.at).toISOString().slice(11, 19)} ${f.ms} ms (öz işi ${f.cpuMs}, CPU növbəsi ${f.waitMs == null ? '?' : f.waitMs})`).join('; ')}` : 'yox'}`));
}
const sw = Object.entries(slow).sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log(sw.length ? `5 san-dən uzun sorğular (10 san-lik pəncərə, UTC): ${sw.map(([w, n]) => `${new Date(w * 10000).toISOString().slice(11, 19)}=${n}`).join(', ')}` : '5 san-dən uzun sorğu yoxdur');
if (reasons.length) console.log(`Səbəb: ${reasons.join('; ')}`);
console.log(`Tam xülasə: ${path.join(dir, `${label}-summary.json`)}`);
process.exit(0);
