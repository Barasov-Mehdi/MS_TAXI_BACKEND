const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema(
  {
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', default: null, index: true },
    // Götürmə nöqtəsinə ən yaxın şəhər (regional ofis cavabsız sifarişləri də görsün)
    cityId: { type: mongoose.Schema.Types.ObjectId, ref: 'City', default: null, index: true },
    status: { type: String, required: true, index: true },
    pickup: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true },
    },
    destination: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true },
    },
    // Müştərinin göstərdiyi götürmə ünvanı (sürücü təklifində göstərilir)
    pickupAddress: { type: String, default: '' },
    pickupLabel: { type: String, default: '' },
    distanceMeters: { type: Number, required: true },
    durationMin: { type: Number, default: 0 },
    vehicleType: { type: String, default: 'basic' },
    // Aralıq və son dayanacaqlar (sonuncusu destination ilə eynidir)
    stops: [{ lat: Number, lng: Number, label: String, address: String, _id: false }],
    paymentMethod: { type: String, enum: ['CASH', 'CARD', 'WALLET'], default: 'CASH' },
    // Sifariş başqası üçün verilibsə: sürücü bu ad/nömrə ilə əlaqə saxlayır.
    passenger: {
      forOther: { type: Boolean, default: false },
      name: { type: String, default: '' },
      phone: { type: String, default: '' },
    },
    // Sərnişinin sürücüyə qeydi ("2-ci podyezd", "qapının qarşısında") və seçimlər (uşaq oturacağı, heyvan, baqaj)
    note: { type: String, default: '', maxlength: 200 },
    options: [{ type: String, enum: ['CHILD_SEAT', 'PET', 'LUGGAGE'] }],
    // Bahşiş (nağd): səfər bitməmiş sərnişin seçir, sürücü məbləğlə birlikdə alır. Komissiya tutulmur.
    tipMinor: { type: Number, default: 0, min: 0 },
    // Səfər PIN-i: sərnişin sürücüyə deyir, sürücü "Başlat" zamanı daxil edir (yanlış maşına minməyin qarşısı).
    // select:false — sürücüyə gedən heç bir cavaba/hadisəyə düşməsin; yalnız müştəri endpoint-ləri açıq seçir.
    startPin: { type: String, default: null, select: false },
    // Uşaq rejimi: valideyn uşağı üçün sifariş verir. PIN məcburidir (uşaq kodu sürücüyə deyir), sürücü "Uşaq sərnişin" görür.
    childMode: { type: Boolean, default: false },
    // Bu sifarişdə PIN məcburidirmi (uşaq rejimi və ya admin hamı üçün açıb) — sifariş yaradılanda qeyd olunur
    requirePin: { type: Boolean, default: false },
    pinAttempts: { type: Number, default: 0, select: false },
    promoCode: { type: String, default: null },
    promoUsageId: { type: mongoose.Schema.Types.ObjectId, ref: 'PromoUsage', default: null },
    pricingSnapshot: {
      pricingRuleId: mongoose.Schema.Types.ObjectId,
      pricingRuleVersion: Number,
      baseFareMinor: Number,
      distanceFareMinor: Number,
      timeFareMinor: Number,
      stopFareMinor: Number,
      vehicleType: String,
      waitingFareMinor: Number,
      discountMinor: Number,
      // Sifariş anındakı bölgə endirimi: sonra dəyişsə / bitsə də bu səfər üçün eyni qalır
      regionDiscount: {
        id: mongoose.Schema.Types.ObjectId,
        percent: Number,
        payer: String,
        amountMinor: Number,
      },
      // Endirimin platformanın ödədiyi hissəsi: səfər bitəndə sürücünün balansına yazılır
      platformDiscountMinor: Number,
      surgeMultiplier: Number,
      // Avtomatik tələb çarpanı (tarifin öz çarpanından ayrı): marşrut dəyişəndə / dayandırılanda eyni qalır
      demandMultiplier: Number,
      finalPriceMinor: Number,
      // Səfər yarıda dayandırılıbsa: ilkin (tam) qiymət burada saxlanılır, finalPriceMinor isə gedilən km qədərdir
      originalFinalPriceMinor: Number,
      // Əvvəlki sifarişlərdən qalan ləğv haqqı (nağd ödənişdə bu səfərə əlavə olunur, finalPriceMinor-a daxildir)
      cancellationDebtMinor: { type: Number, default: 0 },
      // Marşrut dəyişməsindən əvvəlki ilk qiymət (müştəriyə "əvvəl / indi" göstərmək üçün)
      initialFinalPriceMinor: Number,
      cancellationFeeMinor: Number,
    },
    // Bu səfərdə yığılan köhnə ləğv haqları: səfər bitəndə ilkin sürücüyə ötürülür
    collectedFees: [{
      orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
      driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
      amountMinor: Number,
      _id: false,
    }],
    // Müştəri ləğv edəndə tutulan haqq (sürücü gəlib çatıb və ya pulsuz ləğv müddəti keçib)
    cancellationFee: {
      amountMinor: { type: Number, default: 0 },
      driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', default: null },
      reason: { type: String, default: null }, // DRIVER_ARRIVED | LATE_CANCEL
    },
    // Sifariş zamanı marşrut dəyişiklikləri (Bolt kimi: təyinat dəyişir / dayanacaq əlavə olunur)
    routeChanges: [{
      at: Date,
      status: String,
      fromPriceMinor: Number,
      toPriceMinor: Number,
      traveledMeters: Number,
      distanceMeters: Number,
      stopCount: Number,
      _id: false,
    }],
    // Ardıcıl dispatch: sifariş eyni anda yalnız BİR sürücüyə təklif olunur.
    // offeredToDriverIds - artıq təklif olunmuş (qəbul etməmiş) sürücülərin siyahısı, təkrar təklif olunmur.
    offeredToDriverIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }],
    // Təklifi açıq-aşkar RƏDD edən sürücülər: bu sifarişə qaytarılmır. (Təklifi sadəcə qaçıran sürücülər
    // növbəti turda yenidən sınana bilər - məs. soket qopubsa.)
    rejectedDriverIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Driver' }],
    currentOfferDriverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', default: null },
    // Cari təklifin bitmə vaxtı (sürücüyə ayrılan müddətin sonu)
    offerExpiresAt: { type: Date, default: null },
    // Bu vaxta qədər heç bir sürücü qəbul etməsə, sifariş avtomatik ləğv olunur
    searchDeadlineAt: { type: Date, default: null },
    // Worker-in sifarişə növbəti dəfə nə vaxt baxacağı (təklifin bitməsi və ya sürücü tapılmadıqda təkrar cəhd)
    dispatchDueAt: { type: Date, default: null },
    // Çox instansiya rejimi: sifarişi hazırda emal edən serverin qısa müddətli kilidi (dispatch.service.claimDueOrder)
    dispatchClaimUntil: { type: Date, default: null },
    // Çox instansiya: sifarişin dispatch hissəsi (0..63). Hər server yalnız öz hissələrindəki sifarişlərə baxır
    // (utils/instances.partitionsFor). Köhnə sifarişlərdə null → 0-cı hissə sayılır.
    dispatchPartition: { type: Number, default: () => Math.floor(Math.random() * 64) },
    // Optimistic lock: eyni anda iki proseslərin sifarişi iki dəfə növbəti sürücüyə keçirməsinin qarşısını alır
    dispatchSeq: { type: Number, default: 0 },
    acceptedAt: Date,
    // Sürücü götürmə yerinə çatdı (gözləmə haqqı bundan sonra sayılır)
    arrivedAt: Date,
    startedAt: Date,
    completedAt: Date,
    cancelledAt: Date,
    cancelReason: String,
    cancelledBy: String,
    version: { type: Number, default: 0 },
    idempotencyKey: { type: String, default: null },
    commissionApplied: { type: Boolean, default: false },
    ratingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Rating', default: null },
    // Səfər zamanı GPS ilə ölçülən faktiki yol (metr): "Səfəri dayandır"da ödəniş buna görə hesablanır
    tripMeters: { type: Number, default: 0 },
    // Sürücü səfəri yarıda dayandırıb (maşın xarab oldu, qəza ...)
    stoppedEarly: {
      at: Date,
      reason: String,
      traveledMeters: Number,
      chargedMinor: Number,
      originalPriceMinor: Number,
      latitude: Number,
      longitude: Number,
    },
    // Dayandırılan səfərin davamı üçün avtomatik yaradılan yeni sifariş (və əksinə)
    continuedToOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    continuedFromOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    // Planlı (avtomatik) sifarişdən yaradılıbsa
    scheduledRideId: { type: mongoose.Schema.Types.ObjectId, ref: 'ScheduledRide', default: null },
    // Sürücü qəbul edib sonra ləğv edəndə sifariş növbəti sürücüyə ötürülür: neçə dəfə ötürüldüyü
    redispatchCount: { type: Number, default: 0 },
    // Yumşaq silmə: admin "sil" edəndə sənəd bazada qalır (sürücü statistikası/hesabatlar pozulmur)
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

