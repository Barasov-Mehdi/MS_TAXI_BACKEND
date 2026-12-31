const mongoose = require('mongoose');

/**
 * Bölgə endirimi: seçilmiş bölgələrdə (boş = hamısında) bütün səfərlərə avtomatik faiz endirimi. Kod yazmaq lazım deyil.
 * Qayda: götürmə nöqtəsinin bölgəsi və sinif üçün ƏN BÖYÜK aktiv endirim tətbiq olunur (endirimlər toplanmır).
 * payer: platform → sürücü tam qiymət qədər qazanır, fərqi platforma ödəyir; driver → sürücü də endirimli qiymətdən qazanır.
 */
const schema = new mongoose.Schema({
  name: { type: String, default: '', trim: true, maxlength: 80 },
  percent: { type: Number, required: true, min: 1, max: 90 },
  cityIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'City' }],
  vehicleTypes: [{ type: String, enum: ['basic', 'premium'] }],
  payer: { type: String, enum: ['platform', 'driver'], default: 'platform' },
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });

module.exports = mongoose.model('RegionDiscount', schema);
