const mongoose = require('mongoose');

/**
 * Şəhərlərarası istiqamət (admin idarə edir): hansı şəhərdən hansı şəhərə elan vermək olar və qiymət həddləri.
 * İstiqamət hər iki tərəfə keçərlidir (Zaqatala ↔ Gəncə) — bothWays: false olarsa yalnız göstərilən tərəfə.
 * Bir oturacağın qiyməti sürücü tərəfindən verilir; burada yalnız min/max (qəpiklə). null → ümumi ayar.
 */
const intercityRouteSchema = new mongoose.Schema(
  {
    fromCityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', required: true },
    toCityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', required: true },
    bothWays: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true, index: true },
    minSeatPriceMinor: { type: Number, default: null, min: 0 },
    maxSeatPriceMinor: { type: Number, default: null, min: 0 },
    // Məlumat üçün (tətbiqdə "≈ 2 saat 30 dəq"): admin daxil edir, məcburi deyil
    durationMin: { type: Number, default: null, min: 0 },
    note: { type: String, default: '', maxlength: 200 },
  },
  { timestamps: true }
);

intercityRouteSchema.index({ fromCityId: 1, toCityId: 1 }, { unique: true });

module.exports = mongoose.model('IntercityRoute', intercityRouteSchema);
