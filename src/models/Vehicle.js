const mongoose = require('mongoose');

const vehicleSchema = new mongoose.Schema(
  {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, index: true },
    make: String,
    model: String,
    color: String,
    plateNumber: { type: String, required: true, unique: true },
    year: Number,
    seats: { type: Number, default: 4 },
    isActive: { type: Boolean, default: true },
    // Şəhərlərarası səfər (yalnız admin dəyişir): oturacaq sxemi və maksimum sərnişin sayı.
    // null → sxem yer sayına görə, limit ümumi ayardan (standart 3). Bax: services/intercity/layouts.js
    intercity: {
      layout: { type: String, default: null },
      maxPassengers: { type: Number, default: null, min: 1 },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Vehicle', vehicleSchema);
