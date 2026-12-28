const monitoring = require('./utils/monitoring');
// Sentry ən əvvəl qoşulur (SENTRY_DSN varsa)
monitoring.init();
const http = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const mongoose = require('mongoose');
const config = require('./config');
const { errorHandler, notFoundHandler } = require('./utils/errors');
const { attachWebsocket } = require('./websocket');
const { seedDefaults } = require('./services/settings.service');
const { startDispatchLoop, stopDispatchLoop } = require('./queues/dispatchLoop');
const leaderLock = require('./utils/leaderLock');
const { makeStore } = require('./utils/rateLimitStore');

const app = express();
// Heroku (and most reverse proxies) sets X-Forwarded-For. express-rate-limit
// throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR unless Express trusts that header.
// 1 = trust the first proxy hop only (the Heroku router).
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: config.corsOrigin }));
app.use(compression());
app.use(express.json({ limit: '1mb' }));
// Sorğu konteksti (IP, Play Integrity nəticəsi) servis qatında oxunsun: SMS limitləri IP üzrə də işləyir
app.use(require('./utils/requestContext').middleware);
// Production-da ən sıx, uğurlu sorğular loglanmır (mövqe, sağlamlıq yoxlaması): minlərlə sürücüdə log həcmi
// (Heroku log limiti, xərc) və CPU yükü kəskin azalır. Xətalı (4xx/5xx) cavablar həmişə loglanır.
// Sürücü tətbiqinin ehtiyat sinxronizasiyası (/drivers/me, /drivers/offers/current) da minlərlə sürücüdə ən sıx
// sorğulardandır: uğurlu cavabları loglanmır.
const NOISY_PATHS = new Set(['/drivers/location', '/customers/location', '/health', '/drivers/me', '/drivers/offers/current']);
app.use(morgan(config.env === 'production' ? 'combined' : 'dev', {
  skip: (req, res) => config.env === 'production' && res.statusCode < 400 && NOISY_PATHS.has((req.originalUrl || '').split('?')[0]),
}));
// /health limitdən kənardadır: monitorinq/load balancer sorğuları kvotanı yemir.
app.use('/health', require('./routes/health.routes'));
// "Yeniliklər" şəkilləri: statik, uzun keşlənir, limitdən kənar
app.use('/app/news-images', require('./routes/app.routes').images);
// Profil şəkilləri: statik, uzun keşlənir, limitdən kənar
app.use('/app/avatars', require('./routes/app.routes').avatars);
// Aşırı yük qoruması: server yüklü olanda kritik olmayan GET-lər 503 alır (sifariş/qəbul/səfər həmişə işləyir)
const overload = require('./utils/overload');
app.use(overload.httpMiddleware);
// Limit giriş etmiş istifadəçi üzrə hesablanır (token imzası yoxlanılır). Mobil operatorlarda (CGNAT) onlarla sürücü
// eyni IP ilə çıxır və hər sürücü tətbiqi dəqiqədə ~25 sorğu göndərir: yalnız IP üzrə limit hamısını bloklayardı.
// Token yoxdursa/etibarsızdırsa IP üzrə qalır.
const { globalKey, globalMax } = require('./utils/globalLimit');
app.use(rateLimit({
  windowMs: 60_000,
  max: globalMax,
  keyGenerator: globalKey,
  // Redis varsa bütün instansiyalar üçün vahid sayğac; Redis müvəqqəti əlçatan deyilsə sorğular bloklanmır
  store: makeStore('global'),
  passOnStoreError: true,
  standardHeaders: true,
  legacyHeaders: false, 
  validate: { trustProxy: true },
})); 


app.get('/', (req, res) => {
  res.json({
    success: true,
    data: { service: 'taxi-backend', health: '/health' },
    error: null,
    meta: {},
  });
});
app.use('/app', require('./routes/app.routes'));
app.use('/auth', require('./routes/auth.routes'));
// Ünvanlar və planlı sifarişlər (ümumi /customers router-indən əvvəl: öz :id yoxlaması var)
const { placesRouter, scheduledRouter } = require('./routes/customerPlaces.routes');
app.use('/customers/places', placesRouter);
// Sponsorlu məkanlar (müştəri xəritəsi) — ümumi /customers və /admin router-lərindən əvvəl
const sponsored = require('./routes/sponsoredPlaces.routes');
app.use('/customers/sponsored-places', sponsored.customerRouter);
app.use('/admin/sponsored-places', sponsored.adminRouter);
app.use('/customers/scheduled-rides', scheduledRouter);
// Şəhərlərarası paylaşımlı taksi (müştəri / sürücü / admin) — ümumi router-lərdən əvvəl
const intercity = require('./routes/intercity.routes');
app.use('/customers/intercity', intercity.customerRouter);
app.use('/drivers/intercity', intercity.driverRouter);
app.use('/admin/intercity', intercity.adminRouter);
app.use('/customers', require('./routes/customer.routes'));
app.use('/drivers', require('./routes/driver.routes'));
// Xəritədə ev nömrələri (müştəri + sürücü)
app.use('/geo', require('./routes/geo.routes'));
app.use('/admin/known-places', require('./routes/admin.places.routes'));
app.use('/admin/traffic-lights', require('./routes/admin.trafficLights.routes'));
app.use('/admin/ayna', require('./routes/admin.ayna.routes'));
app.use('/admin/map-search', require('./routes/admin.mapSearch.routes'));
app.use('/ayna/v1', require('./routes/ayna.routes'));
app.use('/admin/road-alerts', require('./routes/admin.roadAlerts.routes'));
app.use('/admin/billboards', require('./routes/admin.billboards.routes'));
app.use('/admin', require('./routes/admin.routes'));

