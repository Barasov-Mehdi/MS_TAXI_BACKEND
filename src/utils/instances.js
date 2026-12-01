/**
 * Çalışan server instansiyalarının (Heroku dyno) siyahısı — Redis-də "ürək döyüntüsü" ilə.
 *
 * Hər instansiya 3 san-dən bir özünü Redis-də qeyd edir; 10 san səs verməyən instansiya siyahıdan çıxır.
 * Bundan istifadə edənlər:
 *  - dispatch: sifarişlər 64 hissəyə bölünür, hər instansiya yalnız öz hissələrinə baxır (partitionsFor);
 *  - admin canlı xəritəsi: ümumi limit instansiyalar arasında bölünür (count).
 * Redis yoxdursa: tək instansiya sayılır (hamısı bu instansiyanındır) — köhnə davranış.
 */
const crypto = require('crypto');
const redis = require('./redis');

const KEY = `${process.env.LIVE_LOCATION_PREFIX || 'll'}:inst`;
const BEAT_MS = 3000;
const DEAD_AFTER_MS = 10_000;
const PARTITIONS = 64;
const ID = `${process.env.DYNO || 'local'}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

let members = [ID];
let timer = null;

function ready() {
  if (!redis.enabled()) return false;
  const c = redis.getClient();
  return !!(c && c.isReady);
}

async function beat() {
  if (!ready()) {
    members = [ID];
    return;
  }
  const c = redis.getClient();
  const now = Date.now();
  try {
    await c.sendCommand(['ZADD', KEY, String(now), ID]);
    await c.sendCommand(['ZREMRANGEBYSCORE', KEY, '-inf', String(now - DEAD_AFTER_MS)]);
    const list = await c.sendCommand(['ZRANGE', KEY, '0', '-1']);
    const sorted = (list || []).map(String).sort();
    members = sorted.includes(ID) ? sorted : [...sorted, ID].sort();
  } catch (e) {
    members = [ID]; // Redis cavab vermir: tək instansiya kimi davran (heç bir sifariş sahibsiz qalmasın)
  }
}

/** Canlı instansiya sayı (ən azı 1). */
function count() {
  return Math.max(1, members.length);
}

/** Bu instansiyanın sıra nömrəsi (0-dan). */
function index() {
  const i = members.indexOf(ID);
  return i < 0 ? 0 : i;
}

/**
 * Bu instansiyaya düşən dispatch hissələri (0..63). Hissə p → instansiya (p mod count).
 * Instansiya sayı dəyişəndə hissələr avtomatik yenidən bölünür; keçid anında atomik "sahiblənmə" və
 * "gecikmiş sifarişləri xilas etmə" sorğusu (dispatch.service) heç bir sifarişin itməməsini təmin edir.
 */
function partitionsFor(i = index(), n = count()) {
  const out = [];
  for (let p = 0; p < PARTITIONS; p += 1) if (p % n === i) out.push(p);
  return out;
}

function start() {
  if (timer) return;
  beat();
  timer = setInterval(() => beat(), BEAT_MS);
  if (timer.unref) timer.unref();
}

async function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  if (ready()) {
    try {
      await redis.getClient().sendCommand(['ZREM', KEY, ID]);
    } catch (_) { /* bağlanarkən */ }
  }
  members = [ID];
}

/** Yalnız testlər üçün. */
function _setMembers(list) {
  members = list.slice().sort();
}

module.exports = { ID, PARTITIONS, start, stop, beat, count, index, partitionsFor, _setMembers };
