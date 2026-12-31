const dispatchService = require('../services/dispatch.service');
const driverIdle = require('../services/driverIdle.service');
const redis = require('../utils/redis');
const instances = require('../utils/instances');

// Sürücüyə ayrılan müddət (default 20 san) bitən sifarişləri tapıb növbəti sürücüyə keçirir,
// 3 dəqiqə dolan sifarişləri ləğv edir və konumu köhnəlmiş boş sürücüləri offline edir.
//
// DİQQƏT: bu loop web serverin içində (server.js) işləməlidir, ayrıca worker prosesində yox.
// Socket.IO hadisələri (new_order, order_offer_expired ...) yalnız `io` olan prosesdən sürücülərə çata bilər.
// Bir neçə web instansiya eyni anda işləsə belə problem yoxdur: dispatchSeq (optimistic lock) təkrar irəli keçməni əngəlləyir.
const DISPATCH_TICK_MS = Number(process.env.DISPATCH_TICK_MS || 500);
const STALE_SWEEP_MS = Number(process.env.STALE_DRIVER_SWEEP_MS || 15000);
const IDLE_SWEEP_MS = Number(process.env.IDLE_DRIVER_SWEEP_MS || 3 * 60_000);

let timer = null;
let sweepTimer = null;
let idleTimer = null;
let idling = false;
let running = false;
let sweeping = false;
let inFlight = Promise.resolve();

/**
 * Dispatch dövrü iki rejimdə işləyir:
 *  - distributed (default, Redis varsa): HƏR instansiya dövrü işlədir, vaxtı çatmış sifarişlər atomik
 *    "sahiblənmə" ilə bölüşdürülür (dispatch.service.claimDueOrder). Server əlavə etdikcə dispatch gücü artır.
 *  - leader (DISPATCH_MODE=leader və ya Redis yoxdur): köhnə davranış, yalnız lider instansiya.
 * Köhnəlmiş sürücü sweep-i hər iki rejimdə yalnız liderdə işləyir (yüngül işdir).
 */
let leaderFn = () => true;
const distributed = () => redis.enabled() && process.env.DISPATCH_MODE !== 'leader';

function startDispatchLoop({ isLeader } = {}) {
  if (timer) return timer;
  if (typeof isLeader === 'function') leaderFn = isLeader;

  timer = setInterval(() => {
    const claim = distributed();
    if (running || (!claim && !leaderFn())) return; // əvvəlki tick bitməyibsə üst-üstə düşməsin
    running = true;
    inFlight = (async () => {
      try {
        await dispatchService.processDueOrders({ claim, partitions: claim ? instances.partitionsFor() : null });
      } catch (e) {
        console.error('dispatch loop failed', e);
      } finally {
        running = false;
      }
    })();
  }, DISPATCH_TICK_MS);
  timer.unref();

  sweepTimer = setInterval(async () => {
    if (sweeping || !leaderFn()) return;
    sweeping = true;
    try {
      await dispatchService.sweepStaleDrivers();
    } catch (e) {
      console.error('stale driver sweep failed', e);
    } finally {
      sweeping = false;
    }
  }, STALE_SWEEP_MS);
  sweepTimer.unref();

  // Onlayn qalmağı unudan sürücülər (services/driverIdle.service.js)
  idleTimer = setInterval(async () => {
    if (idling || !leaderFn()) return;
    idling = true;
    try {
      await driverIdle.sweepIdleDrivers();
    } catch (e) {
      console.error('idle driver sweep failed', e);
    } finally {
      idling = false;
    }
  }, IDLE_SWEEP_MS);
  idleTimer.unref();

  return timer;
}

/** Loop-u dayandırır və cari tick-in bitməsini gözləyir (graceful shutdown üçün). */
async function stopDispatchLoop() {
  if (timer) clearInterval(timer);
  if (sweepTimer) clearInterval(sweepTimer);
  if (idleTimer) clearInterval(idleTimer);
  idleTimer = null;
  timer = null;
  sweepTimer = null;
  await inFlight;
}

module.exports = { startDispatchLoop, stopDispatchLoop };
