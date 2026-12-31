const { SystemSetting } = require('../models');

const DEFAULTS = {
  defaultDriverRadius: 2000,
  // Sürücünün seçə biləcəyi ən kiçik radius (m). Çox kiçik radius sifarişləri qaçırır (sərnişin gözləyir).
  minDriverRadius: 1500,
  maxDriverRadius: 5000,
  // Məşğul sürücüyə növbəli sifariş: cari səfərin təyinatına bu qədər (m) qalanda. 100 m-də (≈10 san) praktik işləmirdi
  // (təklif çatana qədər səfər bitirdi); 500 m ≈ son 1–2 dəqiqə (Dekabr 2026).
  orderQueueActivationDistance: 500,
  maxQueuedOrders: 1,
  // Bu qədər siqnal yoxdursa sürücü "bağlantı itib" sayılır: sifariş gəlmir, admin / müştəri onu onlayn görmür
  driverLocationStaleSeconds: 45,
  // Bağlantı itəndən bu qədər sonra onlayn sessiya bağlanır (tətbiq zorla bağlanıb / telefon sönüb)
  driverDisconnectGraceSeconds: 600,
  // Sessiya bağlantı itkisi ilə bağlanıbsa bu müddətdə gələn siqnal onu davam etdirir (əllə OFFLINE bərpa olunmur)
  driverResumeWindowMinutes: 120,
  // Onlayn qalmağı unudan sürücü (services/driverIdle.service.js). 0 → söndürülüb
  autoOfflineMissedOffers: 3,
  autoOfflineIdleMinutes: 120,
  autoOfflineConfirmMinutes: 15,
  maxLocationAccuracyMeters: 80,
  // Sifariş üçün sürücünün koordinatı (GPS ölçməsi) bu qədər saniyədən köhnə olmamalıdır
  driverFixMaxAgeSeconds: 60,

  // Komissiya: sifariş qiymətinin faizi. Reytinq ratingThreshold-dan aşağıdırsa (lowRatingInclusive=true olduqda
  // bərabər də daxil) lowRatingCommission, əks halda tripCommission tutulur.
  tripCommissionType: 'PERCENTAGE',
  tripCommission: 10,
  lowRatingCommission: 15,
  ratingThreshold: 3,
  lowRatingInclusive: true,

  minimumDriverBalance: 0,
  negativeBalanceAllowed: false,
  matchingWeightDistance: 0.45,
  matchingWeightRating: 0.3,
  matchingWeightOnline: 0.1,
  matchingWeightPriority: 0.1,
  matchingWeightActivePenalty: 0.05,
  // Sifariş sürücüyə nə qədər müddət (san) təklif olunur; bitəndə növbəti sürücüyə keçir
  driverOfferSeconds: 20,
  // Təklif bitdikdən sonra şəbəkə gecikməsi üçün qəbula verilən güzəşt (ms)
  offerAcceptGraceMs: 1500,
  // Heç bir sürücü qəbul etməsə, sifariş bu müddətdən (san) sonra ləğv olunur (3 dəqiqə)
  orderDispatchTimeoutSeconds: 180,
  // Uyğun sürücü tapılmadıqda təkrar axtarış intervalı (san)
  dispatchRetrySeconds: 3,
  cancellationFeeMinor: 0,
  // Sürücü qəbul etdikdən sonra müştəri bu müddət (san) ərzində PULSUZ ləğv edə bilər.
  // Sonra (və ya sürücü gəlib çatıbsa) tarifdəki cancellationFeeMinor tutulur (0 → haqq yoxdur).
  freeCancelSeconds: 120,
  // Sürücü çatdıqdan sonra bu qədər dəqiqə pulsuz gözləmə; sonra tarifdəki waitingFeePerMinuteMinor
  freeWaitingMinutes: 3,
  // Bir sifarişdə marşrutu ən çox neçə dəfə dəyişmək olar
  maxRouteChanges: 10,
  // Sürücü qəbul etdiyi sifarişi ləğv edəndə sifariş bu qədər dəfəyə qədər yenidən axtarışa qaytarılır
  maxRedispatch: 5,

  // ---- Sürücü tətbiqi (Android) versiyası: GET /app/version ----
  // Play-ə yeni versiya yüklədikdən sonra admin paneldən (PUT /admin/app-version) yenilənir.
  // latest > cihazdakı versionCode → "Yeni versiya var" (bağlana bilər)
  // min    > cihazdakı versionCode → məcburi yeniləmə (tətbiq bloklanır)
  driverAndroidLatestCode: 3,
  driverAndroidLatestName: '3.0.0',
  driverAndroidMinCode: 1,
  driverAndroidNotes: [],
  driverAndroidStoreUrl: 'https://play.google.com/store/apps/details?id=com.barasdrivers',

  // ---- Müştəri tətbiqi (Android) versiyası: GET /app/version?app=customer ----
  // Admin paneldən PUT /admin/app-version { app: 'customer', ... } ilə yenilənir (məntiq sürücü tətbiqi ilə eynidir).
  customerAndroidLatestCode: 1,
  customerAndroidLatestName: '',
  customerAndroidMinCode: 1,
  customerAndroidNotes: [],
  customerAndroidStoreUrl: 'https://play.google.com/store/apps/details?id=com.barastaxi',

  // ---- iOS versiyaları: GET /app/version?app=driver|customer&platform=ios ----
  // versionCode = Info.plist → CFBundleVersion (build nömrəsi). App Store linkini admin paneldən yazın
  // (məs. https://apps.apple.com/az/app/id1234567890). PUT /admin/app-version { app, platform: 'ios', ... }
  driverIosLatestCode: 1,
  driverIosLatestName: '',
  driverIosMinCode: 1,
  driverIosNotes: [],
  driverIosStoreUrl: '',
  customerIosLatestCode: 1,
  customerIosLatestName: '',
  customerIosMinCode: 1,
  customerIosNotes: [],
  customerIosStoreUrl: '',

  // ---- Avtomatik tələb qiyməti (surge): götürmə nöqtəsi ətrafında axtarışda olan sifariş / boş sürücü nisbəti ----
  // Söndürülüdürsə yalnız tarifdəki əl ilə çarpan işləyir.
  autoSurgeEnabled: false,
  autoSurgeMax: 1.8,
  autoSurgeRadiusMeters: 3000,
  autoSurgeWindowMinutes: 10,
  // Nisbət bu həddən yuxarı olanda çarpan artmağa başlayır; hər +1 nisbət üçün çarpan +autoSurgeSlope
  autoSurgeThreshold: 1.5,
  autoSurgeSlope: 0.25,
  // Surge yalnız BAŞQA müştərilərin ən azı bu qədər axtarılan sifarişi olanda başlayır (kiçik şəhərdə 1–2 sifariş
  // qiyməti qaldırmasın). 0 → minimum yoxdur.
  autoSurgeMinDemand: 3,

  // ---- Bahşiş (nağd, komissiyasız) ----
  tipsEnabled: true,
  maxTipMinor: 2000,

  // ---- Səfər PIN-i: sürücü "Başlat" üçün sərnişinin dediyi 4 rəqəmli kodu daxil edir ----
  // Standart: yalnız "Uşaq rejimi" sifarişlərində (valideyn sifarişdə seçir). tripPinEnabled=true → HAMI üçün məcburi.
  tripPinEnabled: false,
  // PIN tələb edən sifarişlər yalnız bu versiyadan (Android versionCode) yeni sürücü tətbiqinə təklif olunur:
  // köhnə tətbiqdə PIN sahəsi yoxdur, səfəri başlada bilməzdi.
  pinMinDriverVersionCode: 13,

  // ---- Uşaq rejimi: valideyn uşağı üçün sifariş verir ----
  childModeEnabled: true,
  // Yalnız bu reytinqdən yuxarı və bu qədər səfəri olan sürücülərə təklif olunur
  childModeMinDriverRating: 4.7,
  childModeMinDriverTrips: 20,

  // ---- "Dostunu dəvət et": dəvət edən və gələn hər biri ilk səfərdən sonra promo kod alır ----
  referralEnabled: true,
  referralRewardMinor: 200,
  referralRewardDays: 60,
  // Kodu yalnız qeydiyyatdan sonrakı bu qədər gün ərzində və ilk səfərdən əvvəl daxil etmək olar
  referralApplyDays: 30,

  // ---- "Evə gedirəm" (sürücü): yalnız seçilmiş nöqtəyə doğru aparan sifarişlər ----
  destinationFilterEnabled: true,
  destinationFilterDailyLimit: 2,
  // Sifarişin təyinatı sürücünü hədəfə ən azı bu faiz yaxınlaşdırmalıdır
  destinationFilterMinProgressPct: 20,
  // Filtr açılandan bu qədər saat sonra avtomatik sönür (sürücü unudanda sifarişsiz qalmasın)
  destinationFilterMaxHours: 3,
  // Sürücünün GPS-i hədəfə bu qədər metr yaxınlaşanda (sifarişsiz evə çatdı) filtr avtomatik sönür
  destinationFilterArriveMeters: 500,

  // ---- Premium sifariş yalnız adminin Premium təyin etdiyi sürücülərə gedir (services/vehicleClass.service.js) ----
  // false → əvvəlki davranış: bütün siniflər hamıya
  premiumDispatchEnabled: true,

  // ---- AYNA (admin panel → AYNA və vergi): icazə sənədləri tam və təsdiqlənmiş olmayan sürücü onlayn ola bilmir ----
  aynaRequirePermit: false,

  // ---- Unudulmuş əşya: sərnişin səfərdən sonra bu qədər saat ərzində bildirə bilər ----
  lostItemReportHours: 72,

  // ---- Texniki işlər rejimi (services/maintenance.service.js): PUT /admin/maintenance ----
  maintenanceEnabled: false,
  maintenanceMessage: '',
  maintenanceUntil: null,

  // ---- Xəritə mənbəyi (services/map.service.js): PUT /admin/map ----
  // 'mapbox' → tətbiqlər Mapbox xəritəsi; 'maplibre' → öz serverimiz (baras-osrm, MAP_SERVER_URL). Pulsuz.
  mapProvider: 'mapbox',

  // ---- Baras-ın öz ünvanları (services/links.service.js): tətbiqlərdə "Bizi izləyin". Boşdursa görünmür. https:// ilə ----
  linkWebsite: '',
  linkInstagram: '',
  linkFacebook: '',
  linkTiktok: '',
  linkYoutube: '',
  linkTelegram: '',
  linkWhatsapp: '',
  // Müştəri tətbiqində "Sürücü olmaq istəyirsən?": sürücü tətbiqinin mağaza linkləri. Boşdursa həmin platformada görünmür.
  linkDriverAndroid: 'https://play.google.com/store/apps/details?id=com.barasdrivers',
  linkDriverIos: '',
};

