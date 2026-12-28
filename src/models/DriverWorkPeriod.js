const mongoose = require('mongoose');

/** Sürücünün iş vaxtı: onlayn olduğu andan oflayn olana qədər. İki iş vaxtının arası istirahətdir. */
const schema = new mongoose.Schema({
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true },
  startAt: { type: Date, required: true },
  endAt: { type: Date, default: null }, // null → hazırda işləyir
  endReason: { type: String, default: null },
});
schema.index({ driverId: 1, startAt: -1 });
schema.index({ startAt: 1 });
schema.index({ driverId: 1 }, { unique: true, partialFilterExpression: { endAt: null }, name: 'one_open_period' });

module.exports = mongoose.model('DriverWorkPeriod', schema);
