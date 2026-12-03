/**
 * OpenStreetMap obyektlərini (node / way) öz ünvan bazası (KnownPlace) üçün yerlərə çevirir.
 * Təmiz funksiyalardır: faylı oxumaq və bazaya yazmaq scripts/import-osm.js-dədir.
 */
const { tokensOf, normalizeText } = require('./placeText');

// Azərbaycan (Naxçıvan daxil) təxmini sərhəd qutusu
const AZ_BBOX = { minLng: 44.7, minLat: 38.3, maxLng: 50.9, maxLat: 41.95 };
const inAz = (lat, lng) =>
  lat >= AZ_BBOX.minLat && lat <= AZ_BBOX.maxLat && lng >= AZ_BBOX.minLng && lng <= AZ_BBOX.maxLng;

const STREET_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'living_street', 'pedestrian', 'service', 'road',
]);

// place=* → növ və sıra
const PLACE_KIND = {
  city: { kind: 'city', rank: 15 },
  town: { kind: 'city', rank: 10 },
  village: { kind: 'village', rank: 4 },
  hamlet: { kind: 'village', rank: 2 },
  isolated_dwelling: { kind: 'village', rank: 1 },
  suburb: { kind: 'district', rank: 4 },
  quarter: { kind: 'district', rank: 3 },
  neighbourhood: { kind: 'district', rank: 3 },
  locality: { kind: 'district', rank: 1 },
};

// Məkan kateqoriyasının azərbaycanca adı: "aptek" yazanda adı "Zeytun" olan aptek də tapılsın
const CATEGORY_WORDS = {
  pharmacy: 'aptek apteka',
  hospital: 'xəstəxana',
  clinic: 'klinika poliklinika',
  doctors: 'həkim klinika',
  dentist: 'stomatologiya diş həkimi',
  school: 'məktəb',
  kindergarten: 'uşaq bağçası',
  university: 'universitet',
  college: 'kollec',
  bank: 'bank',
  atm: 'bankomat',
  fuel: 'yanacaq doldurma benzin',
  restaurant: 'restoran',
  cafe: 'kafe',
  fast_food: 'fastfud',
  bakery: 'çörək',
  supermarket: 'market supermarket',
  convenience: 'market mağaza',
  mall: 'ticarət mərkəzi',
  marketplace: 'bazar',
  place_of_worship: 'məscid',
  police: 'polis',
  post_office: 'poçt',
  bus_station: 'avtovağzal',
  station: 'vağzal',
  aerodrome: 'aeroport hava limanı',
  hotel: 'otel mehmanxana',
  guest_house: 'qonaq evi',
  park: 'park',
  stadium: 'stadion',
  sports_centre: 'idman mərkəzi',
  fitness_centre: 'idman zalı',
  townhall: 'icra hakimiyyəti bələdiyyə',
  courthouse: 'məhkəmə',
  library: 'kitabxana',
  museum: 'muzey',
  cinema: 'kinoteatr',
  theatre: 'teatr',
  car_wash: 'avtoyuma',
  car_repair: 'avtoservis',
  attraction: 'görməli yer',
};

const POI_RANK = { aerodrome: 10, station: 6, bus_station: 6, hospital: 6, mall: 6, marketplace: 5, university: 4 };
const POI_KEYS = ['amenity', 'shop', 'tourism', 'leisure', 'healthcare', 'office', 'craft', 'historic', 'aeroway', 'railway', 'public_transport'];
const POI_SKIP = new Set(['yes', 'no', 'bench', 'waste_basket', 'parking_space', 'bicycle_parking', 'toilets', 'vending_machine', 'platform', 'stop_position', 'rail', 'abandoned', 'disused', 'level_crossing', 'switch', 'buffer_stop', 'signal', 'crossing']);

function pickName(tags) {
  return (tags['name:az'] || tags.name || tags['name:en'] || tags['name:ru'] || '').trim();
}

