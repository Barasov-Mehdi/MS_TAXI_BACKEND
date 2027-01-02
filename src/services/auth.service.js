const crypto = require('crypto');
const cityService = require('./city.service');
const jwt = require('jsonwebtoken');
const { User, Customer, Driver, RefreshToken } = require('../models');
const config = require('../config');
const { AppError } = require('../utils/errors');
const { AuditLog } = require('../models');
const otpService = require('./otp.service');
const { normalizePhone } = require('../utils/validators');
const { singleSessionFor, newSessionId, endedSessionId, isEndedSession } = require('../utils/session');

function signAccess(user) {
  const payload = { sub: String(user._id), role: user.role };
  // Sürücü: token aktiv sessiyaya bağlanır (bir hesab = bir cihaz)
  if (singleSessionFor(user) && user.activeSessionId) payload.sid = user.activeSessionId;
  return jwt.sign(payload, config.jwt.accessSecret, {
    expiresIn: config.jwt.accessTtl,
  });
}

/** Cihaz tokeninin imza açarı access tokendən fərqlidir: adi endpoint-lər onu qəbul etmir. */
function deviceSecret() {
  return `${config.jwt.accessSecret}:device`;
}

/**
 * Native (Kotlin) tərəfin uzunömürlü, məhdud səlahiyyətli tokeni. `sid` Driver.deviceSessionId ilə yoxlanılır:
 * yeni token alınanda / çıxış ediləndə köhnəsi dərhal etibarsız olur.
 */
function signDevice(user, sid) {
  return jwt.sign({ sub: String(user._id), role: user.role, scope: 'device', sid }, deviceSecret(), {
    expiresIn: config.jwt.deviceTtl,
  });
}

/** Rotasiyadan sonra köhnə refresh tokenin hələ qəbul olunduğu müddət. */
const REFRESH_GRACE_MS = 60 * 1000;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function issueRefresh(user) {
  return (await issueRefreshRow(user)).raw;
}

/**
 * Sessiya nə qədər yaşayır (hər yenilənmədə təzələnir). Sərnişin taksini ayda bir dəfədən az çağıra bilər: əvvəl 30 gün
 * tətbiqi açmayan istifadəçi hesabdan çıxırdı və yenidən SMS kod istəməli olurdu. Admin: 30 gün.
 */
const DAY_MS = 24 * 3600 * 1000;
const refreshTtlMs = (user) => (user.role === 'CUSTOMER' || user.role === 'DRIVER' ? 180 : 30) * DAY_MS;

/** Yeni refresh token yaradır; həm xam dəyəri, həm də hash-i qaytarır (rotasiya zənciri üçün). */
async function issueRefreshRow(user) {
  const raw = crypto.randomBytes(48).toString('hex');
  await RefreshToken.create({
    userId: user._id,
    tokenHash: hashToken(raw),
    expiresAt: new Date(Date.now() + refreshTtlMs(user)),
    sessionId: singleSessionFor(user) ? user.activeSessionId || null : null,
  });
  return { raw, hash: hashToken(raw) };
}

/**
 * Bir hesab = bir cihaz (sürücü): yeni sessiya açılır, əvvəlki cihaz dərhal çıxış edir.
 *  - köhnə refresh tokenlər ləğv olunur,
 *  - native cihaz tokeni və FCM tokeni silinir (köhnə telefona sifariş təklifi getməsin; yeni cihaz öz tokenini yazır),
 *  - köhnə cihazın soketinə `session_replaced` göndərilib bağlantı qırılır.
 */
