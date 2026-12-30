/**
 * Xəritə nişanları bölgə-bölgə: svetofor, radar, piyada keçidi, reklam lövhəsi və sponsorlu mağaza.
 *
 * Əvvəl hər telefon bütün ölkənin siyahısını endirirdi. Yüz minlərlə nöqtədə bu mümkün deyil: ölkə ~3.7 km-lik z13
 * kvadratlara bölünür və telefon yalnız lazım olan kvadratları soruşur (bir sorğuda ≤ 16, hər birinin ETag-ı ilə).
 *
 * Yük:
 *  - kvadrat bir dəfə sıxılır (gzip) və sıxılmış halda prosesin yaddaşındadır (LRU, MAX_BYTES). CACHE_MS bitəndə Mongo-ya YOX, Redis-dəki versiyaya
 *    baxılır; versiya dəyişməyibsə yaddaşdakı cavab davam edir. HARD_MS-də bir dəfə hər halda təzələnir.
 *  - hazır kvadrat Redis-də də saxlanılır: deploy-dan sonra yaddaşı boş olan server onu yenidən qurmur, qonşu serverdən hazır alır.
 *  - Redis yoxdursa CACHE_MS-dən bir Mongo-dan oxunur (tək server rejimi).
 *  - reklamın başlama / bitmə anı kvadratın "until" vaxtıdır: müddət bitən kimi siyahı yenilənir.
 *  - admin dəyişəndə (touch) yalnız həmin kvadratların versiyası artır və tətbiqlərə YALNIZ bu kvadratların nömrəsi gedir.
 *
 * Düzgünlük: versiya Mongo-dan ƏVVƏL oxunur, admin isə əvvəl Mongo-ya yazır, sonra versiyanı artırır — oxuma ilə yazma
 * üst-üstə düşsə belə köhnə məlumat təzə versiya ilə yadda qalmır.
 */
const crypto = require('crypto');
const zlib = require('zlib');
const { TrafficLight, RoadAlert, Billboard, SponsoredPlace } = require('../models');
const redis = require('../utils/redis');
const gz = require('../utils/gzipJoin');

const Z = 13;
const N = 2 ** Z;
const BOUNDS = { minLat: 38.0, maxLat: 42.2, minLng: 44.5, maxLng: 51.0 };
const CACHE_MS = Number(process.env.MAP_SIGNS_CACHE_MS || 20_000);
const HARD_MS = Number(process.env.MAP_SIGNS_HARD_MS || 600_000);
const MAX_BYTES = Number(process.env.MAP_SIGNS_MAX_MB || 48) * 1e6;
const BROADCAST_DELAY_MS = Number(process.env.MAP_SIGNS_BROADCAST_MS || 30_000);
const MAX_TILES = 16;
const MAX_EVENT_TILES = 200;
const VER_KEY = 'map-signs:ver';
const LIMIT = { lights: 5000, alerts: 8000, ads: 400, places: 800 }; // bir kvadratda
const PAD = 0.0006; // 2dsphere tərəfləri böyük dairə qövsüdür: qutu bir az geniş götürülür, sonra dəqiq süzülür

const fx = (lng) => ((lng + 180) / 360) * N;
const fy = (lat) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * N;
};
const tileOf = (lng, lat) => `${Math.floor(fx(lng))}-${Math.floor(fy(lat))}`;
const lngOf = (x) => (x / N) * 360 - 180;
const latOf = (y) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / N))) * 180) / Math.PI;
const RANGE = {
  minX: Math.floor(fx(BOUNDS.minLng)), maxX: Math.floor(fx(BOUNDS.maxLng)),
  minY: Math.floor(fy(BOUNDS.maxLat)), maxY: Math.floor(fy(BOUNDS.minLat)),
};

/** "5157-3040.etag,5158-3040" → [{ key, x, y, etag }]; səhv və ölkədən kənar kvadratlar atılır. */
function parse(q) {
  const out = new Map();
  for (const part of String(q || '').slice(0, 2000).split(',')) {
    const m = /^(\d{1,5})-(\d{1,5})(?:\.([0-9a-f]{1,40}))?$/.exec(part);
    if (!m || out.size >= MAX_TILES) continue;
    out.set(`${Number(m[1])}-${Number(m[2])}`, { x: Number(m[1]), y: Number(m[2]), etag: m[3] || '' });
  }
  return [...out].map(([key, v]) => ({ key, ...v }));
}

