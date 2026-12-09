const jwt = require('jsonwebtoken');
const config = require('../config');
const { User, Customer, Driver } = require('../models');
const { AppError, isJwtError, isDbUnavailable } = require('../utils/errors');
const { sessionMismatch, sessionMismatchError } = require('../utils/session');
const { secretKey } = require('../utils/jwtKeys');

/**
 * Native cihaz tokeni (scope=device) yalnız bu endpoint-lərdə qəbul olunur.
 * Məqsəd: tətbiq arxa planda / ekran kilidli olanda (JS taymerləri dayanır, 15 dəqiqəlik access token yenilənmir)
 * Kotlin tərəfi sifarişi qəbul/rədd edə və mövqe göndərə bilsin.
 */
const DEVICE_ROUTES = [
  { method: 'POST', re: /^\/drivers\/location\/?$/ },
  { method: 'POST', re: /^\/drivers\/orders\/[0-9a-fA-F]{24}\/accept\/?$/ },
  { method: 'POST', re: /^\/drivers\/orders\/[0-9a-fA-F]{24}\/reject\/?$/ },
  { method: 'POST', re: /^\/drivers\/device-token\/?$/ },
  { method: 'GET', re: /^\/drivers\/offers\/current\/?$/ },
];

function deviceRouteAllowed(req) {
  const path = (req.originalUrl || '').split('?')[0];
  return DEVICE_ROUTES.some((r) => r.method === req.method && r.re.test(path));
}

function verifyToken(token) {
  try {
    return { payload: jwt.verify(token, secretKey(config.jwt.accessSecret)), scope: 'access' };
  } catch (e) {
    // Access token deyil: cihaz tokeni ola bilər (fərqli imza açarı)
    try {
      const payload = jwt.verify(token, secretKey(`${config.jwt.accessSecret}:device`));
      if (payload && payload.scope === 'device' && payload.sid) return { payload, scope: 'device' };
    } catch (_) {}
    throw e;
  }
}

/**
 * Kimlik yoxlaması üçün istifadəçi sənədinin qısa ömürlü keşi (instansiyanın yaddaşında, default 5 san).
 * Əvvəl HƏR REST sorğusunda User bazadan oxunurdu. Keşdə yalnız lean obyekt saxlanılır; hər sorğu üçün
 * User.hydrate ilə AYRICA mongoose sənədi yaradılır (bir sorğunun dəyişikliyi digərinə keçmir, save() işləyir).
 * Təhlükəsizlik: tokenin sessiyası keşdəki ilə uyğun gəlməsə (yeni cihazdan giriş) və ya hesab deaktivdirsə,
 * qərar verməzdən əvvəl bazadan TƏZƏ oxunur. Bloklama/çıxış ən gec USER_CACHE_TTL_MS sonra qüvvəyə minir.
 */
const USER_CACHE_TTL_MS = Number(process.env.USER_CACHE_TTL_MS || 5000);
const USER_CACHE_MAX = 20000;
const userCache = new Map(); // id -> { at, obj }

async function loadUserFresh(id) {
  const obj = await User.findById(id).lean();
  if (obj && USER_CACHE_TTL_MS > 0) {
    if (userCache.size >= USER_CACHE_MAX) userCache.delete(userCache.keys().next().value);
    userCache.set(String(id), { at: Date.now(), obj });
  }
  return obj;
}

async function loadUserForToken(id, tokenSid) {
  // Keş yalnız əsl mongoose modeli ilə (testlərdəki saxta model hydrate/lean dəstəkləmir → köhnə yol)
  if (!(USER_CACHE_TTL_MS > 0) || typeof User.hydrate !== 'function') return User.findById(id);
  const key = String(id);
  const hit = USER_CACHE_TTL_MS > 0 ? userCache.get(key) : null;
  let obj = hit && Date.now() - hit.at < USER_CACHE_TTL_MS ? hit.obj : null;
  // Keşdəki vəziyyət sorğunu rədd etdirəcəksə, əvvəl bazadan təzə oxu (yeni giriş / blokun açılması dərhal görünsün)
  if (obj && (!obj.isActive || sessionMismatch(obj, tokenSid))) obj = null;
  if (!obj) obj = await loadUserFresh(key);
  return obj ? User.hydrate(obj) : null;
}

/** İstifadəçi dəyişdi (blok, çıxış, sessiya): bu instansiyanın keşindən dərhal silinir. */
function invalidateUserCache(id) {
  if (id) userCache.delete(String(id));
}

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw new AppError('UNAUTHORIZED', 'Missing token', 401);
    const { payload, scope } = verifyToken(token);
    if (scope === 'device' && !deviceRouteAllowed(req)) {
      throw new AppError('UNAUTHORIZED', 'Device token not allowed here', 401);
    }
    const user = await loadUserForToken(payload.sub, payload.sid);
    if (!user) throw new AppError('UNAUTHORIZED', 'Invalid token', 401);
    if (!user.isActive) {
      // Sərnişin tətbiqi bu kodu tanıyır və "hesab bloklanıb" izahını göstərir
      if (user.role === 'CUSTOMER') throw new AppError('USER_DISABLED', 'Hesab deaktiv edilib', 403);
      throw new AppError('UNAUTHORIZED', 'Invalid token', 401);
    }
    // Bir hesab = bir cihaz: başqa cihazdan daxil olunubsa bu cihazın tokeni keçmir
    if (scope === 'access' && sessionMismatch(user, payload.sid)) throw sessionMismatchError(user);
    req.user = user;
    req.authScope = scope;
    if (user.role === 'CUSTOMER') {
      if (scope === 'device') throw new AppError('UNAUTHORIZED', 'Invalid token', 401);
      req.customer = await Customer.findOne({ userId: user._id });
      if (!req.customer) throw new AppError('PROFILE_NOT_FOUND', 'Customer profile not found', 403);
    }
    if (user.role === 'DRIVER') {
      const q = Driver.findOne({ userId: user._id });
      if (scope === 'device') q.select('+deviceSessionId');
      req.driver = await q;
      if (!req.driver) throw new AppError('PROFILE_NOT_FOUND', 'Driver profile not found', 403);
      if (scope === 'device') {
        // Çıxış edilib və ya daha yeni cihaz tokeni alınıb: köhnə token etibarsızdır
        if (!req.driver.deviceSessionId || req.driver.deviceSessionId !== payload.sid) {
          throw new AppError('UNAUTHORIZED', 'Device session revoked', 401);
        }
      }
    }
    if (scope === 'device' && user.role !== 'DRIVER') {
      throw new AppError('UNAUTHORIZED', 'Invalid token', 401);
    }
    next();
  } catch (e) {
    if (e instanceof AppError) return next(e);
    // AUDIT FIX: əvvəl HƏR xəta (baza əlçatmazlığı da) 401 "Invalid token" qaytarırdı → DB failover zamanı bütün
    // tətbiqlər hər sorğuda refresh edir, socket-lər yenidən qoşulurdu (bərpa anında "refresh storm").
    // İndi yalnız JWT xətası 401; bazanın müvəqqəti əlçatmazlığı 503 TEMPORARILY_UNAVAILABLE.
    if (isJwtError(e)) return next(new AppError('UNAUTHORIZED', 'Invalid token', 401));
    if (isDbUnavailable(e)) return next(new AppError('TEMPORARILY_UNAVAILABLE', 'Please retry', 503));
    next(new AppError('UNAUTHORIZED', 'Invalid token', 401));
  }
}

function requireRoles(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return next(new AppError('FORBIDDEN', 'Insufficient role', 403));
    }
    next();
  };
}

module.exports = { authenticate, requireRoles, invalidateUserCache };
