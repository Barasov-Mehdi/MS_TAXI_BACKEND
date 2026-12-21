const mongoose = require('mongoose');

/**
 * Svetofor (işıqfor): sürücü tətbiqinin xəritəsində göstərilir.
 *  source: osm   — OpenStreetMap-dən köçürülüb (scripts/import-traffic-lights.js, highway=traffic_signals)
 *          admin — admin paneldə əl ilə əlavə edilib
 * OSM svetoforunu admin "silsə" active=false olur (növbəti importda geri gəlmir); admin svetoforu silinir.
 */
const trafficLightSchema = new mongoose.Schema(
  {
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    source: { type: String, enum: ['osm', 'admin'], required: true },
    osmId: { type: String, default: undefined },
    active: { type: Boolean, default: true },
    // Admin OSM svetoforunu yerini dəyişib / gizlədib: növbəti importda üzərinə yazılmır
    edited: { type: Boolean, default: false },
    note: { type: String, default: '', maxlength: 120 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

trafficLightSchema.index({ location: '2dsphere' });
trafficLightSchema.index({ osmId: 1 }, { unique: true, partialFilterExpression: { osmId: { $type: 'string' } } });
trafficLightSchema.index({ active: 1, updatedAt: -1 });

module.exports = mongoose.model('TrafficLight', trafficLightSchema);