// ---------------------------------------------------------------- kvadratın qurulması

const until = (d) => Math.floor(new Date(d.endAt).getTime() / 1000);

/** Ortaq hissə (svetofor, radar, mağaza) + lövhələr → tətbiqə hazır parça. Hər parça vergüllə başlayır. */
function pack(key, common, b) {
  const e = crypto.createHash('sha1').update(common.text).update(b).digest('hex').slice(0, 16);
  return { e, seg: gz.join([gz.segment(`,"${key}":{"e":"${e}",`), common.seg, gz.segment(`,"b":${b}}`)]) };
}
/** Koordinat kvadratın küncündən 0.00001° (~1 m) addımlarla: yazı 2 dəfə qısalır. */
const step = (v) => Math.round(v * 1e5);

async function build(x, y) {
  const box = [lngOf(x) - PAD, latOf(y + 1) - PAD, lngOf(x + 1) + PAD, latOf(y) + PAD];
  const location = {
    $geoWithin: { $geometry: { type: 'Polygon', coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]] } },
  };
  const now = new Date();
  const paid = { active: true, endAt: { $gt: now }, location };
  const [lights, alerts, ads, places] = await Promise.all([
    TrafficLight.find({ active: true, location }).select({ location: 1 }).limit(LIMIT.lights).lean(),
    // İşıqforlu keçid göndərilmir: tətbiqdə nə görünür, nə xəbərdarlıq verir (svetofor onsuz da var)
    RoadAlert.find({ active: true, location, $nor: [{ kind: 'crossing', signals: true }] }).select({ location: 1, kind: 1, limit: 1, bearing: 1, signals: 1 }).limit(LIMIT.alerts).lean(),
    Billboard.find(paid).limit(LIMIT.ads).lean(),
    SponsoredPlace.find(paid).sort({ priority: -1, _id: 1 }).limit(LIMIT.places).lean(),
  ]);
  const key = `${x}-${y}`;
  const here = (r) => tileOf(r.location.coordinates[0], r.location.coordinates[1]) === key;
  // _id mətni hər sətir üçün BİR dəfə hesablanır (müqayisədə hesablananda sıralama prosessorun böyük hissəsini alırdı)
  const mine = (rows) => rows.filter(here).map((r) => [String(r._id), r]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((a) => a[1]); // sabit sıra → məzmun dəyişməyibsə ETag da dəyişmir

  // Müddət: bu ana qədər başlayacaq / bitəcək ən yaxın reklam
  let change = Infinity;
  const running = (rows) => rows.filter((r) => {
    const s = new Date(r.startAt).getTime();
    change = Math.min(change, s > now.getTime() ? s : new Date(r.endAt).getTime());
    return s <= now.getTime();
  });
  const bb = running(mine(ads));
  const sp = running(mine(places)).sort((a, b) => (b.priority || 0) - (a.priority || 0));
  const billboard = require('./billboard.service');
  const sponsored = require('./sponsoredPlace.service');

  // o: künc; l: [dx, dy, dx, dy, ...] svetoforlar; c: eyni qayda ilə keçidlər; r: radarlar [dx, dy, hədd, istiqamət, ...]
  const o = [step(lngOf(x)), step(latOf(y + 1))];
  const flat = (rows, more = () => []) => JSON.stringify(rows.flatMap((r) => [step(r.location.coordinates[0]) - o[0], step(r.location.coordinates[1]) - o[1], ...more(r)]));
  const roads = mine(alerts);
  const l = flat(mine(lights));
  const c = flat(roads.filter((r) => r.kind !== 'camera'));
  const cams = flat(roads.filter((r) => r.kind === 'camera'), (r) => [r.limit || 0, r.bearing == null ? -1 : r.bearing]);
  const s = JSON.stringify(sp.map((r) => ({ ...sponsored.toApp(r), u: until(r) })));
  const text = `"o":[${o}],"l":${l},"c":${c},"r":${cams},"s":${s}`;
  const common = { text, seg: gz.segment(text) };
  const customer = pack(key, common, JSON.stringify(bb.map((r) => ({ ...billboard.toApp(r), u: until(r) }))));
  const driver = pack(key, common, JSON.stringify(bb.filter((r) => r.showDrivers !== false).map((r) => ({ ...billboard.toDriver(r), u: until(r) }))));
  return { customer, driver, until: change, bytes: customer.seg.z.length + driver.seg.z.length + 1000 };
}

