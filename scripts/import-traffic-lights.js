/**
 * OpenStreetMap → svetoforlar (TrafficLight, source: osm).
 *
 *   node scripts/import-traffic-lights.js azerbaijan-latest.osm.pbf            (bazaya yazır)
 *   node scripts/import-traffic-lights.js azerbaijan-latest.osm.pbf --dry-run  (yalnız sayı göstərir)
 *
 * Götürülür: highway=traffic_signals nöqtələri (avtomobil svetoforu). Piyada keçidi düymələri
 * (crossing=traffic_signals, highway=traffic_signals olmayan) götürülmür.
 * MONGODB_URI .env-dən götürülür. Təkrar işə salmaq təhlükəsizdir: nöqtələr osmId ilə yenilənir, OSM-dən silinmiş
 * svetoforlar bazadan da silinir. Admin-in yerini dəyişdiyi / gizlətdiyi (edited) və öz əlavə etdiyi svetoforlara
 * toxunulmur. Sürücü tətbiqləri dəyişikliyi ~1 dəqiqə ərzində (server keşi) görür.
 * Lisenziya: © OpenStreetMap contributors (ODbL).
 */
require('dotenv').config();
const fs = require('fs');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const mongoose = require('mongoose');
const parseOSM = require('osm-pbf-parser');

const file = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
if (!file || !fs.existsSync(file)) {
  console.error('İstifadə: node scripts/import-traffic-lights.js <fayl.osm.pbf> [--dry-run]');
  process.exit(1);
}

async function readSignals() {
  const out = [];
  await pipeline(
    fs.createReadStream(file),
    parseOSM(),
    new Writable({
      objectMode: true,
      write(items, _enc, cb) {
        for (const it of items) {
          if (it.type === 'node' && it.tags && it.tags.highway === 'traffic_signals' && Number.isFinite(it.lat) && Number.isFinite(it.lon)) {
            out.push({ osmId: `n${it.id}`, lat: it.lat, lng: it.lon });
          }
        }
        cb();
      },
    }),
  );
  return out;
}

(async () => {
  const signals = await readSignals();
  console.log(`[svetofor] OSM-də: ${signals.length}`);
  if (dryRun) return;
  const config = require('../src/config');
  const { TrafficLight } = require('../src/models');
  await mongoose.connect(config.mongoUri);
  const edited = new Set(
    (await TrafficLight.find({ source: 'osm', edited: true }).select({ osmId: 1 }).lean()).map((d) => d.osmId),
  );
  const ops = signals
    .filter((s) => !edited.has(s.osmId))
    .map((s) => ({
      updateOne: {
        filter: { osmId: s.osmId },
        update: {
          $set: { location: { type: 'Point', coordinates: [s.lng, s.lat] }, source: 'osm' },
          $setOnInsert: { active: true, edited: false, note: '' },
        },
        upsert: true,
      },
    }));
  let written = 0;
  for (let i = 0; i < ops.length; i += 1000) {
    const r = await TrafficLight.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
    written += (r.upsertedCount || 0) + (r.modifiedCount || 0);
  }
  const keep = signals.map((s) => s.osmId);
  const gone = await TrafficLight.deleteMany({ source: 'osm', edited: { $ne: true }, osmId: { $nin: keep } });
  console.log(`[svetofor] yazıldı/yeniləndi: ${written}, OSM-dən silinmiş: ${gone.deletedCount || 0}, admin redaktəsi saxlanıldı: ${edited.size}`);
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
