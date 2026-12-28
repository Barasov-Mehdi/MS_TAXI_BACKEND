/**
 * Reklam lövhələri (bilbord). Siyahı sponsorlu məkanlarla eyni üsulla verilir: prosesdə CACHE_MS keş, ETag / 304,
 * admin dəyişəndə BROADCAST_DELAY_MS sonra `billboards_changed`. Statistika da ortaqdır (SponsoredPlaceStat):
 * v — göstərildi, t — toxundu, n — keçid / zəng.
 */
const crypto = require('crypto');
const { Billboard } = require('../models');
const sponsored = require('./sponsoredPlace.service');

const { Invalid, validPoint } = sponsored;
const CACHE_MS = Number(process.env.SPONSORED_CACHE_MS || 30_000);
const BROADCAST_DELAY_MS = Number(process.env.SPONSORED_BROADCAST_MS || 35_000);
const MAX_ITEMS = 2000;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function clean(b = {}, { partial = false } = {}) {
  const out = {};
  const has = (k) => !partial || b[k] !== undefined;
  if (has('title')) {
    out.title = str(b.title, 80);
    if (!out.title) throw new Invalid('title', 'Ad yazılmayıb');
  }
  for (const k of ['artUrl', 'photoUrl']) {
    if (has(k)) {
      out[k] = str(b[k], 500);
      if (!out[k]) throw new Invalid(k, 'Reklamın şəkli yüklənməyib');
      if (!/^https:\/\/\S+$/i.test(out[k])) throw new Invalid(k, 'Şəklin ünvanı https deyil — backend-də PUBLIC_API_URL yazın (https://...)');
    }
  }
  if (has('artW')) {
    out.artW = Math.round(Number(b.artW));
    if (!(out.artW >= 64 && out.artW <= 1024)) throw new Invalid('artW', 'Lövhənin şəkli səhvdir — yenidən yükləyin');
  }
  if (has('format')) out.format = b.format === 'tall' ? 'tall' : 'wide';
  if (has('size')) out.size = ['s', 'm', 'l'].includes(b.size) ? b.size : 'm';
  if (has('text')) out.text = str(b.text, 400);
  if (has('phone')) out.phone = str(b.phone, 30);
  if (has('note')) out.note = str(b.note, 300);
  if (has('linkUrl')) {
    out.linkUrl = str(b.linkUrl, 500);
    if (out.linkUrl && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(out.linkUrl)) throw new Invalid('linkUrl', 'Link https:// ilə başlamalıdır');
  }
  if (has('lat') || has('lng')) {
    const pt = validPoint(b.lat, b.lng);
    if (!pt) throw new Invalid('location', 'Lövhənin yeri seçilməyib və ya Azərbaycan ərazisində deyil');
    out.location = { type: 'Point', coordinates: [round6(pt.lng), round6(pt.lat)] };
  }
  for (const k of ['showDrivers', 'active']) if (has(k)) out[k] = b[k] === undefined ? true : !!b[k];
  for (const k of ['startAt', 'endAt']) {
    if (has(k)) {
      const d = new Date(b[k]);
      if (!b[k] || Number.isNaN(d.getTime())) throw new Invalid(k, 'Tarix səhvdir');
      out[k] = d;
    }
  }
  if (out.startAt && out.endAt && out.endAt <= out.startAt) throw new Invalid('endAt', 'Bitmə tarixi başlamadan sonra olmalıdır');
  return out;
}

// ---------------------------------------------------------------- tətbiq siyahıları (ETag)

const toApp = (d) => ({
  id: String(d._id),
  lng: d.location.coordinates[0],
  lat: d.location.coordinates[1],
  art: d.artUrl,
  w: d.artW,
  fmt: d.format === 'tall' ? 'tall' : 'wide',
  size: d.size || 'm',
  title: d.title,
  text: d.text || '',
  photo: d.photoUrl,
  phone: d.phone || '',
  link: d.linkUrl || '',
});
const DRIVER_KEYS = ['id', 'lng', 'lat', 'art', 'w', 'fmt', 'size']; // sürücüdə kart açılmır
const toDriver = (d) => {
  const a = toApp(d);
  return Object.fromEntries(DRIVER_KEYS.map((k) => [k, a[k]]));
};

let cache = null; // { at, customer: {etag, body}, driver: {etag, body} }
let inflight = null;

