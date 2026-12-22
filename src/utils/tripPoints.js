/**
 * Sifariş nöqtələrinin yoxlanması — səhv koordinatlı sifariş bazaya düşməsin (tətbiq, planlı sifariş, marşrut dəyişməsi).
 *
 *  - Boş dəyər: əvvəl Number(null) və Number('') = 0 olduğu üçün {lat: null, lng: null} "etibarlı" sayılırdı və sifariş
 *    (0, 0) nöqtəsinə (Afrika sahili) yaranırdı.
 *  - Xidmət ərazisi: enlik / uzunluq yerini dəyişəndə (47.1, 40.4) nöqtə dünyada mövcuddur, amma Azərbaycanda deyil.
 *    SERVICE_BOUNDS="minLat,minLng,maxLat,maxLng" ilə dəyişdirilir, SERVICE_BOUNDS=off söndürür.
 *  - Götürülmə = təyinat: ardıcıl iki nöqtə MIN_LEG_M-dən yaxındırsa sifariş yaradılmır.
 */
const { AppError } = require('./errors');
const { haversineMeters } = require('./geo');

const AZERBAIJAN = [38.2, 44.5, 42.1, 51.2];
const MIN_LEG_M = Number(process.env.MIN_TRIP_LEG_M || 30);

function serviceBounds() {
  const raw = String(process.env.SERVICE_BOUNDS || '').trim();
  if (/^off$/i.test(raw)) return null;
  const v = raw.split(',').map(Number);
  return raw && v.length === 4 && v.every(Number.isFinite) ? v : AZERBAIJAN;
}

const num = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN);

/** { lat, lng } və ya xəta (INVALID_POINTS / OUT_OF_SERVICE_AREA). */
function tripPoint(p) {
  const lat = num(p && p.lat);
  const lng = num(p && p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    throw new AppError('INVALID_POINTS', 'Ünvanın koordinatı düzgün deyil', 400);
  }
  const b = serviceBounds();
  if (b && (lat < b[0] || lng < b[1] || lat > b[2] || lng > b[3])) {
    throw new AppError('OUT_OF_SERVICE_AREA', 'Bu ünvan xidmət ərazimizdən kənardadır', 400);
  }
  return { lat, lng };
}

/** Ardıcıl iki nöqtə eyni yerdirsə xəta (məs. götürülmə ilə təyinat). A → B → A gediş-gəlişi icazəlidir. */
function assertDistinctLegs(points) {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (haversineMeters(a.lat, a.lng, b.lat, b.lng) < MIN_LEG_M) {
      throw new AppError('SAME_POINTS', 'Götürülmə yeri ilə təyinat eynidir', 400);
    }
  }
}

module.exports = { tripPoint, assertDistinctLegs, MIN_LEG_M };
