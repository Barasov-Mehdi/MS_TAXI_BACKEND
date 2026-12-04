/**
 * Google Play Integrity yoxlaması (SMS göndərən endpoint-lər üçün).
 *
 * Məqsəd: SMS kodu yalnız Google Play-dən yüklənmiş ƏSL tətbiqdən, əsl Android cihazından istənə bilsin.
 * Bot / skript / emulyator fermasından gələn sorğular token təqdim edə bilmir.
 *
 * Axın:
 *   1) Tətbiq SMS istəməzdən əvvəl Play Integrity tokeni alır. Nonce = base64url(SHA-256("baras-sms:" + nömrənin son 9 rəqəmi)).
 *      Token başlıqlarla gəlir: X-Integrity-Token, X-App-Package.
 *   2) Server tokeni Google-da açır (decodeIntegrityToken) və yoxlayır: paket, nonce, vaxt, tətbiq və cihaz hökmü.
 *
 * Rejim (PLAY_INTEGRITY_MODE):
 *   off      — yoxlanılmır (default).
 *   monitor  — yoxlanılır və LOGLANIR, amma sorğu bloklanmır. Yeni tətbiq versiyaları yayılarkən bu rejimdə saxlayın.
 *   enforce  — token yoxdursa / etibarsızdırsa 403 INTEGRITY_FAILED. Köhnə versiyalar (tokensiz) SMS ala bilməz!
 *
 * Konfiqurasiya:
 *   PLAY_INTEGRITY_PACKAGES               icazəli paketlər (default: com.barastaxi,com.barasdrivers)
 *   PLAY_INTEGRITY_SERVICE_ACCOUNT_B64    Google service account JSON (düz və ya base64). Yoxdursa mövcud FIREBASE_*_SERVICE_ACCOUNT*.
 *                                         Bu hesabın layihəsində "Play Integrity API" aktiv olmalıdır və Play Console-da
 *                                         hər iki tətbiq həmin Google Cloud layihəsinə bağlanmalıdır.
 *   PLAY_INTEGRITY_MIN_DEVICE             basic (default) | device | strong
 *   PLAY_INTEGRITY_MAX_AGE_MS             tokenin maksimum yaşı (default 10 dəq)
 *   PLAY_INTEGRITY_FAIL_OPEN              Google cavab vermirsə / açar yoxdursa sorğu buraxılsın? (default true)
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const mode = () => {
  const m = String(process.env.PLAY_INTEGRITY_MODE || 'off').trim().toLowerCase();
  return ['monitor', 'enforce'].includes(m) ? m : 'off';
};
const packages = () => String(process.env.PLAY_INTEGRITY_PACKAGES || 'com.barastaxi,com.barasdrivers')
  .split(',').map((s) => s.trim()).filter(Boolean);
const minDevice = () => String(process.env.PLAY_INTEGRITY_MIN_DEVICE || 'basic').toLowerCase();
const maxAgeMs = () => num(process.env.PLAY_INTEGRITY_MAX_AGE_MS, 10 * 60 * 1000);
const failOpen = () => process.env.PLAY_INTEGRITY_FAIL_OPEN !== 'false';
const timeoutMs = () => num(process.env.PLAY_INTEGRITY_TIMEOUT_MS, 5000);

const SCOPE = 'https://www.googleapis.com/auth/playintegrity';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** Nömrədən nonce: tətbiqdəki (Kotlin) hesabla eyni olmalıdır. */
function nonceFor(phone) {
  const last9 = String(phone || '').replace(/\D/g, '').slice(-9);
  return crypto.createHash('sha256').update(`baras-sms:${last9}`).digest('base64url');
}
const normNonce = (s) => String(s || '').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// ---------------------------------------------------------------- Google OAuth (service account)
let serviceAccount;
/** Düz JSON, base64 JSON və ya dırnaq içində olan hər ikisi qəbul olunur (push.service ilə eyni). */
function parseAccount(raw) {
  let v = String(raw || '').trim();
  if (!v) return null;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1).trim();
  if (!v.startsWith('{')) v = Buffer.from(v, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
  const sa = JSON.parse(v);
  if (sa.private_key) sa.private_key = String(sa.private_key).replace(/\\n/g, '\n');
  return sa.client_email && sa.private_key ? sa : null;
}
/**
 * Açar sırası: ayrıca Play Integrity açarı, sonra mövcud Firebase açarları (Firebase layihəsi = Google Cloud layihəsi;
 * həmin layihədə "Play Integrity API" aktiv olmalıdır).
 */
const ACCOUNT_VARS = [
  'PLAY_INTEGRITY_SERVICE_ACCOUNT_B64',
  'PLAY_INTEGRITY_SERVICE_ACCOUNT',
  'FIREBASE_SERVICE_ACCOUNT_B64',
  'FIREBASE_SERVICE_ACCOUNT',
  'FIREBASE_DRIVER_SERVICE_ACCOUNT_B64',
  'FIREBASE_CUSTOMER_SERVICE_ACCOUNT_B64',
];
function getServiceAccount() {
  if (serviceAccount !== undefined) return serviceAccount;
  serviceAccount = null;
  for (const name of ACCOUNT_VARS) {
    if (!process.env[name]) continue;
    try {
      const sa = parseAccount(process.env[name]);
      if (sa) {
        serviceAccount = sa;
        break;
      }
    } catch (e) {
      console.error(`[integrity] ${name} oxunmadı`, e && e.message);
    }
  }
  return serviceAccount;
}

