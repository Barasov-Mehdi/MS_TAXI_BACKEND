const mongoose = require('mongoose');

/**
 * Yol xəbərdarlığı (sürücü naviqasiyası): sürət radarı və piyada keçidi.
 *  kind:    camera — sürət radarı, crossing — piyada keçidi
 *  limit:   radarın sürət həddi (km/s), 0 — bilinmir
 *  bearing: radarın nəzarət etdiyi HƏRƏKƏT istiqaməti (0–359°, şimaldan saat əqrəbi üzrə), -1 — bilinmir / hər iki istiqamət
 *  signals: işıqforlu piyada keçidi
 *  source:  osm — OpenStreetMap-dən (src/data/road-alerts.json), admin — paneldən əlavə edilib
 * OSM nöqtəsini admin "silsə" active=false olur (növbəti importda geri gəlmir); admin nöqtəsi silinir.
 */
const roadAlertSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['camera', 'crossing'], required: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    limit: { type: Number, default: 0, min: 0, max: 150 },
    bearing: { type: Number, default: -1, min: -1, max: 359 },
    signals: { type: Boolean, default: false },
    source: { type: String, enum: ['osm', 'admin'], required: true },
    osmId: { type: String, default: undefined },
    active: { type: Boolean, default: true },
    edited: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

roadAlertSchema.index({ location: '2dsphere' });
roadAlertSchema.index({ osmId: 1 }, { unique: true, partialFilterExpression: { osmId: { $type: 'string' } } });
roadAlertSchema.index({ active: 1, kind: 1 });

module.exports = mongoose.model('RoadAlert', roadAlertSchema);
