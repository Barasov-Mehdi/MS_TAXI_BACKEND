/**
 * Ümumi HTTP limitinin açarı və həddi (server.js).
 *
 * Mobil operatorlarda (CGNAT) minlərlə abunəçi internetə EYNİ IP ilə çıxır. Ona görə:
 *  - giriş etmiş istifadəçi öz hesabı üzrə sayılır (dəqiqədə 300);
 *  - vaxtı bitmiş, amma imzası DÜZGÜN token də hesab üzrə sayılır. Əvvəl belə sorğular ümumi IP sayğacına düşürdü:
 *    server yenidən başlayanda / telefonlar yuxudan oyananda bir operatorun bütün müştəriləri 429 ala bilərdi;
 *  - tokensiz sorğular (token yeniləmə, versiya, texniki iş yoxlaması) IP üzrədir, hədd bir abunəçi üçün deyil,
 *    paylaşılan IP üçün seçilib (IP_RATE_PER_MIN, default 3000).
 */
const { verifyAccess } = require('./jwtKeys');

const USER_MAX = Number(process.env.USER_RATE_PER_MIN || 300);
const IP_MAX = Number(process.env.IP_RATE_PER_MIN || 3000);

function globalKey(req) {
  const h = (req.headers && req.headers.authorization) || '';
  if (h.startsWith('Bearer ')) {
    const token = h.slice(7);
    for (const suffix of ['', ':device']) { // ':device' — native cihaz tokeni (ekran kilidli halda mövqe / qəbul)
      try {
        const { sub } = verifyAccess(token, suffix, { ignoreExpiration: true });
        if (sub) return `u:${sub}`;
      } catch (_) { /* növbəti açar, sonra IP */ }
    }
  }
  return `ip:${req.ip}`;
}

const globalMax = (req) => (globalKey(req).startsWith('u:') ? USER_MAX : IP_MAX);

module.exports = { globalKey, globalMax, USER_MAX, IP_MAX };
