/**
 * "Evə gedirəm" (sürücü təyinat filtri) — avtomatik söndürmə.
 *
 * Filtr üç halda özü sönür:
 *  1. REACHED  — sürücü təyinatı hədəfə 1 km-dən yaxın səfəri bitirdi (order.service → clearDestinationIfReached)
 *  2. EXPIRED  — filtr açılandan destinationFilterMaxHours (default 3) saat keçdi. Sürücü sifarişsiz evə gedib
 *                filtri söndürməyi unudanda ona günlərlə demək olar heç sifariş gəlmirdi.
 *  3. ARRIVED  — sürücünün öz GPS-i hədəfə destinationFilterArriveMeters (default 500 m) qədər yaxınlaşdı
 *                (sifarişsiz evə çatdı). Filtr hədəfə artıq yaxın ikən açılıbsa (startDistM ≤ 2 × radius) bu qayda
 *                tətbiq edilmir — əks halda evdə açılan filtr dərhal sönərdi; onu vaxt limiti bağlayır.
 *
 * Vaxt limiti dispatch-də dərhal da nəzərə alınır (isActive): planlayıcı dəqiqədə bir işləsə də, vaxtı keçmiş filtr
 * sifarişləri bir saniyə belə süzmür.
 */
const { Driver } = require('../models');
const settingsService = require('./settings.service');
const { haversineMeters } = require('../utils/geo');
const live = require('./liveLocation.service');
const realtime = require('../websocket/emitter');

const EMPTY = { lat: null, lng: null, address: '', setAt: null, startDistM: null };

const maxHours = (st) => {
  const h = Number(st && st.destinationFilterMaxHours);
  return Number.isFinite(h) && h > 0 ? h : 3;
};
const arriveMeters = (st) => {
  const m = Number(st && st.destinationFilterArriveMeters);
  return Number.isFinite(m) && m > 0 ? m : 500;
};

/** Filtr qurulubdurmu (koordinat var). */
const isSet = (f) => !!f && f.lat != null && f.lng != null;

/** Vaxtı keçib? setAt yoxdursa (köhnə qeyd) — keçməyib sayılır, planlayıcı onu ayrıca bağlayır. */
function isExpired(f, st, now = Date.now()) {
  if (!isSet(f) || !f.setAt) return false;
  return now - new Date(f.setAt).getTime() > maxHours(st) * 3600 * 1000;
}

/** Dispatch üçün: filtr qurulub VƏ vaxtı keçməyib. */
function isActive(f, st, now = Date.now()) {
  return isSet(f) && !isExpired(f, st, now);
}

/** Sürücü GPS ilə hədəfə çatıb? (Filtr hədəfə yaxın açılıbsa — yox.) */
function hasArrived(f, st, lat, lng) {
  if (!isSet(f) || lat == null || lng == null) return false;
  const r = arriveMeters(st);
  if (f.startDistM != null && f.startDistM <= r * 2) return false;
  return haversineMeters(lat, lng, f.lat, f.lng) <= r;
}

/**
 * Filtri söndürür və sürücüyə bildirir. setAt şərti: sürücü bu arada filtri yenidən qurubsa, yenisi silinmir.
 * @returns {Promise<boolean>} söndürüldümü
 */
async function clear(driverId, f, reason) {
  const q = { _id: driverId, 'destinationFilter.lat': f.lat, 'destinationFilter.lng': f.lng };
  if (f.setAt) q['destinationFilter.setAt'] = f.setAt;
  const r = await Driver.updateOne(q, { $set: { destinationFilter: EMPTY } });
  if (!r || !r.modifiedCount) return false;
  realtime.toDriver(driverId, 'destination_filter_changed', { destinationFilter: null, reason });
  return true;
}

/** Sürücünün indiki yeri: Redis (canlı) → Mongo. */
async function currentPosition(d) {
  if (live.ready()) {
    try {
      const l = await live.get(d._id);
      if (l && l.lat != null && l.lng != null) return { lat: l.lat, lng: l.lng };
    } catch (_) { /* Mongo-dan */ }
  }
  const c = d.location && d.location.coordinates;
  if (Array.isArray(c) && !(c[0] === 0 && c[1] === 0)) return { lat: c[1], lng: c[0] };
  return null;
}

/** Bir dövr: filtri açıq bütün sürücüləri yoxlayır. Gündə 2 dəfə limitinə görə bu siyahı kiçikdir. */
async function runOnce(now = Date.now()) {
  const st = await settingsService.getSettings();
  const drivers = await Driver.find({ 'destinationFilter.lat': { $ne: null } })
    .select('destinationFilter location')
    .limit(5000)
    .lean();
  let expired = 0;
  let arrived = 0;
  for (const d of drivers) {
    const f = d.destinationFilter;
    if (!isSet(f)) continue;
    try {
      // setAt olmayan köhnə qeyd: vaxtı bilinmir — bağlanır (sürücü sonsuza qədər süzülməsin)
      if (!f.setAt || isExpired(f, st, now)) {
        if (await clear(d._id, f, 'EXPIRED')) expired += 1;
        continue;
      }
      const pos = await currentPosition(d);
      if (pos && hasArrived(f, st, pos.lat, pos.lng)) {
        if (await clear(d._id, f, 'ARRIVED')) arrived += 1;
      }
    } catch (e) {
      console.error('[destination-filter] sürücü', String(d._id), e && e.message);
    }
  }
  return { checked: drivers.length, expired, arrived };
}

let timer = null;
let running = false;
function startScheduler(intervalMs, { isLeader } = {}) {
  if (timer || process.env.DESTINATION_FILTER_SWEEP === 'false') return timer;
  const leader = typeof isLeader === 'function' ? isLeader : () => true;
  const tick = async () => {
    if (running || !leader()) return;
    running = true;
    try {
      await runOnce();
    } catch (e) {
      console.error('[destination-filter] xəta', e && e.message);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, intervalMs || Number(process.env.DESTINATION_FILTER_SWEEP_MS || 60 * 1000));
  if (timer.unref) timer.unref();
  return timer;
}
function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { isSet, isExpired, isActive, hasArrived, clear, runOnce, startScheduler, stopScheduler, EMPTY, maxHours, arriveMeters };