let cache = null;
let cacheAt = 0;

async function getSettings() {
  if (cache && Date.now() - cacheAt < 5000) return cache;
  const rows = await SystemSetting.find().lean();
  const map = { ...DEFAULTS };
  for (const r of rows) map[r.key] = r.value;
  cache = map;
  cacheAt = Date.now();
  return map;
}

function invalidateSettingsCache() {
  cache = null;
}

/**
 * Bütün serverlərdə ayar keşinin dərhal silinməsi (Mongo dəyişiklik axını).
 * AUDIT (Dekabr 2026, E2E testi, 16 dyno): keş hər prosesdə 5 san yaşayır və yalnız dəyişikliyi edən prosesdə
 * silinirdi. Admin xəritə mənbəyini dəyişəndən dərhal sonra digər serverə düşən /app/status köhnə mənbəni
 * qaytarırdı → tətbiq socket ilə yeni mənbəyə keçib, status sorğusu ilə köhnəyə qayıda bilirdi.
 * Axın qırılsa 5 san sonra yenidən açılır; işləməsə köhnə davranış (≤ 5 san gecikmə) qalır.
 */
let watchStream = null;
let watchRetry = null;
let watchStopped = true;
function openWatch() {
  if (watchStopped || typeof SystemSetting.watch !== 'function') return;
  try {
    watchStream = SystemSetting.watch([], {});
    watchStream.on('change', () => invalidateSettingsCache());
    const restart = () => {
      if (watchStopped) return;
      try { if (watchStream) { watchStream.removeAllListeners(); watchStream.on('error', () => {}); watchStream.close(); } } catch (_) { /* bağlıdır */ }
      watchStream = null;
      invalidateSettingsCache();
      if (!watchRetry) {
        watchRetry = setTimeout(() => { watchRetry = null; openWatch(); }, 5000);
        if (watchRetry.unref) watchRetry.unref();
      }
    };
    watchStream.on('error', restart);
    watchStream.on('close', restart);
  } catch (_) {
    watchStream = null;
  }
}
function startWatch() {
  if (process.env.SETTINGS_WATCH === 'off' || !watchStopped) return;
  // Çox serverdə ayar dəyişikliyi paylaşılan axınla gəlir (hotCache → changeRelay): əlavə axın açılmır
  if (process.env.HOT_CACHE !== 'off' && require('./changeRelay.service').wanted()) return;
  watchStopped = false;
  openWatch();
}
function stopWatch() {
  watchStopped = true;
  if (watchRetry) clearTimeout(watchRetry);
  watchRetry = null;
  try { if (watchStream) { watchStream.removeAllListeners(); watchStream.on('error', () => {}); watchStream.close(); } } catch (_) { /* bağlıdır */ }
  watchStream = null;
}


