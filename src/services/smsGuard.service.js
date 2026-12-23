/**
 * SMS xərc qoruması ("SMS pumping" / bot hücumu).
 *
 * Mövcud qoruma (otp.service + route limitləri) bir nömrəyə və bir IP-yə 15 dəqiqəlik limit qoyur. Amma çox IP-li
 * bot minlərlə FƏRQLİ nömrəyə kod göndərtdirib SMS fakturasını şişirdə bilər. Bu modul HƏR real SMS-dən əvvəl
 * (sms.service) gündəlik və dəqiqəlik sayğacları yoxlayır:
 *
 *   SMS_PHONE_DAILY_LIMIT   bir nömrəyə gündə ən çox SMS          (default 8)
 *   SMS_IP_DAILY_LIMIT      bir IP-dən gündə ən çox SMS           (default 300; mobil operatorda minlərlə müştəri eyni IP-dədir)
 *   SMS_MINUTE_LIMIT        bütün sistem üzrə dəqiqədə ən çox SMS  (default 60)  — ani hücumu dayandırır
 *   SMS_DAILY_LIMIT         bütün sistem üzrə gündə ən çox SMS     (default 3000) — fakturanın tavanı
 *   SMS_IP_ALLOWLIST        limitdən azad IP-lər (vergüllə; məs. ofis)
 *
 * "Gün" Bakı vaxtı ilə (UTC+4) hesablanır. Sayğaclar MongoDB-dədir (sms_counters, TTL ilə özü silinir):
 * bütün server instansiyaları üçün ortaqdır, Redis tələb etmir.
 * Baza xətası olarsa SMS bloklanmır (fail-open) — mövcud 15 dəqiqəlik limitlər yenə işləyir.
 */
const mongoose = require('mongoose');
const { AppError } = require('../utils/errors');

const num = (v, d) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const limits = () => ({
  phoneDaily: num(process.env.SMS_PHONE_DAILY_LIMIT, 8),
  ipDaily: num(process.env.SMS_IP_DAILY_LIMIT, 300),
  minute: num(process.env.SMS_MINUTE_LIMIT, 60),
  daily: num(process.env.SMS_DAILY_LIMIT, 3000),
});
const allowlist = () => String(process.env.SMS_IP_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);

const BAKU_OFFSET_MS = 4 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/** Bakı vaxtı ilə gün açarı (YYYYMMDD) və həmin günün sonu (UTC). */
function bakuDay(now = Date.now()) {
  const local = new Date(now + BAKU_OFFSET_MS);
  const key = local.toISOString().slice(0, 10).replace(/-/g, '');
  const startLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return { key, endsAt: new Date(startLocal - BAKU_OFFSET_MS + DAY_MS) };
}

let indexReady = false;
function collection() {
  const col = mongoose.connection.collection('sms_counters');
  if (!indexReady) {
    indexReady = true;
    col.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => {
      indexReady = false;
      console.error('[smsGuard] TTL indeksi yaradılmadı', e && e.message);
    });
  }
  return col;
}

/** Sayğacı atomik artırır, yeni dəyəri qaytarır. */
async function bump(key, expireAt) {
  const res = await collection().findOneAndUpdate(
    { _id: key },
    { $inc: { n: 1 }, $setOnInsert: { expireAt } },
    { upsert: true, returnDocument: 'after' }
  );
  const doc = res && res.value !== undefined ? res.value : res;
  return doc && Number.isFinite(doc.n) ? doc.n : 1;
}

let alertedDay = null;
function alertGlobal(dayKey, count, limit) {
  if (alertedDay === dayKey) return;
  alertedDay = dayKey;
  const msg = `[smsGuard] GÜNDƏLİK SMS LİMİTİ DOLDU: ${count}/${limit}. Hücum ola bilər — loglara baxın, lazım olsa SMS_DAILY_LIMIT-i artırın.`;
  console.error(msg);
  try {
    // eslint-disable-next-line global-require
    require('../utils/monitoring').captureException(new Error(msg));
  } catch (_) { /* Sentry yoxdur */ }
}

const tooMany = (msg, details) => new AppError('SMS_LIMIT', msg, 429, details);

/**
 * SMS göndərməzdən əvvəl çağırılır. Limit aşılıbsa AppError(429, SMS_LIMIT) atır.
 * @param {string} phone  +994XXXXXXXXX
 * @param {string|null} ip
 */
async function check(phone, ip) {
  const L = limits();
  const now = Date.now();
  const day = bakuDay(now);
  const minuteKey = Math.floor(now / 60000);
  const minuteExpire = new Date((minuteKey + 2) * 60000);
  try {
    if (ip && !allowlist().includes(ip) && L.ipDaily > 0) {
      const n = await bump(`ip:${ip}:${day.key}`, day.endsAt);
      if (n > L.ipDaily) throw tooMany('Bu şəbəkədən bu gün çox kod istənilib. Sabah yenidən cəhd edin.', { scope: 'ip' });
    }
    if (phone && L.phoneDaily > 0) {
      const n = await bump(`ph:${phone}:${day.key}`, day.endsAt);
      if (n > L.phoneDaily) throw tooMany('Bu nömrəyə bu gün çox kod göndərilib. Sabah yenidən cəhd edin.', { scope: 'phone' });
    }
    if (L.minute > 0) {
      const n = await bump(`m:${minuteKey}`, minuteExpire);
      if (n > L.minute) throw tooMany('SMS xidməti hazırda yüklənib. Bir dəqiqə sonra yenidən cəhd edin.', { scope: 'minute' });
    }
    if (L.daily > 0) {
      const n = await bump(`g:${day.key}`, day.endsAt);
      if (n > L.daily) {
        alertGlobal(day.key, n, L.daily);
        throw tooMany('SMS xidməti müvəqqəti əlçatan deyil. Bir az sonra yenidən cəhd edin.', { scope: 'global' });
      }
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    // Baza xətası: SMS bloklanmır (istifadəçi giriş edə bilsin), amma loglanır
    console.error('[smsGuard] sayğac xətası, yoxlama ötürüldü:', e && e.message);
  }
}

/** Admin / diaqnostika: bugünkü ümumi SMS sayı. */
async function todayCount() {
  const doc = await collection().findOne({ _id: `g:${bakuDay().key}` });
  return (doc && doc.n) || 0;
}

module.exports = { check, todayCount, bakuDay, limits };
