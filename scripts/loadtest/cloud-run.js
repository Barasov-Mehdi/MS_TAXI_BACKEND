#!/usr/bin/env node
/**
 * Yük testini BULUDDA (Heroku one-off dyno içində) işlədir: yük generatoru serverlə eyni regionda olur,
 * ev interneti / modem / provayder (CGNAT) məhdudiyyətləri nəticəyə qarışmır.
 *
 *   heroku run -s standard-2x -a <staging-app> -- node scripts/loadtest/cloud-run.js <API> "500:500,1000:1000"
 *   heroku run -s standard-2x -a <staging-app> -- node scripts/loadtest/cloud-run.js <API> auto
 *     auto: yük özü artırılır (AUTO_START=6000-dən, hər dəfə +AUTO_STEP=1000 eyni vaxtlı tətbiq, yarısı sürücü)
 *     ilk keçməyən kademəyə qədər; nəticə: keçən ən böyük kademə = maksimum. AUTO_MAX (11000) yük maşınının
 *     öz həddidir; ona çatılarsa "server bundan da çoxunu kaldırır" deyilir.
 *
 * Dyno-da artıq olanlar: MONGODB_URI (staging bazası), JWT_ACCESS_SECRET, ADMIN_PASSWORD.
 * Təhlükəsizlik: seed/prep yalnız ünvanında staging/stg/loadtest olan bazada işləyir; API-də "prod" olsa dayanır.
 * İstəyə bağlı env: DURATION (120), GENS (generator sayı, avtomatik), KEEP_GOING=1, RATE (sifariş/san, avtomatik).
 */
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const API = (process.argv[2] || '').replace(/\/+$/, '');
const AUTO = (process.argv[3] || '').trim().toLowerCase() === 'auto';
const AUTO_START = Number(process.env.AUTO_START || 6000);
const AUTO_STEP = Number(process.env.AUTO_STEP || 1000);
const AUTO_MAX = Number(process.env.AUTO_MAX || 11000);
const STEPS = AUTO
  ? (() => {
    const out = [];
    for (let t = AUTO_START; t <= AUTO_MAX; t += AUTO_STEP) out.push({ d: Math.floor(t / 2), c: Math.ceil(t / 2) });
    return out;
  })()
  : (process.argv[3] || '500:500,1000:1000,1500:1500,2000:2000,3000:3000')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => { const [d, c] = s.split(':').map(Number); return { d, c }; });
// Yük maşınının öz CPU-su bu həddi keçərsə ölçülən gecikmələr ona aiddir: nəticə etibarsız sayılır
const GEN_CPU_LIMIT = Number(process.env.GEN_CPU_LIMIT || 85);
const DURATION = Number(process.env.DURATION || 120);
const KEEP_GOING = process.env.KEEP_GOING === '1';

