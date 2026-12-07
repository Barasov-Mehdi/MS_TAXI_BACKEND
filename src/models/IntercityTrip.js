const mongoose = require('mongoose');

/**
 * Şəhərlərarası paylaşımlı səfər — sürücünün elanı.
 *
 * Oturacaqlar sənədin İÇİNDƏ saxlanılır (seats): MongoDB-də bir sənədin yazısı atomikdir, ona görə
 * bir neçə oturacağın birlikdə tutulması / boşaldılması yarımçıq qala bilməz. Hər yazı `version`
 * şərti ilə aparılır (compare-and-set) — eyni anda iki müştəri eyni oturacağı tuta bilməz.
 * Məntiq: services/intercity/seats.js.
 *
 * Statuslar: DRAFT (deaktiv / dərc olunmayıb) → ACTIVE ⇄ FULLY_BOOKED → STARTED → COMPLETED
 *            və ya CANCELLED (sürücü / admin) | EXPIRED (vaxtı keçdi, başlanmadı)
 */
const STATUSES = ['DRAFT', 'ACTIVE', 'FULLY_BOOKED', 'STARTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'];

const seatSchema = new mongoose.Schema(
  {
    code: { type: String, required: true },
    state: { type: String, enum: ['FREE', 'HELD', 'BOOKED'], default: 'FREE' },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'IntercityBooking', default: null },
    // Yalnız təsdiqlənmiş yerdə: 'F' qadın, 'M' kişi (başqa müştərilərə yalnız rəng kimi görünür)
    gender: { type: String, enum: ['F', 'M', null], default: null },
    holdUntil: { type: Date, default: null },
  },
  { _id: false }
);

const intercityTripSchema = new mongoose.Schema(
  {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true },
    // Sürücünün şəhəri (regional admin yalnız öz şəhərinin elanlarını görür)
    cityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', default: null, index: true },
    vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
    // Elan anındakı avtomobil (sonradan dəyişsə də elanda düzgün qalsın)
    vehicle: {
      make: { type: String, default: '' },
      model: { type: String, default: '' },
      color: { type: String, default: '' },
      plateNumber: { type: String, default: '' },
      year: { type: Number, default: null },
    },
    fromCityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', required: true },
    toCityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', required: true },
    fromName: { type: String, default: '' },
    toName: { type: String, default: '' },
    // Yola düşmə anı (UTC) + Azərbaycan saatı ilə tarix/saat (axtarış və göstəriş üçün)
    departAt: { type: Date, required: true },
    localDate: { type: String, required: true }, // YYYY-MM-DD
    localTime: { type: String, required: true }, // HH:mm
    seatPriceMinor: { type: Number, required: true, min: 0 },
    note: { type: String, default: '', maxlength: 300 },
    layout: { type: String, required: true },
    // Admin limiti (elan anında avtomobildən götürülür; admin səfər üzrə də dəyişə bilər). Sürücü dəyişə bilməz.
    maxPassengers: { type: Number, required: true, min: 1 },
    seats: { type: [seatSchema], default: [] },
    bookedCount: { type: Number, default: 0 },
    status: { type: String, enum: STATUSES, default: 'ACTIVE' },
    // Compare-and-set üçün: hər oturacaq / status yazısında artır
    version: { type: Number, default: 0 },
    statusHistory: [{
      status: String,
      at: { type: Date, default: Date.now },
      by: { type: String, enum: ['DRIVER', 'CUSTOMER', 'ADMIN', 'SYSTEM'] },
      _id: false,
    }],
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: String, enum: ['DRIVER', 'ADMIN', 'SYSTEM', null], default: null },
    cancelReason: { type: String, default: '', maxlength: 300 },
    commissionMinor: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Müştəri axtarışı: istiqamət + status + vaxt
intercityTripSchema.index({ status: 1, fromCityId: 1, toCityId: 1, departAt: 1 });
// Sürücünün elanları və tarixçəsi
intercityTripSchema.index({ driverId: 1, departAt: -1 });
// Vaxtı keçmiş elanların süpürgəsi
intercityTripSchema.index({ status: 1, departAt: 1 });

intercityTripSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.model('IntercityTrip', intercityTripSchema);