// ---------------------------------------------------------------- keş

const cache = new Map(); // açar → { customer, driver, ver, loadedAt, checkedAt, hard, until, bytes }
let bytes = 0;
const inflight = new Map();

function drop(key) {
  const c = cache.get(key);
  if (c) {
    bytes -= c.bytes;
    cache.delete(key);
  }
}
function put(key, v) {
  drop(key);
  cache.set(key, v);
  bytes += v.bytes;
  for (const k of cache.keys()) {
    if (bytes <= MAX_BYTES || k === key) break;
    drop(k);
  }
}

/** Redis-dəki versiyalar (ortaq "*" + kvadratın özü). null → Redis yoxdur / cavab vermir. */
async function versions(keys) {
  if (!redis.enabled()) return null;
  const c = redis.getClient();
  if (!c || !c.isReady) return null;
  try {
    const [all, ...v] = await c.hmGet(VER_KEY, ['*', ...keys]);
    return keys.map((_, i) => `${all || 0}.${v[i] || 0}`);
  } catch (_) {
    return null;
  }
}

/**
 * Eyni anda ən çox MAX_BUILDS kvadrat qurulur, qalanı növbə gözləyir. Server təzə başlayanda yaddaş boşdur və yüzlərlə kvadrat
 * bir anda istənir: hamısı birdən qurulanda proses yarım saniyədən çox donurdu və sifariş sorğuları da gecikirdi.
 */
const MAX_BUILDS = 3;
let building = 0;
const queue = [];
async function inQueue(job) {
  if (building >= MAX_BUILDS) await new Promise((go) => { queue.push(go); });
  else building += 1;
  try {
    return await job();
  } finally {
    const next = queue.shift(); // yer növbətiyə keçir: say dəyişmir
    if (next) next();
    else building -= 1;
  }
}

// ---------------------------------------------------------------- serverlər arası hazır kvadrat (Redis)
// Yük testi (30.12.2026): deploy-dan sonra bütün serverlər eyni kvadratları eyni anda bazadan qururdu və radarlar gec gəlirdi.
const SHARE = process.env.MAP_SIGNS_SHARE !== 'off';
const SHARE_MAX = 600_000; // bir kvadratın Redis-dəki ən böyük ölçüsü (simvol)
const LOCK_MS = 4000;
const WAITS = 8; // başqa server qurursa ən çox 8 × 150 ms gözlənilir, sonra özü qurur
const WAIT_MS = 150;
const shareKey = (key) => `map-signs:t:${key}`;
let room = { at: 0, ok: Promise.resolve(false) };

/** Redis-də yer varmı (≤ 60 %): kiçik paketdə nişanlar sifariş məlumatının yerini tutmasın. */
function hasRoom(c) {
  if (Date.now() - room.at >= 60_000) {
    room = {
      at: Date.now(),
      ok: (async () => {
        const info = String(await c.sendCommand(['INFO', 'memory']));
        const n = (k) => Number((new RegExp(`^${k}:(\\d+)`, 'm').exec(info) || [])[1] || 0);
        return !n('maxmemory') || n('used_memory') < n('maxmemory') * 0.6;
      })().catch(() => false),
    };
  }
  return room.ok;
}

const side = (p) => ({ e: p.e, z: p.seg.z.toString('base64'), c: p.seg.crc, l: p.seg.len });
const unside = (p) => ({ e: p.e, seg: { z: Buffer.from(p.z, 'base64'), crc: p.c, len: p.l } });

