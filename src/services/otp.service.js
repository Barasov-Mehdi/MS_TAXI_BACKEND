const crypto = require('crypto');
const { OtpCode } = require('../models');
const config = require('../config');
const { AppError } = require('../utils/errors');
const { sendOtpSms } = require('./sms.service');

const HOUR_MS = 3600 * 1000;

function generateCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

// Məqsəd (purpose) ayrı açar yaradır: giriş kodu şifrə sıfırlamada işləməsin (və əksinə).
function keyFor(phone, purpose) {
  return !purpose || purpose === 'login' ? phone : `${purpose}:${phone}`;
}

const last9 = (v) => String(v || '').replace(/\D/g, '').slice(-9);
/**
 * Apple / Google yoxlayıcısı üçün TƏK nömrə və sabit kod (onların Azərbaycan nömrəsi yoxdur, SMS ala bilmir).
 * Yalnız hər iki dəyişən yazılanda işləyir: REVIEW_PHONE, REVIEW_CODE (6 rəqəm). Yalnız sərnişin girişi üçün;
 * cəhd və vaxt limitləri adi koddakı kimidir. Yoxlama bitəndə dəyişənləri silin.
 */
function reviewCode(phone, purpose) {
  const code = String(process.env.REVIEW_CODE || '').trim();
  const allowed = last9(process.env.REVIEW_PHONE);
  if ((purpose || 'login') !== 'login' || !/^\d{6}$/.test(code) || allowed.length !== 9) return null;
  return last9(phone) === allowed ? code : null;
}

function hashCode(phone, code, purpose) {
  return crypto.createHmac('sha256', config.otp.secret).update(`${keyFor(phone, purpose)}:${code}`).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function cooldownError(seconds) {
  return new AppError(
    'OTP_COOLDOWN',
    `Yeni kod üçün ${seconds} saniyə gözləyin`,
    429,
    { retryAfter: seconds }
  );
}

/**
 * Kod yaradır, saxlayır və SMS ilə göndərir.
 * purpose: 'login' (default) | 'reset' (şifrə sıfırlama) | 'verify' (nömrə təsdiqi)
 */
async function requestOtp(phone, purpose = 'login') {
  const key = keyFor(phone, purpose);
  const now = new Date();
  const cooldownMs = config.otp.resendCooldownSec * 1000;
  const fixed = reviewCode(phone, purpose);
  const code = fixed || generateCode();
  const fields = {
    codeHash: hashCode(phone, code, purpose),
    expiresAt: new Date(now.getTime() + config.otp.ttlSec * 1000),
    attempts: 0,
    lastSentAt: now,
    prevCodeHash: null,
    prevExpiresAt: null,
  };

  const existing = await OtpCode.findOne({ phone: key });
  let docId;

  if (!existing) {
    try {
      const doc = await OtpCode.create({
        phone: key,
        ...fields,
        sendCount: 1,
        windowStartedAt: now,
        purgeAt: new Date(now.getTime() + HOUR_MS),
      });
      docId = doc._id;
    } catch (e) {
      if (e && e.code === 11000) throw cooldownError(config.otp.resendCooldownSec);
      throw e;
    }
  } else {
    const sinceLast = now - existing.lastSentAt;
    if (sinceLast < cooldownMs) throw cooldownError(Math.ceil((cooldownMs - sinceLast) / 1000));

    const windowExpired = now - existing.windowStartedAt >= HOUR_MS;
    if (!windowExpired && existing.sendCount >= config.otp.maxSendsPerHour) {
      const waitMin = Math.ceil((existing.windowStartedAt.getTime() + HOUR_MS - now) / 60000);
      throw new AppError(
        'OTP_LIMIT',
        `Çox sayda cəhd. ${waitMin} dəqiqədən sonra yenidən cəhd edin`,
        429,
        { retryAfterMin: waitMin }
      );
    }

    // Əvvəlki kod hələ keçərlidirsə yadda qalır: "yenidən göndər" basılandan sonra gecikən İLK SMS çata bilər və
    // istifadəçi onun kodunu yazır — əvvəl "kod səhvdir" deyilirdi. Cəhd limiti dolubsa köhnə kod daşınmır.
    const keep = existing.codeHash && existing.expiresAt > now && existing.attempts < config.otp.maxAttempts;
    fields.prevCodeHash = keep ? existing.codeHash : null;
    fields.prevExpiresAt = keep ? existing.expiresAt : null;

    const update = windowExpired
      ? {
          $set: {
            ...fields,
            sendCount: 1,
            windowStartedAt: now,
            purgeAt: new Date(now.getTime() + HOUR_MS),
          },
        }
      : { $set: fields, $inc: { sendCount: 1 } };

    // Optimistic lock: eyni anda iki sorğu gəlsə yalnız biri keçir.
    const updated = await OtpCode.findOneAndUpdate(
      { _id: existing._id, lastSentAt: existing.lastSentAt },
      update,
      { new: true }
    );
    if (!updated) throw cooldownError(config.otp.resendCooldownSec);
    docId = updated._id;
  }

  if (fixed) return {}; // yoxlayıcı nömrəsi: SMS göndərilmir

  try {
    const result = await sendOtpSms(phone, code, purpose);
    // devCode yalnız SMS açarı olmayan inkişaf mühitində qaytarılır.
    return result.dev ? { devCode: code } : {};
  } catch (e) {
    // SMS getmədi: istifadəçi gözləmədən yenidən cəhd edə bilsin.
    await OtpCode.updateOne(
      { _id: docId },
      { $set: { lastSentAt: new Date(0), codeHash: null }, $inc: { sendCount: -1 } }
    );
    throw e;
  }
}

/** Kodu yoxlayır. Uğurlu olarsa kod istifadə olunmuş sayılır (təkistifadəlik). */
async function verifyOtp(phone, code, purpose = 'login') {
  const key = keyFor(phone, purpose);
  const invalid = () => new AppError('INVALID_CODE', 'Kod səhvdir və ya vaxtı bitib', 400);
  const doc = await OtpCode.findOne({ phone: key });
  const now = new Date();
  const live = [];
  if (doc && doc.codeHash && doc.expiresAt > now) live.push(doc.codeHash);
  if (doc && doc.prevCodeHash && doc.prevExpiresAt > now) live.push(doc.prevCodeHash);
  if (!live.length) throw invalid();

  // Cəhd sayğacı atomik artırılır: paralel sorğularla brute-force mümkün deyil.
  const counted = await OtpCode.findOneAndUpdate(
    { _id: doc._id, codeHash: doc.codeHash, attempts: { $lt: config.otp.maxAttempts } },
    { $inc: { attempts: 1 } },
    { new: true }
  );
  if (!counted) {
    throw new AppError('OTP_LOCKED', 'Çox sayda səhv cəhd. Yeni kod istəyin', 429);
  }

  const given = hashCode(phone, String(code), purpose);
  if (!live.some((h) => safeEqualHex(given, h))) throw invalid();

  const consumed = await OtpCode.findOneAndUpdate(
    { _id: doc._id, codeHash: doc.codeHash, prevCodeHash: doc.prevCodeHash || null },
    { $set: { codeHash: null, prevCodeHash: null } }
  );
  if (!consumed) throw invalid();
}

module.exports = { requestOtp, verifyOtp, generateCode, hashCode };
