const mongoose = require('mongoose');

/**
 * AYNA-ya göndəriləcək hadisələrin növbəsi. Göndərilənə qədər silinmir (internet / AYNA işləməsə itmir).
 *  kind: order — sifarişin statusu, vehicle — avtomobilin statusu, work — iş / istirahət vaxtı
 *  key: eyni hadisə iki dəfə yazılmasın
 */
const schema = new mongoose.Schema({
  kind: { type: String, enum: ['order', 'vehicle', 'work'], required: true },
  key: { type: String, required: true, unique: true },
  at: { type: Date, required: true },
  driverId: { type: mongoose.Schema.Types.ObjectId, default: null },
  orderId: { type: mongoose.Schema.Types.ObjectId, default: null },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  state: { type: String, enum: ['PENDING', 'SENT', 'FAILED'], default: 'PENDING' },
  attempts: { type: Number, default: 0 },
  nextAt: { type: Date, default: Date.now },
  sentAt: { type: Date, default: null },
  error: { type: String, default: null, maxlength: 500 },
});
schema.index({ state: 1, nextAt: 1, _id: 1 });
schema.index({ sentAt: 1 }, { expireAfterSeconds: Number(process.env.AYNA_KEEP_DAYS || 30) * 86400 });

module.exports = mongoose.model('AynaEvent', schema);
