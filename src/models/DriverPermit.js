const mongoose = require('mongoose');

/**
 * Sürücünün / daşıyıcının rəsmi məlumatları (AYNA və Dövlət Vergi Xidməti üçün).
 *  fin — şəxsiyyət vəsiqəsinin FİN kodu: YALNIZ vergi hesabatı üçün; select:false, jurnala və AYNA-ya getmir.
 *  permitNo — buraxılış vəsiqəsi, cardNo — avtomobilin buraxılış kartı, trainingNo — xüsusi hazırlıq şəhadətnaməsi.
 */
const schema = new mongoose.Schema(
  {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, unique: true },
    patronymic: { type: String, default: '', maxlength: 60 },
    fin: { type: String, default: '', maxlength: 7, select: false },
    carrierName: { type: String, default: '', maxlength: 160 }, // daşıyıcı: fərdi sahibkar və ya şirkət
    voen: { type: String, default: '', maxlength: 10 },
    taxCertificateNo: { type: String, default: '', maxlength: 40 },
    licenseNo: { type: String, default: '', maxlength: 20 }, // sürücülük vəsiqəsinin seriya və nömrəsi
    permitNo: { type: String, default: '', maxlength: 40 },
    cardNo: { type: String, default: '', maxlength: 40 },
    cardExpiresAt: { type: Date, default: null },
    trainingNo: { type: String, default: '', maxlength: 40 },
    trainingExpiresAt: { type: Date, default: null },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
    source: { type: String, enum: ['MANUAL', 'AYNA'], default: 'MANUAL' }, // kim yoxlayıb
    checkedAt: { type: Date, default: null },
    checkedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    note: { type: String, default: '', maxlength: 300 },
  },
  { timestamps: true }
);
schema.index({ status: 1, cardExpiresAt: 1 });

module.exports = mongoose.model('DriverPermit', schema);
