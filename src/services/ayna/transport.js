/** AYNA serverinə HTTP. Cavabın gövdəsi jurnala qısaldılmış yazılır, açar heç vaxt yazılmır. */
const cfg = require('./config');

const TIMEOUT_MS = Number(process.env.AYNA_TIMEOUT_MS || 10_000);

class AynaError extends Error {
  /** permanent: eyni məlumatla təkrar göndərməyin mənası yoxdur (məlumat səhvdir) */
  constructor(message, { status = 0, permanent = false } = {}) {
    super(message);
    this.status = status;
    this.permanent = permanent;
  }
}

async function post(kind, body) {
  const key = String(process.env.AYNA_API_KEY || '');
  const header = process.env.AYNA_KEY_HEADER;
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers[header || 'Authorization'] = header ? key : `Bearer ${key}`;
  let res;
  try {
    res = await fetch(cfg.url() + cfg.path(kind), {
      method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
    });
  } catch (e) {
    throw new AynaError(e && e.name === 'TimeoutError' ? 'AYNA vaxtında cavab vermədi' : 'AYNA serverinə qoşulmaq alınmadı');
  }
  const text = (await res.text().catch(() => '')).slice(0, 2000);
  if (!res.ok) {
    throw new AynaError(`HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status, permanent: res.status === 400 || res.status === 422 });
  }
  try { return text ? JSON.parse(text) : {}; } catch (_) { return {}; }
}

module.exports = { post, AynaError };
