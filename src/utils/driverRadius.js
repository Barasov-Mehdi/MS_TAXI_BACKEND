/**
 * Sürücünün işləyən radiusu: admin həddləri [minDriverRadius, maxDriverRadius] arasında.
 * Köhnə sənədlərdə 500 m (və ya 45 km) qala bilər: axtarış və tətbiq həmişə bu dəyəri istifadə edir.
 * Saf funksiyalar (bazaya / settings.service-ə bağlı deyil): settings obyekti çağıran tərəfdən verilir.
 */
const FALLBACK = { min: 1500, max: 5000, def: 2000 };

function radiusLimits(settings = {}) {
  const max = Number(settings.maxDriverRadius) || FALLBACK.max;
  const min = Math.min(Number(settings.minDriverRadius) || FALLBACK.min, max);
  return { min, max };
}

function effectiveDriverRadius(radiusMeters, settings = {}) {
  const { min, max } = radiusLimits(settings);
  const r = Number(radiusMeters) || Number(settings.defaultDriverRadius) || FALLBACK.def;
  return Math.min(max, Math.max(min, r));
}

module.exports = { radiusLimits, effectiveDriverRadius };
