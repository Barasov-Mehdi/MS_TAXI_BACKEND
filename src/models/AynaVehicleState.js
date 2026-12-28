const mongoose = require('mongoose');

/** Avtomobilin AYNA üçün son statusu (yalnız dəyişəndə hadisə yaransın). _id = driverId */
module.exports = mongoose.model(
  'AynaVehicleState',
  new mongoose.Schema({
    _id: mongoose.Schema.Types.ObjectId,
    status: { type: String, required: true },
    at: { type: Date, required: true },
  })
);
