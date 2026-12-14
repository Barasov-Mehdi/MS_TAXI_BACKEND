/**
 * "Yaxınlıqdakı sürücülər" push rejimi üçün xəritə xanası (asılılıqsız — testlərdə də yüklənir).
 * Tətbiqin göndərdiyi mərkəzə uyğun xana (otaq açarı) və həmin xananın MƏRKƏZİ ilə sorğu parametrləri:
 * eyni xanadakı bütün tətbiqlər eyni nəticəni alır (location.service keşi də belə işləyir). Yanlış koordinat → null.
 */
function defaultKey(lat, lng, radius, withBusy) {
  const size = Number(process.env.NEARBY_CELL_DEG || 0.005);
  const cell = (v) => Math.round(v / size);
  return `${cell(lat)}:${cell(lng)}:${radius}:${withBusy ? 1 : 0}`;
}

function nearbyCell(args = {}, keyFn = defaultKey) {
  const lat = Number(args.latitude);
  const lng = Number(args.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const size = Number(process.env.NEARBY_CELL_DEG || 0.005);
  const radiusKey = Math.round((Number(args.radiusM) || 3000) / 500) * 500;
  const withBusy = args.includeBusy === true || args.includeBusy === 'true' || args.includeBusy === 1;
  const cLat = Math.round(lat / size) * size;
  const cLng = Math.round(lng / size) * size;
  return {
    key: keyFn(cLat, cLng, radiusKey, withBusy),
    args: { latitude: +cLat.toFixed(6), longitude: +cLng.toFixed(6), radiusM: radiusKey, includeBusy: withBusy },
  };
}

module.exports = { nearbyCell };
