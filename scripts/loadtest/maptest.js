#!/usr/bin/env node
/**
 * Xəritə serveri (baras-map / baras-osrm) yük testi: OSRM marşrut + matris + vektor karolar.
 *
 * PRODUCTION xəritə serverinə QARŞI İŞLƏTMƏYİN: ayrıca test tətbiqi (baras-map-test) yaradılır, eyni kodla qurulur.
 * Ünvanda "baras-map-55b9" (production) varsa skript dayanır.
 *
 * Pilləli artım: hər pillədə saniyədə N sorğu (açıq döngü — server yavaşlasa da sorğular eyni sürətlə göndərilir,
 * real istifadəçilər kimi). Pillə uğursuzdursa (xəta > 1% və ya p95 > 1500 ms) sonrakı pillələrə keçilmir.
 *
 * Env:
 *   MAP_URL   test xəritə serverinin ünvanı (https://baras-map-test-xxxx.herokuapp.com)
 *   MAP_KEY   onun OSRM_KEY-i
 *   MODE      mix (default) | route | tiles
 *   STEPS     "25,50,100,200,400,800" (saniyədə sorğu)
 *   STEP_S    hər pillənin müddəti (san), default 45
 *   LABEL     nəticə etiketi (məs. dyno tipi)
 *   REDIS_URL olsa nəticə results:map:<LABEL> açarına da yazılır (7 gün)
 */
const MAP_URL = String(process.env.MAP_URL || '').replace(/\/$/, '');
const MAP_KEY = process.env.MAP_KEY || '';
const MODE = process.env.MODE || 'mix';
const STEPS = String(process.env.STEPS || '25,50,100,200,400,800').split(',').map(Number).filter((n) => n > 0);
const STEP_S = Number(process.env.STEP_S || 45);
const LABEL = process.env.LABEL || MODE;
const MAX_INFLIGHT = Number(process.env.MAX_INFLIGHT || 3000);
const TIMEOUT_MS = Number(process.env.REQ_TIMEOUT_MS || 10000);
const FAIL_ERR_PCT = 1;
const FAIL_P95_MS = 1500;

if (!MAP_URL || !MAP_KEY) { console.error('MAP_URL və MAP_KEY lazımdır'); process.exit(2); }
// MAPTEST_ALLOW_OLD: köhnə baras-map artıq test üçündür (yuk.js verir; istifadəçinin icazəsi ilə, 29.12.2026)
const OLD_OK = process.env.MAPTEST_ALLOW_OLD === '1';
if (!OLD_OK && /baras-map-55b9/i.test(MAP_URL)) { console.error('Bu PRODUCTION xəritə serveridir. Test tətbiqinin ünvanını verin.'); process.exit(2); }

// Şəhərlər (çəki = sorğu payı). Bakı əsas yükdür.
const CITIES = [
  { name: 'Bakı', lat: 40.4093, lng: 49.8671, r: 9000, w: 0.7 },
  { name: 'Sumqayıt', lat: 40.5897, lng: 49.6686, r: 5000, w: 0.1 },
  { name: 'Gəncə', lat: 40.6828, lng: 46.3606, r: 5000, w: 0.1 },
  { name: 'Zaqatala', lat: 41.6297, lng: 46.6433, r: 4000, w: 0.1 },
];
const pickCity = () => { let x = Math.random(); for (const c of CITIES) { x -= c.w; if (x <= 0) return c; } return CITIES[0]; };
const gauss = () => { let u = 0; let v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
function pointNear(lat, lng, sigmaM) {
  const dLat = (gauss() * sigmaM) / 111320;
  const dLng = (gauss() * sigmaM) / (111320 * Math.cos((lat * Math.PI) / 180));
  return { lat: lat + dLat, lng: lng + dLng };
}
const fmt = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;
function tripPair() {
  const c = pickCity();
  const a = pointNear(c.lat, c.lng, c.r / 2);
  const dist = 1000 + Math.random() * 11000; // 1–12 km
  const ang = Math.random() * 2 * Math.PI;
  const b = { lat: a.lat + (Math.sin(ang) * dist) / 111320, lng: a.lng + (Math.cos(ang) * dist) / (111320 * Math.cos((a.lat * Math.PI) / 180)) };
  return [a, b];
}
function tileXY(lat, lng, z) {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return { x, y };
}

let tileTmpl = null;
const KINDS = {
  // Naviqasiya: tam həndəsə + addımlar (sürücü tətbiqi, sərnişin xəritəsi) — backend route.service ilə eyni parametrlər
  navRoute: () => { const [a, b] = tripPair(); return { url: `${MAP_URL}/route/v1/driving/${fmt(a)};${fmt(b)}?alternatives=false&geometries=geojson&overview=full&steps=true&annotations=distance,duration`, key: true }; },
  // Qiymət / ETA: yalnız məsafə və müddət
  metricRoute: () => { const [a, b] = tripPair(); return { url: `${MAP_URL}/route/v1/driving/${fmt(a)};${fmt(b)}?overview=false&steps=false`, key: true }; },
  // Sürücü sıralaması (ETA matrisi): 6 sürücü → 1 sərnişin
  table: () => {
    const c = pickCity(); const p = pointNear(c.lat, c.lng, c.r / 2);
    const src = Array.from({ length: 6 }, () => pointNear(p.lat, p.lng, 1500));
    const coords = [p, ...src].map(fmt).join(';');
    return { url: `${MAP_URL}/table/v1/driving/${coords}?sources=${src.map((_, i) => i + 1).join(';')}&destinations=0&annotations=duration,distance`, key: true };
  },
  // Xəritə karoları: telefonlar birbaşa serverdən yükləyir
  tile: () => {
    const zr = Math.random();
    const z = zr < 0.5 ? 14 : zr < 0.7 ? 13 : zr < 0.85 ? 12 : zr < 0.95 ? 11 : 10;
    const c = pickCity(); const p = pointNear(c.lat, c.lng, c.r / 2);
    const { x, y } = tileXY(p.lat, p.lng, z);
    return { url: tileTmpl.replace('{z}', z).replace('{x}', x).replace('{y}', y), key: false };
  },
};
const MIXES = {
  mix: [['tile', 0.7], ['navRoute', 0.12], ['metricRoute', 0.13], ['table', 0.05]],
  route: [['navRoute', 0.5], ['metricRoute', 0.4], ['table', 0.1]],
  tiles: [['tile', 1]],
};
const mix = MIXES[MODE] || MIXES.mix;
const pickKind = () => { let x = Math.random(); for (const [k, w] of mix) { x -= w; if (x <= 0) return k; } return mix[0][0]; };

const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };

