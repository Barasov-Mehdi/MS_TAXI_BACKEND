/**
 * Onlayn qalmağı UNUDAN sürücü.
 *
 * Tətbiq arxa planda da mövqe göndərir, ona görə işini bitirib "Oflayn ol" basmağı unudan sürücü saatlarla onlayn qalırdı:
 * sifariş ona təklif olunur, 20 san cavabsız gözləyir, müştəri ləngiyirdi. İki qayda (Ayarlar, 0 → söndürülüb):
 *
 *  1) autoOfflineMissedOffers (3): ardıcıl bu qədər FƏRQLİ sifarişin təklifinə nə qəbul, nə rədd → dərhal oflayn.
 *     Rədd etmək cavabdır (sürücü telefonun yanındadır) — sayğac sıfırlanır.
 *  2) autoOfflineIdleMinutes (120): sifarişsiz, yerindən tərpənmədən və tətbiqi açmadan bu qədər vaxt → "Hələ işləyirsiniz?"
 *     bildirişi; autoOfflineConfirmMinutes (15) ərzində tətbiq açılmasa → oflayn. Dayanacaqda sifariş gözləyən sürücü
 *     bildirişə bir dəfə toxunur və onlayn qalır. Yalnız bu bildirişə cavab verə bilən (POST /drivers/activity göndərən)
 *     tətbiq versiyasında işləyir: köhnə versiyada sürücünün cavab vermək yolu yoxdur.
 *
 * Aktiv və ya növbəli sifarişi olan sürücüyə heç vaxt toxunulmur.
 *
 * offlineReason = MANUAL yazılır (əsl səbəb offlineDetail-dədir): sürücü tətbiqinin bütün versiyaları MANUAL-ı "həqiqətən
 * oflayn" sayır. Başqa səbəbdə köhnə tətbiq sürücünü dərhal özü yenidən onlayn edərdi.
 */
const { Driver } = require('../models');
const { getSettings } = require('./settings.service');
const { haversineMeters } = require('../utils/geo');
const presence = require('./driverPresence.service');
const pushService = require('./push.service');
const live = require('./liveLocation.service');
const realtime = require('../websocket/emitter');
const adminFeed = require('../websocket/adminFeed');

const DETAIL = { MISSED_OFFERS: 'MISSED_OFFERS', IDLE: 'IDLE' };
const MOVED_M = 500; // binada GPS bir neçə yüz metr "sıçraya" bilir: bundan az dəyişiklik hərəkət sayılmır
const MAX_ACCURACY_M = 100;
const BATCH = 1000;
const REFRESH_DELAY_MS = Number(process.env.IDLE_REFRESH_DELAY_MS || 3000);

const count = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
const modified = (r) => (r && (r.modifiedCount !== undefined ? r.modifiedCount : r.nModified)) > 0;

/** Sessiyanı bağlayır (atomik: bu arada sifariş alıbsa / özü oflayn olubsa toxunulmur). */
async function closeSession(driverId, detail, extraFilter = {}, now = new Date()) {
  const r = await Driver.updateOne(
    { _id: driverId, isOnline: true, currentOrderId: null, 'queuedOrderIds.0': { $exists: false }, ...extraFilter },
    { $set: { ...presence.offlineSet(presence.REASON.MANUAL, now), offlineDetail: detail, offlineDetailAt: now } }
  );
  if (!modified(r)) return false;
  live.remove(driverId).catch(() => {});
  // "driver_offline" göndərilmir: köhnə tətbiq onu bağlantı itkisi sayıb özünü yenidən onlayn edir. "driver_online" isə
  // bütün versiyalarda yalnız vəziyyəti serverdən yenidən oxutdurur (GET /drivers/me → MANUAL → ekran və GPS servisi dayanır).
  // Gecikmə: digər serverlərin yaddaşındakı köhnə "onlayn" qeyd silinsin.
  setTimeout(() => realtime.toDriver(driverId, 'driver_online', { refresh: true }), REFRESH_DELAY_MS).unref();
  adminFeed.driverChanged(driverId, 'offline');
  pushService.notifyAutoOffline(driverId, detail).catch(() => {});
  console.log(`[idle] sürücü avtomatik oflayn edildi (${detail}): ${String(driverId)}`);
  return true;
}

