const router = require('express').Router();
const Joi = require('joi');
const authService = require('../services/auth.service');
const { authenticate } = require('../middleware/auth');
const { ok } = require('../utils/errors');
const { User } = require('../models');
const { AppError } = require('../utils/errors');
const rateLimit = require('express-rate-limit');
const otpService = require('../services/otp.service');
const { makeStore } = require('../utils/rateLimitStore');
const { normalizePhone } = require('../utils/validators');
const { requireIntegrity } = require('../middleware/integrity');

function validate(schema) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body);
    if (error) return next(new AppError('VALIDATION_ERROR', error.message, 400));
    req.body = value;
    next();
  };
}

// ---- Nömrə + OTP (sərnişin tətbiqi) ----
const limiterOpts = (max) => ({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: true },
  handler: (req, res, next) =>
    next(new AppError('TOO_MANY_REQUESTS', 'Çox sorğu göndərildi, bir az sonra yenidən cəhd edin', 429)),
});
// DİQQƏT (CGNAT): mobil operatorda minlərlə müştəri EYNİ IP ilə çıxır. IP limiti aşağı olanda (10 / 15 dəq) bir
// operatorun 11-ci müştərisi qeydiyyatdan keçə bilmirdi. Hücumdan əsas qoruma nömrə üzrədir: otp.service (təkrar
// göndərmə fasiləsi, saatlıq say, səhv cəhd kilidi) və smsGuard (gündəlik / dəqiqəlik tavan). Env ilə dəyişdirilə bilər.
const ipMax = (name, d) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const otpRequestLimiter = rateLimit({ ...limiterOpts(ipMax('OTP_REQUEST_IP_LIMIT', 100)), store: makeStore('otpRequestLimiter'), passOnStoreError: true });
const otpVerifyLimiter = rateLimit({ ...limiterOpts(ipMax('OTP_VERIFY_IP_LIMIT', 300)), store: makeStore('otpVerifyLimiter'), passOnStoreError: true });
// Parol endpoint-ləri: IP üzrə + nömrə üzrə ayrıca limit (brute-force / SMS spam).
const phoneKey = (req) => `ph:${String((req.body && req.body.phone) || '').replace(/\D/g, '').slice(-9)}`;
const loginIpLimiter = rateLimit({ ...limiterOpts(ipMax('LOGIN_IP_LIMIT', 200)), skipSuccessfulRequests: true, store: makeStore('loginIpLimiter'), passOnStoreError: true });
const loginPhoneLimiter = rateLimit({ ...limiterOpts(10), skipSuccessfulRequests: true, keyGenerator: phoneKey, store: makeStore('loginPhoneLimiter'), passOnStoreError: true });
const registerLimiter = rateLimit({ ...limiterOpts(ipMax('REGISTER_IP_LIMIT', 100)), windowMs: 60 * 60 * 1000, store: makeStore('registerLimiter'), passOnStoreError: true });
const resetIpLimiter = rateLimit({ ...limiterOpts(ipMax('RESET_IP_LIMIT', 100)), store: makeStore('resetIpLimiter'), passOnStoreError: true });
const resetPhoneLimiter = rateLimit({ ...limiterOpts(10), keyGenerator: phoneKey, store: makeStore('resetPhoneLimiter'), passOnStoreError: true });

const phoneField = Joi.string().required().custom((v, helpers) => {
  const n = normalizePhone(v);
  return n || helpers.error('any.invalid');
}).messages({ 'any.invalid': 'Telefon nömrəsi düzgün deyil', 'string.empty': 'Telefon nömrəsi tələb olunur' });

router.post(
  '/otp/request',
  otpRequestLimiter,
  validate(Joi.object({ phone: phoneField })),
  // Yalnız əsl tətbiqdən (Google Play) SMS istənə bilsin: PLAY_INTEGRITY_MODE ilə idarə olunur
  requireIntegrity(),
  async (req, res, next) => {
    try {
      const result = await otpService.requestOtp(req.body.phone);
      ok(res, { sent: true, phone: req.body.phone, ...result });
    } catch (e) { next(e); }
  }
);

router.post(
  '/otp/verify',
  otpVerifyLimiter,
  validate(Joi.object({
    phone: phoneField,
    code: Joi.string().pattern(/^\d{6}$/).required().messages({
      'string.pattern.base': 'Kod 6 rəqəmdən ibarət olmalıdır',
    }),
  })),
  async (req, res, next) => {
    try {
      ok(res, await authService.loginWithOtp({ ...req.body, ip: req.ip }));
    } catch (e) { next(e); }
  }
);

