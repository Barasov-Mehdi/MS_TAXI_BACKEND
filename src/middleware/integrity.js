/**
 * SMS göndərən endpoint-lər üçün Play Integrity qapısı (bax: services/integrity.service.js).
 * Nömrə req.body.phone-dan götürülür (nonce onunla bağlıdır).
 *
 * Rejim off → heç nə etmir. monitor → yoxlayır, loglayır, buraxır. enforce → etibarsızdırsa 403 INTEGRITY_FAILED.
 */
const integrity = require('../services/integrity.service');
const requestContext = require('../utils/requestContext');
const { AppError } = require('../utils/errors');

let logged = 0;
let logWindow = 0;
function logResult(req, result) {
  // Hücum zamanı log axını olmasın: dəqiqədə ən çox 30 sətir
  const minute = Math.floor(Date.now() / 60000);
  if (minute !== logWindow) {
    logWindow = minute;
    logged = 0;
  }
  if (logged >= 30) return;
  logged += 1;
  console.warn(`[integrity] ${integrity.mode()} ${req.method} ${req.originalUrl} ip=${req.ip} pkg=${req.get('x-app-package') || '-'} → ${result.reason}${result.infra ? ' (infra)' : ''}`);
}

function requireIntegrity() {
  return async (req, res, next) => {
    const m = integrity.mode();
    if (m === 'off') return next();
    // iPhone-da Play Integrity yoxdur. "ios" başlığını skript də yaza bilər, ona görə icazə ayrıca açılır
    // (IOS_SMS_ALLOW=true, iOS tətbiqi yayımlananda). Nömrə / IP üzrə SMS limitləri həmişə işləyir.
    if (!req.get('x-integrity-token') && req.get('x-app-platform') === 'ios' && process.env.IOS_SMS_ALLOW === 'true') return next();
    try {
      const result = await integrity.verify({
        token: req.get('x-integrity-token') || '',
        pkg: req.get('x-app-package') || '',
        phone: req.body && req.body.phone,
      });
      requestContext.set('integrity', result);
      if (result.ok) return next();
      logResult(req, result);
      if (m === 'monitor') return next();
      // Google əlçatan deyil / açar qurulmayıb: istifadəçiləri bloklamırıq (SMS limitləri yenə işləyir)
      if (result.infra && integrity.failOpen()) return next();
      return next(new AppError(
        'INTEGRITY_FAILED',
        req.get('x-app-platform') === 'ios'
          ? 'Tətbiqi App Store-dan yeniləyin və yenidən cəhd edin.'
          : 'Tətbiqi Google Play-dən yükləyin (və ya yeniləyin) və yenidən cəhd edin.',
        403,
        { reason: result.reason }
      ));
    } catch (e) {
      console.error('[integrity] gözlənilməz xəta', e && e.message);
      return m === 'enforce' && !integrity.failOpen()
        ? next(new AppError('INTEGRITY_FAILED', 'Yoxlama aparıla bilmədi, bir az sonra yenidən cəhd edin.', 503))
        : next();
    }
  };
}

module.exports = { requireIntegrity };