orderSchema.index({ pickup: '2dsphere' });
orderSchema.index({ destination: '2dsphere' });
orderSchema.index({ customerId: 1, createdAt: -1 });
// Admin axtarışı: "başqası üçün sifariş" telefon nömrəsi (yalnız belə sifarişlər indeksə düşür)
orderSchema.index({ 'passenger.phone': 1, createdAt: -1 }, { partialFilterExpression: { 'passenger.forOther': true } });
orderSchema.index({ 'passenger.name': 1 }, { partialFilterExpression: { 'passenger.forOther': true } });
// "Aktiv sifariş varmı?" yoxlaması (hər yeni sifarişdə): əvvəl müştərinin BÜTÜN sifarişləri skan olunurdu
orderSchema.index({ customerId: 1, status: 1 });
orderSchema.index({ driverId: 1, status: 1 });
orderSchema.index({ status: 1, dispatchDueAt: 1 });
orderSchema.index({ status: 1, currentOfferDriverId: 1 });
// Sürücü profili: son 30 gündə neçə təklif aldığı (qəbul faizi)
orderSchema.index({ offeredToDriverIds: 1, createdAt: -1 });
// Admin: uşaq rejimli sifarişlər
orderSchema.index({ childMode: 1, createdAt: -1 }, { partialFilterExpression: { childMode: true } });
// ---- Milyonlarla sifariş üçün (admin paneli, hesabatlar, sürücü / şəhər tarixçəsi, isti zonalar) ----
// Bunlar olmadan admin statistikası və siyahısı hər açılışda bütün kolleksiyanı skan edirdi.
orderSchema.index({ createdAt: -1 });
orderSchema.index({ completedAt: -1 });
orderSchema.index({ cancelledAt: -1 });
orderSchema.index({ startedAt: -1 });
orderSchema.index({ cityId: 1, createdAt: -1 });
orderSchema.index({ driverId: 1, createdAt: -1 });
// Surge və isti zonalar: son N dəqiqənin sifarişləri + götürmə nöqtəsi (əvvəl bütün tarixçə üzrə coğrafi sorğu idi)
orderSchema.index({ createdAt: 1, pickup: '2dsphere' });
// Status + tarix: "bu gün cavabsız qalanlar" sayı və arxivləmə işi
orderSchema.index({ status: 1, createdAt: 1 });
// Eyni Idempotency-Key ilə paralel sorğular iki sifariş yarada bilməsin.
orderSchema.index(
  { customerId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

module.exports = mongoose.model('Order', orderSchema);