/** Faiz olan ayarlar: 0–100. */
const PERCENT_KEYS = new Set(['tripCommission', 'lowRatingCommission', 'destinationFilterMinProgressPct']);
/**
 * Admin göndərdiyi ayarın tipi default ilə eyni olmalıdır. Əvvəl yoxlanılmırdı: tripCommission = "" / "on" yazılanda
 * komissiya NaN olurdu və HEÇ BİR sürücü səfəri bitirə bilmirdi (tamamlama transaction-ı xəta verirdi).
 * @returns {string|null} xəta mətni
 */
function settingError(key, value, all = {}) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) return null; // köhnə / əlavə açarlar: olduğu kimi
  const def = DEFAULTS[key];
  if (typeof def === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return `${key}: mənfi olmayan rəqəm olmalıdır`;
    const fixed = (all.tripCommissionType || '') === 'FIXED' && key !== 'destinationFilterMinProgressPct';
    if (PERCENT_KEYS.has(key) && !fixed && value > 100) return `${key}: 0–100 arasında olmalıdır`;
  } else if (typeof def === 'boolean') {
    if (typeof value !== 'boolean') return `${key}: true / false olmalıdır`;
  } else if (key.startsWith('link')) {
    if (typeof value !== 'string' || value.length > 300 || (value.trim() && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(value.trim()))) {
      return `${key}: https:// ilə başlayan tam link yazın (və ya boş saxlayın)`;
    }
  } else if (key === 'tripCommissionType' && !['PERCENTAGE', 'FIXED'].includes(value)) {
    return `${key}: PERCENTAGE və ya FIXED olmalıdır`;
  }
  return null;
}