app.use(notFoundHandler);
app.use(errorHandler);

const server = http.createServer(app);
let io = null;

async function start() {
  config.validateConfig();
  io = attachWebsocket(server);
  await mongoose.connect(config.mongoUri, {
    serverSelectionTimeoutMS: 10_000,
    // Yüksək yükdə: hər instansiya üçün bağlantı hovuzu (Atlas planının limitinə görə tənzimləyin)
    maxPoolSize: Number(process.env.MONGO_POOL_SIZE || 50),
    minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 5),
    // Production-da indekslər hər açılışda avtomatik qurulmasın (böyük kolleksiyada uzun çəkir):
    // MONGO_AUTO_INDEX=false → indekslər `npm run indexes` ilə ayrıca qurulur
    autoIndex: process.env.MONGO_AUTO_INDEX !== 'false',
  });
  await seedDefaults();
  // Sessiya 180 gün: köhnə 32 günlük silinmə indeksi uzadılır (xəta serverin qalxmasına mane olmasın)
  require('./models').RefreshToken.retuneTtl().catch((e) => console.error('[auth] sessiya indeksi yenilənmədi', e && e.message));
  // Yeni bazada svetoforlar: OSM siyahısı (mövcud bazaya toxunmur)
  require('./services/trafficLight.service').seedIfEmpty()
    .then((r) => r.inserted && console.log(`[svetofor] ${r.inserted} nöqtə əlavə olundu`))
    .catch((e) => console.error('[svetofor] siyahı yazılmadı', e && e.message));
  // Radarlar və piyada keçidləri: OSM siyahısı bazaya bir dəfə yazılır (arxa planda)
  require('./services/roadAlert.service').seedOnce()
    .then((r) => r.inserted && console.log(`[radar] ${r.inserted} nöqtə əlavə olundu`))
    .catch((e) => console.error('[radar] siyahı yazılmadı', e && e.message));
  // Reklamların bölgə indeksi (MONGO_AUTO_INDEX=false olanda da qurulsun: onsuz hər bölgə sorğusu bütün siyahını oxuyur)
  Promise.all([require('./models').Billboard.createIndexes(), require('./models').SponsoredPlace.createIndexes()])
    .catch((e) => console.error('[reklam] indeks qurulmadı', e && e.message));
  await require('./services/city.service').seedCities().catch((e) => console.error('[city] seed failed', e));
  await require('./services/pricing.service').migrateLegacyVehicleTypes().catch((e) => console.error('[pricing] migrate failed', e));
  // Təhlükəli tarif / pulsuz promo xəbərdarlığı (yalnız log, heç nə dəyişmir)
  require('./services/pricing.service').auditPricingConfig()
    .then((w) => w.forEach((line) => console.warn(`[pricing] DİQQƏT: ${line}`)))
    .catch(() => {});
  // Qazanc jurnalı köhnə sifarişlərdən bir dəfə doldurulur (xəta serverin qalxmasına mane olmasın)
  await require('./services/earnings.service').backfillOnce().catch((e) => console.error('[earnings] backfill failed', e));
  // Canlı konum (Redis) hazır olmadan sorğu qəbul etmirik: ilk konumlar da Redis-ə yazılsın
  await require('./services/liveLocation.service').init();
  await new Promise((resolve) => server.listen(config.port, resolve));
  console.log(`taxi-backend listening on :${config.port}`);
  // Fon işləri yalnız LİDER instansiyada (bir neçə dyno olanda təkrarlanmasın)
  const isLeader = leaderLock.campaign('background-jobs');
  // Instansiyalar bir-birini Redis-də görür (dispatch hissələri, admin xəritəsi limiti)
  require('./utils/instances').start();
  // Kapasite monitorinqi: hər proses öz soket / CPU / event loop göstəricilərini Redis-ə yazır (admin → Kapasite)
  require('./services/capacity.service').start(io);
  overload.start();
  // Sürücü / sifariş keşi: Mongo dəyişiklik axını ilə bütün instansiyalarda dərhal yenilənir
  require('./services/hotCache.service').start();
  // Ayar dəyişəndə (admin) bütün serverlərdə keş dərhal silinir
  require('./services/settings.service').startWatch();
  startDispatchLoop({ isLeader });
  // Planlaşdırılmış "Yeniliklər" vaxtı çatanda sürücülərə göndərilir
  require('./services/news.service').startScheduler(undefined, { isLeader });
  // Planlı (avtomatik) sifarişlər: vaxtı çatanda sifariş yaradılır, 15 dəq əvvəl xatırlatma
  require('./services/scheduledRide.service').startScheduler(undefined, { isLeader });
  // AYNA: sifariş statusları, avtomobil statusu, iş / istirahət vaxtı (AYNA_MODE, bax services/ayna/config.js)
  require('./services/ayna').start({ isLeader });
  // Köhnə bitmiş sifarişlərin arxivi (ORDER_ARCHIVE_AFTER_DAYS verilibsə; yalnız liderdə)
  require('./services/archive.service').startScheduler(undefined, { isLeader });
  // Admin hesabatları üçün günlük xülasə (bitmiş günlər; yalnız liderdə)
  require('./services/dailyStats.service').startScheduler(undefined, { isLeader });
  // "Evə gedirəm": vaxtı keçən (3 saat) və ya GPS ilə hədəfə çatan sürücülərin filtri söndürülür (yalnız liderdə)
  require('./services/destinationFilter.service').startScheduler(undefined, { isLeader });
  // Şəhərlərarası səfərlər: vaxtı bitmiş seçimlər / başlanmamış elanlar / unudulmuş səfərlər (yalnız liderdə)
  require('./services/intercity/intercity.service').startScheduler(undefined, { isLeader });
  // Redis-dəki canlı konum: uzun müddət konum göndərməyən sürücülər axtarışdan çıxarılır (yalnız liderdə)
  require('./services/liveLocation.service').startCleanup({ isLeader });
  // MapLibre xəritə serveri düşəndə tətbiqlər avtomatik Mapbox-a, bərpa olunanda geri (yalnız liderdə yoxlanılır)
  require('./services/map.service').startHealthMonitor({ isLeader });
}

