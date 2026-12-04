/**
 * OpenStreetMap → öz ünvan bazası (KnownPlace).
 *
 * İstifadə:
 *   1) https://download.geofabrik.de/asia/azerbaijan.html → azerbaijan-latest.osm.pbf yükləyin
 *   2) node scripts/import-osm.js azerbaijan-latest.osm.pbf            (bazaya yazır)
 *      node scripts/import-osm.js azerbaijan-latest.osm.pbf --dry-run  (yalnız sayları göstərir)
 *      ... --no-addresses   ev nömrəli ünvan nöqtələri götürülmür (baza 2-3 dəfə kiçik olur, məs. Atlas M0 üçün)
 *
 * MONGODB_URI .env-dən götürülür (Heroku bazasına yazmaq üçün onun URI-ni .env-ə qoyun).
 * Təkrar işə salmaq təhlükəsizdir: yerlər osmId ilə yenilənir, OSM-dən silinmiş yerlər bazadan da silinir.
 * Admin-in deaktiv və ya redaktə etdiyi OSM yeri olduğu kimi qalır, admin-in əlavə etdiyi yerlərə toxunulmur.
 *
 * Fayl iki dəfə oxunur (əvvəl yollar, sonra nöqtələr): yaddaşda yalnız lazım olan nöqtələr saxlanılır.
 * Lisenziya: © OpenStreetMap contributors (ODbL) — tətbiqdə göstərilməlidir.
 */
require('dotenv').config();
const fs = require('fs');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const parseOSM = require('osm-pbf-parser');
const osm = require('../src/utils/osmPlaces');

const file = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
const noAddresses = process.argv.includes('--no-addresses');
if (!file || !fs.existsSync(file)) {
  console.error('İstifadə: node scripts/import-osm.js <fayl.osm.pbf> [--dry-run] [--no-addresses]');
  process.exit(1);
}

const MAX_WAY_REFS = 8; // binanın mərkəzi üçün götürülən nöqtə sayı

/** Faylı oxuyur və hər obyekti onItem-ə ötürür. */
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

function sampleRefs(refs) {
  if (refs.length <= MAX_WAY_REFS) return refs.slice();
  const step = (refs.length - 1) / (MAX_WAY_REFS - 1);
  return Array.from({ length: MAX_WAY_REFS }, (_, i) => refs[Math.round(i * step)]);
}

async function collect() {
  // ---- 1-ci keçid: yollar (küçələr, binalar) və onlara lazım olan nöqtələr
  const ways = [];
  const neededNodes = new Set();
  await readPbf((it) => {
    if (it.type !== 'way' || !it.refs || !it.refs.length) return;
    const cls = osm.classify(it.tags, { isWay: true });
    if (!cls) return;
    const refs = cls.kind === 'street' ? [it.refs[Math.floor(it.refs.length / 2)]] : sampleRefs(it.refs);
    refs.forEach((r) => neededNodes.add(r));
    ways.push({ id: it.id, tags: it.tags, refs, cls });
  });
  console.log(`[osm] yollar: ${ways.length}, lazım olan nöqtə: ${neededNodes.size}`);

  // ---- 2-ci keçid: nöqtələr
  const coords = new Map();
  const features = [];
  const settlements = [];
  await readPbf((it) => {
    if (it.type !== 'node') return;
    if (neededNodes.has(it.id)) coords.set(it.id, [it.lat, it.lon]);
    if (!it.tags || !osm.inAz(it.lat, it.lon)) return;
    const cls = osm.classify(it.tags);
    if (!cls) return;
    const name = osm.displayName(it.tags, cls.kind);
    if (!name) return;
    features.push({ osmId: `n${it.id}`, name, lat: it.lat, lng: it.lon, tags: it.tags, ...cls });
    if (it.tags.place && (cls.kind === 'city' || cls.kind === 'village' || cls.kind === 'district')) {
      settlements.push({ name, place: it.tags.place, lat: it.lat, lng: it.lon });
    }
  });

  // ---- Yolların koordinatları; eyni adlı küçə parçaları birləşdirilir
  const streets = new Set();
  let skipped = 0;
  ways.forEach((w) => {
    const pts = w.refs.map((r) => coords.get(r)).filter(Boolean);
    if (!pts.length) { skipped += 1; return; }
    const lat = pts.reduce((a, p) => a + p[0], 0) / pts.length;
    const lng = pts.reduce((a, p) => a + p[1], 0) / pts.length;
    if (!osm.inAz(lat, lng)) return;
    const name = osm.displayName(w.tags, w.cls.kind);
    if (!name) return;
    if (w.cls.kind === 'street') {
      const key = osm.streetKey(name, lat, lng);
      if (streets.has(key)) return;
      streets.add(key);
    }
    features.push({ osmId: `w${w.id}`, name, lat, lng, tags: w.tags, ...w.cls });
  });
  if (skipped) console.log(`[osm] koordinatı tapılmayan yol: ${skipped}`);

  // ---- Alt sətir (ünvan): ən yaxın kənd / məhəllə və şəhər
  const grid = osm.buildSettlementIndex(settlements);
  return features.map((f) => osm.toKnownPlace(f, osm.buildAddress(f, osm.nearestSettlements(grid, f.lat, f.lng))));
}

