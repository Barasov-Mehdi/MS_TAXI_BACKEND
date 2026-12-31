const mongoose = require('mongoose');

const driverSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    // Sürücünün şəhəri (qeydiyyatda seçilir). Regional admin yalnız öz şəhərinin sürücülərini idarə edir.
    cityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', default: null, index: true },
    vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
    isOnline: { type: Boolean, default: false, index: true },
    isVerified: { type: Boolean, default: false, index: true },
    isActive: { type: Boolean, default: true, index: true },
    radiusMeters: { type: Number, default: 2000 },
    priority: { type: Number, default: 0 },
    ratingAvg: { type: Number, default: 5 },
    ratingCount: { type: Number, default: 0 },
    onlineSince: { type: Date, default: null },
    // Onlayn sessiya ≠ bağlantı (services/driverPresence.service.js): siqnal kəsiləndə yalnız bu sahə dolur, isOnline qalır
    connectionLostAt: { type: Date, default: null },
    // Niyə oflayndır: MANUAL | CONNECTION_LOST | ADMIN | DELETE_REQUEST. Yalnız CONNECTION_LOST avtomatik bərpa olunur.
    offlineReason: { type: String, default: null },
    autoOfflineAt: { type: Date, default: null },
    // Onlayn qalmağı unudan sürücü (services/driverIdle.service.js)
    offlineDetail: { type: String, default: null }, // MISSED_OFFERS | IDLE
    offlineDetailAt: { type: Date, default: null },
    lastActiveAt: { type: Date, default: null }, // tətbiqi açdı / cavab verdi / yerini dəyişdi
    idleWarnedAt: { type: Date, default: null }, // "Hələ işləyirsiniz?" göndərilib
    idleAnchor: { lat: { type: Number, default: null }, lng: { type: Number, default: null } },
    idleCheckApp: { type: Boolean, default: false }, // tətbiqin bu versiyası cavab verə bilir
    missedOfferOrderIds: [{ type: mongoose.Schema.Types.ObjectId }],
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] },
    },
    locationMeta: {
      accuracy: { type: Number, default: null },
      heading: { type: Number, default: null },
      speed: { type: Number, default: null },
      timestamp: { type: Date, default: null },
    },
    // Serverin "sürücü canlıdır" vaxtı (hər mesaj/heartbeat yeniləyir) - offline süpürgəsi bunu istifadə edir.
    locationUpdatedAt: { type: Date, default: null },
    // Koordinatın GPS tərəfindən həqiqətən ölçüldüyü vaxt (server saatı ilə). Sifariş uyğunlaşdırması bunu yoxlayır:
    // heartbeat köhnə koordinatı "təzə" göstərməsin.
    locationFixAt: { type: Date, default: null },
    currentOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    queuedOrderIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }],
    walletBalanceMinor: { type: Number, default: 0 },
    // Dispatch: sürücü eyni anda yalnız bir sifariş təklifi ala bilər (atomik kilid, özü bitir).
    offerOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    offerLockUntil: { type: Date, default: null },
    // FCM cihaz tokeni (arxa planda / ekran kilidli olanda təklifi tam ekran göstərmək üçün).
    // select:false - API cavablarında (məs. /drivers/me) sızmasın.
    fcmToken: { type: String, default: null, select: false },
    fcmTokenUpdatedAt: { type: Date, default: null },
    // Native cihaz tokeninin (scope=device) aktiv sessiya id-si. Yeni token alınanda / çıxışda dəyişir.
    deviceSessionId: { type: String, default: null, select: false },
    // Cihazdakı tətbiq versiyası (device-token ilə gəlir): köhnə versiyalı sürücülərə yeniləmə bildirişi üçün
    appVersionCode: { type: Number, default: null },
    appVersionName: { type: String, default: null },
    // Cihazın platforması (android / ios): yeniləmə bildirişi yalnız həmin platformanın versiyasına görə göndərilir
    appPlatform: { type: String, enum: ['android', 'ios', null], default: null },
    // "Yeniliklər" bölməsinə son baxış vaxtı (oxunmamış sayı bundan sonrakı xəbərlərdir)
    newsSeenAt: { type: Date, default: null },
    // Avadanlıq: yalnız uyğun sürücüyə həmin seçimli sifariş gəlir (CHILD_SEAT → uşaq oturacağı, PET → heyvan qəbul edir)
    equipment: [{ type: String, enum: ['CHILD_SEAT', 'PET'] }],
    // Avtomobil sinfi: yalnız admin təyin edir (services/vehicleClass.service.js). Sahə yoxdursa Standart sayılır.
    // premium → Premium və Standart sifarişlər; standard → yalnız Standart
    vehicleClass: { type: String, enum: ['standard', 'premium'], default: 'standard' },
    // "Evə gedirəm": yalnız bu nöqtəyə doğru aparan sifarişlər gəlir (gündə məhdud sayda)
    destinationFilter: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      address: { type: String, default: '' },
      setAt: { type: Date, default: null },
      // Filtr açılanda sürücünün hədəfə məsafəsi (m): evdə açılan filtr GPS qaydası ilə dərhal sönməsin
      startDistM: { type: Number, default: null },
    },
    destinationFilterUses: {
      day: { type: String, default: null }, // YYYY-MM-DD (Asia/Baku)
      count: { type: Number, default: 0 },
    },
    // Silinmiş sürücü (yumşaq silmə): siyahılarda görünmür, sifariş/qazanc tarixçəsi qalır
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

// Coğrafi indeks yalnız onlayn sürücülər üzrə: bütün sürücü coğrafi sorğuları (yaxın sürücülər, dispatch, surge)
// isOnline: true ilə gedir. Yük testi: köhnə { location: '2dsphere' } indeksi oflayn sürücüləri də skan edirdi
// (sorğu başına ~765 sənəd, ~190 ms) və 500 sürücü / 2 000 açıq tətbiqdə Mongo-nu tam doldururdu.
// Köhnə indeks `npm run indexes` (Procfile release) zamanı avtomatik silinir.
driverSchema.index({ isOnline: 1, location: '2dsphere' });
driverSchema.index({ isOnline: 1, isActive: 1, isVerified: 1 });
driverSchema.index({ isOnline: 1, locationUpdatedAt: 1 });
driverSchema.index({ isOnline: 1, locationFixAt: 1 });
driverSchema.index({ fcmToken: 1 }, { sparse: true });
// Yalnız Premium sürücülər üçün (partial): Standart sürücülərin yazılarına yük əlavə etmir
driverSchema.index(
  { vehicleClass: 1, isOnline: 1, location: '2dsphere' },
  { name: 'premium_online_location', partialFilterExpression: { vehicleClass: 'premium' } }
);

module.exports = mongoose.model('Driver', driverSchema);
