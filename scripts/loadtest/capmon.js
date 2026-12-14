// Test zamanı server tərəfini ölçür: admin kimi daxil olub /admin/capacity-ni hər 5 san oxuyur
// (bütün proseslərin CPU, event loop gecikməsi, soket sayı, Redis/Mongo). Sonda JSON xülasə yazır.
// İstifadə: API=http://127.0.0.1:3100 ADMIN_PHONE=+994500000000 ADMIN_PASSWORD=... DURATION=120 node scripts/loadtest/capmon.js > cap.json
const API = (process.env.API || 'http://127.0.0.1:3100').split(',')[0].trim();
const DURATION = Number(process.env.DURATION || 120) + Number(process.env.RAMP_S || 30) + 30;
const PHONE = process.env.ADMIN_PHONE || '+994500000000';
const PASSWORD = process.env.ADMIN_PASSWORD || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login() {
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
  let token = null;
  const end = Date.now() + DURATION * 1000;
  while (Date.now() < end) {
    try {
      if (!token) token = await login();
      const r = await fetch(`${API}/admin/capacity`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
      if (r.status === 401) token = null;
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
        });
      }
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
    timeline: samples,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