function altNames(tags) {
  return ['name', 'name:az', 'name:en', 'name:ru', 'alt_name', 'old_name', 'official_name', 'short_name', 'int_name']
    .map((k) => tags[k])
    .filter(Boolean);
}

/**
 * Obyektin növü. null → bazaya düşmür.
 * @returns {{kind:string, category:string, rank:number}|null}
 */
function classify(tags, { isWay = false } = {}) {
  if (!tags) return null;
  const name = pickName(tags);

  if (tags.place && PLACE_KIND[tags.place] && name) {
    const base = PLACE_KIND[tags.place];
    const pop = Number(tags.population);
    const popBoost = Number.isFinite(pop) && pop > 0 ? Math.min(10, Math.round(Math.log10(pop))) : 0;
    return { kind: base.kind, category: tags.place, rank: base.rank + popBoost };
  }

  for (const key of POI_KEYS) {
    const v = tags[key];
    if (v && !POI_SKIP.has(v) && name) {
      return { kind: 'poi', category: v, rank: POI_RANK[v] || 2 };
    }
  }

  if (isWay && tags.highway && STREET_HIGHWAYS.has(tags.highway) && name) {
    const major = ['motorway', 'trunk', 'primary', 'secondary'].includes(tags.highway);
    return { kind: 'street', category: tags.highway, rank: major ? 3 : 1 };
  }

  // Ev ünvanı: şəhərdə addr:street, kənddə çox vaxt addr:place ("Car kəndi 12")
  if (tags['addr:housenumber'] && (tags['addr:street'] || tags['addr:place'])) {
    return { kind: 'address', category: '', rank: 0 };
  }

  // Adı olan bina (məs. "Biznes mərkəzi")
  if (tags.building && name && tags.building !== 'yes') {
    return { kind: 'poi', category: tags.building, rank: 1 };
  }
  if (tags.building === 'yes' && name) {
    return { kind: 'poi', category: 'building', rank: 1 };
  }
  return null;
}

/** Evin küçəsi; küçə yoxdursa kənd / qəsəbə (addr:place). */
function streetOf(tags) {
  return String(tags['addr:street'] || tags['addr:place'] || '').trim();
}

/** Ev nömrəsi: "12", "12A", "12/3". Çox uzun / qəribə dəyərlər atılır. */
function houseNumberOf(tags) {
  const v = String((tags && tags['addr:housenumber']) || '').trim();
  return v && v.length <= 20 ? v : '';
}

/**
 * Köhnə importda houseNumber sahəsi yoxdur: adın sonundakı nömrə götürülür.
 * "Nizami küçəsi 12" → "12", "Aptek, Nizami küçəsi 12A" → "12A", "Nizami küçəsi" → "".
 */
function houseNumberFromName(name) {
  const m = String(name || '').trim().match(/\s(\d{1,5}[A-Za-zА-Яа-яƏəÇçŞşÖöÜüĞğİı]?(?:[/-]\d{1,4}[A-Za-zА-Яа-я]?)?)$/);
  return m ? m[1] : '';
}

/** Sifarişin göstəriləcək adı: ünvan nöqtəsi üçün "Nizami küçəsi 12". */
function displayName(tags, kind) {
  if (kind === 'address') {
    const base = `${streetOf(tags)} ${tags['addr:housenumber']}`.trim();
    const name = pickName(tags);
    return name ? `${name}, ${base}` : base;
  }
  return pickName(tags);
}

// ------------------------------------------------------------ yaşayış məntəqəsi

// Yaşayış məntəqəsinin "təsir radiusu": nöqtə bu məsafədədirsə, ünvanda həmin ad yazılır
const SETTLEMENT_RADIUS_M = { city: 15000, town: 8000, village: 2500, hamlet: 1200, suburb: 2500, quarter: 1500, neighbourhood: 1200 };

function metersBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const CELL = 0.2; // ~20 km

