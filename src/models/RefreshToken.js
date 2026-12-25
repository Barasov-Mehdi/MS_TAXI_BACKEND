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

// Köhnə tokenlər avtomatik silinir (əks halda hər 15 dəq yeni sətir yaranır və kolleksiya milyonlarla sətirə böyüyür):
//  - rotasiya olunmuş (artıq əvəz edilmiş) token — 32 gün sonra;
//  - istifadədə olan token ən çox 180 gün etibarlıdır (auth.service → refreshTtlMs) — 182 gün sonra.
const LIVE_TTL_SEC = 182 * 24 * 3600;
schema.index({ createdAt: 1 }, { expireAfterSeconds: LIVE_TTL_SEC, name: 'refresh_ttl_createdAt' });
schema.index({ rotatedAt: 1 }, { expireAfterSeconds: 32 * 24 * 3600, name: 'refresh_ttl_rotatedAt' });

/**
 * Mövcud bazada createdAt indeksi 32 günlükdür və yenidən yaradılanda dəyişmir → collMod. Rotasiya indeksi hazır olmadan
 * uzadılmır (köhnə sətirlər yığılmasın). Server qalxanda çağırılır; təkrar çağırış zərərsizdir.
 */
schema.statics.retuneTtl = async function retuneTtl() {
  const c = this.collection;
  const list = await c.indexes().catch(() => []);
  const cur = list.find((x) => x.name === 'refresh_ttl_createdAt');
  if (!cur || cur.expireAfterSeconds === LIVE_TTL_SEC) return false;
  await c.createIndex({ rotatedAt: 1 }, { expireAfterSeconds: 32 * 24 * 3600, name: 'refresh_ttl_rotatedAt' });
  await this.db.db.command({ collMod: c.collectionName, index: { name: 'refresh_ttl_createdAt', expireAfterSeconds: LIVE_TTL_SEC } });
  return true;
};

module.exports = mongoose.model('RefreshToken', schema);
