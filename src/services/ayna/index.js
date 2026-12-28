/** AYNA inteqrasiyasının işə salınması. Hadisələr lider serverdə tutulur; lider dəyişəndə digəri qaldığı yerdən davam edir. */
const cfg = require('./config');
const capture = require('./capture');
const sender = require('./sender');
const permits = require('./permits');

let timer = null;
let busy = false;

let enforceTimer = null;

function start({ isLeader }) {
  // Sənədsiz sürücülər: "off" rejimində də ayar işləyir
  if (!enforceTimer) {
    enforceTimer = setInterval(() => { if (isLeader()) permits.enforce().catch((e) => console.error('[ayna] sənəd yoxlaması:', e && e.message)); }, 20_000);
    if (enforceTimer.unref) enforceTimer.unref();
  }
  if (cfg.mode() === 'off' || timer) return;
  if (cfg.misconfigured()) console.error('[ayna] AYNA_MODE=live, amma AYNA_API_URL yoxdur və ya https deyil — yalnız qeyd rejimi');
  let on = false;
  const tick = async () => {
    if (busy || isLeader() === on) return;
    busy = true;
    try {
      on = isLeader();
      if (on) await capture.start();
      else await capture.stop();
    } catch (e) {
      on = false;
      console.error('[ayna]', e && e.message);
    } finally {
      busy = false;
    }
  };
  timer = setInterval(tick, 2000);
  if (timer.unref) timer.unref();
  tick();
  sender.start({ isLeader });
}

async function stop() {
  clearInterval(enforceTimer);
  enforceTimer = null;
  clearInterval(timer);
  timer = null;
  sender.stop();
  await capture.stop();
}

module.exports = { start, stop };
