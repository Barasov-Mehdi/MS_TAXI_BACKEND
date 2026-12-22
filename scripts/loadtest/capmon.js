// Test zamanı server tərəfini ölçür: admin kimi daxil olub /admin/capacity-ni hər 5 san oxuyur
// (bütün proseslərin CPU, event loop gecikməsi, soket sayı, Redis/Mongo). Sonda JSON xülasə yazır.
// İstifadə: API=http://127.0.0.1:3100 ADMIN_PHONE=+994500000000 ADMIN_PASSWORD=... DURATION=120 node scripts/loadtest/capmon.js > cap.json
const API = (process.env.API || 'http://127.0.0.1:3100').split(',')[0].trim();
const DURATION = Number(process.env.DURATION || 120) + Number(process.env.RAMP_S || 30) + 30;
const PHONE = process.env.ADMIN_PHONE || '+994500000000';
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Staging: parolla giriş əvəzinə token birbaşa imzalanır (load.js-dəki saxta hesablar kimi). Bazada admin başqa
 * parolla əvvəlcədən varsa giriş alınmırdı və bütün server ölçüsü səssizcə boş ("null") çıxırdı.
 */
async function mintToken() {
  const secret = process.env.ACCESS_SECRET || process.env.JWT_ACCESS_SECRET;
  const uri = process.env.MONGODB_URI || '';
  if (!secret || !/(staging|stg|loadtest)/i.test(uri)) return null;
  const { MongoClient } = require('mongodb');
  const c = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 1 });
  try {
    const u = await c.db().collection('users').findOne({ role: 'ADMIN', isActive: { $ne: false }, adminCityId: { $in: [null] } }, { projection: { _id: 1 } });
    return u ? require('jsonwebtoken').sign({ sub: String(u._id), role: 'ADMIN' }, secret, { expiresIn: '12h' }) : null;
  } finally { await c.close(); }
}

async function login() {
  try { const t = await mintToken(); if (t) return t; } catch (e) { console.error(`[capmon] token: ${e.message}`); }
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: PHONE, password: PASSWORD }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json();
  const d = (j && j.data) || {};
  return d.accessToken || (d.tokens && d.tokens.accessToken) || null;
}