async function startSingleSession(user, ip) {
  const prev = user.activeSessionId || null;
  const sid = newSessionId();
  await User.updateOne({ _id: user._id }, { $set: { activeSessionId: sid } });
  user.activeSessionId = sid;
  await RefreshToken.updateMany({ userId: user._id }, { revoked: true, rotatedAt: null });
  await Driver.updateOne({ userId: user._id }, { $set: { deviceSessionId: null, fcmToken: null } });
  try {
    require('../websocket/emitter')
      .kickUserSessions(user.role, user._id, sid, { reason: 'NEW_LOGIN', at: new Date().toISOString() })
      .catch(() => {});
  } catch (_) { /* soket olmasa da giriş alınsın */ }
  if (prev && !isEndedSession(prev)) {
    await AuditLog.create({ actorId: user._id, actorRole: user.role, action: 'SESSION_REPLACED', ip }).catch(() => {});
  }
  return sid;
}

async function register({ role, phone, password, firstName, lastName, email, code, cityId }) {
  if (!['CUSTOMER', 'DRIVER'].includes(role)) {
    throw new AppError('INVALID_ROLE', 'Role must be CUSTOMER or DRIVER', 400);
  }
  const normalized = normalizePhone(phone);
  if (!normalized) throw new AppError('VALIDATION_ERROR', 'Telefon nömrəsi düzgün deyil', 400);
  phone = normalized;
  const exists = await User.findOne({ phone });
  if (exists) throw new AppError('PHONE_TAKEN', 'Phone already registered', 409);
  // Sürücü öz şəhərini seçməlidir: regional ofis/admin onu buna görə idarə edir.
  // (SMS kodundan ƏVVƏL yoxlanılır ki, səhv şəhər seçimi kodu "yandırmasın".)
  let city = null;
  if (role === 'DRIVER') city = await cityService.requireActiveCity(cityId);
  // Nömrə SMS kodu ilə təsdiqlənməlidir (kod /auth/register/otp ilə göndərilir; təkistifadəlikdir).
  await otpService.verifyOtp(phone, String(code || ''), 'register');
  const passwordHash = await User.hashPassword(password);
  let user;
  try {
    user = await User.create({ role, phone, passwordHash, firstName, lastName, email, phoneVerified: true });
  } catch (e) {
    if (e && e.code === 11000) throw new AppError('PHONE_TAKEN', 'Phone already registered', 409);
    throw e;
  }
  if (role === 'CUSTOMER') await Customer.create({ userId: user._id });
  if (role === 'DRIVER') {
    const driver = await Driver.create({ userId: user._id, isVerified: false, cityId: city._id });
    // Regional ofis yeni sürücünü dərhal görsün (təsdiq gözləyir)
    try {
      require('../websocket/emitter').toAdminCity(city._id, 'driver_registered', {
        driverId: driver._id,
        name: [firstName, lastName].filter(Boolean).join(' '),
        phone,
        cityId: city._id,
        cityName: city.name,
      });
    } catch (_) { /* bildiriş əsas işi pozmasın */ }
  }
  return user;
}

/** Qeydiyyat üçün SMS kodu göndərir. Nömrə artıq qeydiyyatdadırsa kod göndərilmir. */
async function requestRegisterOtp(phoneInput) {
  const phone = normalizePhone(phoneInput);
  if (!phone) throw new AppError('VALIDATION_ERROR', 'Telefon nömrəsi düzgün deyil', 400);
  if (await User.findOne({ phone })) throw new AppError('PHONE_TAKEN', 'Phone already registered', 409);
  const result = await otpService.requestOtp(phone, 'register');
  return { sent: true, phone, ...result }; // devCode yalnız SMS açarı olmayan inkişaf mühitində
}

/** Giriş üçün nömrəni normallaşdırır; köhnə (normallaşdırılmamış) qeydləri də tapır. */
async function findUserByPhone(input) {
  const raw = String(input || '').trim();
  const normalized = normalizePhone(raw);
  if (normalized) {
    const u = await User.findOne({ phone: normalized });
    if (u) return u;
  }
  return raw ? User.findOne({ phone: raw }) : null;
}

