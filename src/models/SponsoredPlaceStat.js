const mongoose = require('mongoose');

/**
 * Sponsorlu məkanın gündəlik statistikası (Bakı vaxtı ilə gün): göstərilmə, toxunma, "Buraya get".
 * Tətbiqlər hadisələri yığıb göndərir, server onları yaddaşda toplayıb ~15 san-dən bir $inc ilə yazır.
 */
const statSchema = new mongoose.Schema(
  {
    place: { type: mongoose.Schema.Types.ObjectId, ref: 'SponsoredPlace', required: true },
    day: { type: String, required: true }, // 'YYYY-MM-DD'
    views: { type: Number, default: 0 },
    taps: { type: Number, default: 0 },
    navs: { type: Number, default: 0 },
  },
  { timestamps: false }
);

statSchema.index({ place: 1, day: 1 }, { unique: true });

module.exports = mongoose.model('SponsoredPlaceStat', statSchema);