(async () => {
  const samples = [];
  const startedAt = Date.now();
  let token = null;
  const end = Date.now() + DURATION * 1000;
  while (Date.now() < end) {
    try {
      if (!token) token = await login();
      const r = await fetch(`${API}/admin/capacity`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      if (r.status === 401 || r.status === 403) { token = null; samples.push({ t: Date.now(), error: `admin girişi alınmadı (HTTP ${r.status})` }); }
      else if (r.ok) {
        const d = (await r.json()).data;
        samples.push({
          t: Date.now(),
          total: d.totals.total,
          drivers: d.totals.DRIVER,
          customers: d.totals.CUSTOMER,
          processes: d.processes,
          avgCpuPct: d.avgCpuPct,
          maxCpuPct: Math.max(0, ...d.list.map((p) => p.cpuPct || 0)),
          maxLoopP95Ms: d.maxLoopP95Ms,
          rssMb: d.list.reduce((a, p) => a + (p.rssMb || 0), 0),
          mongoConn: d.mongo && d.mongo.connections ? d.mongo.connections.current : null,
          redis: (Array.isArray(d.redis) ? d.redis : []).map((x) => ({ p: x.purposes.join('+'), mb: x.usedMemoryMb, ops: x.opsPerSec, clients: x.clients })),
          level: d.level,
          procs: d.list.map((p) => ({ d: p.dyno, pid: p.pid, at: p.at, cpu: p.cpuPct, wait: p.cpuWaitPct, fz: p.freezes, p95: p.loopP95Ms, rss: p.rssMb, s: p.sockets && p.sockets.total })),
          dispatch: d.dispatch || null,
        });
      } else samples.push({ t: Date.now(), error: `HTTP ${r.status}` });
    } catch (_) {
      samples.push({ t: Date.now(), error: 'capacity endpoint cavab vermədi' });
    }
    await sleep(5000);
  }
  const ok = samples.filter((s) => !s.error);
  const max = (k) => (ok.length ? Math.max(...ok.map((s) => s[k] || 0)) : null);
  const avg = (k) => (ok.length ? Math.round(ok.reduce((a, s) => a + (s[k] || 0), 0) / ok.length) : null);
  console.log(JSON.stringify({
    samples: samples.length,
    failedSamples: samples.length - ok.length,
    firstError: (samples.find((s) => s.error) || {}).error || null,
    peakConnections: max('total'),
    processes: max('processes'),
    avgCpuPct: avg('avgCpuPct'),
    maxCpuPct: max('maxCpuPct'),
    maxLoopP95Ms: max('maxLoopP95Ms'),
    maxRssMb: max('rssMb'),
    maxMongoConn: max('mongoConn'),
    redisPeak: ok.length ? ok.reduce((acc, s) => {
      s.redis.forEach((x) => {
        const a = acc[x.p] || { mb: 0, ops: 0, clients: 0 };
        acc[x.p] = { mb: Math.max(a.mb, x.mb || 0), ops: Math.max(a.ops, x.ops || 0), clients: Math.max(a.clients, x.clients || 0) };
      });
      return acc;
    }, {}) : {},
    dispatch: (() => {
      const ds = ok.map((s) => s.dispatch).filter(Boolean);
      if (!ds.length) return null;
      const sum = { advances: 0, offered: 0, noDriver: 0, expired: 0, lostRace: 0, ms: {}, skip: {} };
      let maxMs = 0; let tickMaxMs = 0; let dueMax = 0; let searchingMax = 0;
      ds.forEach((d) => {
        ['advances', 'offered', 'noDriver', 'expired', 'lostRace'].forEach((k) => { sum[k] += d[k] || 0; });
        Object.entries(d.ms || {}).forEach(([k, v]) => { sum.ms[k] = (sum.ms[k] || 0) + v; });
        Object.entries(d.skip || {}).forEach(([k, v]) => { sum.skip[k] = (sum.skip[k] || 0) + v; });
        maxMs = Math.max(maxMs, d.maxMs || 0); tickMaxMs = Math.max(tickMaxMs, d.tickMaxMs || 0);
        dueMax = Math.max(dueMax, d.dueMax || 0); searchingMax = Math.max(searchingMax, d.searching || 0);
      });
      const avgMs = {};
      Object.entries(sum.ms).forEach(([k, v]) => { avgMs[k] = sum.advances ? Math.round(v / sum.advances) : 0; });
      const topSkip = Object.entries(sum.skip).sort((a, b) => b[1] - a[1]).slice(0, 6);
      const searchingTimeline = ds.map((d) => d.searching);
      return { ...sum, ms: undefined, skip: undefined, avgMs, maxMs, tickMaxMs, dueMax, searchingMax, topSkip, searchingTimeline };
    })(),
    // Hər server prosesi: ən uzun donma, CPU, CPU növbəsində gözləmə — hansı dyno-nun yavaşladığı görünsün
    perProcess: (() => {
      const by = new Map();
      ok.forEach((s) => (s.procs || []).forEach((p) => {
        const k = `${p.d}/${p.pid}`;
        const a = by.get(k) || { id: k, n: 0, cpuSum: 0, cpuMax: 0, waitSum: 0, waitMax: null, fz: new Map(), rssMb: 0, sockets: 0, seen: new Set() };
        if (a.seen.has(p.at)) return;
        a.seen.add(p.at); a.n += 1; a.cpuSum += p.cpu || 0; a.cpuMax = Math.max(a.cpuMax, p.cpu || 0);
        if (p.wait != null) { a.waitSum += p.wait; a.waitMax = Math.max(a.waitMax || 0, p.wait); }
        (p.fz || []).forEach((f) => { if (f.at >= startedAt) a.fz.set(f.at, f); });
        a.rssMb = Math.max(a.rssMb, p.rss || 0); a.sockets = Math.max(a.sockets, p.s || 0);
        by.set(k, a);
      }));
      return [...by.values()].map((a) => ({ a, fz: [...a.fz.values()].sort((x, y) => y.ms - x.ms) })).map(({ a, fz }) => ({ id: a.id, cpuAvg: Math.round(a.cpuSum / a.n), cpuMax: Math.round(a.cpuMax), waitAvg: a.waitMax == null ? null : Math.round(a.waitSum / a.n), waitMax: a.waitMax, freezeMaxMs: fz.length ? fz[0].ms : 0, freezeCount: fz.length, freezes: fz.slice(0, 5), rssMb: a.rssMb, sockets: a.sockets }))
        .sort((x, y) => y.freezeMaxMs - x.freezeMaxMs);
    })(),
    timeline: samples,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
