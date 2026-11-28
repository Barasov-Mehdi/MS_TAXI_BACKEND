const mongoose = require('mongoose');

/**
 * Sürücünün sərnişinə verdiyi qiymət (Uber / Bolt kimi ikitərəfli reytinq).
 * Hər səfər üçün bir dəfə. Sərnişinin orta reytinqi Customer.ratingAvg-da artımlı saxlanılır,
 * sürücülər onu təklifdə görür; admin problemli sərnişinləri buradan tapır.
 */
const schema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, index: true },
    score: { type: Number, min: 1, max: 5, required: true },
    comment: { type: String, default: '', maxlength: 500 },
  },
  { timestamps: true }
);

schema.index({ orderId: 1 }, { unique: true });
schema.index({ customerId: 1, createdAt: -1 });

module.exports = mongoose.model('CustomerRating', schema);
