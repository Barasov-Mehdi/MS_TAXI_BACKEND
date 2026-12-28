const mongoose = require('mongoose');

/**
 * Sponsorlu (reklamlı) məkan: müştəri xəritəsində logo + rəngli bina kimi göstərilir (ödənişli müddət ərzində).
 *  location  — binanın / məkanın nöqtəsi (bina tətbiqdə bu nöqtədən xəritənin bina qatından tapılır)
 *  entrance  — (istəyə bağlı) giriş / ön cəbhə: lövhə burada dayanır; yoxdursa location
 *  footprint — (istəyə bağlı) binanın yalnız bir hissəsi (məs. ticarət mərkəzində mağaza) — adminin çəkdiyi kontur;
 *              yoxdursa bütöv bina avtomatik tapılır
 *  rotation  — dam loqosunun bucağı (dərəcə, şimaldan saat əqrəbi istiqamətində), dama uyğunlaşdırmaq üçün
 *  heightBoost — 3D-də bina qonşulardan bu qədər (m) hündür çəkilir
 *  startAt / endAt — ödənişli müddət: bu aralıqdan kənarda tətbiqə göndərilmir (avtomatik)
 */
const pointSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], required: true }, // [lng, lat]
  },
  { _id: false }
);

const sponsoredPlaceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    logoUrl: { type: String, default: '', maxlength: 500 }, // boş ola bilər (yalnız ad göstərilirsə)
    brandColor: { type: String, required: true, match: /^#[0-9a-fA-F]{6}$/ },
    location: { type: pointSchema, required: true },
    entrance: { type: pointSchema, default: undefined },
    footprint: {
      type: { type: String, enum: ['Polygon'], default: undefined },
      coordinates: { type: [[[Number]]], default: undefined },
    },
    rotation: { type: Number, default: 0, min: 0, max: 359 },
    heightBoost: { type: Number, default: 3, min: 0, max: 30 },
    logoSizeM: { type: Number, default: 0, min: 0, max: 60 }, // 0 — avtomatik (binanın ölçüsünə görə)
    logoAspect: { type: Number, default: 1, min: 0.1, max: 10 }, // loqonun eni / hündürlüyü (avtomatik ölçü üçün)
    logoLight: { type: Boolean, default: null }, // ağ / açıq loqo: kartda tünd fonda göstərilir (null — bilinmir)
    tint: { type: String, enum: ['brand', 'none'], default: 'brand' }, // bina markanın rəngində və ya xəritədəki kimi
    // Nə göstərilsin (hər məkan üçün ayrıca, heç biri məcburi deyil):
    //   dam: loqo (showRoof) və / və ya ad (roofName); giriş: loqo (showSign) və / və ya ad (signName); uzaqdan nişan
    // Loqo + ad birlikdə olanda ad loqonun sağında.
    showRoof: { type: Boolean, default: true },
    roofName: { type: Boolean, default: false },
    showSign: { type: Boolean, default: true },
    signName: { type: Boolean, default: true },
    showPin: { type: Boolean, default: true },
    // 3D divar lövhəsi (real mağaza lövhəsi kimi): girişə ən yaxın divarda. wallArt — admin paneldə loqodan / addan
    // hazırlanmış sadə şəkil (düzbucaqlılar, bax: services/sponsoredPlace.service.js WALL_ART_RE)
    wallSign: { type: Boolean, default: false },
    wallArt: { type: String, default: '', maxlength: 9000 },
    wallText: { type: Boolean, default: true }, // yalnız admin formu üçün: adı da yazılsın
    wallPlate: { type: String, enum: ['white', 'brand', 'none'], default: 'white' },
    wallSides: { type: Number, enum: [1, 2, 4], default: 1 }, // neçə divarda (1 — girişdəki)
    wallWidthM: { type: Number, default: 0, min: 0, max: 40 }, // 0 — avtomatik
    wallBottomM: { type: Number, default: 0, min: 0, max: 100 }, // lövhənin aşağı kənarı; 0 — avtomatik (damın altında)
    address: { type: String, default: '', maxlength: 160 },
    hours: { type: String, default: '', maxlength: 200 },
    phone: { type: String, default: '', maxlength: 30 },
    priority: { type: Number, default: 0, min: 0, max: 100 },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    active: { type: Boolean, default: true },
    note: { type: String, default: '', maxlength: 300 }, // daxili qeyd (müqavilə, əlaqə) — tətbiqə getmir
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

sponsoredPlaceSchema.index({ location: '2dsphere' });
sponsoredPlaceSchema.index({ active: 1, endAt: 1, startAt: 1 });

module.exports = mongoose.model('SponsoredPlace', sponsoredPlaceSchema);
