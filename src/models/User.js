const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['CUSTOMER', 'DRIVER', 'ADMIN'], required: true, index: true },
    phone: { type: String, required: true, index: true },
    phoneVerified: { type: Boolean, default: false },
    phoneVerifyCode: { type: String, default: null },
    phoneVerifyExpiresAt: { type: Date, default: null },
    email: { type: String, default: null, sparse: true },
    // İstifadəçi adı sonradan əlavə olunur; sifariş üçün məcburidir.
    username: { type: String, default: undefined },
    usernameLower: { type: String, default: undefined },
    // Sərnişinlər nömrə + OTP ilə girir, parol yoxdur. Parol yalnız admin/sürücü üçündür.
    passwordHash: { type: String, default: null },
    firstName: { type: String, default: '' },
    lastName: { type: String, default: '' },
    avatarUrl: { type: String, default: null },
    // Tətbiq daxilindəki hazır cizgi avatarın açarı (məs. "m3", "w5"): şəkil tətbiqdədir, bazada yalnız açar saxlanır
    avatarKey: { type: String, default: null },
    isActive: { type: Boolean, default: true, index: true },
    // Yalnız ADMIN üçün: null → baş admin (bütün şəhərlər); dolu → regional admin (yalnız bu şəhər).
    // Silinmiş hesab: nömrə azad edilir (yenidən qeydiyyat mümkün olsun), əsli burada saxlanır
    deletedPhone: { type: String, default: null },
    adminCityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', default: null },
    // Yalnız bölgə admini: baş adminin açdığı bölmələr (adminScope.PERMISSIONS). null → standart dəst (DEFAULT_PERMISSIONS)
    adminPermissions: { type: [String], default: null },
    passwordResetCode: { type: String, default: null },
    // Bir hesab = bir cihaz (yalnız sürücü): aktiv sessiyanın id-si. Hər girişdə yenilənir;
    // access token / refresh token / soket bu id ilə yoxlanılır, köhnə cihaz avtomatik çıxış edir.
    activeSessionId: { type: String, default: null },
    passwordResetExpiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Yalnız dəyəri olan sənədlər unikal sayılır (boş username-lər toqquşmur).
userSchema.index(
  { usernameLower: 1 },
  { unique: true, partialFilterExpression: { usernameLower: { $type: 'string' } } }
);

userSchema.methods.comparePassword = function comparePassword(plain) {
  if (!this.passwordHash) return Promise.resolve(false);
  return bcrypt.compare(plain, this.passwordHash);
};

userSchema.statics.hashPassword = function hashPassword(plain) {
  return bcrypt.hash(plain, 12);
};

module.exports = mongoose.model('User', userSchema);
