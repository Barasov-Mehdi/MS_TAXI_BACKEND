const { Server } = require('socket.io');
const overload = require('../utils/overload');
const config = require('../config');
const { User, Customer, Driver, Order } = require('../models');
const { setIo } = require('./emitter');
const locationService = require('../services/location.service');
const hotCache = require('../services/hotCache.service');
const chatService = require('../services/chat.service');
const dispatchService = require('../services/dispatch.service');
const { sessionMismatch, sessionMismatchError } = require('../utils/session');
const mongoose = require('mongoose');
const { loadOrderInScope } = require('../middleware/adminScope');
const nearbyPush = require('./nearbyPush');
const driverRoute = require('../services/driverRoute.service');
const realtime = require('./emitter');

const LOCATION_MIN_INTERVAL_MS = 400; // eyni soketdən çox sıx konum yeniləməsi atılır
// Açıq soketin hesab vəziyyəti bu intervalla yoxlanılır (+ təsadüfi 0–30 san, hamısı eyni anda sorğu atmasın)
const REVALIDATE_MS = Number(process.env.SOCKET_REVALIDATE_MS || 5 * 60 * 1000);

/**
 * Bir neçə server instansiyası (Heroku dyno) üçün: REDIS_URL verilibsə Socket.IO hadisələri Redis vasitəsilə
 * instansiyalar arasında ötürülür. Yoxdursa (və ya paket quraşdırılmayıbsa) tək instansiya rejimi.
 *
 * Default: SHARDED adapter (Redis 7+ "sharded pub/sub", subscriptionMode=dynamic). Hər otaq (customer:<id>,
 * driver:<id>, order:<id> ...) ayrıca kanaldır və instansiya yalnız öz soketlərinin olduğu otaqlara abunə olur:
 * sürücünün konumu yalnız həmin sərnişinin bağlı olduğu serverə gedir. Klassik adapterdə hər hadisə BÜTÜN
 * serverlərə gedirdi və hər biri "bu soket məndədirmi?" deyə yoxlayırdı — 15 serverdə hər hadisə 15 dəfə emal olunurdu.
 *
 * SOCKET_ADAPTER=classic → köhnə adapter. Redis 7-dən köhnədirsə avtomatik klassikə keçir.
 */
async function redisMajorVersion(client) {
  try {
    const info = String(await client.sendCommand(['INFO', 'server']));
    const m = /redis_version:(\d+)/.exec(info) || /valkey_version:(\d+)/.exec(info);
    return m ? Number(m[1]) : 0;
  } catch (_) {
    return 0;
  }
}

let subClient = null; // adapterin abunə bağlantısı (changeRelay də bunu işlədir)
let adapterReady = Promise.resolve(false);
const subscriber = async () => { await adapterReady; return subClient; };

