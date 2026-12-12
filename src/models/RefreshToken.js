const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, index: true },
    revoked: { type: Boolean, default: false },
    // Sürücü sessiyasının id-si (User.activeSessionId). Başqa cihazdan giriş olunanda köhnə sessiya tanınır.
    sessionId: { type: String, default: null },
    // Rotasiya vaxtı (yenisi verilib). Qısa güzəşt müddətində köhnə token bir daha qəbul olunur:
    // cavab şəbəkədə itəndə / tətbiq yarımçıq bağlananda sürücü səbəbsiz çıxış etməsin.
    rotatedAt: { type: Date, default: null },
    // Rotasiyada bunun yerinə verilən tokenin hash-i. Yeni token heç istifadə olunmayıbsa (cavab telefona çatmayıb),
    // köhnə token yenidən qəbul olunur — sürücü səbəbsiz çıxış etmir.
    replacedBy: { type: String, default: null },
  }, { timestamps: true });

// Köhnə tokenlər avtomatik silinir. Əvvəl HEÇ silinmirdi: hər 15 dəq token yenilənəndə yeni sətir yaranır və
// kolleksiya milyonlarla sətirə qədər böyüyürdü (yavaş giriş / yeniləmə, Atlas yaddaşı). Token 30 gün etibarlıdır
// (auth.service → issueRefreshRow), ona görə 32 gün sonra silmək heç bir aktiv sessiyaya toxunmur.
// Ayrıca "createdAt" sahəsində qurulur: mövcud expiresAt_1 indeksi ilə ziddiyyət yaranmasın.
schema.index({ createdAt: 1 }, { expireAfterSeconds: 32 * 24 * 3600, name: 'refresh_ttl_createdAt' });

module.exports = mongoose.model('RefreshToken', schema);