function openShared(raw, ver) {
  if (!raw) return null;
  const s = JSON.parse(raw);
  const now = Date.now();
  // Köhnə versiya, müddəti bitən reklam və ya təzələnmə vaxtı çatmış kvadrat götürülmür
  if (s.v !== ver || (s.u !== null && now >= s.u) || now - s.at >= HARD_MS * 0.8) return null;
  const customer = unside(s.c);
  const driver = unside(s.d);
  return { customer, driver, until: s.u === null ? Infinity : s.u, bytes: customer.seg.z.length + driver.seg.z.length + 1000, builtAt: s.at };
}

/** Kvadratların hazır halı bir sorğu ilə; olmayan (və ya Redis cavab verməyəndə hamısı) null. */
async function fromShared(c, list) {
  try {
    const raw = await c.mGet(list.map((t) => shareKey(t.key)));
    return list.map((t, i) => openShared(raw[i], t.ver));
  } catch (_) {
    return list.map(() => null);
  }
}

/**
 * Kvadratı bütün serverlər arasında BİR server qurur. Kilid növbəyə girəndə yox, qurmağa başlayanda götürülür: növbə uzun olanda
 * kilidin müddəti növbədə bitirdi və hər server eyni kvadratı yenə özü qururdu (yük testi 30.12.2026, 8 server).
 */
async function buildOnce(t) {
  const c = SHARE && t.ver !== null ? redis.getClient() : null;
  for (let i = 0; ; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await inQueue(async () => {
      let lock = false;
      if (c && c.isReady) {
        const [ready] = await fromShared(c, [t]); // növbədə gözləyərkən başqa server qurmuş ola bilər
        if (ready) return ready;
        try { lock = (await c.set(`${shareKey(t.key)}:l`, '1', { NX: true, PX: LOCK_MS })) === 'OK'; } catch (_) { lock = true; }
        if (!lock && i < WAITS) return null; // başqa server indi qurur: növbədəki yeri tutmadan gözləyir
      }
      const builtAt = Date.now(); // versiya bundan ƏVVƏL oxunub
      const b = await build(t.x, t.y);
      if (c && c.isReady) {
        (async () => {
          const s = JSON.stringify({ v: t.ver, at: builtAt, u: Number.isFinite(b.until) ? b.until : null, c: side(b.customer), d: side(b.driver) });
          if (s.length <= SHARE_MAX && await hasRoom(c)) await c.set(shareKey(t.key), s, { PX: HARD_MS });
          if (lock) await c.del(`${shareKey(t.key)}:l`);
        })().catch(() => {});
      }
      return { ...b, builtAt };
    });
    if (r) return r;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((go) => { setTimeout(go, WAIT_MS); });
  }
}

/** Yaddaşda olmayan kvadratlar: əvvəl hazırı (hamısı bir sorğu ilə), olmayanı qurulur. Eyni kvadratı eyni anda bir iş yükləyir. */
function loadAll(list) {
  const fresh = list.filter((t) => !inflight.has(`${t.key}|${t.ver}`));
  if (fresh.length) {
    const c = SHARE && fresh[0].ver !== null ? redis.getClient() : null;
    const ready = c && c.isReady ? fromShared(c, fresh) : Promise.resolve([]);
    fresh.forEach((t, i) => {
      const id = `${t.key}|${t.ver}`;
      inflight.set(id, ready.then((r) => r[i] || buildOnce(t)).then(({ builtAt, ...b }) => {
        const v = { ...b, ver: t.ver, loadedAt: builtAt, checkedAt: Date.now(), hard: HARD_MS * (0.8 + Math.random() * 0.4) };
        put(t.key, v);
        return v;
      }).finally(() => inflight.delete(id)));
    });
  }
  return Promise.all(list.map((t) => inflight.get(`${t.key}|${t.ver}`)));
}

