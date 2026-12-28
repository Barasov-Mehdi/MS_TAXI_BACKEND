const crypto = require('crypto');
const config = require('../config');
const { AppError } = require('../utils/errors');
const smsGuard = require('./smsGuard.service');
const requestContext = require('../utils/requestContext');

/**
 * 1sms.az OTP API: POST /api/v1/sms/otp
 * Header: X-API-Key, X-Idempotency-Key. Body: { to, text, senderName }
 */
async function sendOtpSms(phone, code, purpose = 'login') {
  const label = purpose === 'reset' ? 'parol sıfırlama kodunuz' : purpose === 'delete' ? 'hesabı silmə kodunuz' : 'təsdiq kodunuz';
  const text = `Baras: ${label} ${code}. Kodu heç kimlə paylaşmayın.`;

  if (!config.sms.apiKey) {
    if (config.env === 'production') {
      console.error('[sms] SMS_API_KEY təyin edilməyib');
      throw new AppError('SMS_NOT_CONFIGURED', 'SMS xidməti hazırda əlçatan deyil', 503);
    }
    console.log(`[sms:DEV] ${phone} -> ${code}`);
    return { dev: true };
  }

  // Gündəlik / dəqiqəlik xərc limitləri (bot hücumu SMS fakturasını şişirtməsin). Limit aşılıbsa 429 atır.
  await smsGuard.check(phone, requestContext.get().ip || null);

  let res;
  try {
    res = await fetch(config.sms.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.sms.apiKey,
        'X-Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ to: phone, text, senderName: config.sms.senderName }),
      signal: AbortSignal.timeout(config.sms.timeoutMs),
    });
  } catch (e) {
    // Vaxt bitdi: sorğu operatora çatmış ola bilər və SMS çox vaxt gəlir. Kod ləğv edilmir (əvvəl ləğv olunurdu və gələn
    // kod "səhvdir" deyirdi); SMS gəlməsə istifadəçi "yenidən göndər" basır.
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      console.warn('[sms] 1sms.az vaxtında cavab vermədi — SMS göndərilmiş ola bilər');
      return { uncertain: true };
    }
    console.error('[sms] şəbəkə xətası:', e.message);
    throw new AppError('SMS_SEND_FAILED', 'SMS göndərilmədi, bir az sonra yenidən cəhd edin', 502);
  }

  if (!res.ok) {
    let body = null;
    try { body = await res.json(); } catch (_) { /* ignore */ }
    // 401 açar səhvi, 402 balans, 403 icazə/sender/test rejimi, 429 limit, 502 operator xətası
    console.error('[sms] 1sms.az xətası:', res.status, JSON.stringify(body));
    throw new AppError('SMS_SEND_FAILED', 'SMS göndərilmədi, bir az sonra yenidən cəhd edin', 502);
  }

  const body = await res.json().catch(() => ({}));
  return { messageId: body.messageId };
}

module.exports = { sendOtpSms };