let shuttingDown = false;
/**
 * Graceful shutdown (deploy/restart zamanı SIGTERM): yeni sorğular qəbul edilmir, dispatch loop-un cari tick-i
 * bitir, açıq sorğular tamamlanır, sonra baza bağlanır. Yarımçıq qalan sifarişlər bazada olduğu üçün
 * növbəti instansiya onları qaldığı yerdən davam etdirir.
 */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} alındı`);
  const force = setTimeout(() => {
    console.error('[shutdown] vaxt bitdi, məcburi çıxış');
    process.exit(1);
  }, config.shutdownTimeoutMs);
  force.unref();
  try {
    await stopDispatchLoop();
    await require('./services/ayna').stop().catch(() => {});
    require('./services/news.service').stopScheduler();
    require('./services/scheduledRide.service').stopScheduler();
    require('./services/archive.service').stopScheduler();
    require('./services/dailyStats.service').stopScheduler();
    require('./services/destinationFilter.service').stopScheduler();
    require('./services/intercity/intercity.service').stopScheduler();
    await require('./services/archive.service').close();
    require('./services/liveLocation.service').stopCleanup();
    require('./services/map.service').stopHealthMonitor();
    require('./services/hotCache.service').stop();
    require('./services/settings.service').stopWatch();
    await require('./services/capacity.service').stop();
    overload.stop();
    await require('./utils/instances').stop();
    require('./websocket/nearbyPush').stop();
    await require('./services/location.service').stopPersistBatching();
    await require('./services/sponsoredPlace.service').flush().catch(() => {});
    if (io) await new Promise((resolve) => io.close(resolve));
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await leaderLock.resignAll();
    await require('./utils/redis').close();
    await monitoring.flush();
    await mongoose.disconnect();
    process.exit(0);
  } catch (e) {
    console.error('[shutdown] xəta', e);
    process.exit(1);
  }
}

/** Prosesi işə salır (birbaşa `node src/server.js` və ya cluster.js-in hər prosesi). */
function main() {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // Tutulmamış xəta prosesi səssiz çökdürməsin: səbəb loglanır; uncaughtException-da vəziyyət etibarsızdır, yenidən başlayır.
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
    monitoring.captureException(reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err && err.stack ? err.stack : err);
    monitoring.captureException(err);
    shutdown('uncaughtException');
  });
  start().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = { app, server, start, shutdown, main };