/** Təklifin vaxtı cavabsız bitdi. */
async function noteMissedOffer(driverId, orderId, now = new Date()) {
  if (!driverId) return false;
  const limit = Math.floor(count((await getSettings()).autoOfflineMissedOffers, 3));
  if (limit < 1) return false;
  // Məşğul və ya bağlantısı itmiş sürücü sayılmır. Eyni sifariş təkrar təklif olunsa bir dəfə sayılır ($addToSet).
  const d = await Driver.findOneAndUpdate(
    { _id: driverId, isOnline: true, currentOrderId: null, connectionLostAt: null },
    { $addToSet: { missedOfferOrderIds: orderId } },
    { new: true }
  ).select('missedOfferOrderIds').lean();
  if (!d || (d.missedOfferOrderIds || []).length < limit) return false;
  return closeSession(driverId, DETAIL.MISSED_OFFERS, { [`missedOfferOrderIds.${limit - 1}`]: { $exists: true } }, now);
}

/** Sürücü təklifə cavab verdi (qəbul / rədd): telefonun yanındadır. */
async function noteAnswer(driver, now = new Date()) {
  if (!driver) return;
  await Driver.updateOne(
    { _id: driver._id },
    { $set: { missedOfferOrderIds: [], lastActiveAt: now, idleWarnedAt: null } }
  );
}

const fixOf = (d) => {
  const c = d.location && d.location.coordinates;
  if (!c || (!c[0] && !c[1])) return null;
  const acc = d.locationMeta && d.locationMeta.accuracy;
  if (acc != null && acc > MAX_ACCURACY_M) return null;
  return { lat: c[1], lng: c[0] };
};
const activeSet = (now, at) => ({ lastActiveAt: now, idleWarnedAt: null, ...(at ? { idleAnchor: at } : {}) });

/** Tətbiq açıldı və ya "Bəli, işləyirəm" basıldı. */
async function noteActivity(driver, now = new Date()) {
  await Driver.updateOne(
    { _id: driver._id },
    { $set: { ...activeSet(now, fixOf(driver)), missedOfferOrderIds: [], idleCheckApp: true } }
  );
}

/**
 * Bir neçə dəqiqədən bir (dispatchLoop, yalnız lider): hərəkət edənlərin vaxtı yenilənir, hərəkətsizlərə bildiriş gedir,
 * cavab verməyənlər oflayn edilir.
 */
async function sweepIdleDrivers({ now = new Date() } = {}) {
  const st = await getSettings();
  const idleMs = count(st.autoOfflineIdleMinutes, 120) * 60_000;
  if (!idleMs) return { warned: 0, closed: 0 };
  const confirmMin = Math.max(5, count(st.autoOfflineConfirmMinutes, 15));
  let warned = 0;
  let closed = 0;
  let ops = [];
  const flush = async () => {
    if (!ops.length) return;
    const part = ops;
    ops = [];
    await Driver.bulkWrite(part, { ordered: false });
  };
  const cursor = Driver.find({
    isOnline: true, idleCheckApp: true, currentOrderId: null, connectionLostAt: null, 'queuedOrderIds.0': { $exists: false },
  })
    .select('location locationMeta.accuracy idleAnchor lastActiveAt idleWarnedAt')
    .lean()
    .cursor({ batchSize: BATCH });
  for await (const d of cursor) {
    const at = fixOf(d);
    const a = d.idleAnchor;
    const known = a && a.lat != null && a.lng != null;
    const moved = at && (!known || haversineMeters(a.lat, a.lng, at.lat, at.lng) > MOVED_M);
    if (moved || !d.lastActiveAt) {
      ops.push({ updateOne: { filter: { _id: d._id }, update: { $set: activeSet(now, at) } } });
      if (ops.length >= BATCH) await flush();
    } else if (d.idleWarnedAt) {
      if (now - d.idleWarnedAt >= confirmMin * 60_000) {
        // idleWarnedAt filtrdədir: elə indi cavab veribsə bağlanmır
        if (await closeSession(d._id, DETAIL.IDLE, { idleWarnedAt: d.idleWarnedAt }, now)) closed += 1;
      }
    } else if (now - d.lastActiveAt >= idleMs) {
      const r = await Driver.updateOne(
        { _id: d._id, isOnline: true, currentOrderId: null, idleWarnedAt: null, lastActiveAt: d.lastActiveAt },
        { $set: { idleWarnedAt: now } }
      );
      if (!modified(r)) continue;
      warned += 1;
      realtime.toDriver(d._id, 'idle_check', { minutes: confirmMin });
      pushService.notifyIdleCheck(d._id, confirmMin).catch(() => {});
    }
  }
  await flush();
  if (warned || closed) console.log(`[idle] soruşuldu: ${warned}, oflayn edildi: ${closed}`);
  return { warned, closed };
}

module.exports = { DETAIL, noteMissedOffer, noteAnswer, noteActivity, sweepIdleDrivers, MOVED_M };