// ---- Parol ilə giriş: yalnız admin / sürücü üçün ----
router.post(
  '/register/otp',
  otpRequestLimiter,
  validate(Joi.object({ phone: Joi.string().trim().required() })),
  requireIntegrity(),
  async (req, res, next) => {
    try {
      ok(res, await authService.requestRegisterOtp(req.body.phone));
    } catch (e) { next(e); }
  }
);

router.post(
  '/register',
  registerLimiter,
  validate(Joi.object({
    role: Joi.string().valid('CUSTOMER', 'DRIVER').required(),
    phone: Joi.string().required(),
    code: Joi.string().pattern(/^\d{6}$/).required().messages({
      'string.pattern.base': 'Kod 6 rəqəmdən ibarət olmalıdır',
      'any.required': 'SMS kodu tələb olunur',
    }),
    password: Joi.string().min(6).required(),
    firstName: Joi.string().allow(''),
    lastName: Joi.string().allow(''),
    email: Joi.string().email().allow(null, ''),
    // Sürücü üçün məcburidir (servis yoxlayır), sərnişin üçün nəzərə alınmır
    cityId: Joi.string().hex().length(24).allow(null, ''),
  })),
  async (req, res, next) => {
    try {
      const user = await authService.register(req.body);
      ok(res, { user: authService.publicUser(user) }, {}, 201);
    } catch (e) { next(e); }
  }
);

router.post(
  '/login',
  loginIpLimiter,
  loginPhoneLimiter,
  validate(Joi.object({ phone: Joi.string().required(), password: Joi.string().required() })),
  async (req, res, next) => {
    try {
      ok(res, await authService.login({ ...req.body, ip: req.ip }));
    } catch (e) { next(e); }
  }
);

/** Qeydiyyat formasında şəhər siyahısı (açıq endpoint). */
router.get('/cities', async (req, res, next) => {
  try {
    ok(res, { cities: await require('../services/city.service').listActive() });
  } catch (e) { next(e); }
});

router.post('/refresh', async (req, res, next) => {
  try {
    ok(res, await authService.refresh(req.body.refreshToken));
  } catch (e) { next(e); }
});

router.post('/logout', async (req, res, next) => {
  try {
    await authService.logout(req.body.refreshToken);
    ok(res, { loggedOut: true });
  } catch (e) { next(e); }
});

router.post('/verify-phone', authenticate, otpVerifyLimiter, async (req, res, next) => {
  try {
    const user = await authService.verifyPhone(req.user._id, req.body.code);
    ok(res, { user: authService.publicUser(user) });
  } catch (e) { next(e); }
});

router.post('/verify-phone/resend', authenticate, otpRequestLimiter, async (req, res, next) => {
  try {
    ok(res, await authService.resendVerification(req.user._id));
  } catch (e) { next(e); }
});

router.post(
  '/change-password',
  authenticate,
  validate(Joi.object({
    currentPassword: Joi.string().required().messages({ 'string.empty': 'Cari parolu yazın' }),
    newPassword: Joi.string().min(6).max(72).required().messages({
      'string.min': 'Yeni parol ən azı 6 simvol olmalıdır',
      'string.empty': 'Yeni parolu yazın',
    }),
    refreshToken: Joi.string().allow('', null),
  })),
  async (req, res, next) => {
    try {
      ok(res, await authService.changePassword({
        userId: req.user._id,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
        keepRefreshToken: req.body.refreshToken || null,
      }));
    } catch (e) { next(e); }
  }
);

router.post(
  '/forgot-password',
  resetIpLimiter,
  resetPhoneLimiter,
  validate(Joi.object({ phone: Joi.string().trim().required() })),
  requireIntegrity(),
  async (req, res, next) => {
    try {
      ok(res, await authService.requestPasswordReset(req.body.phone));
    } catch (e) { next(e); }
  }
);

router.post(
  '/reset-password',
  resetIpLimiter,
  resetPhoneLimiter,
  validate(Joi.object({
    phone: Joi.string().trim().required(),
    code: Joi.string().pattern(/^\d{6}$/).required().messages({
      'string.pattern.base': 'Kod 6 rəqəmdən ibarət olmalıdır',
    }),
    password: Joi.string().min(6).max(72).required().messages({
      'string.min': 'Yeni parol ən azı 6 simvol olmalıdır',
    }),
  })),
  async (req, res, next) => {
    try {
      ok(res, await authService.resetPassword({ ...req.body, ip: req.ip }));
    } catch (e) { next(e); }
  }
);

module.exports = router;
