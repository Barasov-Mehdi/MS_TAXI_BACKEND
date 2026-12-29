#!/usr/bin/env node
/**
 * Yük testini BULUDDA (Heroku one-off dyno içində) işlədir: yük generatoru serverlə eyni regionda olur,
 * ev interneti / modem / provayder (CGNAT) məhdudiyyətləri nəticəyə qarışmır.
 *
 *   heroku run -s standard-2x -a <staging-app> -- node scripts/loadtest/cloud-run.js <API> "500:500,1000:1000"
 *   heroku run -s standard-2x -a <staging-app> -- node scripts/loadtest/cloud-run.js <API> auto
 *     auto: yük özü artırılır (AUTO_START=6000-dən, hər dəfə +AUTO_STEP=1000 eyni vaxtlı tətbiq, yarısı sürücü)
 *     ilk keçməyən kademəyə qədər; nəticə: keçən ən böyük kademə = maksimum. AUTO_MAX (maşın sayı × 7000) yük
 *     maşınlarının öz həddidir; ona çatılarsa "server bundan da çoxunu kaldırır" deyilir.
 *
 * Bir neçə yük maşını (paylanmış test, bir maşın ~6 000 virtual telefona qədər):
 *   SHARDS=3 SHARD=0 RUN_ID=x ... (əsas: hesabları yaradır, server ölçür, nəticəni birləşdirir)
 *   SHARDS=3 SHARD=1 RUN_ID=x ... / SHARD=2 ...  (heroku run:detached ilə)
 *   Maşınlar staging Redis-i (REDIS_URL) üzərindən razılaşır: eyni anda başlayır, nəticələr əsasda birləşir.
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
const SHARDS_ENV = Math.max(1, Number(process.env.SHARDS || 1));
const PER_MACHINE_ENV = Number(process.env.PER_MACHINE || 7000);
const AUTO_START = Number(process.env.AUTO_START || 6000);
const AUTO_STEP = Number(process.env.AUTO_STEP || 1000);
// Bir neçə maşında addım faizlə böyüyür (6 000 → 7 500 → 9 400 ...): yüksək rəqəmlərə tez çatmaq üçün
const AUTO_GROWTH = Number(process.env.AUTO_GROWTH || (SHARDS_ENV > 1 ? 1.25 : 1));
const AUTO_MAX = Number(process.env.AUTO_MAX || SHARDS_ENV * PER_MACHINE_ENV);
const STEPS = AUTO
  ? (() => {
    const out = [];
    for (let t = AUTO_START; t <= AUTO_MAX; t = Math.max(t + AUTO_STEP, Math.round((t * AUTO_GROWTH) / 100) * 100)) {
      out.push({ d: Math.floor(t / 2), c: Math.ceil(t / 2) });
    }
    return out;
  })()
  : (process.argv[3] || '500:500,1000:1000,1500:1500,2000:2000,3000:3000')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => { const [d, c] = s.split(':').map(Number); return { d, c }; });
// Yük maşınının öz CPU-su bu həddi keçərsə ölçülən gecikmələr ona aiddir: nəticə etibarsız sayılır
const GEN_CPU_LIMIT = Number(process.env.GEN_CPU_LIMIT || 85);
// Paylanmış test
const SHARDS = Math.max(1, Number(process.env.SHARDS || 1));
const SHARD = Math.min(SHARDS - 1, Math.max(0, Number(process.env.SHARD || 0)));
const MAIN = SHARD === 0;
const RUN_ID = process.env.RUN_ID || 'single';
// Nəticələr Redis-ə də yazılır (7 gün): çox dynolu yükdə Heroku logu (tətbiq üzrə son 1500 sətir) saniyələr içində
// dolur və nəticə sətirləri itirdi. Oxumaq: heroku run -a <app> -- node scripts/e2e/results.js
const stageResults = [];
const mergeTexts = [];
async function saveResults(table) {
  if (!MAIN || !process.env.REDIS_URL) return;
  try {
    const c = await coord();
    const doc = JSON.stringify({ kind: 'load', runId: RUN_ID, api: API, finishedAt: new Date().toISOString(), table, stages: stageResults, text: mergeTexts.join('\n') });
    await c.set('results:load:last', doc, { EX: 7 * 24 * 3600 });
    await c.set(`results:load:${RUN_ID}`, doc, { EX: 7 * 24 * 3600 });
    console.log('== Nəticə Redis-ə yazıldı (results:load:last)');
  } catch (e) {
    console.log(`!! Nəticə Redis-ə yazılmadı: ${e && e.message}`);
  }
}
const FREEZE_LIMIT_MS = Number(process.env.FREEZE_LIMIT_MS || 3000);
/** Bu prosesin və uşaqlarının (generatorlar) yaddaşı: RSS və swap, MB (Linux /proc). */
function memNow() {
  const out = { rss: 0, swap: 0 };
  const walk = (pid) => {
    try {
      const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const g = (k) => Number((new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(s) || [])[1] || 0) / 1024;
      out.rss += g('VmRSS'); out.swap += g('VmSwap');
      fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).forEach(walk);
    } catch (_) { /* proses bitib */ }
  };
  walk(process.pid);
  return { rss: Math.round(out.rss), swap: Math.round(out.swap) };
}
const PER_GEN = Number(process.env.PER_GEN || 2000); // bir generator prosesi neçə virtual telefon
const PER_MACHINE = PER_MACHINE_ENV; // bir maşın (1 GB) üçün təhlükəsiz hədd (ölçülüb: 7 000 keçdi, 8 000-də yük maşını yaddaşı doldu)
let rc = null;
async function coord() {
  if (rc) return rc;
  const { createClient } = require('redis');
  const url = process.env.REDIS_URL;
  if (!url) die('Paylanmış test üçün REDIS_URL lazımdır');
  rc = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
  let lastErr = '';
  rc.on('error', (e) => { lastErr = (e && (e.message || e.code)) || ''; });
  // Bağlantı limiti dolu Redis-də node-redis sonsuz təkrar edirdi: yük maşınları xəta vermədən saatlarla asılı qalırdı
  let t;
  const late = new Promise((_, no) => { t = setTimeout(() => no(new Error(`REDIS-BAGLANTI: 45 san-də qoşulmadı (${lastErr || 'cavab yoxdur'})`)), 45000); });
  try { await Promise.race([rc.connect(), late]); } catch (e) { die(e.message); } finally { clearTimeout(t); }
  return rc;
}
/** Mərhələ: 2-test.ps1 buradan oxuyur (results.js --durum). Yalnız əsas maşın yazır. */
async function phase(text) {
  if (!MAIN || !process.env.REDIS_URL) return;
  try { await (await coord()).set(K('durum'), `${new Date().toISOString().slice(11, 19)} ${text}`, { EX: 24 * 3600 }); } catch (_) { /* test davam etsin */ }
}
/** Əsas maşın dayanırsa digərləri gözləməsin. */
async function abort(why) {
  await phase(`DAYANDI: ${why}`);
  if (SHARDS > 1) await (await coord()).set(K('abort'), why, { EX: 24 * 3600 }).catch(() => {});
  die(why);
}
const K = (x) => `lt:${RUN_ID}:${x}`;
async function waitKey(key, timeoutMs) {
  const c = await coord();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const v = await c.get(key);
    if (v !== null) return v;
    const a = await c.get(K('abort'));
    if (a) die(`Əsas maşın dayandı: ${a}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}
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

  // RATE_PLAN: bütün maşınların CƏMİ sürəti ilə pillələr, məs. "10:1800,20:1800" (RATE = ən böyüyü olmalıdır)
  const PLAN = String(process.env.RATE_PLAN || '').split(',').filter(Boolean).map((x) => x.split(':').map(Number));
  const rateFor = (d, c) => (process.env.RATE ? Number(process.env.RATE) : Math.max(0.5, Math.round(((d + c) / 4000) * 10) / 10));
  const plan = STEPS.map(({ d, c }) => ({ d, c, rate: rateFor(d, c) }));
  // Generator sayı (aşağıdakı dövrlə EYNİ düstur): hesab ehtiyatı generator sayına görə hesablanır
  // Paylanmış testdə əsas maşın (SHARD 0) YÜK YARATMIR — yalnız koordinasiya, server ölçümü və nəticələrin
  // birləşdirilməsi. AUDIT (Dekabr 2026, 50 000 tətbiq): əsas maşın həm ~5 500 virtual telefon, həm də 25 generatorun
  // nəticəsini birləşdirirdi → yaddaş doldu, maşın nəticəni yazmadan öldü (yük testinin nəticəsi itdi).
  const LOAD_MACHINES = SHARDS > 1 ? SHARDS - 1 : 1;
  const gensFor = (s) => Number(process.env.GENS) || Math.max(LOAD_MACHINES, Math.ceil((s.d + s.c) / (SHARDS > 1 ? PER_GEN : 2500)));
  const needD = Math.max(1000, ...plan.map((s) => s.d));
  // Hər generator (load.js) öz payında: açıq müştəri + ceil(öz sifariş sürəti × (TRIP_S + 263)) + 50 hesab tələb edir.
  // TRIP_S (səfər müddəti) nəzərə alınır: əvvəl sabit 20 san idi və uzun səfərli testdə (TRIP_S=1200) hesab çatmadığı üçün
  // generatorlar heç başlamırdı.
  // AUDIT (Dekabr 2026): əvvəl ehtiyat sabit +1000 idi; 23 generatorda 23 × 50 = 1150 > 1000 olduğu üçün
  // hər generator ~6 hesab əskik görüb başlamırdı (D20000-C25000: 0 yük, yalançı FAIL).
  const needC = Math.max(2000, ...plan.map((s) => {
    const g = gensFor(s);
    const perGenOrders = Math.ceil((s.rate / g) * (Number(baseEnv.TRIP_S) + Number(baseEnv.PICKUP_S || 3) + 260)) + 50;
    return s.c + g * (perGenOrders + 20) + 1000;
  }));

  const accFile = path.join(__dirname, 'accounts.json');
  if (MAIN) {
    await phase('HAZIRLIK hesaplar');
    console.log('== Tarif və admin');
    if (await run('node', ['src/jobs/seed.js'], baseEnv)) await abort('seed alınmadı');
    console.log(`== Saxta hesablar: ${needD} sürücü / ${needC} sərnişin`);
    if (await run('node', ['scripts/loadtest/seed.js', String(needD), String(needC)], baseEnv)) await abort('loadtest seed alınmadı');
    if (SHARDS > 1) {
      const c = await coord();
      await c.set(K('accounts'), fs.readFileSync(accFile, 'utf8'), { EX: 8 * 3600 });
      console.log(`== Paylanmış test: ${SHARDS} maşın (RUN_ID=${RUN_ID}); digər maşınlar hesabları aldı`);
    }
  } else {
    console.log(`== Paylanmış test: maşın ${SHARD + 1}/${SHARDS} (RUN_ID=${RUN_ID}) — əsas maşının hesabları gözlənilir...`);
    const acc = await waitKey(K('accounts'), 30 * 60 * 1000);
    if (!acc) die('Əsas maşından hesablar gəlmədi (30 dəq)');
    fs.writeFileSync(accFile, acc);
  }

  const resDir = path.join(__dirname, 'results');
  fs.mkdirSync(resDir, { recursive: true });
  const table = [];

  for (const st of plan) {
    const total = st.d + st.c;
    const gens = gensFor(st);
    // Bu maşının generatorları: qlobal indeks % SHARDS === SHARD
    const mine = [];
    if (SHARDS > 1) {
      // Generatorlar yalnız SHARD 1..N-1 maşınlarında
      if (!MAIN) for (let g = 0; g < gens; g++) if (g % LOAD_MACHINES === SHARD - 1) mine.push(g);
    } else {
      for (let g = 0; g < gens; g++) mine.push(g);
    }
    const perMachine = Math.ceil(total / LOAD_MACHINES);
    if (perMachine > PER_MACHINE) {
      console.log(`!! ${total} tətbiq ${SHARDS} maşına çoxdur (maşın başına ${perMachine} > ${PER_MACHINE}). SHARDS-ı artırın; test dayandırıldı.`);
      break;
    }
    const perD = Math.floor(st.d / gens);
    const perC = Math.floor(st.c / gens);
    const label = `D${st.d}-C${st.c}`;
    const ramp = String(Math.max(30, Math.ceil(total / 100)));
    console.log(`\n== KADEME ${label}: ${perD * gens} sürücü + ${perC * gens} sərnişin, ${st.rate}/san sifariş, ${DURATION} san, ${gens} generator`);

    if (MAIN) {
      if (await run('node', ['scripts/loadtest/prep.js', String(perD * gens)], { ...baseEnv, PREP_ONLINE: '0' })) await abort('prep alınmadı');
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (SHARDS > 1) {
      // Bütün maşınlar eyni anda başlasın
      const c = await coord();
      let startAt;
      if (MAIN) {
        startAt = Date.now() + 20000;
        await c.set(K(`go:${label}`), String(startAt), { EX: 8 * 3600 });
        await c.set(K('olcum'), String(startAt + Number(ramp) * 1000), { EX: 8 * 3600 }); // xəritə testi pillələri eyni anda başlatsın
        await phase(`YUK BASLADI ${label}`);
      } else {
        startAt = Number(await waitKey(K(`go:${label}`), (15 * 60 + DURATION + total / 100 + Number(baseEnv.TRIP_S)) * 1000));
        if (!startAt) die('Əsas maşından başlama siqnalı gəlmədi');
      }
      const wait = startAt - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }

    const stepEnv = { ...baseEnv, DURATION: String(DURATION), RAMP_S: ramp };
    const capFile = path.join(resDir, `cap-${label}.json`);
    // Yük maşınının vəziyyəti (yaddaş + swap) hər 10 san Redis-ə: maşın ölsə belə son ölçü qalır
    let beat = null;
    if (SHARDS > 1 && !MAIN) {
      const c = await coord();
      let peak = 0; let swapPeak = 0;
      beat = setInterval(() => {
        const m = memNow();
        peak = Math.max(peak, m.rss); swapPeak = Math.max(swapPeak, m.swap);
        c.hSet(K(`hb:${label}`), String(SHARD), JSON.stringify({ t: Date.now(), rss: m.rss, peak, swapPeak, dyno: process.env.DYNO })).catch(() => {});
      }, 10000);
      await c.expire(K(`hb:${label}`), 8 * 3600).catch(() => {});
    }
    const jobs = MAIN ? [run('node', ['scripts/loadtest/capmon.js'], stepEnv, capFile)] : [];
    const genFiles = [];
    for (const g of mine) {
      const gf = path.join(resDir, `${label}-g${g}.json`);
      genFiles.push(gf);
      jobs.push(run('node', ['--max-old-space-size=700', 'scripts/loadtest/load.js'], {
        ...stepEnv,
        GEN_COUNT: String(gens), GEN_INDEX: String(g), LABEL: `${label}-g${g}`,
        DRIVERS: String(perD), OPEN_CUSTOMERS: String(perC), ORDER_RATE: String(Math.round((st.rate / gens) * 1000) / 1000),
        RATE_PLAN: PLAN.map(([r, sec]) => `${Math.round((r / gens) * 10000) / 10000}:${sec}`).join(','),
      }, gf));
    }
    await Promise.all(jobs);
    if (beat) clearInterval(beat);
    let missing = 0;
    const machineNotes = [];

    if (SHARDS > 1) {
      const c = await coord();
      // Hər maşın öz generator nəticələrini paylaşır; əsas maşın hamısını toplayıb birləşdirir
      for (const gf of genFiles) {
        let tl = '';
        try { tl = fs.readFileSync(gf.replace(/\.json$/, '.timeline.jsonl'), 'utf8'); } catch (_) { /* yox */ }
        let body = '';
        try { body = fs.readFileSync(gf, 'utf8'); } catch (_) { /* yox */ }
        await c.rPush(K(`res:${label}`), JSON.stringify({ name: path.basename(gf), body, tl }));
      }
      await c.expire(K(`res:${label}`), 8 * 3600);
      if (!MAIN) {
        console.log(`== ${label}: bu maşının nəticələri göndərildi, əsas maşının qərarı gözlənilir...`);
        const v = await waitKey(K(`verdict:${label}`), 20 * 60 * 1000);
        console.log(`== ${label}: ${v || 'NƏTİCƏ GƏLMƏDİ'}`);
        if (v !== 'PASS' && !KEEP_GOING) break;
        continue;
      }
      // Əsas maşın: bütün generatorların nəticəsini gözləyir
      // Son sifarişlərin səfəri TRIP_S qədər davam edir: uzun səfərli testdə 10 dəq azdır (nəticə yalandan "itmiş" sayılırdı)
      const until = Date.now() + 10 * 60 * 1000 + Number(baseEnv.TRIP_S) * 1000;
      while (Date.now() < until && (await c.lLen(K(`res:${label}`))) < gens) await new Promise((r) => setTimeout(r, 2000));
      const items = (await c.lRange(K(`res:${label}`), 0, -1)).map((x) => JSON.parse(x));
      missing = Math.max(0, gens - items.length);
      if (missing) console.log(`!! ${gens} generatordan ${items.length} nəticə gəldi (bəzi maşınlar dayanıb?)`);
      const hb = Object.entries(await c.hGetAll(K(`hb:${label}`))).map(([s, v]) => ({ s: Number(s), ...JSON.parse(v) }));
      const newest = Math.max(0, ...hb.map((h) => h.t));
      hb.sort((a, b) => a.s - b.s).forEach((h) => machineNotes.push(`maşın ${h.s} (${h.dyno || '?'}): yaddaş pik ${h.peak} MB, swap pik ${h.swapPeak} MB${newest - h.t > 60000 ? ` — ${Math.round((newest - h.t) / 1000)} san ƏVVƏL DAYANIB` : ''}`));
      genFiles.length = 0;
      for (const it of items) {
        const gf = path.join(resDir, it.name);
        fs.writeFileSync(gf, it.body || '{}');
        if (it.tl) fs.writeFileSync(gf.replace(/\.json$/, '.timeline.jsonl'), it.tl);
        genFiles.push(gf);
      }
    }

    await phase(`NETICE ${label}`);
    const mergeOut = path.join(resDir, `${label}-merge.txt`);
    await run('node', ['scripts/loadtest/merge.js', label, capFile, ...genFiles], baseEnv, mergeOut);
    try {
      const mt = fs.readFileSync(mergeOut, 'utf8');
      process.stdout.write(mt);
      mergeTexts.push(mt);
    } catch (_) { /* yox */ }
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
    // Yük maşını donubsa və ya ölübsə nəticə serveri ölçmür (sorğular 15 san-də kəsilir, donmuş proses 90 san "gecikmə" yazır)
    let freezeMs = 0; let rssMax = 0;
    for (const gf of genFiles) {
      try { const g = JSON.parse(fs.readFileSync(gf, 'utf8')).generator; if (g) { freezeMs = Math.max(freezeMs, g.freezeMaxMs); rssMax = Math.max(rssMax, g.rssMb); } } catch (_) { /* yox */ }
    }
    const gLine = `Yük maşınları: itən generator ${missing}, ən uzun donma ${freezeMs} ms, bir generatorun yaddaşı maks ${rssMax} MB\n${machineNotes.map((x) => `  ${x}\n`).join('')}`;
    process.stdout.write(gLine);
    mergeTexts.push(gLine);
    if (missing || freezeMs > FREEZE_LIMIT_MS) {
      verdict = 'INVALID';
      const why = `!! NƏTİCƏ ETİBARSIZDIR: ${missing ? `${missing} generator itib` : `yük maşını ${freezeMs} ms donub`} — bu, serverin nəticəsi deyil. Maşın sayını artırın.\n`;
      process.stdout.write(why);
      mergeTexts.push(why);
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
    stageResults.push({ label, verdict, genCpuMax, summary: res });
    if (res) console.log(`SUMMARY_JSON ${label} ${JSON.stringify({ verdict: res.verdict, reasons: res.reasons, orders: res.orders, sockets: res.sockets, errors: res.errors, server: res.server })}`);
    if (SHARDS > 1) await (await coord()).set(K(`verdict:${label}`), verdict, { EX: 8 * 3600 });
    if (verdict !== 'PASS' && !KEEP_GOING) { console.log('!! Bu kademe keçmədi — böyük kademələr işə salınmır (KEEP_GOING=1 ilə davam etmək olar).'); break; }
  }

  if (!MAIN) {
    console.log('== Bu maşının işi bitdi (ümumi nəticə əsas maşındadır).');
    if (rc) await rc.quit().catch(() => {});
    return;
  }
  console.log('\n==== ÜMUMİ NƏTİCƏ ====');
  console.table(table);
  await saveResults(table);
  await phase('BITDI');
  if (rc) await rc.quit().catch(() => {});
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
})().catch(async (e) => { if (MAIN && rc && rc.isReady) await abort((e && e.message) || 'xəta'); die(e && e.message); });
