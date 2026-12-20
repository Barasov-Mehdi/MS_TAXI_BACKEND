/**
 * Sürücünün naviqasiya marşrutu (müştəri xəritəsi üçün).
 *
 * Problem: müştəri tətbiqi marşrutu ÖZÜ hesablayırdı, sürücünün naviqasiyası isə öz marşrutu ilə gedirdi. Sürücü
 * başqa (paralel) küçə ilə gedəndə müştəri xəritəsində maşın iki xətt arasında gedib-gəlirdi: server sürücünün
 * marşrutuna yapışdırılmış mövqe göndərir, müştəri onu öz (fərqli) xəttinə yapışdırmağa çalışırdı.
 *
 * İndi: sürücü tətbiqi marşrutu hər dəyişəndə (yeni hədəf, marşrutdan çıxıb yenidən qurma) `driver_route_update`
 * göndərir; server onu sifarişə bağlayır, sərnişinə `driver_route_updated` kimi ötürür və saxlayır (müştəri yenidən
 * qoşulanda son marşrut dərhal verilir). Müştəri tam sürücünün getdiyi xətti görür.
 *
 * Saxlama: Redis ('live', yoxdursa 'main') — bütün serverlər görür; Redis yoxdursa / cavab vermirsə yaddaşda (bu server).
 * Yük: marşrut yalnız dəyişəndə gəlir (səfərdə bir neçə dəfə), ölçüsü ~1–5 KB (polyline). 20 mln sifariş/ay üçün
 * əhəmiyyətsizdir (Redis-də sifariş başına bir açar, 3 saatdan sonra silinir).
 */
const redis = require('../utils/redis');

const TTL_SEC = 3 * 60 * 60;
const MAX_POLY = 40000; // ~ 1500+ nöqtə — şəhərlərarası uzun marşrut da sığır
const POLY_RE = /^[\x3f-\x7e]+$/; // Google polyline simvolları (63..126)
const MEM_MAX = 20000;
const mem = new Map(); // orderId -> { data, exp }

function client() {
  for (const p of ['live', 'main']) {
    if (redis.enabled(p) && redis.isReady(p)) return redis.getClient(p);
  }
  return null;
}

const key = (orderId) => `droute:${orderId}`;

/** Gələn məlumatı yoxlayır; düzgündürsə təmiz obyekt, deyilsə null. */
function sanitize(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const poly = typeof payload.poly === 'string' ? payload.poly : '';
  if (!poly || poly.length > MAX_POLY || !POLY_RE.test(poly)) return null;
  const phase = payload.phase === 'trip' ? 'trip' : payload.phase === 'pickup' ? 'pickup' : null;
  if (!phase) return null;
  // marşrutun hansı hədəfə olduğu (səfərdə neçə dayanacaq keçilib) — müştəri köhnə ayağı göstərməsin
  const done = Number.isInteger(payload.done) && payload.done >= 0 && payload.done < 50 ? payload.done : 0;
  return { poly, phase, done };
}

async function save(orderId, data) {
  const c = client();
  const json = JSON.stringify(data);
  if (c) {
    try {
      await c.set(key(orderId), json, { EX: TTL_SEC });
      return;
    } catch (_) { /* yaddaşa */ }
  }
  if (mem.size >= MEM_MAX) mem.delete(mem.keys().next().value);
  mem.set(String(orderId), { data, exp: Date.now() + TTL_SEC * 1000 });
}

async function load(orderId) {
  const c = client();
  if (c) {
    try {
      const v = await c.get(key(orderId));
      if (v) return JSON.parse(v);
    } catch (_) { /* yaddaşdan */ }
  }
  const m = mem.get(String(orderId));
  if (m && m.exp > Date.now()) return m.data;
  if (m) mem.delete(String(orderId));
  return null;
}

module.exports = { sanitize, save, load, _mem: mem, MAX_POLY };