async function login({ phone, password, ip }) {
  const user = await findUserByPhone(phone);
  if (!user || !(await user.comparePassword(password))) {
    throw new AppError('INVALID_CREDENTIALS', 'Invalid phone or password', 401);
  }
  if (!user.isActive) throw new AppError('USER_DISABLED', 'Account disabled', 403);
  await AuditLog.create({ actorId: user._id, actorRole: user.role, action: 'LOGIN', ip });
  if (singleSessionFor(user)) await startSingleSession(user, ip);
  return {
    accessToken: signAccess(user),
    refreshToken: await issueRefresh(user),
    user: publicUser(user),
  };
}

/**
 * Nömrə + OTP ilə giriş. Nömrə qeydiyyatda yoxdursa hesab avtomatik yaradılır
 * (ad, username, email sonradan profildən əlavə olunur).
 */
async function loginWithOtp({ phone, code, ip }) {
  await otpService.verifyOtp(phone, code);

  let user = await User.findOne({ phone });
  let isNewUser = false;

  if (user) {
    if (user.role !== 'CUSTOMER') {
      throw new AppError('ROLE_NOT_ALLOWED', 'Bu nömrə sərnişin hesabı deyil', 403);
    }
    if (!user.isActive) throw new AppError('USER_DISABLED', 'Hesab deaktiv edilib', 403);
    if (!user.phoneVerified) {
      user.phoneVerified = true;
      await user.save();
    }
  } else {
    try {
      user = await User.create({ role: 'CUSTOMER', phone, phoneVerified: true });
      isNewUser = true;
    } catch (e) {
      if (!(e && e.code === 11000)) throw e;
      user = await User.findOne({ phone }); // paralel qeydiyyat
      if (!user) throw e;
    }
  }

  // Əvvəlki yarımçıq qeydiyyat halında da Customer sənədi olsun.
  await Customer.updateOne({ userId: user._id }, { $setOnInsert: { userId: user._id } }, { upsert: true });

  await AuditLog.create({
    actorId: user._id,
    actorRole: user.role,
    action: isNewUser ? 'REGISTER_OTP' : 'LOGIN_OTP',
    ip,
  });
  return {
    accessToken: signAccess(user),
    refreshToken: await issueRefresh(user),
    user: publicUser(user),
    isNewUser,
  };
}

async function refresh(refreshToken) {
  if (!refreshToken) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
  const tokenHash = hashToken(refreshToken);
  const row = await RefreshToken.findOne({ tokenHash });
  if (!row) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
  const user = await User.findById(row.userId);
  if (!user || !user.isActive) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
  // Hesaba başqa cihazdan daxil olunub: köhnə cihaz səbəbi bilsin deyə ayrıca kod
  if (
    singleSessionFor(user) &&
    user.activeSessionId &&
    !isEndedSession(user.activeSessionId) &&
    (row.sessionId || null) !== user.activeSessionId
  ) {
    throw new AppError('SESSION_REPLACED', 'Hesabınıza başqa cihazdan daxil olunub', 401);
  }
  // Çıxış / parol sıfırlama ilə bağlanmış sürücü sessiyası
  if (singleSessionFor(user) && isEndedSession(user.activeSessionId)) {
    throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
  }
  if (row.expiresAt < new Date()) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
  if (row.revoked) {
    // Yalnız ROTASIYA ilə ləğv olunmuş token qəbul oluna bilər (çıxış / yeni giriş / parol dəyişmə → rotatedAt=null).
    if (!row.rotatedAt) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
    // 1) Qısa güzəşt müddəti: paralel / təkrar sorğu
    let allowed = Date.now() - new Date(row.rotatedAt).getTime() < REFRESH_GRACE_MS;
    // 2) Cavab itib: server yeni token verib, amma telefon onu heç vaxt almayıb (şəbəkə kəsildi, tətbiq arxa plana
    //    keçdi və s.). Yeni token HEÇ istifadə olunmayıbsa, köhnə token hələ də bu cihazındır — sürücü səbəbsiz
    //    çıxış etməsin. (Əvvəl 60 san-dən sonra sürücü "Sessiya bitib" görüb çıxırdı.)
    if (!allowed && row.replacedBy) {
      const next = await RefreshToken.findOneAndUpdate(
        { tokenHash: row.replacedBy, revoked: false, expiresAt: { $gt: new Date() } },
        { $set: { revoked: true, rotatedAt: new Date() } },
        { new: true }
      );
      allowed = !!next;
    }
    if (!allowed) throw new AppError('INVALID_REFRESH', 'Invalid refresh token', 401);
    const issued = await issueRefreshRow(user);
    await RefreshToken.updateOne({ _id: row._id }, { $set: { replacedBy: issued.hash } }).catch(() => {});
    return { accessToken: signAccess(user), refreshToken: issued.raw };
  }
  row.revoked = true;
  row.rotatedAt = new Date();
  const issued = await issueRefreshRow(user);
  row.replacedBy = issued.hash;
  await row.save();
  return {
    accessToken: signAccess(user),
    refreshToken: issued.raw,
  };
}