let accessToken = null; // { token, exp }
async function getAccessToken() {
  if (accessToken && accessToken.exp - 60_000 > Date.now()) return accessToken.token;
  const sa = getServiceAccount();
  if (!sa) throw Object.assign(new Error('NO_SERVICE_ACCOUNT'), { infra: true });
  const iat = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || TOKEN_URI, iat, exp: iat + 3600 },
    sa.private_key,
    { algorithm: 'RS256' }
  );
  const res = await fetch(sa.token_uri || TOKEN_URI, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    signal: AbortSignal.timeout(timeoutMs()),
  });
  if (!res.ok) throw Object.assign(new Error(`OAUTH_HTTP_${res.status}`), { infra: true });
  const json = await res.json();
  accessToken = { token: json.access_token, exp: Date.now() + (Number(json.expires_in) || 3600) * 1000 };
  return accessToken.token;
}

async function decodeToken(pkg, integrityToken) {
  const token = await getAccessToken();
  const res = await fetch(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(pkg)}:decodeIntegrityToken`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ integrity_token: integrityToken }),
    signal: AbortSignal.timeout(timeoutMs()),
  });
  if (res.status === 400) return null; // token zədəlidir / saxtadır
  if (!res.ok) throw Object.assign(new Error(`DECODE_HTTP_${res.status}`), { infra: true });
  const json = await res.json();
  return json && json.tokenPayloadExternal ? json.tokenPayloadExternal : null;
}

// Eyni token iki dəfə istifadə olunmasın (qısa yaddaş)
const seen = new Map();
function seenBefore(token) {
  const h = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  if (seen.size > 20000) {
    for (const [k, at] of seen) {
      if (now - at > maxAgeMs()) seen.delete(k);
      else break;
    }
  }
  if (seen.has(h)) return true;
  seen.set(h, now);
  return false;
}

const DEVICE_LEVELS = {
  basic: ['MEETS_BASIC_INTEGRITY', 'MEETS_DEVICE_INTEGRITY', 'MEETS_STRONG_INTEGRITY'],
  device: ['MEETS_DEVICE_INTEGRITY', 'MEETS_STRONG_INTEGRITY'],
  strong: ['MEETS_STRONG_INTEGRITY'],
};

/** Açılmış payload-u yoxlayır. @returns {{ok:boolean, reason?:string}} */
function judge(payload, { pkg, expectedNonce, now = Date.now() }) {
  const req = payload.requestDetails || {};
  if (req.requestPackageName !== pkg) return { ok: false, reason: 'PACKAGE_MISMATCH' };
  if (normNonce(req.nonce) !== normNonce(expectedNonce)) return { ok: false, reason: 'NONCE_MISMATCH' };
  const ts = Number(req.timestampMillis);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxAgeMs()) return { ok: false, reason: 'TOKEN_EXPIRED' };
  const app = payload.appIntegrity || {};
  if (app.appRecognitionVerdict !== 'PLAY_RECOGNIZED') return { ok: false, reason: `APP_${app.appRecognitionVerdict || 'UNEVALUATED'}` };
  const verdicts = (payload.deviceIntegrity && payload.deviceIntegrity.deviceRecognitionVerdict) || [];
  const need = DEVICE_LEVELS[minDevice()] || DEVICE_LEVELS.basic;
  if (!verdicts.some((v) => need.includes(v))) return { ok: false, reason: 'DEVICE_NOT_TRUSTED' };
  return { ok: true };
}

/**
 * @returns {Promise<{ok:boolean, reason?:string, infra?:boolean}>}
 *   infra=true → yoxlama aparıla bilmədi (Google cavab vermir / açar yoxdur), token pis deyil.
 */
async function verify({ token, pkg, phone }) {
  if (!token) return { ok: false, reason: 'MISSING_TOKEN' };
  if (!pkg || !packages().includes(pkg)) return { ok: false, reason: 'UNKNOWN_PACKAGE' };
  if (seenBefore(token)) return { ok: false, reason: 'TOKEN_REUSED' };
  try {
    const payload = await decodeToken(pkg, token);
    if (!payload) return { ok: false, reason: 'INVALID_TOKEN' };
    return judge(payload, { pkg, expectedNonce: nonceFor(phone) });
  } catch (e) {
    return { ok: false, reason: e && e.message ? e.message : 'VERIFY_ERROR', infra: true };
  }
}

function reset() {
  serviceAccount = undefined;
  accessToken = null;
  seen.clear();
}

module.exports = { verify, judge, nonceFor, mode, failOpen, packages, reset };
