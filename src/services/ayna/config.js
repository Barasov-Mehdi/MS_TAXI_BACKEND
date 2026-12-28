/**
 * AYNA inteqrasiyasının ayarları (Heroku → Settings → Config Vars).
 *
 *  AYNA_MODE        off    — söndürülüb
 *                   record — (standart) iş / istirahət vaxtı yazılır, heç nə göndərilmir
 *                   live   — AYNA-ya göndərilir (AYNA_API_URL lazımdır)
 *  AYNA_API_URL     AYNA-nın verdiyi ünvan
 *  AYNA_API_KEY     AYNA-nın verdiyi açar
 *  AYNA_KEY_HEADER  açarın başlığı; yazılmayıbsa: Authorization: Bearer <açar>
 *  AYNA_PATH_ORDERS / _VEHICLES / _WORK / _LOCATIONS / _CHECK   ünvanın davamı
 *  AYNA_LOCATION_SEC  mövqe neçə saniyədən bir göndərilir (standart 10)
 *  AYNA_PULL_KEY    AYNA bizdən özü oxusun deyə açar (ən azı 32 simvol); yoxdursa /ayna/v1 bağlıdır
 *  AYNA_PULL_IPS    yalnız bu IP-lərə icazə (vergüllə); boş → hamısı
 *
 * DİQQƏT: AYNA-nın texniki sənədi (ünvanlar, sahə adları) açıq deyil. Aşağıdakı ünvanlar və format.js-dəki sahə adları
 * MÜVƏQQƏTİDİR — sənəd veriləndə yalnız bu fayl və format.js dəyişir. Məlumatın tərkibi isə rəsmi siyahıya uyğundur
 * (Nazirlər Kabinetinin 13 mart 2024-cü il tarixli 144 nömrəli Qərarı).
 */
const url = () => String(process.env.AYNA_API_URL || '').trim().replace(/\/+$/, '');

function mode() {
  const m = String(process.env.AYNA_MODE || 'record').toLowerCase();
  if (m === 'off') return 'off';
  return m === 'live' && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:\/])/i.test(url()) ? 'live' : 'record';
}

const PATHS = {
  order: () => process.env.AYNA_PATH_ORDERS || '/taxi/orders',
  vehicle: () => process.env.AYNA_PATH_VEHICLES || '/taxi/vehicle-statuses',
  work: () => process.env.AYNA_PATH_WORK || '/taxi/work-periods',
  location: () => process.env.AYNA_PATH_LOCATIONS || '/taxi/locations',
  check: () => process.env.AYNA_PATH_CHECK || '/taxi/permits/check',
};

/**
 * Yalnız sənədli (təsdiqlənmiş) sürücülər işləyir: ayar açıqdır VƏ YA AYNA-ya göndərmə açıqdır.
 * Göndərmə açıq olanda həmişə məcburidir: sənədsiz sürücü işləsəydi AYNA-ya boş məlumat gedərdi.
 */
const permitRequired = (settings) => mode() === 'live' || !!(settings && settings.aynaRequirePermit);

module.exports = {
  mode,
  permitRequired,
  url,
  path: (kind) => PATHS[kind](),
  locationMs: () => Math.max(3, Number(process.env.AYNA_LOCATION_SEC) || 10) * 1000,
  pullKey: () => {
    const k = String(process.env.AYNA_PULL_KEY || '');
    return k.length >= 32 ? k : '';
  },
  pullIps: () => String(process.env.AYNA_PULL_IPS || '').split(',').map((s) => s.trim()).filter(Boolean),
  /** live istənib, amma ünvan yoxdur / https deyil */
  misconfigured: () => String(process.env.AYNA_MODE || '').toLowerCase() === 'live' && mode() !== 'live',
};
