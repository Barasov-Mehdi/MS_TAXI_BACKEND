const mongoose = require('mongoose');

/**
 * Küçənin xətti (OSM-dən). KnownPlace-də küçə yalnız bir nöqtədir — "bu nöqtə hansı küçədədir?"
 * sualına düzgün cavab üçün xəttin özü lazımdır: $geoNear xəttə ən yaxın məsafəni hesablayır.
 *
 * İstifadə: admin "Ev nömrələri" (evə klik → küçə avtomatik), müştərinin "olduğum yer" ünvanı.
 * Doldurmaq: node scripts/import-street-lines.js <fayl.osm.pbf>
 */
const streetLineSchema = new mongoose.Schema(
  {
    osmId: { type: String, required: true, unique: true },
    name: { type: String, required: true, maxlength: 200 },
    highway: { type: String, default: '' },
    address: { type: String, default: '' }, // kənd / şəhər (alt sətir)
    geometry: {
      type: { type: String, enum: ['LineString'], default: 'LineString' },
      coordinates: { type: [[Number]], required: true }, // [[lng, lat], ...]
    },
    importedAt: { type: Date },
  },
  { timestamps: false, versionKey: false }
);

streetLineSchema.index({ geometry: '2dsphere' });

module.exports = mongoose.model('StreetLine', streetLineSchema);
