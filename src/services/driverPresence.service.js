/**
 * Sürücünün onlayn SESSİYASI (niyyət) ilə BAĞLANTISININ (canlılıq) ayrılması.
 *
 * Əvvəl bir sahə (isOnline) hər ikisini bildirirdi: 45 san siqnal gəlməyən kimi sürücü OFFLINE edilirdi və heç nə onu
 * geri qaytarmırdı — telefon mövqe göndərməyə davam etsə belə. Tətbiq isə "offline" görüb Android foreground
 * servisini dayandırırdı; Android 12+ onu arxa planda yenidən başlatmağa icazə vermir → sürücü tətbiqi açana qədər
 * OFFLINE qalırdı. Yəni 45 saniyəlik tunel / Doze / server yenidən başlaması kalıcı OFFLINE demək idi.
 *
 * İndi:
 *   ONLINE        isOnline=true,  connectionLostAt=null
 *   RECONNECTING  isOnline=true,  connectionLostAt=vaxt   → sifariş təklif olunmur, müştəri xəritəsində və admin
 *                                                           "onlayn" siyahısında yoxdur; siqnal gələn kimi ONLINE
 *   OFFLINE       isOnline=false, offlineReason:
 *                   MANUAL / ADMIN / DELETE_REQUEST  → heç vaxt avtomatik bərpa olunmur
 *                   CONNECTION_LOST                  → driverDisconnectGraceSeconds ərzində heç siqnal yox idi;
 *                                                      driverResumeWindowMinutes ərzində siqnal gəlsə sessiya davam edir
 *
 * Bütün keçidlər şərtli (atomik) yazılardır: gecikmiş heartbeat əllə OFFLINE olmuş sürücünü geri qaytara bilməz.
 */
const { Driver, DriverDeleteRequest } = require('../models');
const { getSettings } = require('./settings.service');
const realtime = require('../websocket/emitter');
const adminFeed = require('../websocket/adminFeed');

const REASON = {
  MANUAL: 'MANUAL',
  CONNECTION_LOST: 'CONNECTION_LOST',
  ADMIN: 'ADMIN',
  DELETE_REQUEST: 'DELETE_REQUEST',
};

const positive = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const staleMs = (st) => positive(st.driverLocationStaleSeconds, 45) * 1000;
const graceMs = (st) => Math.max(staleMs(st), positive(st.driverDisconnectGraceSeconds, 600) * 1000);
const resumeMs = (st) => positive(st.driverResumeWindowMinutes, 120) * 60 * 1000;

/** 'ONLINE' | 'RECONNECTING' | 'OFFLINE' */
function presenceOf(d) {
  if (!d || !d.isOnline) return 'OFFLINE';
  return d.connectionLostAt ? 'RECONNECTING' : 'ONLINE';
}
/** Admin / müştəri üçün "indi həqiqətən onlayndır". */
const isReachable = (d) => presenceOf(d) === 'ONLINE';

/** Sessiyanın bağlanması üçün $set (bütün OFFLINE yolları eyni sahələri yazsın). */
function offlineSet(reason, now = new Date()) {
  return {
    isOnline: false,
    onlineSince: null,
    connectionLostAt: null,
    offlineReason: reason,
    autoOfflineAt: reason === REASON.CONNECTION_LOST ? now : null,
    // Sistem özü bağlayıbsa əsl səbəb (services/driverIdle.service.js bunun üstünə yazır)
    offlineDetail: null,
    offlineDetailAt: null,
  };
}
/** Sessiyanın açılması üçün $set. locationUpdatedAt = indi: süpürgə yeni sessiyanı köhnə mövqeyə görə bağlamasın. */
function onlineSet(now = new Date()) {
  return {
    isOnline: true, onlineSince: now, connectionLostAt: null, offlineReason: null, autoOfflineAt: null, locationUpdatedAt: now,
    offlineDetail: null, offlineDetailAt: null, lastActiveAt: now, idleWarnedAt: null, missedOfferOrderIds: [],
  };
}

/** Bu sürücü onlayn ola bilərmi? Səbəb kodu və ya null (POST /drivers/online ilə eyni qaydalar). */
async function onlineBlockReason(driver, settings) {
  if (!driver.isActive || driver.deletedAt) return 'DRIVER_BLOCKED';
  if (!driver.isVerified) return 'DRIVER_NOT_VERIFIED';
  if (await DriverDeleteRequest.exists({ driverId: driver._id, status: 'PENDING', selfRequested: true })) return 'DELETE_PENDING';
  if (!settings.negativeBalanceAllowed && (driver.walletBalanceMinor || 0) < (settings.minimumDriverBalance || 0)) return 'LOW_BALANCE';
  // Buraxılış kartı / hazırlıq şəhadətnaməsi olmayan sürücüyə xidmət göstərmək olmaz (bax ayna/config.permitRequired)
  if (await require('./ayna/permits').onlineBlock(driver._id, settings)) return 'DRIVER_NOT_VERIFIED';
  return null;
}

const modified = (r) => (r && (r.modifiedCount !== undefined ? r.modifiedCount : r.nModified)) > 0;

/**
 * Sürücüdən siqnal gəldi (mövqe və ya heartbeat). Adi halda heç nə etmir (əlavə sorğu yoxdur); yalnız bağlantı
 * itmişdisə və ya sessiya sistem tərəfindən bağlanmışdısa vəziyyəti bərpa edir.
 * @returns {Promise<'restored'|'resumed'|null>}
 */
async function onAlive(driver, now = new Date()) {
  if (!driver || !driver._id) return null;
  if (driver.isOnline && driver.connectionLostAt) {
    const r = await Driver.updateOne(
      { _id: driver._id, isOnline: true, connectionLostAt: { $ne: null } },
      { $set: { connectionLostAt: null, locationUpdatedAt: now } }
    );
    driver.connectionLostAt = null;
    if (!modified(r)) return null;
    adminFeed.driverChanged(driver._id, 'online');
    return 'restored';
  }
  if (!driver.isOnline && driver.autoOfflineAt) {
    const settings = await getSettings();
    const autoAt = new Date(driver.autoOfflineAt);
    if (now - autoAt > resumeMs(settings)) return null;
    // Keşdəki qeyd köhnə ola bilər: qərar həmişə təzə sənədlə verilir
    const fresh = await Driver.findById(driver._id)
      .select('isOnline isActive isVerified deletedAt walletBalanceMinor autoOfflineAt')
      .lean();
    if (!fresh || fresh.isOnline || !fresh.autoOfflineAt) return null;
    if (await onlineBlockReason(fresh, settings)) {
      // Artıq şərtlər ödənmir (blok, balans): hər siqnalda yenidən yoxlanmasın
      await Driver.updateOne({ _id: driver._id, isOnline: false }, { $set: { autoOfflineAt: null } });
      return null;
    }
    const r = await Driver.updateOne(
      { _id: driver._id, isOnline: false, autoOfflineAt: { $ne: null } },
      { $set: onlineSet(now) }
    );
    if (!modified(r)) return null;
    Object.assign(driver, onlineSet(now));
    realtime.toDriver(driver._id, 'driver_online', { resumed: true });
    adminFeed.driverChanged(driver._id, 'online');
    console.log(`[presence] siqnal qayıtdı, onlayn sessiya davam etdirildi: ${String(driver._id)}`);
    return 'resumed';
  }
  return null;
}

module.exports = {
  REASON, presenceOf, isReachable, offlineSet, onlineSet, onlineBlockReason, onAlive, staleMs, graceMs, resumeMs,
};
