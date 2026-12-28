/**
 * Sponsorlu (reklamlı) məkanlar — müştəri xəritəsi.
 *
 * Müştəri siyahısı: yalnız aktiv və ödənişli müddəti (startAt ≤ indi ≤ endAt) davam edənlər. Siyahı kiçikdir (yüzlərlə),
 * hər prosesdə CACHE_MS keşlənir, ETag ilə verilir (dəyişməyibsə 304, gövdəsiz) — svetoforlarla eyni üsul.
 * Müddəti bitən məkan ən gec CACHE_MS sonra siyahıdan avtomatik çıxır.
 *
 * Admin dəyişəndə: bu prosesin keşi dərhal təmizlənir, açıq müştəri tətbiqlərinə `sponsored_places_changed` isə
 * BROADCAST_DELAY_MS sonra gedir (o vaxta qədər bütün proseslərin keşi yenilənir; ardıcıl redaktələr bir hadisəyə
 * yığılır). Tətbiq hadisəni alanda 0–20 san təsadüfi gecikmə ilə yenidən soruşur (hamı eyni saniyədə yox).
 *
 * Statistika: tətbiq hadisələri (v = göstərildi, t = toxundu, n = "Buraya get") yığıb göndərir. Server onları
 * yaddaşda toplayır və FLUSH_MS-dən bir bulkWrite ($inc, upsert) ilə yazır — hər hadisə üçün ayrıca Mongo sorğusu yoxdur.
 * Yalnız hazırda aktiv məkanların id-ləri qəbul olunur; bir sorğuda ən çox MAX_EVENTS hadisə.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { SponsoredPlace, SponsoredPlaceStat } = require('../models');

const CACHE_MS = Number(process.env.SPONSORED_CACHE_MS || 30_000);
const BROADCAST_DELAY_MS = Number(process.env.SPONSORED_BROADCAST_MS || 35_000);
const FLUSH_MS = Number(process.env.SPONSORED_FLUSH_MS || 15_000);
const MAX_ITEMS = 2000;
const MAX_EVENTS = 100;
const BOUNDS = { minLat: 38.0, maxLat: 42.2, minLng: 44.5, maxLng: 51.0 };
const BAKU_OFFSET_MS = 4 * 3600 * 1000;

const round6 = (v) => Math.round(v * 1e6) / 1e6;

function validPoint(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
  if (la < BOUNDS.minLat || la > BOUNDS.maxLat || ln < BOUNDS.minLng || ln > BOUNDS.maxLng) return null;
  return { lat: la, lng: ln };
}

/** Bakı vaxtı ilə gün: 'YYYY-MM-DD'. */
function dayOf(ts = Date.now()) {
  return new Date(ts + BAKU_OFFSET_MS).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- doğrulama

class Invalid extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function num(v, field, min, max, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Invalid(field, `${field}: ${min}–${max} aralığında olmalıdır`);
  return n;
}

function polygon(v) {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return null;
  const ring = Array.isArray(v) ? v : null;
  if (!ring || ring.length < 3 || ring.length > 60) throw new Invalid('footprint', 'Bina konturu 3–60 nöqtə olmalıdır');
  const pts = ring.map((p) => {
    const pt = Array.isArray(p) ? validPoint(p[1], p[0]) : null;
    if (!pt) throw new Invalid('footprint', 'Bina konturunda səhv nöqtə var');
    return [round6(pt.lng), round6(pt.lat)];
  });
  const [a, b] = [pts[0], pts[pts.length - 1]];
  if (a[0] !== b[0] || a[1] !== b[1]) pts.push([a[0], a[1]]);
  return { type: 'Polygon', coordinates: [pts] };
}

/** Divar lövhəsinin şəkli: "en.hündürlük.rəng-rəng….düzbucaqlılar" (hər biri 9 simvol, 36-lıq: x2 y2 w2 h2 rəng1). */
const WALL_ART_RE = /^\d{1,3}\.\d{1,2}\.[0-9a-f]{6}(?:-[0-9a-f]{6}){0,7}\.(?:[0-9a-z]{9}){1,900}$/;

/** Admin formundan gələn sahələr → sənəd sahələri. partial: yalnız göndərilənlər yoxlanır (PATCH). */
function clean(body, { partial = false } = {}) {
  const b = body || {};
  const out = {};
  const has = (k) => !partial || b[k] !== undefined;

  if (has('name')) {
    out.name = str(b.name, 60);
    if (!out.name) throw new Invalid('name', 'Ad yazılmayıb');
  }
  if (has('logoUrl')) {
    out.logoUrl = str(b.logoUrl, 500);
    if (out.logoUrl && !/^https:\/\/\S+$/i.test(out.logoUrl)) throw new Invalid('logoUrl', 'Loqo ünvanı https olmalıdır');
  }
  if (has('brandColor')) {
    out.brandColor = str(b.brandColor, 7);
    if (!/^#[0-9a-fA-F]{6}$/.test(out.brandColor)) throw new Invalid('brandColor', 'Rəng #RRGGBB formatında olmalıdır');
    out.brandColor = out.brandColor.toUpperCase();
  }
  if (has('lat') || has('lng')) {
    const pt = validPoint(b.lat, b.lng);
    if (!pt) throw new Invalid('location', 'Məkanın yeri seçilməyib və ya Azərbaycan ərazisində deyil');
    out.location = { type: 'Point', coordinates: [round6(pt.lng), round6(pt.lat)] };
  }
  if (b.entrance !== undefined) {
    if (b.entrance === null || b.entrance === '') out.entrance = null;
    else {
      const pt = validPoint(b.entrance.lat, b.entrance.lng);
      if (!pt) throw new Invalid('entrance', 'Giriş nöqtəsi səhvdir');
      out.entrance = { type: 'Point', coordinates: [round6(pt.lng), round6(pt.lat)] };
    }
  }
  if (b.footprint !== undefined) out.footprint = polygon(b.footprint);
  if (has('rotation')) out.rotation = Math.round(num(b.rotation, 'rotation', 0, 359, 0));
  if (has('heightBoost')) out.heightBoost = num(b.heightBoost, 'heightBoost', 0, 30, 3);
  if (has('logoSizeM')) {
    out.logoSizeM = num(b.logoSizeM, 'logoSizeM', 0, 60, 0);
    if (out.logoSizeM > 0 && out.logoSizeM < 4) throw new Invalid('logoSizeM', 'Loqo ölçüsü 0 (avtomatik) və ya 4–60 m');
  }
  if (has('logoAspect')) out.logoAspect = num(b.logoAspect, 'logoAspect', 0.1, 10, 1);
  if (b.logoLight !== undefined) out.logoLight = b.logoLight === null ? null : b.logoLight === true;
  if (has('tint')) {
    out.tint = b.tint === undefined ? 'brand' : String(b.tint);
    if (!['brand', 'none'].includes(out.tint)) throw new Invalid('tint', 'Bina rəngi: brand və ya none');
  }
  for (const [k, def] of [['showRoof', true], ['roofName', false], ['showSign', true], ['signName', true], ['showPin', true]]) {
    if (has(k)) out[k] = b[k] === undefined ? def : !!b[k];
  }
  if (has('wallSign')) out.wallSign = b.wallSign === true;
  if (has('wallText')) out.wallText = b.wallText === undefined ? true : !!b.wallText;
  if (has('wallArt')) {
    out.wallArt = str(b.wallArt, 9001);
    if (out.wallArt && !WALL_ART_RE.test(out.wallArt)) throw new Invalid('wallArt', 'Divar lövhəsinin şəkli səhvdir — loqonu yenidən yükləyin');
  }
  if (has('wallPlate')) {
    out.wallPlate = b.wallPlate === undefined ? 'white' : String(b.wallPlate);
    if (!['white', 'brand', 'none'].includes(out.wallPlate)) throw new Invalid('wallPlate', 'Lövhənin fonu: white, brand və ya none');
  }
  if (has('wallSides')) {
    out.wallSides = b.wallSides === undefined ? 1 : Number(b.wallSides);
    if (![1, 2, 4].includes(out.wallSides)) throw new Invalid('wallSides', 'Lövhə 1, 2 və ya 4 divarda ola bilər');
  }
  if (has('wallWidthM')) out.wallWidthM = num(b.wallWidthM, 'wallWidthM', 0, 40, 0);
  if (has('wallBottomM')) out.wallBottomM = num(b.wallBottomM, 'wallBottomM', 0, 100, 0);
  if (out.wallSign && !partial && !out.wallArt) throw new Invalid('wallArt', 'Divar lövhəsi üçün loqo və ya ad lazımdır');
  if (has('address')) out.address = str(b.address, 160);
  if (has('hours')) out.hours = str(b.hours, 200);
  if (has('phone')) out.phone = str(b.phone, 30);
  if (has('note')) out.note = str(b.note, 300);
  if (has('priority')) out.priority = Math.round(num(b.priority, 'priority', 0, 100, 0));
  if (has('active')) out.active = b.active === undefined ? true : !!b.active;
  for (const k of ['startAt', 'endAt']) {
    if (has(k)) {
      const d = new Date(b[k]);
      if (!b[k] || Number.isNaN(d.getTime())) throw new Invalid(k, k === 'startAt' ? 'Başlama tarixi səhvdir' : 'Bitmə tarixi səhvdir');
      out[k] = d;
    }
  }
  if (out.startAt && out.endAt && out.endAt <= out.startAt) throw new Invalid('endAt', 'Bitmə tarixi başlamadan sonra olmalıdır');
  return out;
}

// ---------------------------------------------------------------- müştəri siyahısı (ETag)

let cache = null; // { at, etag, body }
let inflight = null;

/** Tətbiq üçün yığcam obyekt (daxili qeyd, kim yaradıb — göndərilmir). */
function toApp(d) {
  const e = d.entrance && Array.isArray(d.entrance.coordinates) && d.entrance.coordinates.length === 2 ? d.entrance.coordinates : null;
  const fp = d.footprint && Array.isArray(d.footprint.coordinates) ? d.footprint.coordinates[0] : null;
  return {
    id: String(d._id),
    name: d.name,
    logo: d.logoUrl || '',
    color: d.brandColor,
    lng: d.location.coordinates[0],
    lat: d.location.coordinates[1],
    ent: e,
    fp: fp && fp.length >= 4 ? fp : null,
    rot: d.rotation || 0,
    boost: d.heightBoost == null ? 3 : d.heightBoost,
    size: d.logoSizeM || 0,
    asp: d.logoAspect || 1,
    tint: d.tint === 'none' ? 'none' : 'brand',
    show: {
      roof: d.showRoof !== false,
      roofName: d.roofName === true,
      sign: d.showSign !== false,
      signName: d.signName !== false,
      pin: d.showPin !== false,
    },
    // Yalnız seçiləndə göndərilir (siyahı yığcam qalsın)
    ...(d.wallSign && d.wallArt ? { wall: { art: d.wallArt, plate: d.wallPlate || 'white', w: d.wallWidthM || 0, z: d.wallBottomM || 0, sides: d.wallSides || 1 } } : {}),
    ...(typeof d.logoLight === 'boolean' ? { light: d.logoLight } : {}),
    addr: d.address || '',
    hours: d.hours || '',
    phone: d.phone || '',
    prio: d.priority || 0,
  };
}

async function buildPayload(now = new Date()) {
  const rows = await SponsoredPlace.find({ active: true, startAt: { $lte: now }, endAt: { $gte: now } })
    .sort({ priority: -1, _id: 1 })
    .limit(MAX_ITEMS)
    .lean();
  const items = rows.map(toApp);
  const json = JSON.stringify(items);
  const etag = `"sp-${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
  return {
    etag,
    body: `{"success":true,"data":{"etag":${JSON.stringify(etag)},"items":${json}},"error":null,"meta":{}}`,
  };
}

async function getPayload(now = Date.now()) {
  if (cache && now - cache.at < CACHE_MS) return cache;
  if (!inflight) {
    inflight = buildPayload()
      .then((p) => {
        cache = { ...p, at: Date.now() };
        return cache;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

async function sendPayload(req, res) {
  const p = await getPayload();
  res.set('ETag', p.etag);
  res.set('Cache-Control', 'private, no-cache');
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').map((x) => x.trim().replace(/^W\//, '')).includes(p.etag)) {
    return res.status(304).end();
  }
  return res.type('application/json').send(p.body);
}

function invalidate() {
  cache = null;
}

let broadcastTimer = null;
/** Açıq müştəri və sürücü tətbiqlərinə xəbər (ardıcıl redaktələr bir hadisəyə yığılır). */
function scheduleBroadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    try {
      const emitter = require('../websocket/emitter');
      const at = new Date().toISOString();
      emitter.toCustomers('sponsored_places_changed', { at });
      emitter.toDrivers(null, 'sponsored_places_changed', { at });
    } catch (_) {
      /* soket yoxdursa tətbiq növbəti yoxlamada yeniləyəcək */
    }
  }, BROADCAST_DELAY_MS);
  if (broadcastTimer.unref) broadcastTimer.unref();
}

/** Admin dəyişikliyi: keş təmizlənir + tətbiqlərə xəbər. */
function changed(points = null) {
  invalidate();
  idMemo.clear();
  require('./mapSigns.service').touch(points);
  scheduleBroadcast();
}

// ---------------------------------------------------------------- statistika

const FIELD = { v: 'views', t: 'taps', n: 'navs' };
let pending = new Map(); // `${id}|${day}` → {views, taps, navs}
let flushTimer = null;

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush().catch(() => {});
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
}

/** Statistikası ortaq olan digər reklam növləri (bilbord): aktiv id-lərin mənbəyi. */
const idSources = [];
const addIdSource = (fn) => idSources.push(fn);

/** Bu id-lərdən hazırda yayımda olanlar (statistika hadisələri üçün). */
async function runningIds(ids, now = new Date()) {
  const rows = await SponsoredPlace.find({ _id: { $in: ids }, active: true, startAt: { $lte: now }, endAt: { $gte: now } }).select({ _id: 1 }).lean();
  return rows.map((r) => String(r._id));
}
addIdSource(runningIds);

// Yüz minlərlə reklam ola bilər: bütün id-lər yaddaşda saxlanmır, yalnız gələnlər yoxlanır və nəticə ID_TTL_MS yadda qalır
const ID_TTL_MS = 60_000;
const ID_MAX = 50_000;
const idMemo = new Map(); // id → [vaxt, var / yox]
async function knownIds(ids, now) {
  const ok = new Set();
  const ask = [];
  for (const id of new Set(ids)) {
    const m = idMemo.get(id);
    if (m && now - m[0] < ID_TTL_MS) { if (m[1]) ok.add(id); } else if (/^[0-9a-f]{24}$/i.test(id)) ask.push(id);
  }
  if (ask.length) {
    const found = new Set((await Promise.all(idSources.map((fn) => fn(ask, new Date(now))))).flat());
    if (idMemo.size > ID_MAX) idMemo.clear();
    for (const id of ask) {
      idMemo.set(id, [now, found.has(id)]);
      if (found.has(id)) ok.add(id);
    }
  }
  return ok;
}

/** Tətbiqdən gələn hadisələr: [{id, t}] (t: v | t | n). Naməlum / aktiv olmayan id-lər atılır. */
async function recordEvents(events, now = Date.now()) {
  if (!Array.isArray(events) || !events.length) return { accepted: 0 };
  const known = await knownIds(events.slice(0, MAX_EVENTS).map((e) => String((e && e.id) || '')), now);
  const day = dayOf(now);
  let accepted = 0;
  for (const e of events.slice(0, MAX_EVENTS)) {
    const id = e && String(e.id || '');
    const f = e && FIELD[e.t];
    if (!f || !known.has(id)) continue;
    const k = `${id}|${day}`;
    const row = pending.get(k) || { views: 0, taps: 0, navs: 0 };
    row[f] += 1;
    pending.set(k, row);
    accepted += 1;
  }
  if (accepted) scheduleFlush();
  return { accepted };
}

/** Yaddaşdakı sayları Mongo-ya yazır (bir bulkWrite). Xəta olsa saylar itməsin deyə geri qaytarılır. */
async function flush() {
  if (!pending.size) return { written: 0 };
  const batch = pending;
  pending = new Map();
  const ops = [];
  for (const [k, c] of batch) {
    const [id, day] = k.split('|');
    ops.push({
      updateOne: {
        filter: { place: new mongoose.Types.ObjectId(id), day },
        update: { $inc: { views: c.views, taps: c.taps, navs: c.navs } },
        upsert: true,
      },
    });
  }
  try {
    await SponsoredPlaceStat.bulkWrite(ops, { ordered: false });
    return { written: ops.length };
  } catch (e) {
    for (const [k, c] of batch) {
      const row = pending.get(k) || { views: 0, taps: 0, navs: 0 };
      row.views += c.views;
      row.taps += c.taps;
      row.navs += c.navs;
      pending.set(k, row);
    }
    scheduleFlush();
    throw e;
  }
}

/** Son `days` günün cəmi (admin siyahısı üçün): {id → {views, taps, navs}}. */
async function totals(placeIds, days = 30) {
  const ids = (placeIds || []).filter((x) => mongoose.isValidObjectId(String(x))).map((x) => new mongoose.Types.ObjectId(String(x)));
  if (!ids.length) return {};
  const from = dayOf(Date.now() - (days - 1) * 86400000);
  const rows = await SponsoredPlaceStat.aggregate([
    { $match: { place: { $in: ids }, day: { $gte: from } } },
    { $group: { _id: '$place', views: { $sum: '$views' }, taps: { $sum: '$taps' }, navs: { $sum: '$navs' } } },
  ]);
  const out = {};
  rows.forEach((r) => {
    out[String(r._id)] = { views: r.views, taps: r.taps, navs: r.navs };
  });
  return out;
}

/** Bir məkanın gün-gün statistikası (boş günlər 0 ilə doldurulur). */
async function daily(placeId, days = 30) {
  const d = Math.max(1, Math.min(365, Number(days) || 30));
  const from = dayOf(Date.now() - (d - 1) * 86400000);
  const rows = await SponsoredPlaceStat.find({ place: new mongoose.Types.ObjectId(String(placeId)), day: { $gte: from } })
    .select({ day: 1, views: 1, taps: 1, navs: 1 })
    .sort({ day: 1 })
    .lean();
  const by = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = d - 1; i >= 0; i -= 1) {
    const day = dayOf(Date.now() - i * 86400000);
    const r = by.get(day);
    out.push({ day, views: r ? r.views : 0, taps: r ? r.taps : 0, navs: r ? r.navs : 0 });
  }
  const sum = out.reduce((a, r) => ({ views: a.views + r.views, taps: a.taps + r.taps, navs: a.navs + r.navs }), { views: 0, taps: 0, navs: 0 });
  return { days: out, total: sum };
}

// ---------------------------------------------------------------- admin

function adminView(d, stat) {
  const now = Date.now();
  const running = d.active !== false && new Date(d.startAt).getTime() <= now && new Date(d.endAt).getTime() >= now;
  return {
    _id: d._id,
    name: d.name,
    logoUrl: d.logoUrl,
    brandColor: d.brandColor,
    lat: d.location.coordinates[1],
    lng: d.location.coordinates[0],
    entrance: d.entrance && d.entrance.coordinates && d.entrance.coordinates.length === 2
      ? { lat: d.entrance.coordinates[1], lng: d.entrance.coordinates[0] }
      : null,
    footprint: d.footprint && d.footprint.coordinates ? d.footprint.coordinates[0] : null,
    rotation: d.rotation || 0,
    heightBoost: d.heightBoost == null ? 3 : d.heightBoost,
    logoSizeM: d.logoSizeM || 0,
    logoAspect: d.logoAspect || 1,
    logoLight: typeof d.logoLight === 'boolean' ? d.logoLight : null,
    tint: d.tint === 'none' ? 'none' : 'brand',
    showRoof: d.showRoof !== false,
    roofName: d.roofName === true,
    showSign: d.showSign !== false,
    signName: d.signName !== false,
    showPin: d.showPin !== false,
    wallSign: d.wallSign === true,
    wallArt: d.wallArt || '',
    wallText: d.wallText !== false,
    wallPlate: d.wallPlate || 'white',
    wallSides: d.wallSides || 1,
    wallWidthM: d.wallWidthM || 0,
    wallBottomM: d.wallBottomM || 0,
    address: d.address || '',
    hours: d.hours || '',
    phone: d.phone || '',
    priority: d.priority || 0,
    startAt: d.startAt,
    endAt: d.endAt,
    active: d.active !== false,
    status: d.active === false ? 'off' : running ? 'running' : new Date(d.endAt).getTime() < now ? 'expired' : 'scheduled',
    note: d.note || '',
    updatedAt: d.updatedAt,
    stats30: stat || { views: 0, taps: 0, navs: 0 },
  };
}

/**
 * Admin siyahısı (reklam lövhələri də bunu işlədir).
 *  page → səhifə-səhifə: { items, total, page, pages }, q — adda axtarış, status — running | scheduled | expired | off
 *  minLat, minLng, maxLat, maxLng → xəritənin görünən hissəsi (ən çox 400), statistikasız
 *  heç biri yoxdursa (köhnə panel) — ilk MAX_ITEMS
 */
const PAGE = 50;
async function pageOf(Model, nameField, view, query = {}) {
  const box = [query.minLng, query.minLat, query.maxLng, query.maxLat].map(Number);
  if (box.every(Number.isFinite)) {
    const rows = await Model.find({
      location: { $geoWithin: { $geometry: { type: 'Polygon', coordinates: [[[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]], [box[0], box[1]]]] } } },
    }).limit(400).lean();
    return { items: rows.map((r) => view(r)) };
  }
  const now = new Date();
  const filter = {
    running: { active: true, startAt: { $lte: now }, endAt: { $gte: now } },
    scheduled: { active: true, startAt: { $gt: now } },
    expired: { active: true, endAt: { $lt: now } },
    off: { active: false },
  }[query.status] || {};
  const q = str(query.q, 60);
  if (q) filter[nameField] = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const all = query.page === undefined;
  const find = Model.find(filter).sort({ active: -1, endAt: -1, _id: 1 });
  const [rows, total] = await Promise.all([
    (all ? find.limit(MAX_ITEMS) : find.skip((page - 1) * PAGE).limit(PAGE)).lean(),
    all ? null : Model.countDocuments(filter),
  ]);
  const t = await totals(rows.map((r) => r._id), 30);
  const items = rows.map((r) => view(r, t[String(r._id)]));
  return all ? { items } : { items, total, page, pages: Math.max(1, Math.ceil(total / PAGE)) };
}
const list = (query) => pageOf(SponsoredPlace, 'name', adminView, query);

async function create(body, userId) {
  const data = clean(body);
  const doc = await SponsoredPlace.create({ ...data, entrance: data.entrance || undefined, footprint: data.footprint || undefined, createdBy: userId || null });
  changed([data.location.coordinates]);
  return { item: adminView(doc.toObject()) };
}

async function update(id, body) {
  const data = clean(body, { partial: true });
  const doc = await SponsoredPlace.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  const start = data.startAt || doc.startAt;
  const end = data.endAt || doc.endAt;
  if (end <= start) throw new Invalid('endAt', 'Bitmə tarixi başlamadan sonra olmalıdır');
  const from = [...doc.location.coordinates];
  Object.entries(data).forEach(([k, v]) => {
    doc.set(k, v === null ? undefined : v);
  });
  await doc.save();
  changed([from, [...doc.location.coordinates]]);
  return { item: adminView(doc.toObject()) };
}

async function remove(id) {
  const doc = await SponsoredPlace.findByIdAndDelete(id).lean();
  if (!doc) return { error: 'NOT_FOUND' };
  changed([doc.location.coordinates]);
  return { removed: true };
}

module.exports = {
  Invalid, clean, validPoint, dayOf, toApp,
  getPayload, sendPayload, invalidate, changed,
  recordEvents, addIdSource, flush, totals, daily,
  pageOf, list, create, update, remove,
  CACHE_MS, MAX_EVENTS, BROADCAST_DELAY_MS,
  _resetForTests: () => {
    cache = null;
    inflight = null;
    pending = new Map();
    idMemo.clear();
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
  },
};
