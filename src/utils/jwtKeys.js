/**
 * AUDIT PERF: jsonwebtoken string açarla verify edəndə hər çağırışda əvvəlcə createPublicKey() ilə açarı asimmetrik
 * kimi parse etməyə cəhd edir, uğursuz olub exception (stack trace) yaradır, sonra createSecretKey edir.
 * CPU profilində bu ~2.5% idi (hər REST sorğusunda token 2 dəfə yoxlanılır: global rate-limit + authenticate).
 * Hazır KeyObject ilə verify ~4 dəfə sürətlidir (30.8 → 7.4 µs) və string açarla imzalanmış tokenlərlə tam uyğundur.
 * Açar dəyəri üzrə keşlənir: konfiqurasiya (və ya testlərdə env) dəyişsə yeni KeyObject yaradılır.
 */
const crypto = require('crypto');

const cache = new Map();

function secretKey(secret) {
  if (typeof secret !== 'string' || !secret) return secret;
  let k = cache.get(secret);
  if (!k) {
    k = crypto.createSecretKey(Buffer.from(secret, 'utf8'));
    if (cache.size > 16) cache.clear();
    cache.set(secret, k);
  }
  return k;
}

/**
 * Access / cihaz tokenini yoxlayır. Açar rotasiyası üçün: JWT_ACCESS_SECRET_PREVIOUS təyin olunubsa, cari açarla
 * keçməyən token köhnə açarla da yoxlanılır (keçid müddətində açıq tətbiqlər 401 almasın). Rotasiyadan ~1 gün sonra
 * PREVIOUS silinir. Yeni tokenlər HƏMİŞƏ cari açarla imzalanır. suffix: '' (access) və ya ':device'.
 */
function verifyAccess(token, suffix = '', options = undefined) {
  // eslint-disable-next-line global-require
  const jwt = require('jsonwebtoken');
  // eslint-disable-next-line global-require
  const config = require('../config');
  try {
    return jwt.verify(token, secretKey(`${config.jwt.accessSecret}${suffix}`), options);
  } catch (e) {
    const prev = process.env.JWT_ACCESS_SECRET_PREVIOUS;
    if (!prev || e.name === 'TokenExpiredError') throw e;
    return jwt.verify(token, secretKey(`${prev}${suffix}`), options);
  }
}

module.exports = { secretKey, verifyAccess };
