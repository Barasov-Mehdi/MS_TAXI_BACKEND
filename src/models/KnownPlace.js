const mongoose = require('mongoose');

/**
 * Öz ünvan bazası: OpenStreetMap-dən köçürülmüş və admin tərəfindən əlavə edilmiş yerlər.
 * Müştəri axtarışı əvvəlcə burada aparılır (pulsuz), tapılmasa Mapbox-a gedir.
 *
 * Avtomatik evlər (source: auto): Microsoft bina konturları (ODbL) + OSM küçələri, nömrələr təxminidir.
 *
 * Qeyd: Mapbox / Google nəticələri BURAYA YAZILMIR — onların istifadə qaydaları nəticələri
 * saxlamağı qadağan edir. Yalnız OSM (ODbL lisenziyası, "© OpenStreetMap" göstərilməlidir) və admin məlumatı.
 */
const knownPlaceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 200 },
    // Alt sətir: "Zaqatala" / "Nizami küçəsi, Zaqatala"
    address: { type: String, default: '', maxlength: 300 },
    kind: {
      type: String,
      enum: ['city', 'village', 'district', 'street', 'address', 'poi'],
      default: 'poi',
    },
    // poi üçün: pharmacy, hospital, school, cafe ... (OSM teq dəyəri)
    category: { type: String, default: '', maxlength: 60 },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    // Ev nömrəsi ("12", "12A", "12/3") və küçə adı — xəritədə evin üstündə nömrə yazılır.
    // Yalnız nömrəsi bilinən yerlərdə olur (kind = address, bəzən poi).
    houseNumber: { type: String, default: undefined, maxlength: 200 }, // nömrə və ya qısa ad ("4 saylı məktəb") — 200-ə qədər
    street: { type: String, default: undefined, maxlength: 200 },
    // Evin ünvanı hissə-hissə (admin panel): "Zaqatala" / "Yuxarı Tala". Eyni adlı küçə başqa kənddə də ola bilər —
    // alt sətir (address) bunlardan qurulur: "Yuxarı Tala, Zaqatala", axtarışda da kənd adı ilə ayrılır.
    city: { type: String, default: undefined, maxlength: 100 },
    village: { type: String, default: undefined, maxlength: 100 },
    // Kim nömrələyib: 'village' — "Bütün kəndi bir kliklə" aləti (yenidən hesablananda dəyişə bilər)
    numberedBy: { type: String, enum: ['village', 'street'], default: undefined },
    // Axtarış üçün sadələşdirilmiş sözlər (ad + alternativ adlar + ünvan)
    tokens: { type: [String], default: [] },
    // osm: OpenStreetMap; admin: əl ilə; auto: scripts/import-houses-auto.js (bina konturları + təxmini nömrə)
    source: { type: String, enum: ['osm', 'admin', 'auto'], required: true },
    // Nömrə avtomatik verilib (rəsmi deyil). Admin düzəldəndə false olur.
    estimated: { type: Boolean, default: undefined },
    osmId: { type: String, default: undefined }, // "n123" / "w456" — təkrar importda yenilənir
    // Sıralama: böyük şəhər, məşhur məkan yuxarı çıxır; admin əl ilə artıra bilər
    rank: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    // Admin OSM yerini redaktə edib: növbəti importda üzərinə yazılmır və silinmir
    edited: { type: Boolean, default: false },
    importedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

knownPlaceSchema.index({ tokens: 1 });
// Axtarış: küçə / məkan / şəhər (rank > 0). Evlər (rank 0, bazanın çoxu) bu indeksə düşmür, ona görə kiçikdir
knownPlaceSchema.index({ tokens: 1, rank: -1 }, { partialFilterExpression: { rank: { $gt: 0 } } });
knownPlaceSchema.index({ kind: 1 }); // yaşayış yerlərinin siyahısı (reverse)
knownPlaceSchema.index({ location: '2dsphere' });
knownPlaceSchema.index({ osmId: 1 }, { unique: true, sparse: true });
knownPlaceSchema.index({ source: 1, importedAt: 1 });

module.exports = mongoose.model('KnownPlace', knownPlaceSchema);
