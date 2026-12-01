/**
 * Müştərinin istifadəçi adı avtomatik.
 *
 * Əvvəl: ilk sifarişdə server USERNAME_REQUIRED qaytarırdı və tətbiq "İstifadəçi adı (3–20 simvol: hərf, rəqəm,
 * nöqtə, alt xətt)" pəncərəsi açırdı — müştəri taksi gözləyərkən forma doldururdu (ən çox çaşdıran addım).
 * İndi: istifadəçi adı yoxdursa server özü unikal ad yaradır (məs. baras482913). Müştəri sonradan Profildən
 * dəyişə bilər. Sürücüyə müştərinin ADI göstərilir (tətbiq girişdən sonra "Adınız nədir?" soruşur).
 */
const { User } = require('../models');

const MAX_TRIES = 6;

function candidate() {
  return `baras${Math.floor(100000 + Math.random() * 900000)}`;
}

/**
 * user (mongoose sənədi və ya lean) üçün istifadəçi adı təmin edir və onu qaytarır.
 * Atomikdir: iki paralel sorğu eyni istifadəçiyə iki fərqli ad yaza bilməz.
 */
async function ensureUsername(user) {
  if (!user) return null;
  if (user.username) return user.username;
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const name = candidate();
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await User.updateOne(
        { _id: user._id, $or: [{ username: { $exists: false } }, { username: null }, { username: '' }] },
        { $set: { username: name, usernameLower: name } }
      );
      const modified = res && (res.modifiedCount !== undefined ? res.modifiedCount : res.nModified);
      if (modified === 1) {
        user.username = name;
        user.usernameLower = name;
        return name;
      }
      // Paralel sorğu artıq ad yazıb: bazadakını götür
      // eslint-disable-next-line no-await-in-loop
      const fresh = await User.findById(user._id).select('username usernameLower').lean();
      if (fresh && fresh.username) {
        user.username = fresh.username;
        user.usernameLower = fresh.usernameLower;
        return fresh.username;
      }
    } catch (e) {
      if (!(e && e.code === 11000)) throw e; // ad tutulub → başqa ad
    }
  }
  throw new Error('USERNAME_GENERATION_FAILED');
}

module.exports = { ensureUsername };
