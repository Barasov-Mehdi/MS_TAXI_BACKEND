/**
 * Redis bağlantıları (istəyə bağlı). REDIS_URL redis:// və ya rediss:// ilə başlayırsa aktivdir.
 *
 * Miqyas üçün Redis işə görə AYRI serverlərə bölünə bilər (hamısı istəyə bağlıdır, verilməyən REDIS_URL-ə düşür):
 *   REDIS_URL         — əsas: rate-limit sayğacları, lider kilidi, instansiya siyahısı, kapasite, marşrut keşi
 *   REDIS_SOCKET_URL  — Socket.IO adapter (pub/sub): bütün real-vaxt hadisələrinin serverlər arası ötürülməsi
 *   REDIS_LIVE_URL    — canlı sürücü konumları (GEO), odometr, "yaxınlıqdakı sürücülər" ortaq keşi
 * Yüz minlərlə eyni vaxtlı tətbiqdə ən böyük yük pub/sub (socket) və konum yazılarıdır: onları ayrı Redis-ə
 * köçürmək əsas Redis-i (rate-limit, kilidlər) boğulmaqdan qoruyur. Ünvanlar eynidirsə bir klient paylaşılır
 * (əlavə bağlantı açılmır).
 *
 * Redis yoxdursa hər şey tək instansiya rejimində işləyir.
 */
const PURPOSE_ENV = {
  main: 'REDIS_URL',
  socket: 'REDIS_SOCKET_URL',
  live: 'REDIS_LIVE_URL',
};
const PURPOSES = Object.keys(PURPOSE_ENV);

const isRedisUrl = (u) => /^rediss?:\/\//i.test(u || '');

/** Bu iş üçün Redis ünvanı (ayrıca verilməyibsə REDIS_URL). */
function urlFor(purpose = 'main') {
  const own = process.env[PURPOSE_ENV[purpose] || 'REDIS_URL'];
  if (purpose !== 'main' && isRedisUrl(own)) return own;
  return process.env.REDIS_URL || '';
}

const enabled = (purpose = 'main') => isRedisUrl(urlFor(purpose));

function socketOptions(u) {
  if (!String(u).startsWith('rediss://')) return {};
  // Heroku Redis öz-özünə imzalanmış sertifikat istifadə edir
  return { tls: true, rejectUnauthorized: process.env.REDIS_TLS_INSECURE !== 'true' };
}

const clients = new Map(); // url -> client

/** Əmrlər üçün klient (eyni ünvan → eyni klient). Bağlantı arxa planda qurulur, əmrlər növbədə gözləyir. */
function getClient(purpose = 'main') {
  if (!enabled(purpose)) return null;
  const u = urlFor(purpose);
  if (clients.has(u)) return clients.get(u);
  let c = null;
  try {
    // eslint-disable-next-line global-require
    const { createClient } = require('redis');
    c = createClient({ url: u, socket: { ...socketOptions(u), reconnectStrategy: (n) => Math.min(n * 200, 5000) } });
    const tag = purpose === 'main' ? '[redis]' : `[redis:${purpose}]`;
    c.on('error', (e) => console.error(tag, e && e.message));
    c.connect().catch((e) => console.error(tag, 'qoşulmadı:', e && e.message));
  } catch (e) {
    console.error('[redis] paket yoxdur və ya xəta:', e && e.message);
    c = null;
  }
  clients.set(u, c);
  return c;
}

/** Yeni ayrıca klient (pub/sub üçün). */
function createExtraClient(purpose = 'main') {
  if (!enabled(purpose)) return null;
  const u = urlFor(purpose);
  // eslint-disable-next-line global-require
  const { createClient } = require('redis');
  const c = createClient({ url: u, socket: socketOptions(u) });
  c.on('error', (e) => console.error('[redis]', e && e.message));
  return c;
}

const isReady = (purpose = 'main') => {
  if (!enabled(purpose)) return false;
  const c = clients.get(urlFor(purpose));
  return !!(c && c.isReady);
};

/** Fərqli Redis serverləri (kapasite ekranı üçün): [{ purposes: ['main','live'], url }] — parolsuz. */
function distinctTargets() {
  const byUrl = new Map();
  PURPOSES.forEach((p) => {
    if (!enabled(p)) return;
    const u = urlFor(p);
    if (!byUrl.has(u)) byUrl.set(u, []);
    byUrl.get(u).push(p);
  });
  return [...byUrl.entries()].map(([u, purposes]) => ({ url: u, purposes }));
}

async function close() {
  await Promise.all([...clients.values()].map((c) => (c ? c.quit().catch(() => {}) : null)));
}

module.exports = { enabled, getClient, createExtraClient, isReady, close, urlFor, distinctTargets, PURPOSES };