/** Kvadratların hazır cavabı: [{ key, etag, customer, driver }] */
async function getTiles(list) {
  const now = Date.now();
  const out = new Map();
  const check = [];
  for (const t of list) {
    if (t.x < RANGE.minX || t.x > RANGE.maxX || t.y < RANGE.minY || t.y > RANGE.maxY) {
      out.set(t.key, EMPTY); // ölkədən kənar: bazaya getmirik
      continue;
    }
    const c = cache.get(t.key);
    if (c && now < c.until && now - c.checkedAt < CACHE_MS) out.set(t.key, c);
    else check.push(t);
  }
  if (check.length) {
    const vers = await versions(check.map((t) => t.key));
    const missing = [];
    check.forEach((t, i) => {
      const c = cache.get(t.key);
      const ver = vers ? vers[i] : null;
      if (c && ver !== null && c.ver === ver && now < c.until && now - c.loadedAt < c.hard) {
        c.checkedAt = now;
        out.set(t.key, c);
      } else missing.push({ key: t.key, x: t.x, y: t.y, ver });
    });
    if (missing.length) (await loadAll(missing)).forEach((v, i) => out.set(missing[i].key, v));
  }
  // LRU: istifadə olunan sona keçir
  out.forEach((v, k) => {
    if (cache.get(k) === v) {
      cache.delete(k);
      cache.set(k, v);
    }
  });
  return list.map((t) => ({ key: t.key, etag: t.etag, tile: out.get(t.key) }));
}
const EMPTY = { customer: null, driver: null };
const OPEN = gz.segment('{"success":true,"data":{"tiles":{"_":0');
const CLOSE = gz.segment('}},"error":null,"meta":{}}');

/** GET /customers/map-signs?t=... və /drivers/map-signs?t=... — audience: 'customer' | 'driver' */
async function sendTiles(req, res, audience) {
  const rows = await getTiles(parse(req.query.t));
  const parts = rows.map(({ key, etag, tile }) => {
    const p = tile[audience];
    if (!p) return gz.segment(etag === '0' ? `,"${key}":0` : `,"${key}":{"e":"0"}`); // ölkədən kənar: boş
    return etag && etag === p.e ? gz.segment(`,"${key}":0`) : p.seg;
  });
  const body = gz.gzip([OPEN, ...parts, CLOSE]);
  res.set('Cache-Control', 'private, no-store');
  res.set('Vary', 'Accept-Encoding');
  res.type('application/json');
  if (!req.acceptsEncodings('gzip')) return res.send(zlib.gunzipSync(body));
  res.set('Content-Encoding', 'gzip');
  return res.end(body);
}

// ---------------------------------------------------------------- dəyişiklik

let timer = null;
let pending = new Set();
let pendingAll = false;

/** Admin nəsə dəyişdi. points: [[lng, lat], ...] (köhnə və yeni yer) və ya null — hamısı (toplu yükləmə). */
async function touch(points) {
  const keys = points ? [...new Set(points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => tileOf(p[0], p[1])))] : null;
  if (keys && !keys.length) return;
  if (keys) keys.forEach(drop);
  else {
    cache.clear();
    bytes = 0;
  }
  if (keys) keys.forEach((k) => pending.add(k));
  else pendingAll = true;
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      const tiles = pendingAll || pending.size > MAX_EVENT_TILES ? null : [...pending];
      pending = new Set();
      pendingAll = false;
      try {
        const emitter = require('../websocket/emitter');
        emitter.toCustomers('map_signs_changed', { tiles });
        emitter.toDrivers(null, 'map_signs_changed', { tiles });
      } catch (_) { /* soket yoxdursa tətbiq növbəti yoxlamada yeniləyəcək */ }
    }, BROADCAST_DELAY_MS);
    if (timer.unref) timer.unref();
  }
  const c = redis.enabled() ? redis.getClient() : null;
  if (!c || !c.isReady) return;
  try {
    const m = c.multi();
    (keys || ['*']).forEach((k) => m.hIncrBy(VER_KEY, k, 1));
    await m.exec();
  } catch (e) {
    console.error('[map-signs] versiya yazılmadı, dəyişiklik ən gec 10 dəqiqəyə görünəcək:', e && e.message);
  }
}

module.exports = {
  Z, tileOf, parse, getTiles, sendTiles, touch, CACHE_MS, MAX_TILES,
  _stats: () => ({ tiles: cache.size, bytes }),
  _resetForTests: () => {
    cache.clear();
    bytes = 0;
    inflight.clear();
    room = { at: 0, ok: Promise.resolve(false) };
    clearTimeout(timer);
    timer = null;
    pending = new Set();
    pendingAll = false;
  },
};
