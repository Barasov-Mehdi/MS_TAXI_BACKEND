#!/usr/bin/env node
/**
 * Yük testi — yalnız Heroku saytından idarə olunur (CLI / PowerShell lazım deyil).
 *
 *   1. Settings → Config Vars:  YUK_TEST = kucuk-1
 *   2. Resources → yuk dyno = 1 (Standard-2X). Test özü başlayır.
 *   3. More → View logs: "YUK SONUC" sətirləri (hər 30 san təkrar yazılır).
 *   4. Resources → yuk dyno = 0.
 *
 * YUK_TEST = <növ>-<ad>. Növlər aşağıda (PRESETS): kucuk / orta / buyuk — sifariş yükü, isaret — xəritə nişanları, harita — baras-map. Hər ad BİR dəfə işləyir: Heroku dyno-nu yenidən başlatsa test təkrar
 * getmir. Təkrar üçün adı dəyişin: kucuk-2. Adda "ayna" varsa AYNA_MODE=live tələb olunur və saxta sənədlər yaradılır.
 *
 * TƏHLÜKƏSİZLİK: test bazadakı BÜTÜN sürücü / müştəri / sifarişləri silir. Ona görə əvvəlcə yoxlanılır:
 *  - baza ünvanında staging / stg / loadtest sözü var; yeni sistemin bazası (PROTECTED_DB) deyil;
 *  - bazada saxta olmayan istifadəçi yoxdur; API yeni sistemin serveri (PROTECTED_API) deyil.
 */
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const E = process.env;
const PROTECTED_DB = /barastaxi\.ybh2pb0/i;
const PROTECTED_API = /barastaxicompany/i;
const API = (E.YUK_API || 'https://barastaxi-c3d8898a0006.herokuapp.com').replace(/\/+$/, '');

// d: sürücü, c: açıq müştəri tətbiqi, rate: sifariş/san (cəmi), sec: ölçmə, dynos: lazım olan "yuk" dyno sayı
const PRESETS = {
  mini: { d: 100, c: 100, rate: 1, sec: 60, dynos: 1 },
  kucuk: { d: 500, c: 500, rate: 1, sec: 180, dynos: 1 },
  orta: { d: 3000, c: 3500, rate: 3, sec: 300, dynos: 1 }, // 18.12.2026 M10 testi ilə eyni yük
  buyuk: { d: 22000, c: 28000, rate: 25, sec: 720, dynos: 10 }, // ayda ~17 milyonluq sınaqla eyni yük
  // Radar, keçid, svetofor, tabela, mağaza məlumatının tətbiqlərə endirilməsi (signtest.js)
  isaret: { kind: 'sign', dynos: 1 },
  // baras-map: xəritə karoları, marşrut, məsafə (maptest.js). Nəticə: problemsiz neçə sorğu/san
  harita: { kind: 'map', dynos: 1 },
};

const NAME = String(E.YUK_TEST || '').trim();
const preset = PRESETS[NAME.split('-')[0]];
const shard = Math.max(0, Number((/\.(\d+)$/.exec(E.DYNO || '') || [])[1] || 1) - 1);
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const log = (m) => console.log(`YUK | ${m}`);
/** Proses çıxsa Heroku onu yenidən başladır və test təkrar gedər: ona görə nəticəni yazıb gözləyir. */
async function park(lines) {
  for (;;) {
    lines.forEach((l) => console.log(l));
    await wait(E.YUK_BIR_KEZ ? 1 : 30_000);
    if (E.YUK_BIR_KEZ) process.exit(0);
  }
}
const run = (args, env) => new Promise((resolve) => {
  spawn('node', args, { cwd: ROOT, env: { ...E, ...env }, stdio: 'inherit' }).on('exit', (code) => resolve(code));
});