async function setSetting(key, value) {
  await SystemSetting.findOneAndUpdate({ key }, { value }, { upsert: true });
  invalidateSettingsCache();
  return getSettings();
}

async function seedDefaults() {
  for (const [key, value] of Object.entries(DEFAULTS)) {
    await SystemSetting.updateOne({ key }, { $setOnInsert: { key, value } }, { upsert: true });
  }
  // Köhnə default (25 san) bazada qalıbsa, 20 saniyəyə keçir. Admin əl ilə başqa dəyər qoyubsa toxunulmur.
  await SystemSetting.updateOne({ key: 'driverOfferSeconds', value: 25 }, { $set: { value: 20 } });
  // Köhnə default növbə məsafəsi (100 m) bazada qalıbsa, 500 m-ə keçir. Admin başqa dəyər qoyubsa toxunulmur.
  await SystemSetting.updateOne({ key: 'orderQueueActivationDistance', value: 100 }, { $set: { value: 500 } });

  // Bir dəfəlik miqrasiya: yeni komissiya siyasəti (reytinq ≤ 3 → 15%, > 3 → 10%).
  // Bayraq qoyulur ki, sonradan admin dəyərləri dəyişsə, restartda təkrar yazılmasın.
  const flag = await SystemSetting.findOne({ key: 'migration_commission_v2' }).lean();
  if (!flag) {
    const policy = {
      tripCommissionType: 'PERCENTAGE',
      tripCommission: 10,
      lowRatingCommission: 15,
      ratingThreshold: 3,
      lowRatingInclusive: true,
    };
    for (const [key, value] of Object.entries(policy)) {
      await SystemSetting.updateOne({ key }, { $set: { key, value } }, { upsert: true });
    }
    await SystemSetting.updateOne(
      { key: 'migration_commission_v2' },
      { $set: { key: 'migration_commission_v2', value: new Date().toISOString() } },
      { upsert: true }
    );
    console.log('[settings] komissiya siyasəti yeniləndi: reytinq ≤ 3 → 15%, > 3 → 10%');
  }
  invalidateSettingsCache();
}

module.exports = { getSettings, setSetting, settingError, invalidateSettingsCache, seedDefaults, DEFAULTS, startWatch, stopWatch };