// Test maşınının özü donubsa zaman aşımları xəritə serverinin deyil
let freezeMaxMs = 0;
let freezeAt = Date.now();
setInterval(() => { const now = Date.now(); const late = now - freezeAt - 500; freezeAt = now; if (late > 1000) freezeMaxMs = Math.max(freezeMaxMs, late); }, 500).unref();

async function one(kind, stat) {
  const { url, key } = KINDS[kind]();
  const t = performance.now();
  try {
    const res = await fetch(url, { headers: key ? { 'X-OSRM-Key': MAP_KEY } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const buf = await res.arrayBuffer();
    const ms = performance.now() - t;
    const s = stat.kinds[kind] || (stat.kinds[kind] = { lat: [], n: 0, err: 0, bytes: 0 });
    s.n++; s.bytes += buf.byteLength;
    // 200 və 204 (boş karo) uğurludur; OSRM "NoRoute" (400) xəritənin məlumatıdır, serverin xətası deyil
    if (res.status === 200 || res.status === 204 || (res.status === 400 && key)) s.lat.push(ms);
    else { s.err++; stat.errors[`${kind}:${res.status}`] = (stat.errors[`${kind}:${res.status}`] || 0) + 1; }
    if (res.status === 401) stat.unauthorized++;
  } catch (e) {
    const s = stat.kinds[kind] || (stat.kinds[kind] = { lat: [], n: 0, err: 0, bytes: 0 });
    s.n++; s.err++;
    const code = e && e.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK';
    stat.errors[`${kind}:${code}`] = (stat.errors[`${kind}:${code}`] || 0) + 1;
    if (stat.badMin) { const m = new Date().toISOString().slice(11, 16); stat.badMin[m] = (stat.badMin[m] || 0) + 1; }
  }
}

async function runStep(rps) {
  const stat = { kinds: {}, errors: {}, badMin: {}, unauthorized: 0, dropped: 0 };
  let inflight = 0;
  const jobs = new Set();
  const t0 = Date.now();
  const interval = 1000 / rps;
  let next = t0;
  let sent = 0;
  while (Date.now() - t0 < STEP_S * 1000) {
    // Hər 10 ms-də gecikmiş sorğuları göndər (setTimeout dəqiqliyi)
    const now = Date.now();
    while (next <= now) {
      next += interval;
      if (inflight >= MAX_INFLIGHT) { stat.dropped++; continue; }
      inflight++; sent++;
      const p = one(pickKind(), stat).finally(() => { inflight--; jobs.delete(p); });
      jobs.add(p);
    }
    if (stat.unauthorized > 5) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const elapsed = (Date.now() - t0) / 1000;
  await Promise.allSettled([...jobs]);
  const all = Object.values(stat.kinds);
  const n = all.reduce((a, s) => a + s.n, 0);
  const err = all.reduce((a, s) => a + s.err, 0) + stat.dropped;
  const lat = all.flatMap((s) => s.lat);
  const out = {
    targetRps: rps, sentRps: +(sent / elapsed).toFixed(1), n, errPct: +((100 * err) / Math.max(1, n + stat.dropped)).toFixed(2),
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), dropped: stat.dropped,
    mbPerSec: +(all.reduce((a, s) => a + s.bytes, 0) / elapsed / 1e6).toFixed(2),
    kinds: Object.fromEntries(Object.entries(stat.kinds).map(([k, s]) => [k, { n: s.n, err: s.err, p50: pct(s.lat, 50), p95: pct(s.lat, 95), p99: pct(s.lat, 99) }])),
    errors: stat.errors, badMin: stat.badMin, testFreezeMs: freezeMaxMs, unauthorized: stat.unauthorized,
  };
  out.pass = out.errPct <= FAIL_ERR_PCT && out.p95 <= FAIL_P95_MS && !stat.unauthorized;
  return out;
}

async function main() {
  // Karo ünvanı stil faylından (versiya ilə)
  try {
    const st = await (await fetch(`${MAP_URL}/styles/day.json`, { signal: AbortSignal.timeout(15000) })).json();
    const src = Object.values(st.sources || {}).find((s) => s.type === 'vector');
    tileTmpl = src && src.tiles && src.tiles[0];
    if (!tileTmpl && src && src.url) tileTmpl = (await (await fetch(src.url)).json()).tiles[0];
  } catch (e) { console.error('Stil oxunmadı:', e.message); }
  if (!tileTmpl && mix.some(([k]) => k === 'tile')) { console.error('Karo ünvanı tapılmadı — server hazır deyil?'); process.exit(3); }
  // Stildəki ünvan PUBLIC_URL-dəndir: test serverində yanlış qurulubsa production-a getməsin
  if (!OLD_OK && tileTmpl && /baras-map-55b9/i.test(tileTmpl)) { console.error('Stil production ünvanını göstərir (PUBLIC_URL yanlışdır). Dayandırıldı.'); process.exit(2); }

  // Sifariş testi ilə EYNİ ANDA: ölçmənin başlanğıcını (ramp bitəndə) əsas maşın Redis-ə yazır
  if (process.env.SYNC_RUN && process.env.REDIS_URL) {
    const { createClient } = require('redis');
    const url = process.env.REDIS_URL;
    const c = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
    c.on('error', () => {});
    await Promise.race([c.connect(), new Promise((_, no) => { setTimeout(() => no(new Error('REDIS-BAGLANTI: 45 san')), 45000).unref(); })]);
    let at = 0;
    for (let i = 0; i < 360 && !at; i += 1) {
      if (await c.get(`lt:${process.env.SYNC_RUN}:abort`)) { console.error('Sifariş testi dayandı'); process.exit(1); }
      at = Number(await c.get(`lt:${process.env.SYNC_RUN}:olcum`));
      if (!at) await new Promise((r) => setTimeout(r, 5000));
    }
    await c.quit();
    if (!at) { console.error('Sifariş testi 30 dəq-də başlamadı'); process.exit(1); }
    console.log(`Sifariş testi ilə birlikdə başlayacaq: ${new Date(at).toISOString()}`);
    await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
  }
  // İsinmə: OSRM / disk keşi
  await Promise.allSettled(Array.from({ length: 30 }, () => one(pickKind(), { kinds: {}, errors: {}, unauthorized: 0 })));

  const results = [];
  console.log(`\n===== XƏRİTƏ SERVERİ TESTİ: ${LABEL} | rejim ${MODE} | pillə ${STEP_S} san =====`);
  for (const rps of STEPS) {
    // eslint-disable-next-line no-await-in-loop
    const r = await runStep(rps);
    results.push(r);
    const k = Object.entries(r.kinds).map(([name, s]) => `${name} p95 ${s.p95}`).join(', ');
    console.log(`${r.pass ? 'OK ' : 'XX '} ${String(rps).padStart(5)}/san → göndərildi ${r.sentRps}/san | xəta ${r.errPct}% | p50 ${r.p50} / p95 ${r.p95} / p99 ${r.p99} ms | ${r.mbPerSec} MB/san | ${k}`);
    if (Object.keys(r.errors).length) console.log(`     xətalar: ${JSON.stringify(r.errors)}`);
    if (r.unauthorized) { console.log('!! 401: MAP_KEY test serverinin OSRM_KEY-i ilə eyni deyil'); break; }
    if (!r.pass) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((res) => setTimeout(res, 5000));
  }
  const best = results.filter((r) => r.pass).pop();
  const summary = { label: LABEL, mode: MODE, at: new Date().toISOString(), maxOkRps: best ? best.targetRps : 0, steps: results };
  console.log(`NƏTİCƏ ${LABEL}: problemsiz ən yüksək pillə ${summary.maxOkRps} sorğu/san`);
  console.log(`MAP_JSON ${JSON.stringify({ label: LABEL, mode: MODE, maxOkRps: summary.maxOkRps, steps: results.map(({ kinds, ...r }) => r) })}`);

  if (process.env.REDIS_URL) {
    try {
      const { createClient } = require('redis');
      const url = process.env.REDIS_URL;
      const c = createClient({ url, socket: url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: false } : {} });
      c.on('error', () => {});
      await Promise.race([c.connect(), new Promise((_, no) => { setTimeout(() => no(new Error('REDIS-BAGLANTI: 45 san')), 45000).unref(); })]);
      await c.set(`results:map:${LABEL}`, JSON.stringify(summary), { EX: 7 * 24 * 3600 });
      await c.quit();
    } catch (e) { console.error('Redis-ə yazılmadı:', e.message); }
  }
}

main().then(() => process.exit()).catch((e) => { console.error(e); process.exit(1); });
