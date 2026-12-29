const mongoose = require('mongoose');

/**
 * Sürücü × gün (Bakı vaxtı) üzrə qazanc xülasəsi — TripEarning-dən hesablanan TÖRƏMƏ cədvəl.
 *
 * Niyə: admin hesabatları və "son 7 gün" qrafiki hər sorğuda bütün TripEarning qeydlərini yenidən toplayırdı.
 * 700k sifarişdə 30 günlük hesabat ~1–1.4 san idi və xətti böyüyürdü (1M sifariş/ay → ~10 san). Bitmiş günlər
 * bir dəfə burada toplanır; hesabat günlər üzrə buradan, yalnız bu günün (və aralığın qismən günlərinin)
 * hissəsi canlı olaraq TripEarning-dən oxunur.
 *
 * Mənbə həqiqəti TripEarning-dir: bu cədvəl istənilən vaxt silinib yenidən qurula bilər
 * (`node scripts/rollup-daily.js --from 2026-01-01`). _id = `<driverId>:<YYYY-MM-DD>`.
 */
const schema = new mongoose.Schema(
  {
    _id: { type: String },
    driverId: { type: mongoose.Schema.Types.ObjectId, required: true },
    day: { type: String, required: true }, // YYYY-MM-DD (Bakı, +04:00)
    trips: { type: Number, default: 0 },
    grossMinor: { type: Number, default: 0 },
    commissionMinor: { type: Number, default: 0 },
    netMinor: { type: Number, default: 0 },
    distanceMeters: { type: Number, default: 0 },
  },
  { versionKey: false, timestamps: { createdAt: false, updatedAt: true } }
);

schema.index({ day: 1, driverId: 1 });
// Hesabat yalnız indeksdən oxunur (sənədlərə baxmadan): 180 gün × 22 000 sürücüdə 30 san-dən çox çəkirdi
schema.index({ day: 1, driverId: 1, trips: 1, grossMinor: 1, commissionMinor: 1, netMinor: 1, distanceMeters: 1 }, { name: 'report_cover' });
schema.index({ driverId: 1, day: 1 });

module.exports = mongoose.model('DriverDailyStat', schema);
