const mongoose = require('mongoose');

/**
 * Reklam lövhəsi (bilbord): yol kənarında dirək üstündə duran reklam — müştəri və sürücü xəritəsində.
 *  artUrl   — xəritədəki hazır şəkil (çərçivə + dirək + reklam, şəffaf PNG); admin paneldə şəkildən avtomatik yığılır
 *  artW     — həmin şəklin eni (px): tətbiq ölçünü bununla hesablayır
 *  photoUrl — reklamın öz şəkli (müştəri toxunanda açılan kartda böyük göstərilir)
 *  format   — wide (enli, 2:1) | tall (hündür, 2:3)
 *  startAt / endAt — ödənişli müddət: kənarda tətbiqə göndərilmir (avtomatik)
 */
const billboardSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 80 },
    text: { type: String, default: '', maxlength: 400 },
    artUrl: { type: String, required: true, maxlength: 500 },
    artW: { type: Number, required: true, min: 64, max: 1024 },
    photoUrl: { type: String, required: true, maxlength: 500 },
    format: { type: String, enum: ['wide', 'tall'], default: 'wide' },
    size: { type: String, enum: ['s', 'm', 'l'], default: 'm' },
    phone: { type: String, default: '', maxlength: 30 },
    linkUrl: { type: String, default: '', maxlength: 500 },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    showDrivers: { type: Boolean, default: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    active: { type: Boolean, default: true },
    note: { type: String, default: '', maxlength: 300 }, // daxili qeyd — tətbiqə getmir
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

billboardSchema.index({ location: '2dsphere' });
billboardSchema.index({ active: 1, endAt: 1, startAt: 1 });

module.exports = mongoose.model('Billboard', billboardSchema);