async function write(input) {
  let places = input;
  const mongoose = require('mongoose');
  const config = require('../src/config');
  const { KnownPlace } = require('../src/models');
  await mongoose.connect(config.mongoUri);
  await KnownPlace.syncIndexes().catch((e) => console.warn('[osm] indeks:', e.message));

  const runAt = new Date();
  // Admin-in redaktə etdiyi OSM yerləri toxunulmaz qalır
  const edited = new Set((await KnownPlace.find({ source: 'osm', edited: true }).select('osmId').lean()).map((d) => d.osmId));
  if (edited.size) console.log(`[osm] admin redaktə etdiyi ${edited.size} yer saxlanılır`);
  places = places.filter((p) => !edited.has(p.osmId));
  // Admin "Ünvan təmizliyi" bölməsindən sildiyi OSM yerləri geri gətirilmir
  const tombstones = new Set((await mongoose.connection.collection('osm_tombstones').find({}, { projection: { _id: 1 } }).toArray()).map((d) => d._id));
  if (tombstones.size) console.log(`[osm] admin sildiyi ${tombstones.size} yer gətirilmir`);
  places = places.filter((p) => !tombstones.has(p.osmId));
  const BATCH = 1000;
  let done = 0;
  for (let i = 0; i < places.length; i += BATCH) {
    const ops = places.slice(i, i + BATCH).map((p) => {
      // Ev nömrəsi / küçə yoxdursa sahə silinir (OSM-də nömrə silinibsə xəritədə də qalmasın)
      const set = {};
      const unset = {};
      Object.keys(p).forEach((k) => {
        if (p[k] === undefined) unset[k] = '';
        else set[k] = p[k];
      });
      const update = { $set: { ...set, source: 'osm', importedAt: runAt }, $setOnInsert: { active: true } };
      if (Object.keys(unset).length) update.$unset = unset;
      return { updateOne: { filter: { osmId: p.osmId }, update, upsert: true } };
    });
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops, { ordered: false });
    done += ops.length;
    if (done % 20000 < BATCH) console.log(`[osm] yazıldı: ${done}/${places.length}`);
  }
  // OSM-dən silinmiş (bu importda gəlməyən) köhnə yerlər
  const removed = await KnownPlace.deleteMany({ source: 'osm', edited: { $ne: true }, importedAt: { $lt: runAt } });
  console.log(`[osm] hazırdır: ${places.length} yer yazıldı, ${removed.deletedCount || 0} köhnə yer silindi`);
  await mongoose.disconnect();
}

(async () => {
  const t0 = Date.now();
  const places = (await collect()).filter((p) => !(noAddresses && p.kind === 'address'));
  const byKind = places.reduce((m, p) => ({ ...m, [p.kind]: (m[p.kind] || 0) + 1 }), {});
  console.log(`[osm] cəmi ${places.length} yer:`, byKind);
  console.log(`[osm] ev nömrəsi olan (xəritədə görünəcək): ${places.filter((p) => p.houseNumber).length}`);
  if (dryRun) {
    console.log('[osm] nümunə:', JSON.stringify(places.slice(0, 5), null, 1));
    console.log('[osm] --dry-run: bazaya yazılmadı');
  } else {
    await write(places);
  }
  console.log(`[osm] müddət: ${Math.round((Date.now() - t0) / 1000)} san`);
})().catch((e) => {
  console.error('[osm] xəta:', e);
  process.exit(1);
});