async function attachRedisAdapter(io) {
  // Ayrıca REDIS_SOCKET_URL verilibsə adapter həmin Redis-i işlədir (pub/sub yükü əsas Redis-dən ayrılır)
  const url = require('../utils/redis').urlFor('socket');
  if (!/^rediss?:\/\//i.test(url)) return false;
  try {
    // eslint-disable-next-line global-require
    const { createAdapter, createShardedAdapter } = require('@socket.io/redis-adapter');
    // eslint-disable-next-line global-require
    const { createClient } = require('redis');
    const tls = url.startsWith('rediss://') ? { tls: true, rejectUnauthorized: process.env.REDIS_TLS_INSECURE !== 'true' } : {};
    // AUDIT FIX: ClusterAdapter.broadcast() lokal socket-lərə çatdırmadan ƏVVƏL SPUBLISH-i await edir. node-redis
    // bağlantı yoxdursa əmri "offline queue"-da Redis qayıdana qədər saxlayır → Redis dayananda HEÇ BİR real-time
    // hadisə (təklif, status, sürücü mövqeyi) hətta eyni serverdəki socket-lərə də çatmırdı (test: 20 san Redis
    // dayanması → təklif P99 20 san). disableOfflineQueue: publish dərhal xəta verir, adapter onu tutur və lokal
    // çatdırma gecikmədən davam edir (digər instansiyalar dayanma müddətində hadisəni ala bilməz — qaçılmazdır).
    // Abunə (sub) klientində offline queue saxlanılır: dayanma zamanı otağa qoşulan socket-in abunəsi itməsin.
    const pub = createClient({ url, socket: tls, disableOfflineQueue: true });
    const sub = pub.duplicate({ disableOfflineQueue: false });
    pub.on('error', (e) => console.error('[ws] redis pub', e && e.message));
    sub.on('error', (e) => console.error('[ws] redis sub', e && e.message));
    await Promise.all([pub.connect(), sub.connect()]);
    const wantSharded = process.env.SOCKET_ADAPTER !== 'classic' && typeof createShardedAdapter === 'function';
    const major = wantSharded ? await redisMajorVersion(pub) : 0;
    if (wantSharded && major >= 7) {
      io.adapter(createShardedAdapter(pub, sub, { subscriptionMode: 'dynamic' }));
      console.log('[ws] Redis SHARDED adapter aktivdir (çox instansiya rejimi)');
    } else {
      if (wantSharded) console.warn(`[ws] Redis ${major || '?'} sharded pub/sub dəstəkləmir (7+ lazımdır): klassik adapter`);
      io.adapter(createAdapter(pub, sub));
      console.log('[ws] Redis adapter aktivdir (çox instansiya rejimi)');
    }
    subClient = sub;
    return true;
  } catch (e) {
    console.error('[ws] Redis adapter qoşulmadı, tək instansiya rejimi:', e && e.message);
    return false;
  }
}

function attachWebsocket(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: config.corsOrigin, credentials: true },
    maxHttpBufferSize: 100_000, // böyük payload ilə yaddaş doldurma hücumunun qarşısı
    pingInterval: 10_000,
    pingTimeout: 10_000,
    // Aşırı yük qoruması (utils/overload): limit dolanda yeni bağlantı upgrade səviyyəsində rədd olunur; klient
    // bunu adi bağlantı xətası kimi görüb öz backoff-u ilə yenidən cəhd edir (köhnə tətbiq versiyaları da).
    allowRequest: (req, cb) => {
      const open = io && io.engine ? io.engine.clientsCount : 0;
      cb(null, overload.allowSocket(req, open, evictOne));
    },
  });

  setIo(io);

  // Limit dolu olanda prioritetli bağlantıya (sürücü / aktiv sifariş) yer açmaq üçün çıxarıla bilən soketlər:
  // aktiv sifarişi olmayan, sadəcə xəritəyə baxan müştərilər. Transport bağlanır (socket.conn.close): tətbiq bunu
  // adi qırılma kimi görür və öz backoff-u ilə yenidən qoşulur — yer açılanda geri gəlir.
  const evictable = new Set();
  function evictOne() {
    for (const s of evictable) {
      evictable.delete(s);
      if (s.connected) {
        try { s.conn.close(); } catch (_) { /* */ }
        return true;
      }
    }
    return false;
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token;
      if (!token) return next(new Error('UNAUTHORIZED'));
      const payload = require('../utils/jwtKeys').verifyAccess(token);
      // Yalnız soketdə lazım olan sahələr, lean: hər açıq soket tam mongoose sənədini (parol hash-i daxil) yaddaşda
      // saxlamasın; deploy-dan sonra minlərlə tətbiq eyni anda yenidən qoşulanda baza / yaddaş yükü azalır.
      const user = await User.findById(payload.sub)
        .select('_id role isActive activeSessionId adminCityId firstName lastName phone')
        .lean();
      if (!user || !user.isActive) return next(new Error('UNAUTHORIZED'));
      // Bir hesab = bir cihaz: köhnə cihazın soketi qəbul edilmir (tətbiq SESSION_REPLACED görüb çıxış edir)
      if (sessionMismatch(user, payload.sid)) return next(new Error(sessionMismatchError(user).code));
      socket.data.sid = payload.sid || null;
      socket.data.exp = payload.exp || null;
      socket.user = user;
      next();
    } catch (e) {
      // DİQQƏT (audit): baza əlçatmaz olanda da UNAUTHORIZED saxlanılır. socket.io middleware rədd etdikdən sonra
      // klient ÖZÜ yenidən qoşulmur; yayımlanmış tətbiqlər yalnız UNAUTHORIZED-da token yeniləyib connect() çağırır.
      // Başqa kod qaytarılsa socket qısa DB kəsintisindən sonra "ölü" qalardı (sürücü tətbiqi 5 san REST polling-ə
      // keçir). Növbəti tətbiq versiyası TEMPORARILY_UNAVAILABLE-ı backoff ilə emal edəndən sonra dəyişdirilə bilər.
      next(new Error('UNAUTHORIZED'));
    }
  });

  // Hadisə handler-ləri async-dir: tutulmamış rejection Node 15+-da bütün prosesi dayandırır.
  // Hamısı bu sarğı ilə qorunur.
  const safe = (fn) => async (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
    try {
      await fn(...args);
    } catch (e) {
      if (!(e && e.status && e.status < 500)) console.error('[ws] handler error', e && e.stack ? e.stack : e);
      if (cb) cb({ error: e && e.code ? e.code : 'INTERNAL_ERROR' });
    }
  };

  // AUDIT: HTTP-dəki ümumi limit (300/dəq) soket hadisələrinə şamil olunmur. Hər hadisə növü üçün soket başına
  // minimum interval: bir hesabın sonsuz döngüdə göndərdiyi hadisələr bazanı / push-u yükləməsin.
  const tooSoon = (socket, key, ms) => {
    const now = Date.now();
    const k = `rl_${key}`;
    if (socket.data[k] && now - socket.data[k] < ms) return true;
    socket.data[k] = now;
    return false;
  };

  io.on('connection', async (socket) => {
    const user = socket.user;
    // Açıq soket vaxtaşırı yoxlanılır: hesab bloklanıb / silinib / başqa cihazdan daxil olunubsa bağlantı qırılır.
    // (Əvvəl token vaxtı bitəndə HƏR soket bağlanırdı: socket.io müştərisi "io server disconnect"dən sonra özü
    // yenidən qoşulmadığı üçün köhnə sürücü tətbiqləri 15 dəqiqədən bir canlı hadisələri itirirdi.)
    const revalidate = setInterval(async () => {
      try {
        const fresh = await User.findById(user._id).select('isActive role activeSessionId').lean();
        if (!fresh || !fresh.isActive) {
          socket.emit(fresh && fresh.role === 'CUSTOMER' ? 'account_blocked' : 'session_ended', {});
          setTimeout(() => socket.disconnect(true), 300);
          return;
        }
        if (sessionMismatch(fresh, socket.data.sid)) {
          socket.emit('session_replaced', {});
          setTimeout(() => socket.disconnect(true), 300);
        }
      } catch (_) { /* baza müvəqqəti əlçatan deyil: növbəti yoxlamada */ }
    }, REVALIDATE_MS + Math.floor(Math.random() * 30_000));
    if (revalidate.unref) revalidate.unref();
    socket.on('disconnect', (reason) => {
      require('../services/capacity.service').noteDrop(reason);
      clearInterval(revalidate);
      evictable.delete(socket);
    });
    const q = (socket.handshake && socket.handshake.query) || {};
    if (user.role === 'CUSTOMER' && q.p !== '1') evictable.add(socket);

    socket.on('join_order', safe(async (orderId, cb) => {
      evictable.delete(socket); // aktiv sifarişi var: artıq yer açmaq üçün çıxarılmır
      const reply = typeof cb === 'function' ? cb : () => {};
      if (tooSoon(socket, 'join', 200)) return reply({ error: 'TOO_MANY_REQUESTS' });
      // Səhv id (CastError) əvvəl 500 kimi loglanırdı
      if (!mongoose.isValidObjectId(String(orderId || ''))) return reply({ error: 'ORDER_NOT_FOUND' });
      const order = await Order.findById(orderId);
      if (!order) return reply({ error: 'ORDER_NOT_FOUND' });
      if (user.role === 'CUSTOMER') {
        const c = await Customer.findOne({ userId: user._id });
        if (!c || String(order.customerId) !== String(c._id)) return reply({ error: 'FORBIDDEN' });
      } else if (user.role === 'DRIVER') {
        const d = await Driver.findOne({ userId: user._id });
        if (!d || String(order.driverId) !== String(d._id)) return reply({ error: 'FORBIDDEN' });
      } else if (user.role === 'ADMIN') {
        // AUDIT: regional admin əvvəl İSTƏNİLƏN şəhərin sifariş otağına qoşulub canlı konumu görə bilirdi (REST-də
        // loadOrderInScope bunu bağlayır). Eyni qayda burada da tətbiq olunur.
        if (user.adminCityId) {
          try {
            await loadOrderInScope({ user, query: {} }, orderId);
          } catch (_) {
            return reply({ error: 'ORDER_NOT_FOUND' });
          }
        }
      } else {
        return reply({ error: 'FORBIDDEN' });
      }
      socket.join(`order:${orderId}`);
      reply({ ok: true, status: order.status });
      // Müştəri (yenidən) qoşuldu: sürücünün son konumu və naviqasiya marşrutu dərhal — növbəti GPS ölçməsini gözləmədən
      if (user.role !== 'DRIVER') {
        locationService.lastLocationPayload(order)
          .then((p) => { if (p && socket.connected) socket.emit('driver_location_updated', p); })
          .catch(() => {});
        if (order.driverId && !['COMPLETED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(order.status)) {
          driverRoute.load(order._id)
            .then((r) => { if (r && socket.connected) socket.emit('driver_route_updated', { orderId: order._id, ...r }); })
            .catch(() => {});
        }
      }
    }));

    socket.on('driver_location_update', safe(async (payload, cb) => {
      if (user.role !== 'DRIVER') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN', status: 403 });
      const now = Date.now();
      if (socket.data.locAt && now - socket.data.locAt < LOCATION_MIN_INTERVAL_MS) {
        return typeof cb === 'function' && cb({ ok: true, throttled: true });
      }
      socket.data.locAt = now;
      // Ən sıx hadisədir (hər onlayn sürücü 8–15 san-dən bir): yalnız lazım olan sahələr, lean (mongoose sənədi
      // qurulmur — CPU və yaddaş qənaəti). Bütün yazılar location.service-də atomik updateOne ilədir.
      // Keş (hotCache): sürücünün sifarişi / onlayn vəziyyəti dəyişəndə Mongo dəyişiklik axını ilə bütün
      // serverlərdə dərhal silinir. Axın işləmirsə və ya Redis yoxdursa birbaşa Mongo-dan oxunur.
      const d = await hotCache.driverForLocation(user._id);
      await locationService.updateDriverLocation(d, payload);
      if (typeof cb === 'function') cb({ ok: true });
    }));

    // Sürücünün naviqasiya marşrutu (polyline) — sərnişin xəritəsi tam sürücünün getdiyi xətti göstərir
    // (bax: services/driverRoute.service.js). Yalnız marşrut dəyişəndə gəlir; ən tez 1.5 san-dən bir.
    socket.on('driver_route_update', safe(async (payload, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      if (user.role !== 'DRIVER') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN', status: 403 });
      if (tooSoon(socket, 'droute', 1500)) return reply({ ok: true, throttled: true });
      const orderId = String((payload && payload.orderId) || '');
      if (!mongoose.isValidObjectId(orderId)) return reply({ error: 'ORDER_NOT_FOUND' });
      const data = driverRoute.sanitize(payload);
      if (!data) return reply({ error: 'VALIDATION_ERROR' });
      const d = await hotCache.driverForLocation(user._id);
      if (!d || String(d.currentOrderId || '') !== orderId) return reply({ error: 'FORBIDDEN' });
      const order = await hotCache.orderForLocation(orderId);
      if (!order || String(order.driverId || '') !== String(d._id) || ['COMPLETED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(order.status)) {
        return reply({ error: 'FORBIDDEN' });
      }
      const out = { ...data, at: Date.now() };
      await driverRoute.save(orderId, out);
      realtime.toCustomerAndOrder(order.customerId, orderId, 'driver_route_updated', { orderId, status: order.status, ...out });
      return reply({ ok: true });
    }));

    // Sərnişin ekranı açılanda son marşrutu özü istəyir (join_order-dan gələn hadisə ekran dinləməyə başlamazdan
    // əvvəl çata bilər). Sahiblik keşdən yoxlanılır (sifariş: hotCache, sərnişin: soketdə saxlanılan id).
    socket.on('driver_route_get', safe(async (orderId, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      if (user.role !== 'CUSTOMER') return reply({ error: 'FORBIDDEN' });
      if (tooSoon(socket, 'droute_get', 1000)) return reply({ error: 'TOO_MANY_REQUESTS' });
      const id = String(orderId || '');
      if (!mongoose.isValidObjectId(id)) return reply({ error: 'ORDER_NOT_FOUND' });
      if (!socket.data.customerId) {
        const found = await Customer.findOne({ userId: user._id }).select('_id').lean();
        socket.data.customerId = found ? found._id : null;
      }
      const order = await hotCache.orderForLocation(id);
      if (!order || !socket.data.customerId || String(order.customerId) !== String(socket.data.customerId)) {
        return reply({ error: 'FORBIDDEN' });
      }
      const r = await driverRoute.load(id);
      return reply(r ? { ok: true, route: { orderId: id, ...r } } : { ok: true, route: null });
    }));

    socket.on('customer_location_update', safe(async (payload, cb) => {
      if (user.role !== 'CUSTOMER') throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN', status: 403 });
      // AUDIT: limitsiz idi — bir soket saniyədə yüzlərlə Mongo yazısı edə və digərlərinin konum yazı növbəsini
      // (boundedWrite) doldura bilərdi. Sərnişin konumu üçün saniyədə 1 kifayətdir; artıq olanlar sakitcə atılır.
      if (tooSoon(socket, 'cloc', 1000)) return typeof cb === 'function' && cb({ ok: true, throttled: true });
      if (!socket.data.customerId) {
        const found = await Customer.findOne({ userId: user._id }).select('_id').lean();
        socket.data.customerId = found ? found._id : null;
      }
      const c = socket.data.customerId ? { _id: socket.data.customerId } : null;
      await locationService.updateCustomerLocation(c, payload);
      if (typeof cb === 'function') cb({ ok: true });
    }));

    // Müştəri xəritəsində yaxınlıqdakı boş sürücülər. Client hər ~10 san təkrar göndərir.
    socket.on('subscribe_nearby', async (payload) => {
      try {
        if (user.role !== 'CUSTOMER') return;
        const now = Date.now();
        if (socket.data.nearbyAt && now - socket.data.nearbyAt < 400) return;
        socket.data.nearbyAt = now;
        // Yeni tətbiq: xana otağına abunə, sonrakı yeniləmələri server özü göndərir (bax: nearbyPush.js)
        if (payload && payload.push === true) {
          await nearbyPush.subscribe(socket, payload);
          return;
        }
        const drivers = await locationService.findNearbyDrivers(payload || {});
        socket.emit('nearby_drivers', { drivers });
      } catch (e) {
        socket.emit('nearby_drivers', { drivers: [] });
      }
    });

    socket.on('unsubscribe_nearby', () => nearbyPush.unsubscribe(socket));

    socket.on('message_send', safe(async (payload, cb) => {
      // AUDIT: limitsiz idi (hər mesaj = DB yazısı + qarşı tərəfə bildiriş). İnsan 250 ms-dən tez yazmır.
      if (tooSoon(socket, 'msg', 250)) {
        if (typeof cb === 'function') cb({ error: 'TOO_MANY_REQUESTS' });
        return;
      }
      // Alıcı serverdə təyin olunur; göndərən sifarişin iştirakçısı olmalıdır (chat.service yoxlayır).
      const row = await chatService.sendMessage({
        orderId: payload && payload.orderId, senderUser: user,
        message: payload && payload.message, clientMessageId: payload && payload.clientMessageId,
      });
      if (typeof cb === 'function') cb({ ok: true, message: row });
    }));

    // Otaqlara qoşulma (DB sorğuları) handler-lər qeydiyyatdan KEÇDİKDƏN sonra: əks halda bağlantıdan dərhal sonra
    // gələn ilk hadisələr (driver_location_update, subscribe_nearby) await müddətində itirdi və ack gəlmirdi.
    try {
      socket.join(`${user.role.toLowerCase()}:${user._id}`);
      if (user.role === 'CUSTOMER') {
        const c = await Customer.findOne({ userId: user._id });
        if (c) socket.join(`customer:${c._id}`);
        // Ümumi yayım otağı (məs. yeni tətbiq versiyası)
        socket.join('customers');
      }
      if (user.role === 'DRIVER') {
        const d = await Driver.findOne({ userId: user._id });
        if (d) {
          socket.join(`driver:${d._id}`);
          // Ümumi yayım otaqları: tətbiq versiyası, yeniliklərin dəyişməsi/silinməsi
          socket.join('drivers');
          if (d.cityId) socket.join(`drivers:city:${d.cityId}`);
          // Bağlantı qopub bərpa olubsa: vaxtı bitməmiş təklif itməsin.
          const pending = await dispatchService.getPendingOfferForDriver(d);
          if (pending) socket.emit('new_order', pending);
        }
      }
      if (user.role === 'ADMIN') {
        // Baş admin bütün hadisələri, regional admin yalnız öz şəhərininkiləri alır
        if (user.adminCityId) socket.join(`admin:city:${user.adminCityId}`);
        else socket.join('admin:operations');
        // Bütün adminlərə aid hadisələr (məs. ümumi xəbər)
        socket.join('admin:all');
      }
    } catch (e) {
      console.error('[ws] connection setup failed', e);
    }
  });

  adapterReady = attachRedisAdapter(io).catch(() => false);
  nearbyPush.start(io);
  return io;
}

module.exports = { attachWebsocket, attachRedisAdapter, subscriber };
