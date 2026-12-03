/**
 * OpenStreetMap → küçə xətləri (StreetLine).
 *
 * Nə üçün: admin evə klikləyəndə o evin küçəsi avtomatik tapılır, müştərinin "olduğum yer" ünvanı
 * düzgün küçəni göstərir. KnownPlace-də küçə tək nöqtədir — xətt olmadan "ən yaxın küçə" çox vaxt səhv olur.
 *
 * İstifadə:
 *   node scripts/import-street-lines.js azerbaijan-latest.osm.pbf            (bazaya yazır)
 *   node scripts/import-street-lines.js azerbaijan-latest.osm.pbf --dry-run  (yalnız sayları göstərir)
 *
 * MONGODB_URI .env-dən götürülür. Təkrar işə salmaq təhlükəsizdir (osmId ilə yenilənir, OSM-dən silinənlər silinir).
 * Mövcud import-osm.js və KnownPlace məlumatlarına toxunmur.
 * Xətlər sadələşdirilir (~3 m dəqiqlik): baza kiçik qalır (Azərbaycan üçün təxminən 15–30 MB).
 */
require('dotenv').config();
const fs = require('fs');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const parseOSM = require('osm-pbf-parser');
const osm = require('../src/utils/osmPlaces');

const file = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
if (!file || !fs.existsSync(file)) {
  console.error('İstifadə: node scripts/import-street-lines.js <fayl.osm.pbf> [--dry-run]');
  process.exit(1);
}

const SIMPLIFY_M = 3;
const MAX_POINTS = 400; // çox uzun yollar parçalara bölünür

async function readPbf(onItem) {
  await pipeline(
    fs.createReadStream(file),
    parseOSM(),
    new Writable({
      objectMode: true,
      write(items, enc, next) {
        try {
          items.forEach(onItem);
          next();
        } catch (e) {
          next(e);
        }
      },
    })
  );
}

/** Nöqtənin xətt parçasına məsafəsi (metr, kiçik məsafələr üçün düz müstəvi). */
function segDistM(p, a, b) {
  const k = 111320;
  const cos = Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * k * cos;
  const ay = (a[1] - p[1]) * k;
  const bx = (b[0] - p[0]) * k * cos;
  const by = (b[1] - p[1]) * k;
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Douglas–Peucker sadələşdirmə. */
function simplify(pts, tol) {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let max = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = segDistM(pts[i], pts[s], pts[e]);
      if (d > max) { max = d; idx = i; }
    }
    if (idx > 0 && max > tol) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Ardıcıl təkrar nöqtələri silir (MongoDB eyni nöqtəli xətti qəbul etmir). */
function dedupe(pts) {
  return pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
}

async function collect() {
  const ways = [];
  const needed = new Set();
  await readPbf((it) => {
    if (it.type !== 'way' || !it.refs || it.refs.length < 2) return;
    const cls = osm.classify(it.tags, { isWay: true });
    if (!cls || cls.kind !== 'street') return;
    it.refs.forEach((r) => needed.add(r));
    ways.push({ id: it.id, tags: it.tags, refs: it.refs });
  });
  console.log(`[küçə] xətlər: ${ways.length}, nöqtələr: ${needed.size}`);

  const coords = new Map();
  const settlements = [];
  await readPbf((it) => {
    if (it.type !== 'node') return;
    if (needed.has(it.id)) coords.set(it.id, [it.lon, it.lat]);
    if (it.tags && it.tags.place && osm.inAz(it.lat, it.lon)) {
      const cls = osm.classify(it.tags);
      if (cls && ['city', 'village', 'district'].includes(cls.kind)) {
        const name = osm.displayName(it.tags, cls.kind);
        if (name) settlements.push({ name, place: it.tags.place, lat: it.lat, lng: it.lon });
      }
    }
  });
  const grid = osm.buildSettlementIndex(settlements);

  const lines = [];
  let points = 0;
  ways.forEach((w) => {
    const raw = dedupe(w.refs.map((r) => coords.get(r)).filter(Boolean));
    if (raw.length < 2) return;
    const mid = raw[Math.floor(raw.length / 2)];
    if (!osm.inAz(mid[1], mid[0])) return;
    const name = osm.displayName(w.tags, 'street');
    if (!name) return;
    const pts = dedupe(simplify(raw, SIMPLIFY_M));
    if (pts.length < 2) return;
    const near = osm.nearestSettlements(grid, mid[1], mid[0]);
    const address = osm.buildAddress({ kind: 'street', name, tags: w.tags }, near);
    for (let i = 0, part = 0; i < pts.length - 1; i += MAX_POINTS - 1, part++) {
      const chunk = pts.slice(i, i + MAX_POINTS);
      if (chunk.length < 2) break;
      lines.push({
        osmId: part ? `w${w.id}:${part}` : `w${w.id}`,
        name: name.slice(0, 200),
        highway: w.tags.highway || '',
        address,
        geometry: { type: 'LineString', coordinates: chunk },
      });
      points += chunk.length;
    }
  });
  console.log(`[küçə] yazılacaq: ${lines.length} xətt, ${points} nöqtə (sadələşdirmədən sonra)`);
  return lines;
}

async function write(lines) {
  const mongoose = require('mongoose');
  const config = require('../src/config');
  const { StreetLine } = require('../src/models');
  await mongoose.connect(config.mongoUri);
  await StreetLine.syncIndexes().catch((e) => console.warn('[küçə] indeks:', e.message));
  const runAt = new Date();
  const BATCH = 1000;
  let done = 0;
  let failed = 0;
  for (let i = 0; i < lines.length; i += BATCH) {
    const ops = lines.slice(i, i + BATCH).map((l) => ({
      updateOne: { filter: { osmId: l.osmId }, update: { $set: { ...l, importedAt: runAt } }, upsert: true },
    }));
    try {
      // eslint-disable-next-line no-await-in-loop
      await StreetLine.bulkWrite(ops, { ordered: false });
    } catch (e) {
      // Nadir hal: MongoDB-nin qəbul etmədiyi xətt (məs. özünü kəsən). Qalanları yazılır.
      failed += (e.writeErrors && e.writeErrors.length) || 0;
    }
    done += ops.length;
    if (done % 20000 < BATCH) console.log(`[küçə] yazıldı: ${done}/${lines.length}`);
  }
  const removed = await StreetLine.deleteMany({ importedAt: { $lt: runAt } });
  console.log(`[küçə] hazırdır: ${lines.length - failed} xətt, ${failed} qəbul olunmadı, ${removed.deletedCount || 0} köhnə silindi`);
  await mongoose.disconnect();
}

(async () => {
  const t0 = Date.now();
  const lines = await collect();
  if (dryRun) {
    console.log('[küçə] nümunə:', JSON.stringify(lines.slice(0, 2)));
    console.log('[küçə] --dry-run: bazaya yazılmadı');
  } else {
    await write(lines);
  }
  console.log(`[küçə] müddət: ${Math.round((Date.now() - t0) / 1000)} san`);
})().catch((e) => {
  console.error('[küçə] xəta:', e);
  process.exit(1);
});