/** Yaşayış məntəqələri üçün sadə şəbəkə indeksi. */
function buildSettlementIndex(settlements) {
  const grid = new Map();
  settlements.forEach((s) => {
    const key = `${Math.floor(s.lat / CELL)}:${Math.floor(s.lng / CELL)}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(s);
  });
  return grid;
}

/**
 * Nöqtəyə aid yaşayış məntəqələri: { local (məhəllə/kənd), city (şəhər) }.
 * Ən kiçik "nisbi məsafə" (məsafə / radius) seçilir.
 */
function nearestSettlements(grid, lat, lng) {
  const cy = Math.floor(lat / CELL);
  const cx = Math.floor(lng / CELL);
  let local = null;
  let city = null;
  let bestLocal = 1;
  let bestCity = 1;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const list = grid.get(`${cy + dy}:${cx + dx}`);
      if (!list) continue;
      list.forEach((s) => {
        const r = SETTLEMENT_RADIUS_M[s.place] || 2000;
        const rel = metersBetween(lat, lng, s.lat, s.lng) / r;
        if (rel >= 1) return;
        if (s.place === 'city' || s.place === 'town') {
          if (rel < bestCity) { bestCity = rel; city = s; }
        } else if (rel < bestLocal) {
          bestLocal = rel;
          local = s;
        }
      });
    }
  }
  return { local, city };
}

/** Alt sətir: "Nizami küçəsi, Zaqatala" / "Car, Zaqatala" / "Zaqatala". */
function buildAddress(feature, near) {
  const parts = [];
  const t = feature.tags || {};
  if (feature.kind === 'poi' && streetOf(t)) {
    parts.push(t['addr:housenumber'] ? `${streetOf(t)} ${t['addr:housenumber']}` : streetOf(t));
  }
  // Şəhərin özünə ünvan yazılmır; kənd / məhəllə üçün yalnız aid olduğu şəhər (yanındakı başqa kənd yox)
  if (feature.kind === 'city') return '';
  const settlementItself = feature.kind === 'village' || feature.kind === 'district';
  const localName = !settlementItself && near.local && near.local.name;
  const cityName = near.city && near.city.name;
  const own = normalizeText(feature.name);
  if (localName && normalizeText(localName) !== own) parts.push(localName);
  if (cityName && normalizeText(cityName) !== own && cityName !== localName) parts.push(cityName);
  if (!parts.length && t['addr:city'] && normalizeText(t['addr:city']) !== own) parts.push(t['addr:city']);
  return parts.join(', ');
}

/** Hazır KnownPlace sənədi (osmId ilə upsert üçün). */
function toKnownPlace(feature, address) {
  const t = feature.tags || {};
  const catWords = feature.kind === 'poi' ? CATEGORY_WORDS[feature.category] || '' : '';
  const houseNumber = houseNumberOf(t);
  const street = streetOf(t);
  return {
    osmId: feature.osmId,
    name: feature.name.slice(0, 200),
    address: address.slice(0, 300),
    kind: feature.kind,
    category: (feature.category || '').slice(0, 60),
    location: { type: 'Point', coordinates: [round6(feature.lng), round6(feature.lat)] },
    tokens: tokensOf(...altNames(t), feature.name, address, catWords, street).slice(0, 60),
    rank: feature.rank,
    // Xəritədə evin üstündə yazılan nömrə (yoxdursa sahə yazılmır)
    houseNumber: houseNumber || undefined,
    street: houseNumber && street ? street.slice(0, 200) : undefined,
  };
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Eyni adlı küçənin parçaları (OSM-də küçə onlarla hissədən ibarətdir) bir yerə yığılır: ad + ~2 km xana. */
function streetKey(name, lat, lng) {
  return `${normalizeText(name)}|${Math.round(lat / 0.02)}|${Math.round(lng / 0.02)}`;
}

module.exports = {
  AZ_BBOX,
  inAz,
  classify,
  displayName,
  pickName,
  buildSettlementIndex,
  nearestSettlements,
  buildAddress,
  toKnownPlace,
  streetKey,
  streetOf,
  houseNumberOf,
  houseNumberFromName,
  CATEGORY_WORDS,
};