const die = (m) => { console.error(`XƏTA: ${m}`); process.exit(1); };
if (!/^https?:\/\//.test(API)) die('API ünvanı verilməyib (1-ci arqument)');
if (/prod/i.test(API)) die('API ünvanında "prod" var — dayandırıldı');
if (!/(staging|stg|loadtest)/i.test(process.env.MONGODB_URI || '')) die('MONGODB_URI staging bazası deyil — dayandırıldı');
if (!process.env.JWT_ACCESS_SECRET) die('JWT_ACCESS_SECRET yoxdur');

const baseEnv = {
  ...process.env,
  LOADTEST_TARGET: 'staging',
  CLIENT: 'v2',
  TRIP_S: process.env.TRIP_S || '20',
  ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
  API,
};

function run(cmd, args, env, outFile) {
  return new Promise((resolve) => {
    const out = outFile ? fs.openSync(outFile, 'w') : 'inherit';
    const p = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', out, 'inherit'] });
    p.on('exit', (code) => { if (outFile) fs.closeSync(out); resolve(code); });
  });
}

(async () => {
  console.log(`== Bulud testi: ${API}`);
  try { console.log(`== dyno: ${process.env.DYNO || '?'} | nüvə: ${require('os').cpus().length} | RAM: ${Math.round(require('os').totalmem() / 1e9 * 10) / 10} GB | açıq fayl limiti: ${execSync('sh -c "ulimit -n"').toString().trim()}`); } catch (_) { /* yox */ }

  // socket.io-client production slug-da yoxdur (devDependency) — dyno daxilində ayrıca qovluğa qurulur
  console.log('== socket.io-client qurulur...');
  try {
    execSync('npm install --prefix /tmp/sio --no-audit --no-fund --loglevel=error socket.io-client@^4.8.4', { stdio: 'inherit' });
  } catch (_) { die('socket.io-client qurulmadı'); }
  baseEnv.NODE_PATH = '/tmp/sio/node_modules';

  const rateFor = (d, c) => (process.env.RATE ? Number(process.env.RATE) : Math.max(0.5, Math.round(((d + c) / 4000) * 10) / 10));
  const plan = STEPS.map(({ d, c }) => ({ d, c, rate: rateFor(d, c) }));
  const needD = Math.max(1000, ...plan.map((s) => s.d));
  const needC = Math.max(2000, ...plan.map((s) => s.c + Math.ceil(s.rate * (20 + 3 + 260)) + 1000));

  console.log('== Tarif və admin');
  if (await run('node', ['src/jobs/seed.js'], baseEnv)) die('seed alınmadı');
  console.log(`== Saxta hesablar: ${needD} sürücü / ${needC} sərnişin`);
  if (await run('node', ['scripts/loadtest/seed.js', String(needD), String(needC)], baseEnv)) die('loadtest seed alınmadı');

  const resDir = path.join(__dirname, 'results');
  fs.mkdirSync(resDir, { recursive: true });
  const table = [];

  for (const st of plan) {
    const total = st.d + st.c;
    const gens = Number(process.env.GENS) || Math.max(1, Math.ceil(total / 2500));
    const perD = Math.floor(st.d / gens);
    const perC = Math.floor(st.c / gens);
    const label = `D${st.d}-C${st.c}`;
    const ramp = String(Math.max(30, Math.ceil(total / 100)));
    console.log(`\n== KADEME ${label}: ${perD * gens} sürücü + ${perC * gens} sərnişin, ${st.rate}/san sifariş, ${DURATION} san, ${gens} generator`);

    if (await run('node', ['scripts/loadtest/prep.js', String(perD * gens)], baseEnv)) die('prep alınmadı');
    await new Promise((r) => setTimeout(r, 5000));

    const stepEnv = { ...baseEnv, DURATION: String(DURATION), RAMP_S: ramp };
    const capFile = path.join(resDir, `cap-${label}.json`);
    const jobs = [run('node', ['scripts/loadtest/capmon.js'], stepEnv, capFile)];
    const genFiles = [];
    for (let g = 0; g < gens; g++) {
      const gf = path.join(resDir, `${label}-g${g}.json`);
      genFiles.push(gf);
      jobs.push(run('node', ['--max-old-space-size=700', 'scripts/loadtest/load.js'], {
        ...stepEnv,
        GEN_COUNT: String(gens), GEN_INDEX: String(g), LABEL: `${label}-g${g}`,
        DRIVERS: String(perD), OPEN_CUSTOMERS: String(perC), ORDER_RATE: String(Math.round((st.rate / gens) * 1000) / 1000),
      }, gf));
    }
    await Promise.all(jobs);

    await run('node', ['scripts/loadtest/merge.js', label, capFile, ...genFiles], baseEnv);
    let res = null;
    try { res = JSON.parse(fs.readFileSync(path.join(resDir, `${label}-summary.json`), 'utf8')); } catch (_) { /* yox */ }
    let verdict = res ? res.verdict : 'FAIL';
    // Yük maşınının CPU-su (load.js timeline: genCpuPct)
    let genCpuMax = 0;
    for (const gf of genFiles) {
      try {
        const tl = fs.readFileSync(gf.replace(/\.json$/, '.timeline.jsonl'), 'utf8').trim().split('\n');
        for (const line of tl) {
          const r = JSON.parse(line);
          if (r.genCpuPct > genCpuMax) genCpuMax = r.genCpuPct;
        }
      } catch (_) { /* yox */ }
    }
    if (genCpuMax >= GEN_CPU_LIMIT && verdict !== 'PASS') {
      verdict = 'INVALID';
      console.log(`!! Yük maşınının CPU-su ${genCpuMax}% oldu — bu kademənin nəticəsi serveri yox, yük maşınını ölçür.`);
    }
    table.push({
      Kademe: label, Netice: verdict, EyniVaxtli: total,
      Sifaris: res ? `${res.orders.completed}/${res.orders.created}` : '-',
      SifarisP95ms: res && res.latency['POST /customers/orders'] ? res.latency['POST /customers/orders'].p95 : '-',
      ServerCPU: res && res.server ? `${res.server.avgCpuPct}%/${res.server.maxCpuPct}%` : '-',
      LoopP95ms: res && res.server ? res.server.maxLoopP95Ms : '-',
      Baglanti: res && res.server ? `${res.server.peakConnections}/${total}` : '-',
      YukMasiniCPU: genCpuMax ? `${genCpuMax}%` : '-',
    });
    if (res) console.log(`SUMMARY_JSON ${label} ${JSON.stringify({ verdict: res.verdict, reasons: res.reasons, orders: res.orders, sockets: res.sockets, errors: res.errors, server: res.server })}`);
    if (verdict !== 'PASS' && !KEEP_GOING) { console.log('!! Bu kademe keçmədi — böyük kademələr işə salınmır (KEEP_GOING=1 ilə davam etmək olar).'); break; }
  }

  console.log('\n==== ÜMUMİ NƏTİCƏ ====');
  console.table(table);
  if (AUTO) {
    const passed = table.filter((r) => r.Netice === 'PASS');
    const best = passed.length ? passed[passed.length - 1] : null;
    const last = table[table.length - 1];
    console.log('\n==== MAKSİMUM (avtomatik) ====');
    if (!best) {
      console.log(`Başlanğıc kademə (${AUTO_START}) belə keçmədi. AUTO_START-ı azaldıb yenidən işə salın.`);
    } else if (last && last.Netice === 'PASS') {
      console.log(`Server ${best.EyniVaxtli} eyni vaxtlı tətbiqi keçdi və yük maşınının həddinə (${AUTO_MAX}) çatıldı: real maksimum bundan da yüksəkdir.`);
    } else {
      console.log(`MAKSİMUM: ${best.EyniVaxtli} eyni vaxtlı açıq tətbiq (sifariş p95 ${best.SifarisP95ms} ms, CPU ${best.ServerCPU}).`);
      console.log(`${last.EyniVaxtli}-də keçmədi (${last.Netice}).`);
    }
  }
})().catch((e) => die(e && e.message));