async function logout(refreshToken) {
  if (!refreshToken) return;
  const row = await RefreshToken.findOneAndUpdate({ tokenHash: hashToken(refreshToken) }, { revoked: true, rotatedAt: null });
  // Çıxış: native cihaz tokeni də etibarsız olsun
  if (row && row.userId) {
    await Driver.updateOne({ userId: row.userId }, { $set: { deviceSessionId: null } }).catch(() => {});
    // Aktiv sessiyadan çıxılıb: onun access tokenləri də dərhal keçməsin
    if (row.sessionId) {
      const ended = await User.updateOne(
        { _id: row.userId, activeSessionId: row.sessionId },
        { $set: { activeSessionId: endedSessionId() } }
      ).catch(() => null);
      // Çıxış edilmiş telefona bildiriş getməsin. Yalnız BU sessiya aktiv idisə: köhnə telefonun gecikmiş çıxışı
      // yeni telefonun bildiriş tokenini silməsin.
      if (ended && ended.modifiedCount) {
        await Driver.updateOne({ userId: row.userId }, { $set: { fcmToken: null } }).catch(() => {});
      }
    }
  }
}

async function verifyPhone(userId, code) {
  const user = await User.findById(userId);
  if (!user) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  if (user.phoneVerified) return user;
  await otpService.verifyOtp(user.phone, String(code || ''), 'verify');
  user.phoneVerified = true;
  await user.save();
  return user;
}

async function resendVerification(userId) {
  const user = await User.findById(userId);
  if (!user) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  if (user.phoneVerified) return { sent: false, alreadyVerified: true };
  const result = await otpService.requestOtp(user.phone, 'verify');
  return { sent: true, ...result };
}

/**
 * Şifrə sıfırlama: kod SMS ilə gedir. Parol yalnız sürücü/admin hesablarında var.
 * Kod getməyibsə səbəb istifadəçiyə qaytarılır (əvvəl həmişə { sent: true } idi: sürücü heç vaxt gəlməyəcək SMS-i gözləyirdi).
 * Kodlar sürücü tətbiqində onsuz da tərcümə olunub, yeni tətbiq versiyası tələb olunmur.
 */
async function requestPasswordReset(phoneInput) {
  const user = await findUserByPhone(phoneInput);
  const refuse = (reason, code, message, status) => {
    console.warn(`[auth] şifrə sıfırlama SMS-i göndərilmədi: ${reason} (...${String(phoneInput).slice(-4)})`);
    return new AppError(code, message, status);
  };
  if (!user) throw refuse('nömrə tapılmadı', 'USER_NOT_FOUND', 'Bu nömrə ilə hesab tapılmadı', 404);
  if (user.role === 'CUSTOMER') {
    throw refuse('sərnişin hesabıdır (parolu yoxdur)', 'PROFILE_NOT_FOUND', 'Bu nömrə ilə sürücü hesabı yoxdur', 404);
  }
  if (!user.isActive) throw refuse('hesab deaktivdir', 'USER_DISABLED', 'Hesab deaktiv edilib', 403);
  // Parolu olmayan sürücü/admin hesabı da kod ala bilər: nömrə SMS ilə təsdiqlənir və yeni parol təyin olunur
  try {
    const result = await otpService.requestOtp(user.phone, 'reset');
    return { sent: true, ...result }; // devCode yalnız SMS açarı olmayan inkişaf mühitində gəlir
  } catch (e) {
    console.error('[auth] sıfırlama SMS-i göndərilmədi:', e && e.code ? e.code : e.message);
    throw e;
  }
}

