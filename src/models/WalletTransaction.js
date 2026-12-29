const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, index: true },
  type: {
    type: String,
    enum: ['TOP_UP', 'TRIP_COMMISSION', 'LOW_RATING_FEE', 'REFUND', 'MANUAL_ADJUSTMENT', 'CANCELLATION_FEE', 'OTHER'],
    required: true,
  },
  amountMinor: { type: Number, required: true },
  balanceBeforeMinor: { type: Number, required: true },
  balanceAfterMinor: { type: Number, required: true },
  referenceType: String,
  referenceId: mongoose.Schema.Types.ObjectId,
  idempotencyKey: { type: String, required: true },
  note: String,
  createdBy: mongoose.Schema.Types.ObjectId,
}, { timestamps: true });

schema.index({ idempotencyKey: 1 }, { unique: true });
// Sürücü balans tarixçəsi və sifarişə görə komissiya axtarışı
schema.index({ driverId: 1, createdAt: -1 });
schema.index({ referenceId: 1 });
// Admin → son balans əməliyyatları (bütün sürücülər): indekssiz bütün jurnal oxunurdu (3M sifarişdə ~1.3 san)
schema.index({ createdAt: -1 });

module.exports = mongoose.model('WalletTransaction', schema);
