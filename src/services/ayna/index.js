/** AYNA inteqrasiyasının işə salınması. Hadisələr lider serverdə tutulur; lider dəyişəndə digəri qaldığı yerdən davam edir. */
const cfg = require('./config');
const capture = require('./capture');
const sender = require('./sender');

let timer = null;
let busy = false;

function start({ isLeader }) {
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
  clearInterval(timer);
  timer = null;
  sender.stop();
  await capture.stop();
}

module.exports = { start, stop };