async function resetPassword({ phone: phoneInput, code, password, ip }) {
  const invalid = () => new AppError('INVALID_CODE', 'Kod səhvdir və ya vaxtı bitib', 400);
  const user = await findUserByPhone(phoneInput);
  if (!user || !user.isActive || user.role === 'CUSTOMER') throw invalid();
  await otpService.verifyOtp(user.phone, String(code), 'reset');
  user.passwordHash = await User.hashPassword(password);
  user.passwordResetCode = null;
  user.passwordResetExpiresAt = null;
  // Sürücü: açıq sessiyanın access tokenləri də dərhal etibarsız olsun
  if (singleSessionFor(user)) user.activeSessionId = endedSessionId();
  await user.save();
  // Bütün köhnə sessiyalar bağlanır (parol oğurlanmış ola bilər).
  await RefreshToken.updateMany({ userId: user._id }, { revoked: true, rotatedAt: null });
  if (singleSessionFor(user)) {
    // Native cihaz tokeni də (sifariş qəbulu, mövqe): əvvəl parol sıfırlanandan sonra 30 gün keçərli qalırdı
    await Driver.updateOne({ userId: user._id }, { $set: { deviceSessionId: null } }).catch(() => {});
    try { require('../websocket/emitter').disconnectRoom(`driver:${user._id}`); } catch (_) {}
  }
  await AuditLog.create({ actorId: user._id, actorRole: user.role, action: 'PASSWORD_RESET', ip });
  return { reset: true };
}

/**
 * Parolu dəyişir. Cari parol yoxlanılır; bu cihazın refresh token-i istisna olmaqla
 * bütün digər sessiyalar bağlanır.
 */
async function changePassword({ userId, currentPassword, newPassword, keepRefreshToken }) {
  const user = await User.findById(userId);
  if (!user) throw new AppError('USER_NOT_FOUND', 'User not found', 404);
  if (!(await user.comparePassword(currentPassword))) {
    throw new AppError('INVALID_PASSWORD', 'Cari parol yanlışdır', 400);
  }
  if (currentPassword === newPassword) {
    throw new AppError('SAME_PASSWORD', 'Yeni parol cari paroldan fərqli olmalıdır', 400);
  }
  user.passwordHash = await User.hashPassword(newPassword);
  user.passwordResetCode = null;
  user.passwordResetExpiresAt = null;
  await user.save();
  const filter = { userId: user._id };
  if (keepRefreshToken) filter.tokenHash = { $ne: hashToken(keepRefreshToken) };
  await RefreshToken.updateMany(filter, { revoked: true, rotatedAt: null });
  await AuditLog.create({ actorId: user._id, actorRole: user.role, action: 'PASSWORD_CHANGED' });
  return { changed: true };
}

function publicUser(user) {
  return {
    id: user._id,
    role: user.role,
    phone: user.phone,
    phoneVerified: user.phoneVerified,
    username: user.username || null,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    avatarUrl: user.avatarUrl || null,
    avatarKey: user.avatarKey || null,
    // Admin paneli üçün: null → baş admin, dolu → regional admin (yalnız bu şəhər)
    ...(user.role === 'ADMIN' ? { adminCityId: user.adminCityId || null, isSuperAdmin: !user.adminCityId, permissions: user.adminCityId ? require('../middleware/adminScope').permissionsOf(user) : null } : {}),
  };
}

module.exports = { register, requestRegisterOtp, login, loginWithOtp, refresh, logout, verifyPhone, resendVerification, requestPasswordReset, resetPassword, changePassword, publicUser, signAccess, signDevice, deviceSecret };
