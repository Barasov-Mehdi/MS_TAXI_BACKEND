/**
 * Çox prosesli işə salma: bir dyno-da CPU nüvəsi qədər server prosesi (Node tək nüvə işlədir).
 *
 * Yük testi (14.12.2026): tək Node prosesi bir nüvəni doldurur (~2 000 açıq tətbiq). Performance dyno-larda
 * qalan nüvələr boş qalırdı. Bu fayl hər nüvəyə bir proses açır.
 *
 * Təhlükəsizlik:
 *  - Redis YOXDURSA həmişə 1 proses: soket hadisələri prosesslər arasında yalnız Redis adapter ilə ötürülür,
 *    lider kilidi də Redis-siz rejimdə "hamı liderdir" sayır.
 *  - Sticky session lazım deyil: bütün klientlər (sürücü, müştəri, admin panel) yalnız websocket işlədir.
 *  - Proses sayı: BARAS_WORKERS (açıq verilibsə) və ya min(nüvə sayı, RAM / 700 MB). Heroku-nun WEB_CONCURRENCY
 *    dəyəri nəzərə alınmır (512 MB-a görə hesablanır və bu server üçün çoxdur).
 *  - Birinci proses tam qalxandan (miqrasiyalar, indekslər) SONRA digərləri açılır: başlanğıc işləri paralel getmir.
 *  - Çökən proses artan fasilə ilə yenidən açılır; SIGTERM bütün proseslərə ötürülür (graceful shutdown).
 */
const cluster = require('cluster');
const os = require('os');

const WORKER_MEM_MB = Number(process.env.BARAS_WORKER_MEM_MB || 700);

function workerCount() {
  const redisOn = /^rediss?:\/\//i.test(process.env.REDIS_URL || '');
  if (!redisOn) return 1;
  const explicit = Number(process.env.BARAS_WORKERS);
  if (Number.isFinite(explicit) && explicit >= 1) return Math.floor(explicit);
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  // Heroku MEMORY_AVAILABLE (MB) verir; yoxdursa sistemin yaddaşı
  const memMb = Number(process.env.MEMORY_AVAILABLE) || Math.floor(os.totalmem() / 1048576);
  return Math.max(1, Math.min(cores, Math.floor(memMb / WORKER_MEM_MB)));
}

/** Bir prosesin heap limiti (MB): yaddaşın yarısı proseslər arasında (qalanı bufer və soketlər üçün), ən çox 4096. */
function heapLimitMb(memMb, n) {
  return Math.max(256, Math.min(4096, Math.floor(memMb / 2 / n)));
}

if (cluster.isPrimary) {
  const n = workerCount();
  if (n <= 1) {
    // Tək proses: əvvəlki kimi birbaşa server
    require('./server').main();
  } else {
    console.log(`[cluster] ${n} server prosesi açılır (pid ${process.pid})`);
    let stopping = false;
    let firstReady = false;
    const restarts = new Map(); // slot -> son yenidən açılmaların vaxtları
    const slotOf = new Map(); // worker.id -> slot

    // Yaddaş limiti hər prosesə ayrıca: Heroku-da Node dyno-nun limitini görmür (böyük ana maşına görə hesablayır) və zibili
    // gec yığır. 1 saatlıq yük testində RAM 490 → 930 MB qalxmışdı (canlı yaddaş isə ~100 MB idi). Tək prosesdə Procfile verir.
    const memMb = Number(process.env.MEMORY_AVAILABLE) || Math.floor(os.totalmem() / 1048576);
    cluster.setupPrimary({
      execArgv: [...process.execArgv.filter((a) => !/^--max[-_]old[-_]space[-_]size/.test(a)), `--max-old-space-size=${heapLimitMb(memMb, n)}`],
    });

    const fork = (slot) => {
      // BARAS_WORKERS_EFFECTIVE: soket limiti (utils/overload) dyno yaddaşını proseslər arasında bölür
      const w = cluster.fork({ BARAS_WORKER_SLOT: String(slot), BARAS_WORKERS_EFFECTIVE: String(n) });
      slotOf.set(w.id, slot);
      w.once('listening', () => {
        if (!firstReady) {
          firstReady = true;
          for (let i = 1; i < n; i += 1) fork(i);
        }
      });
      return w;
    };

    cluster.on('exit', (w, code, signal) => {
      const slot = slotOf.get(w.id);
      slotOf.delete(w.id);
      if (stopping) {
        if (Object.keys(cluster.workers).length === 0) process.exit(0);
        return;
      }
      console.error(`[cluster] proses ${w.process.pid} dayandı (kod ${code}, siqnal ${signal || '-'})`);
      // Hələ heç bir proses qalxmayıbsa (konfiqurasiya xətası): sonsuz dövr olmasın
      if (!firstReady) process.exit(1);
      const now = Date.now();
      const recent = (restarts.get(slot) || []).filter((t) => now - t < 60_000);
      recent.push(now);
      restarts.set(slot, recent);
      const delay = Math.min(30_000, 1000 * 2 ** (recent.length - 1));
      setTimeout(() => !stopping && fork(slot), delay).unref();
    });

    const stopAll = (sig) => {
      if (stopping) return;
      stopping = true;
      console.log(`[cluster] ${sig}: bütün proseslər dayandırılır`);
      Object.values(cluster.workers).forEach((w) => w && w.process.kill(sig));
      setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_TIMEOUT_MS || 15_000) + 3000).unref();
    };
    process.on('SIGTERM', () => stopAll('SIGTERM'));
    process.on('SIGINT', () => stopAll('SIGINT'));

    fork(0);
  }
} else {
  require('./server').main();
}

module.exports = { workerCount, heapLimitMb };
