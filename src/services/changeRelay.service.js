/**
 * Mongo dəyişiklik axınlarının (change stream) paylaşılması: axını YALNIZ BİR proses açır və dəyişiklikləri Redis ilə
 * qalan proseslərə ötürür.
 *
 * Səbəb (yük testi, 30.12.2026, 46 server + M40): hər proses 3 axın açırdı (sürücü, sifariş, ayarlar) = 138 axın. Mongo
 * hər axın üçün bazadakı BÜTÜN yazıları ayrıca oxuyur (süzgəc sonra işləyir): server sayı artdıqca baza öz-özünə dolurdu.
 * Ölçülüb (yerli, saniyədə 400 konum yazısı): 0 server → mongod CPU 31%, 10 → 78%, 46 → 171%.
 *
 * Düzgünlük (keş köhnə məlumat verməsin):
 *  - paketlər ardıcıl nömrələnir; nömrə atlanıbsa və ya axını başqa proses götürübsə → bütün keş silinir;
 *  - boş vaxtda da saniyədə bir "nəbz" gəlir; STALE_MS ərzində heç nə gəlməyibsə keş SÖNÜR (birbaşa Mongo-dan oxunur);
 *  - nəbz yalnız axınlar həqiqətən açıq olanda göndərilir.
 * Redis yoxdursa və ya CHANGE_RELAY=off: əvvəlki qayda, hər proses öz axınını açır.
 */
const crypto = require('crypto');
const redis = require('../utils/redis');
const leaderLock = require('../utils/leaderLock');

const CHANNEL = 'baras:changes';
const BEAT_MS = 1000;
const STALE_MS = Number(process.env.CHANGE_RELAY_STALE_MS || 3500);
const FLUSH_MS = Number(process.env.CHANGE_RELAY_FLUSH_MS || 15);

const wanted = () => redis.enabled('socket') && process.env.CHANGE_RELAY !== 'off';

/**
 * @param {{ open: (cb:{onReady:Function,onError:Function,onDriver:Function,onOrder:Function,onSettings:Function}) => (() => void),
 *           onDriver: Function, onOrder: Function, onSettings: Function, onReset: Function }} h
 *   open — axınları açır və bağlayan funksiya qaytarır (yalnız lider çağırır).
 */
function create(h) {
  let stopped = true;
  let sub = null;
  let timer = null;
  let isLeader = () => false;
  // alan tərəf
  let epoch = null;
  let seq = 0;
  let lastAt = 0;
  // göndərən tərəf (lider)
  let src = null; // { epoch, n, ready, close }
  let retryAt = 0;
  let out = null;
  let flushTimer = null;

  function receive(raw) {
    let m;
    try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.e !== epoch || m.n !== seq + 1) {
      if (m.e === epoch && m.n <= seq) return; // təkrar
      epoch = m.e;
      h.onReset();
    }
    seq = m.n;
    lastAt = Date.now();
    (m.d || []).forEach(h.onDriver);
    (m.o || []).forEach(h.onOrder);
    if (m.s) h.onSettings();
  }

  function send() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (!src || !src.ready) return;
    const c = redis.getClient('socket');
    src.n += 1; // göndərilməsə də nömrə artır: alanlar boşluğu görüb keşi silir
    const msg = JSON.stringify({ e: src.epoch, n: src.n, ...(out ? { d: [...out.d], o: [...out.o], s: out.s } : {}) });
    out = null;
    if (c && c.isReady) c.publish(CHANNEL, msg).catch(() => {});
  }

  function queue(kind, id) {
    if (!out) out = { d: new Set(), o: new Set(), s: 0 };
    if (kind === 's') out.s = 1; else out[kind].add(String(id));
    if (!flushTimer) flushTimer = setTimeout(send, FLUSH_MS);
  }

  function closeSource() {
    if (!src) return;
    const old = src;
    src = null;
    out = null;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    old.close();
  }

  function openSource() {
    const me = { epoch: crypto.randomBytes(6).toString('hex'), n: 0, ready: false, close: () => {} };
    src = me;
    me.close = h.open({
      onReady: () => {
        if (src !== me) return;
        me.ready = true;
        console.log('[relay] dəyişiklik axını bu prosesdədir, qalan serverlərə Redis ilə ötürülür');
        send();
      },
      onError: (e) => {
        if (src !== me) return;
        console.error('[relay] dəyişiklik axını qopdu (5 san sonra yenidən):', e && e.message);
        closeSource();
        retryAt = Date.now() + 5000;
      },
      onDriver: (id) => { if (src === me) queue('d', id); },
      onOrder: (id) => { if (src === me) queue('o', id); },
      onSettings: () => { if (src === me) queue('s'); },
    }) || (() => {});
    if (src !== me) me.close(); // açılarkən dərhal xəta verdi
  }

  let was = false;
  function tick() {
    if (isLeader()) {
      if (!src) { if (Date.now() >= retryAt) openSource(); } else send();
    } else if (src) closeSource(); // liderlik keçdi: iki göndərən olmasın
    const now = fresh();
    if (was && !now) h.onReset();
    was = now;
  }

  const fresh = () => !stopped && lastAt > 0 && Date.now() - lastAt < STALE_MS;

  async function start() {
    if (!stopped || !wanted()) return false;
    stopped = false;
    isLeader = leaderLock.campaign('change-relay');
    timer = setInterval(tick, BEAT_MS);
    if (timer.unref) timer.unref();
    // Soket adapterinin abunə bağlantısı paylaşılır (əlavə Redis bağlantısı açılmır)
    // eslint-disable-next-line global-require
    sub = await require('../websocket').subscriber().catch(() => null);
    if (!sub && !stopped) {
      sub = redis.createExtraClient('socket');
      await sub.connect().catch((e) => console.error('[relay] Redis qoşulmadı', e && e.message));
    }
    if (sub && !stopped) await sub.subscribe(CHANNEL, receive).catch((e) => console.error('[relay] abunə alınmadı', e && e.message));
    return true;
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    closeSource();
    lastAt = 0;
  }

  return { start, stop, fresh, _receive: receive, _tick: tick, _state: () => ({ epoch, seq, leader: !!src }) };
}

module.exports = { create, wanted, CHANNEL, STALE_MS };
