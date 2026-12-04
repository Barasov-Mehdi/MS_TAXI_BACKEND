const mongoose = require('mongoose');

const customerSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] },
    },
    locationUpdatedAt: { type: Date, default: null },
    defaultPaymentMethod: { type: String, enum: ['CASH', 'CARD', 'WALLET'], default: 'CASH' },
    // Müştəri tətbiqinin interfeys dili: push bildirişləri bu dildə göndərilir
    language: { type: String, enum: ['az', 'ru', 'en', 'tr'], default: 'az' },
    // Müştərinin öz seçimi: hər səfərdə PIN (sürücü PIN-i daxil etmədən səfəri başlada bilməz). Tətbiqdə Ayarlar → Səfər PIN-i
    tripPinEnabled: { type: Boolean, default: false },
    // FCM cihaz tokeni: tətbiq bağlı olanda sifariş bildirişləri (select:false - API cavablarına düşmür)
    fcmToken: { type: String, default: null, select: false },
    fcmTokenUpdatedAt: { type: Date, default: null },
    // Cihazdakı tətbiq versiyası: köhnə versiyalı müştərilərə "Yeni versiya" bildirişi üçün
    appVersionCode: { type: Number, default: null, index: true },
    appVersionName: { type: String, default: null },
    // Cihazın platforması (android / ios): yeniləmə bildirişi yalnız həmin platformanın versiyasına görə göndərilir
    appPlatform: { type: String, enum: ['android', 'ios', null], default: null },
    // "Yeniliklər" bölməsinə son baxış vaxtı (oxunmamış sayı bundan sonrakı elanlardır)
    newsSeenAt: { type: Date, default: null },
    // Müştəri hesabını özü silib (customerAccount.service): şəxsi məlumatlar təmizlənib, hesab bağlıdır
    deletedAt: { type: Date, default: null, index: true },
    // Ödənilməmiş ləğv haqları (nağd): növbəti səfərin qiymətinə əlavə olunur, səfər bitəndə silinir
    pendingFees: [{
      orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
      driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
      amountMinor: Number,
      createdAt: { type: Date, default: Date.now },
      _id: false,
    }],
    // Sürücülərin sərnişinə verdiyi reytinq (sürücü təklifdə görür)
    ratingAvg: { type: Number, default: null },
    ratingCount: { type: Number, default: 0 },
    // "Dostunu dəvət et": şəxsi kod (ilk istəkdə yaradılır), kimin kodu ilə gəlib, mükafat verilibmi
    referralCode: { type: String, default: undefined },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    referralAppliedAt: { type: Date, default: null },
    referralRewardedAt: { type: Date, default: null },
    // Sifariş yaradılarkən qısa kilid: eyni anda iki sorğu iki aktiv sifariş yaratmasın
    orderLockAt: { type: Date, default: null, select: false },
  },
  { timestamps: true }
);

customerSchema.index({ location: '2dsphere' });
// FCM tokeni ilə axtarış (tətbiq hər açılanda eyni cihazın köhnə hesabdakı tokeni silinir): indekssiz bu sorğu
// bütün müştəri kolleksiyasını tarayırdı. sparse: tokeni olmayan sənədlər indeksə düşmür.
customerSchema.index({ fcmToken: 1 }, { sparse: true });
// Kütləvi bildirişlər (yeniləmə / yeniliklər) üçün: tokeni olan müştərilər _id sırası ilə səhifələnir
customerSchema.index({ appPlatform: 1, appVersionCode: 1 });
customerSchema.index({ referralCode: 1 }, { unique: true, sparse: true });
customerSchema.index({ referredBy: 1 }, { sparse: true });

module.exports = mongoose.model('Customer', customerSchema);
