const mongoose = require('mongoose');

/**
 * Şəhərlərarası səfərdə müştərinin sifarişi (bir və ya bir neçə oturacaq — özü, dostları, ailəsi).
 *
 * PENDING   — oturacaqlar müvəqqəti seçilib (holdUntil-ə qədər), sərnişin məlumatı gözlənilir
 * CONFIRMED — təsdiqlənib, oturacaqlar daimi tutulub
 * CANCELLED — müştəri / sürücü / admin / sistem ləğv edib (oturacaqlar boşalıb)
 * COMPLETED — səfər başa çatıb
 *
 * Qiymət həmişə serverdə hesablanır: totalMinor = seatPriceMinor × seatCount.
 */
const STATUSES = ['PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED'];

const passengerSchema = new mongoose.Schema(
  {
    seat: { type: String, required: true },
    gender: { type: String, enum: ['F', 'M'], required: true },
    // İstəyə bağlı; yalnız sürücüyə və sifarişin sahibinə görünür
    name: { type: String, default: '', maxlength: 60 },
  },
  { _id: false }
);

const intercityBookingSchema = new mongoose.Schema(
  {
    tripId: { type: mongoose.Schema.Types.ObjectId, ref: 'IntercityTrip', required: true },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: STATUSES, default: 'PENDING' },
    // Müvəqqəti seçimdə: seçilmiş kodlar; təsdiqdə passengers dolur
    seatCodes: { type: [String], default: [] },
    passengers: { type: [passengerSchema], default: [] },
    seatCount: { type: Number, default: 0 },
    seatPriceMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, default: 0 },
    paymentMethod: { type: String, enum: ['CASH'], default: 'CASH' },
    holdUntil: { type: Date, default: null },
    // Elandan nüsxə (siyahılarda əlavə sorğu olmasın)
    fromName: { type: String, default: '' },
    toName: { type: String, default: '' },
    departAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: String, enum: ['CUSTOMER', 'DRIVER', 'ADMIN', 'SYSTEM', null], default: null },
    cancelReason: { type: String, default: '', maxlength: 300 },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

intercityBookingSchema.index({ customerId: 1, createdAt: -1 });
intercityBookingSchema.index({ tripId: 1, status: 1 });
intercityBookingSchema.index({ status: 1, holdUntil: 1 });
// Bir müştərinin bir səfərdə yalnız BİR gözləyən seçimi ola bilər (paralel sorğular ikincisini yarada bilməz)
intercityBookingSchema.index(
  { tripId: 1, customerId: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' } }
);

intercityBookingSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.model('IntercityBooking', intercityBookingSchema);