function pack(items) {
  const json = JSON.stringify(items);
  const etag = `"bb-${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
  return { etag, body: `{"success":true,"data":{"etag":${JSON.stringify(etag)},"items":${json}},"error":null,"meta":{}}` };
}

async function build(now = new Date()) {
  const rows = await Billboard.find({ active: true, startAt: { $lte: now }, endAt: { $gte: now } }).sort({ _id: 1 }).limit(MAX_ITEMS).lean();
  return {
    customer: pack(rows.map(toApp)),
    driver: pack(rows.filter((r) => r.showDrivers !== false).map(toDriver)),
  };
}

async function getPayload(now = Date.now()) {
  if (cache && now - cache.at < CACHE_MS) return cache;
  if (!inflight) {
    inflight = build().then((p) => { cache = { ...p, at: Date.now() }; return cache; }).finally(() => { inflight = null; });
  }
  return inflight;
}

/** audience: 'customer' | 'driver' */
async function sendPayload(req, res, audience) {
  const p = (await getPayload())[audience];
  res.set('ETag', p.etag);
  res.set('Cache-Control', 'private, no-cache');
  const inm = String(req.headers['if-none-match'] || '');
  if (inm && inm.split(',').map((x) => x.trim().replace(/^W\//, '')).includes(p.etag)) return res.status(304).end();
  return res.type('application/json').send(p.body);
}

// Statistika: ortaq hadisə yolu bu id-ləri də qəbul edir
/** Bu id-lərdən hazırda yayımda olanlar (statistika hadisələri üçün). */
async function runningIds(ids, now = new Date()) {
  const rows = await Billboard.find({ _id: { $in: ids }, active: true, startAt: { $lte: now }, endAt: { $gte: now } }).select({ _id: 1 }).lean();
  return rows.map((r) => String(r._id));
}
sponsored.addIdSource(runningIds);

let broadcastTimer = null;
function changed(points = null) {
  cache = null;
  require('./mapSigns.service').touch(points);
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    try {
      const emitter = require('../websocket/emitter');
      const at = new Date().toISOString();
      emitter.toCustomers('billboards_changed', { at });
      emitter.toDrivers(null, 'billboards_changed', { at });
    } catch (_) { /* soket yoxdursa növbəti yoxlamada */ }
  }, BROADCAST_DELAY_MS);
  if (broadcastTimer.unref) broadcastTimer.unref();
}

// ---------------------------------------------------------------- admin

function adminView(d, stat) {
  const now = Date.now();
  const s = new Date(d.startAt).getTime();
  const e = new Date(d.endAt).getTime();
  return {
    _id: d._id, title: d.title, text: d.text || '', artUrl: d.artUrl, artW: d.artW, photoUrl: d.photoUrl,
    format: d.format, size: d.size, phone: d.phone || '', linkUrl: d.linkUrl || '',
    lat: d.location.coordinates[1], lng: d.location.coordinates[0],
    showDrivers: d.showDrivers !== false, startAt: d.startAt, endAt: d.endAt, active: d.active !== false, note: d.note || '',
    status: d.active === false ? 'off' : e < now ? 'expired' : s > now ? 'scheduled' : 'running',
    stats30: stat || { views: 0, taps: 0, navs: 0 },
  };
}

/** Siyahı (səhifə, axtarış, vəziyyət) və ya xəritənin görünən hissəsi — sponsoredPlace.pageOf. */
const list = (query) => sponsored.pageOf(Billboard, 'title', adminView, query);

async function create(body, userId) {
  const doc = await Billboard.create({ ...clean(body), createdBy: userId || null });
  changed([doc.location.coordinates]);
  return { item: adminView(doc.toObject()) };
}

async function update(id, body) {
  const data = clean(body, { partial: true });
  const doc = await Billboard.findById(id);
  if (!doc) return { error: 'NOT_FOUND' };
  if ((data.endAt || doc.endAt) <= (data.startAt || doc.startAt)) throw new Invalid('endAt', 'Bitmə tarixi başlamadan sonra olmalıdır');
  const from = [...doc.location.coordinates];
  doc.set(data);
  await doc.save();
  changed([from, [...doc.location.coordinates]]);
  return { item: adminView(doc.toObject()) };
}

async function remove(id) {
  const doc = await Billboard.findByIdAndDelete(id).lean();
  if (!doc) return { error: 'NOT_FOUND' };
  changed([doc.location.coordinates]);
  return { removed: true };
}

module.exports = {
  clean, toApp, toDriver, getPayload, sendPayload, list, create, update, remove,
  _resetForTests: () => {
    cache = null;
    inflight = null;
    if (broadcastTimer) clearTimeout(broadcastTimer);
    broadcastTimer = null;
  },
};