/** Çıxışı həm loga yazır, həm də qaytarır (nəticə təkrar göstərilsin). */
const capture = (args, env) => new Promise((resolve) => {
  let text = '';
  const p = spawn('node', args, { cwd: ROOT, env: { ...E, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const add = (d) => { text = (text + d).slice(-20000); process.stdout.write(d); };
  p.stdout.on('data', add);
  p.stderr.on('data', add);
  p.on('exit', (code) => resolve({ code, text }));
});
async function special(kind) {
  const env = { LOADTEST_TARGET: 'staging', NODE_OPTIONS: '', API, ACCESS_SECRET: E.JWT_ACCESS_SECRET };
  if (kind === 'map') {
    return capture(['scripts/loadtest/maptest.js'], { ...env, REDIS_URL: '', MAP_URL: E.OSRM_URL || E.MAP_SERVER_URL || '', MAP_KEY: E.OSRM_KEY || '', MAPTEST_ALLOW_OLD: '1', MODE: 'mix', STEPS: E.YUK_PILLE || '25,50,100,200,400', STEP_S: '45', LABEL: NAME });
  }
  if (await run(['src/jobs/seed.js'], env)) return { code: 1, text: 'seed' };
  if (await run(['scripts/loadtest/seed.js', '200', '5000'], env)) return { code: 1, text: 'hesaplar' };
  return capture(['scripts/loadtest/signtest.js'], { ...env, STEPS: E.YUK_PILLE || '50,100,200,400' });
}

async function guard() {
  const uri = E.MONGODB_URI || '';
  if (PROTECTED_DB.test(uri)) return 'MONGODB_URI YENI SISTEMIN VERITABANI! Test baslatilmadi.';
  if (PROTECTED_API.test(API)) return 'YUK_API yeni sistemin sunucusu! Test baslatilmadi.';
  if (!/(staging|stg|loadtest)/i.test(uri)) return 'MONGODB_URI icinde "loadtest" yok: adresin sonundaki veritabani adini loadtest yapin.';
  if (!E.JWT_ACCESS_SECRET || !E.REDIS_URL) return 'JWT_ACCESS_SECRET veya REDIS_URL yok.';
  const { MongoClient } = require('mongodb');
  let m;
  try { m = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 15000, maxPoolSize: 1 }); } catch (e) { return `MongoDB'ye baglanilamadi (${e.codeName || e.name}): sifre ve Atlas Network Access.`; }
  try {
    const real = await m.db().collection('users').countDocuments({ role: { $ne: 'ADMIN' }, phone: { $not: /^\+99490/ } }, { limit: 1 });
    if (real) return `"${m.db().databaseName}" veritabaninda GERCEK kullanici var. Test onlari silerdi, baslatilmadi. Bos bir veritabani adi kullanin (loadtest).`;
  } finally { await m.close(); }
  const ayna = /ayna/i.test(NAME);
  if (ayna !== (String(E.AYNA_MODE || '').toLowerCase() === 'live')) return ayna ? 'Adinda "ayna" var ama AYNA_MODE=live degil.' : 'AYNA_MODE=live acik: test adina "ayna" ekleyin veya AYNA_MODE degerini silin.';
  if (ayna && !/^http:\/\/127\.0\.0\.1:3998$/.test(E.AYNA_API_URL || '')) return 'AYNA testi yalniz sahte sunucuyla yapilir: AYNA_API_URL = http://127.0.0.1:3998';
  return null;
}

async function serverReady() {
  let good = 0;
  for (let i = 0; i < 120 && good < 4; i += 1) {
    let ok = false;
    try { ok = (await fetch(`${API}/health`, { signal: AbortSignal.timeout(8000) })).ok; } catch (_) { /* hələ yox */ }
    good = ok ? good + 1 : 0;
    if (!ok && i % 6 === 0) log(`sunucu bekleniyor: ${API}`);
    await wait(5000);
  }
  return good >= 4;
}

(async () => {
  if (!NAME) return park(['YUK | YUK_TEST yok. Settings > Config Vars: YUK_TEST = kucuk-1']);
  if (!preset || !/^[a-z]+-[a-z0-9-]{1,30}$/i.test(NAME)) return park([`YUK | YUK_TEST yanlis: "${NAME}". Ornek: ${Object.keys(PRESETS).map((k) => `${k}-1`).join(', ')}`]);
  if (shard >= preset.dynos) return park([`YUK | ${E.DYNO} gereksiz: bu test icin ${preset.dynos} yuk dyno yeter.`]);
  const stop = await guard();
  if (stop) return park([`YUK | DURDU: ${stop}`]);

  const { createClient } = require('redis');
  const c = createClient({ url: E.REDIS_URL, socket: E.REDIS_URL.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
  c.on('error', () => {});
  await c.connect();
  const K = (x) => `yuk:${NAME}:${x}`;
  const result = async () => {
    if (preset.kind) {
      const text = await c.get(K('sonuc'));
      if (!text) return [`YUK SONUC | ${NAME}: sonuc yok (test yarida kaldi). Yeni ad verin, or. ${NAME.split('-')[0]}-${Date.now() % 1000}`];
      return [`YUK SONUC | ===== ${NAME} =====`, ...text.split('\n').filter(Boolean).map((l) => `YUK SONUC | ${l}`), 'YUK SONUC | BITTI. Resources sayfasinda yuk dyno sayisini 0 yapin.'];
    }
    const r = JSON.parse((await c.get(`results:load:${NAME}`)) || 'null');
    if (!r) return [`YUK SONUC | ${NAME}: sonuc yok (test yarida kaldi). Yeni ad verin, or. ${NAME.split('-')[0]}-${Date.now() % 1000}`];
    const out = [`YUK SONUC | ===== ${NAME} | ${r.finishedAt} =====`];
    String(r.text || '').split('\n').filter((l) => l.trim()).slice(0, 40).forEach((l) => out.push(`YUK SONUC | ${l}`));
    out.push('YUK SONUC | BITTI. Resources sayfasinda yuk dyno sayisini 0 yapin.');
    return out;
  };

  if (!(await c.set(K(`basladi:${shard}`), String(Date.now()), { NX: true, EX: 7 * 86400 }))) return park(shard === 0 ? await result() : [`YUK | ${E.DYNO}: "${NAME}" zaten calisti.`]);

  if (preset.dynos > 1) {
    await c.sAdd(K('hazir'), String(shard));
    await c.expire(K('hazir'), 86400);
    for (let i = 0; (await c.sCard(K('hazir'))) < preset.dynos; i += 1) {
      if (i % 6 === 0) log(`${await c.sCard(K('hazir'))} / ${preset.dynos} yuk makinesi hazir. Resources > yuk = ${preset.dynos} olmali.`);
      await wait(5000);
    }
  }
  if (!(await serverReady())) return park(['YUK | DURDU: sunucu 10 dakikada cevap vermedi (web dyno acik mi?). Duzeltip YUK_TEST adini degistirin.']);
  if (preset.kind === 'map' && E.YUK_HARITA_ONAY !== 'evet') {
    await c.del(K(`basladi:${shard}`)); // təsdiqdən sonra eyni ad yenidən işləsin
    return park(['YUK | DURDU: harita testi baras-map sunucusunu bilerek zorlar. Yeni sunucu (barastaxicompany) da ayni OSRM_URL adresini kullaniyorsa gercek kullanicilarin haritasi yavaslar.',
      'YUK | Yeni sunucunun OSRM_URL adresi FARKLI ise: YUK_HARITA_ONAY=evet ekleyin ve yuk dynosunu yeniden baslatin.']);
  }
  if (preset.kind) {
    log(`BASLIYOR ${NAME}`);
    const { code, text } = await special(preset.kind);
    if (code) return park([`YUK | DURDU: test hata ile bitti (kod ${code}).`, ...text.split('\n').slice(-6).map((l) => `YUK | ${l}`)]);
    await c.set(K('sonuc'), text.split('\n').filter((l) => !/^MAP_JSON|^==/.test(l)).join('\n'), { EX: 7 * 86400 });
    return park(await result());
  }
  if (shard === 0) log(`BASLIYOR ${NAME}: ${preset.d} surucu + ${preset.c} musteri, ${preset.rate} siparis/sn, ${preset.sec} sn`);

  const code = await run(['scripts/loadtest/cloud-run.js', API, `${preset.d}:${preset.c}`], {
    SHARDS: String(preset.dynos), SHARD: String(shard), RUN_ID: NAME, RATE: String(preset.rate), DURATION: String(preset.sec),
    LOADTEST_AYNA: /ayna/i.test(NAME) ? '1' : '', NODE_OPTIONS: '',
  });
  if (shard !== 0) return park([`YUK | ${E.DYNO} isini bitirdi. Sonuc yuk.1 logunda.`]);
  return park(code ? [`YUK | DURDU: test hata ile bitti (kod ${code}). Yukaridaki XƏTA satirina bakin.`] : await result());
})().catch((e) => park([`YUK | DURDU: ${(e && e.message) || e}`]));
