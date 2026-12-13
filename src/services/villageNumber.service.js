/**
 * "Bütün kəndi bir kliklə nömrələ" (admin panel → Ev nömrələri).
 *
 * Admin kəndi seçir (ad + rayon, və ya xəritədə olduğu yer) → sistem:
 *   1) kəndin bütün binalarını götürür — serverdəki rayon faylı: OSM binaları + Microsoft bina konturları
 *      (bina kəndə aiddir, əgər ona ən yaxın yaşayış məntəqəsi bu kənddirsə — qonşu kəndin evləri qarışmır);
 *   2) kənddəki ADLI küçələri götürür (adsız cığırlar nəzərə alınmır — "Zilban kəndi, ev 17" səhvinin səbəbi idi);
 *   3) hər binanı küçədən maxDistanceM-ə qədər ən yaxın adlı küçəyə bağlayır;
 *   4) hər küçəni kənd mərkəzinə yaxın ucundan başlayaraq nömrələyir: sol tərəf tək 1, 3, 5…, sağ tərəf cüt 2, 4, 6…
 *      (və ya ardıcıl 1, 2, 3…);
 *   5) küçəyə yaxın olmayan evlər: nömrələnmir (standart) və ya kənd adı ilə ("Yuxarı Tala, ev 12").
 *
 * Toxunulmazlar: admin-in əl ilə yazdığı evlər, admin düzəltdiyi avtomatik evlər və OSM-də real nömrəsi olan binalar
 * — onların nömrələri "tutulmuş" sayılır (təkrar verilmir), həmin binalar yenidən nömrələnmir.
 *
 * apply: false → önbaxış (heç nə yazılmır); apply: true → kənd, küçə xətləri və evlər bazaya yazılır.
 */
const { KnownPlace, StreetLine } = require('../models');
const { AppError } = require('../utils/errors');
const { normalizeText, tokensOf } = require('../utils/placeText');
const knownPlaces = require('./knownPlace.service');
const localOsm = require('./localOsm.service');
const { normStreet } = require('./streetKey');
const houseAdmin = require('./houseAdmin.service');
const { mergeChains, orderChains, projectOnChains } = require('./streetRenumber.service');
const { yardSmall } = require('../utils/yardBuildings');

const AREA_R = { city: 6000, town: 4000, village: 2500, suburb: 1500, hamlet: 1200, neighbourhood: 1000, quarter: 1000, isolated_dwelling: 400 };
const SETTLEMENT_TYPES = new Set(Object.keys(AREA_R));
const DEFAULT_MAX_M = 60;
// Bu məsafədə əl ilə yazılmış ev varsa — bina artıq nömrələnib (admin damın kənarına da klikləyə bilər:
// binanın mərkəzindən 10+ m uzaq ola bilər — ikinci dəfə nömrələnməsin)
const NEAR_MANUAL_M = 12;
const PREVIEW_HOUSES = 6000;
// Həyətdəki kiçik tikili (köşk, kamelya, çardaq, tövlə): sahəsi bu həddən kiçikdir VƏ yaxınlıqda (YARD_M)
// ondan ən azı BIG_RATIO dəfə böyük bina (əsas ev) var → nömrələnmir
const DEFAULT_SMALL_M2 = 60;
const YARD_M = 30;
const BIG_RATIO = 2;

const metersPerDeg = (lat) => ({ kx: 111320 * Math.cos((lat * Math.PI) / 180), ky: 110540 });
const norm = (s) => normalizeText(s || '');
const nameMatch = (want, have) => {
  const w = norm(want).split(' ').filter(Boolean);
  const h = norm(have).split(' ');
  return w.length > 0 && w.every((x) => h.some((y) => y.startsWith(x) || x.startsWith(y)));
};

/** Kənd: ad (+ rayon) ilə və ya nöqtəyə görə. Bir neçə eyni adlı kənd → seçim siyahısı. */
async function resolveVillage({ village, city, lat, lng }) {
  const pt = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) ? { lat: Number(lat), lng: Number(lng) } : null;
  let name = String(village || '').trim();
  if (!name && pt) {
    const a = await localOsm.nearestArea(pt);
    name = a.village || a.city || '';
    if (!city) city = a.city;
  }
  if (!name) throw new AppError('VALIDATION_ERROR', 'Kəndin adını yazın və ya xəritəni kəndin üstünə gətirin', 400);
  let list = await localOsm.findPlaces((n) => nameMatch(name, n));
  list = list.filter((p) => !p.whole && SETTLEMENT_TYPES.has(p.place));
  if (city) {
    const byCity = list.filter((p) => nameMatch(city, p.district));
    if (byCity.length) list = byCity;
  }
  // Tam ad uyğunluğu üstündür ("Tala" yox, "Yuxarı Tala")
  const exact = list.filter((p) => norm(p.name) === norm(name));
  if (exact.length) list = exact;
  if (!list.length) {
    throw new AppError('VILLAGE_NOT_FOUND', `"${name}" adlı kənd / qəsəbə tapılmadı. Adı yoxlayın və ya xəritəni kəndə gətirin`, 404);
  }
  if (list.length > 1 && pt) {
    list.sort((a, b) => localOsm.metersBetween([pt.lng, pt.lat], [a.lng, a.lat]) - localOsm.metersBetween([pt.lng, pt.lat], [b.lng, b.lat]));
    return { place: list[0] };
  }
  if (list.length > 1) {
    return { choices: list.slice(0, 10).map((p) => ({ name: p.name, district: p.district, type: p.place, lat: p.lat, lng: p.lng })) };
  }
  return { place: list[0] };
}

function cleanOptions(body) {
  return {
    village: String(body.village || '').trim().slice(0, 100),
    city: String(body.city || '').trim().slice(0, 100),
    lat: body.lat,
    lng: body.lng,
    maxDistanceM: Math.min(150, Math.max(15, Number(body.maxDistanceM) || DEFAULT_MAX_M)),
    scheme: body.scheme === 'sequential' ? 'sequential' : 'odd-even',
    noStreet: body.noStreet === 'village' ? 'village' : 'skip',
    excludeStreets: new Set((Array.isArray(body.excludeStreets) ? body.excludeStreets : []).map(norm)),
    // Həyətdəki kiçik tikililəri say(ma): standart — saymır
    skipSmall: body.skipSmall !== false,
    smallMaxM2: Math.min(150, Math.max(10, Number(body.smallMaxM2) || DEFAULT_SMALL_M2)),
    // Admin önbaxışda "bu ev deyil" / "bu evdir" dedikləri (binanın id-si)
    excludeIds: new Set((Array.isArray(body.excludeIds) ? body.excludeIds : []).map(String)),
    includeIds: new Set((Array.isArray(body.includeIds) ? body.includeIds : []).map(String)),
    // Yenidən et: bütün AVTOMATİK evlər (əvvəlki toplu nömrələmə, "Küçə" rejimi, düzəldilmiş avtomatik evlər daxil)
    // yenidən nömrələnir. Yalnız admin-in ƏL İLƏ əlavə etdiyi evlər, gizlədilmiş evlər və OSM real nömrələri qalır.
    // false: admin-in düzəltdiyi avtomatik evlər də toxunulmaz (yalnız bu alətin əvvəlki nəticəsi yenilənir).
    redo: body.redo !== false,
    apply: body.apply === true,
  };
}

const baseNum = (n) => {
  const m = /^(\d+)/.exec(String(n || ''));
  return m ? Number(m[1]) : null;
};

// Küçə açarı: "Məhərrəm Əsgərov" = "Məhərrəm Əsgərov küç." = "Məhərrəm Əsgərov küçəsi" (əl ilə yazılan nömrələr
// avtomatik küçə adı ilə fərqli yazılsa da rezerv olunur — təkrar nömrə yaranmır)
const streetKey = (s) => normStreet(s);

async function numberVillage(body) {
  const o = cleanOptions(body || {});
  const r = await resolveVillage(o);
  if (r.choices) return { needChoice: true, choices: r.choices };
  const place = r.place;
  const cityName = place.district || o.city || '';
  const villageName = norm(place.name) === norm(cityName) ? '' : place.name;

  // ---- Sahə
  const R = AREA_R[place.place] || 2500;
  const { kx, ky } = metersPerDeg(place.lat);
  const bbox = [place.lng - R / kx, place.lat - R / ky, place.lng + R / kx, place.lat + R / ky];
  const data = await localOsm.areaData(bbox);
  if (!data.buildings.length) {
    throw new AppError('NO_BUILDINGS', `${place.name}: serverdəki xəritə faylında bina tapılmadı`, 404);
  }
  const P = ([lng, lat]) => [(lng - place.lng) * kx, (lat - place.lat) * ky];
  const center = [0, 0];

  // ---- Bina bu kəndə aiddir: ona ən yaxın yaşayış məntəqəsi bu kənddir (və R daxilindədir)
  const settlements = data.places.filter((p) => SETTLEMENT_TYPES.has(p.type)).map((p) => ({ ...p, xy: P([p.lng, p.lat]) }));
  const own = settlements.find((s) => norm(s.name) === norm(place.name) && Math.hypot(s.xy[0], s.xy[1]) < 50) || { xy: center, name: place.name };
  const belongs = (xy) => {
    const dOwn = Math.hypot(xy[0] - own.xy[0], xy[1] - own.xy[1]);
    if (dOwn > R) return false;
    return !settlements.some((s) => s !== own && norm(s.name) !== norm(place.name) && Math.hypot(xy[0] - s.xy[0], xy[1] - s.xy[1]) < dOwn);
  };
  const all = data.buildings.map((b) => ({ ...b, xy: P(b.center) })).filter((b) => belongs(b.xy));

  // ---- Həyətdəki kiçik tikililər: yanında (30 m) ən azı 2 dəfə böyük bina varsa — əsas ev odur, kiçik nömrələnmir
  const small = [];
  let blds = all;
  if (o.skipSmall) {
    const aux = yardSmall(all, { maxM2: o.smallMaxM2, yardM: YARD_M, ratio: BIG_RATIO });
    blds = [];
    all.forEach((b) => (aux.has(b) && !o.includeIds.has(b.osmId) ? small : blds).push(b));
  }
  // Admin önbaxışda "ev deyil" dedikləri
  const removed = blds.filter((b) => o.excludeIds.has(b.osmId));
  if (removed.length) blds = blds.filter((b) => !o.excludeIds.has(b.osmId));

  // ---- Bazada artıq olan evlər (sahədə)
  const box = {
    type: 'Polygon',
    coordinates: [[[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]], [bbox[0], bbox[1]]]],
  };
  const existing = await KnownPlace.find({ kind: 'address', location: { $geoWithin: { $geometry: box } } })
    .select('osmId name source estimated edited active street houseNumber location numberedBy')
    .limit(50000)
    .lean();
  const byOsmId = new Map(existing.filter((e) => e.osmId).map((e) => [e.osmId, e]));
  /**
   * Avtomatik qeydi yenidən nömrələmək olarmı:
   *  - bu alətin əvvəlki nəticəsi (numberedBy: 'village') — həmişə;
   *  - heç kim toxunmayıb (təxmini) — həmişə;
   *  - "yenidən et" (standart) — bütün avtomatik evlər (əvvəlki versiyanın toplu nömrələməsi edited: true yazırdı).
   */
  const editable = (e) =>
    e.source === 'auto' && e.active !== false && (o.redo || e.numberedBy === 'village' || (e.edited !== true && e.estimated !== false));
  // Toxunulmaz nömrələr: əl ilə əlavə olunan, OSM real nömrəsi, yenidən edilməyən avtomatik evlər
  const manual = existing.filter((e) => e.active !== false && e.houseNumber && !editable(e) && (e.source !== 'auto' || e.edited === true || e.estimated === false));
  // Yaxınlıq yoxlaması yalnız ƏL İLƏ əlavə olunan evlər üçün (onların bina id-si yoxdur; avtomatik / OSM qeydləri binaya id ilə bağlıdır)
  const manualXY = manual.filter((e) => e.source === 'admin').map((e) => ({ ...e, xy: P(e.location.coordinates) }));
  const reserved = new Map(); // küçə açarı → Set(nömrə)
  const reserve = (street, n) => {
    const b = baseNum(n);
    if (b == null) return;
    const k = streetKey(street);
    if (!k) return;
    if (!reserved.has(k)) reserved.set(k, new Set());
    reserved.get(k).add(b);
  };
  manual.forEach((e) => reserve(e.street || houseAdmin.streetFromName(e.name, e.houseNumber), e.houseNumber));

  // ---- Küçələr (adlı) → zəncirlər, kənd mərkəzinə yaxın ucdan
  const streets = data.streets
    .filter((st) => !o.excludeStreets.has(norm(st.name)))
    .map((st) => {
      const chains = mergeChains(st.lines.map((l) => l.map(P)));
      const ord = orderChains(chains, center);
      return { name: st.name, lines: st.lines, ordered: ord.chains, lengthM: Math.round(ord.total), houses: [] };
    });

  // ---- Binalar küçələrə
  const kept = [];
  const unassigned = [];
  blds.forEach((b) => {
    const exist = byOsmId.get(`auto:${b.osmId}`) || byOsmId.get(`osm:${b.osmId}`);
    if (exist && exist.active === false && exist.numberedBy !== 'village') {
      // Admin gizlədib (ev deyil): gizli qalır
      kept.push({ id: b.osmId, lat: b.center[1], lng: b.center[0], number: '', street: '', hidden: true });
      return;
    }
    if (b.number || (exist && !editable(exist) && (exist.edited === true || exist.estimated === false || exist.source === 'osm'))) {
      // OSM real nömrəsi var və ya admin artıq düzəldib — toxunulmur
      kept.push({ id: b.osmId, lat: b.center[1], lng: b.center[0], number: (exist && exist.houseNumber) || b.number || '', street: (exist && exist.street) || b.street || '' });
      if (b.number && b.street) reserve(b.street, b.number);
      return;
    }
    if (manualXY.some((m) => Math.hypot(m.xy[0] - b.xy[0], m.xy[1] - b.xy[1]) <= NEAR_MANUAL_M)) {
      kept.push({ id: b.osmId, lat: b.center[1], lng: b.center[0], number: '', street: '', manualNear: true });
      return;
    }
    let best = null;
    streets.forEach((st) => {
      const pr = projectOnChains(b.xy, st.ordered);
      if (pr && pr.d <= o.maxDistanceM && (!best || pr.d < best.pr.d)) best = { st, pr };
    });
    if (best) best.st.houses.push({ b, along: best.pr.along, side: best.pr.side, d: best.pr.d });
    else unassigned.push(b);
  });

  // ---- Nömrələmə
  const houses = [];
  const numberList = (list, streetName, sideOf) => {
    const taken = reserved.get(streetKey(streetName)) || new Set();
    const next = (n, step) => {
      let v = n;
      while (taken.has(v)) v += step;
      return v;
    };
    let odd = 1;
    let even = 2;
    let seq = 1;
    list.forEach((h) => {
      let n;
      if (o.scheme === 'sequential' || !sideOf) {
        seq = next(seq, 1);
        n = seq;
        seq += 1;
      } else if (sideOf(h) === 'L') {
        odd = next(odd, 2);
        n = odd;
        odd += 2;
      } else {
        even = next(even, 2);
        n = even;
        even += 2;
      }
      houses.push({ id: h.b.osmId, lat: h.b.center[1], lng: h.b.center[0], street: streetName, number: String(n), side: h.side || '', area: h.b.area || 0 });
    });
  };
  streets.forEach((st) => {
    st.houses.sort((a, b) => a.along - b.along);
    numberList(st.houses, st.name, (h) => h.side);
  });
  if (o.noStreet === 'village' && unassigned.length) {
    // Küçəsiz evlər: kənd adı ilə, mərkəzdən çölə doğru
    const list = unassigned
      .map((b) => ({ b, d: Math.hypot(b.xy[0], b.xy[1]) }))
      .sort((a, b) => a.d - b.d);
    numberList(list, place.name, null);
  }

  const streetSummary = streets
    .filter((st) => st.houses.length)
    .map((st) => ({ name: st.name, count: st.houses.length, lengthM: st.lengthM, lines: st.lines }))
    .sort((a, b) => b.count - a.count);
  const result = {
    needChoice: false,
    village: { name: place.name, city: cityName, type: place.place, lat: place.lat, lng: place.lng, radiusM: R },
    streets: streetSummary,
    allStreets: data.streets.map((s) => s.name).sort((a, b) => a.localeCompare(b, 'az')),
    counts: {
      buildings: all.length,
      small: small.length,
      removed: removed.length,
      numbered: houses.length,
      kept: kept.length,
      unassigned: o.noStreet === 'village' ? 0 : unassigned.length,
      streets: streetSummary.length,
    },
    houses: houses.slice(0, PREVIEW_HOUSES),
    unassigned: o.noStreet === 'village' ? [] : unassigned.slice(0, 3000).map((b) => ({ id: b.osmId, lat: b.center[1], lng: b.center[0] })),
    kept: kept.slice(0, 3000),
    // Həyətdəki kiçik tikililər (nömrələnmir) — panel xəritədə kiçik boz kvadrat göstərir, klikləyib "bu evdir" demək olar
    small: small.slice(0, 5000).map((b) => ({ id: b.osmId, lat: b.center[1], lng: b.center[0], area: b.area })),
    removed: removed.slice(0, 3000).map((b) => ({ id: b.osmId, lat: b.center[1], lng: b.center[0] })),
    applied: false,
  };
  if (!o.apply || !houses.length) return result;

  // ---- Bazaya yazmaq: kənd, küçə xətləri, evlər
  const area = { village: villageName, city: cityName };
  const now = new Date();
  await KnownPlace.updateOne(
    { osmId: `loc:${norm(cityName)}:${norm(place.name)}` },
    {
      $setOnInsert: {
        osmId: `loc:${norm(cityName)}:${norm(place.name)}`,
        name: place.name,
        address: villageName ? cityName : '',
        kind: place.place === 'town' || place.place === 'city' ? 'city' : 'village',
        source: 'osm',
        active: true,
        rank: 10,
        location: { type: 'Point', coordinates: [place.lng, place.lat] },
        tokens: tokensOf(place.name, cityName),
        importedAt: now,
      },
    },
    { upsert: true }
  ).catch(() => {});
  const lineOps = [];
  streetSummary.forEach((st) =>
    st.lines.forEach((coords, i) =>
      lineOps.push({
        updateOne: {
          filter: { osmId: `loc:${norm(cityName)}:${norm(place.name)}:${norm(st.name)}:${i}` },
          update: {
            $set: {
              name: st.name.slice(0, 200),
              highway: '',
              address: houseAdmin.addressOf(area, st.name),
              geometry: { type: 'LineString', coordinates: coords },
              importedAt: now,
            },
          },
          upsert: true,
        },
      })
    )
  );
  if (lineOps.length) await StreetLine.bulkWrite(lineOps, { ordered: false }).catch(() => {});

  const ops = houses.map((h) => {
    const name = h.street === place.name ? `${h.street}, ev ${h.number}` : `${h.street} ${h.number}`;
    const address = houseAdmin.addressOf(area, h.street);
    return {
      updateOne: {
        filter: { osmId: `auto:${h.id}` },
        update: {
          $set: {
            kind: 'address',
            category: 'house',
            name: name.slice(0, 200),
            street: h.street.slice(0, 200),
            houseNumber: h.number,
            village: villageName || undefined,
            city: cityName || undefined,
            address,
            tokens: tokensOf(name, address, h.street, h.number).slice(0, 60),
            source: 'auto',
            // Admin önbaxışda yoxlayıb təsdiqlədi: təxmini deyil, avtomatik idxal üzərinə yazmır
            estimated: false,
            edited: true,
            // Bu alətin nəticəsi: sonrakı "Kəndi hesabla" onu yenidən nömrələyə bilər (əl ilə düzəlişlərdən fərqli)
            numberedBy: 'village',
            active: true,
            rank: 1,
            location: { type: 'Point', coordinates: [h.lng, h.lat] },
          },
          $setOnInsert: { osmId: `auto:${h.id}`, importedAt: now },
        },
        upsert: true,
      },
    };
  });
  for (let i = 0; i < ops.length; i += 1000) {
    // eslint-disable-next-line no-await-in-loop
    await KnownPlace.bulkWrite(ops.slice(i, i + 1000), { ordered: false });
  }
  // Kiçik tikililər və admin-in "ev deyil" dedikləri: bazada köhnə avtomatik qeydi varsa gizlədilir
  // (admin toxunmayıbsa). Gizli qeyd növbəti avtomatik idxalda da geri gəlmir.
  const hideIds = [...small, ...removed].map((b) => `auto:${b.osmId}`).filter((id) => {
    const e = byOsmId.get(id);
    return e && editable(e);
  });
  // Köhnə nömrələr: bu kənddəki avtomatik qeyd bu dəfə yazılmadısa (bina küçəyə bağlanmadı, köhnə id, başqa alət)
  // onun nömrəsi yenisi ilə TƏKRAR olardı ("Aydın Muradov 13" iki dəfə) — gizlədilir.
  const written = new Set(houses.map((h) => `auto:${h.id}`));
  const hideSet = new Set(hideIds);
  existing.forEach((e) => {
    if (!e.osmId || written.has(e.osmId) || hideSet.has(e.osmId) || !editable(e) || !e.houseNumber) return;
    if (!e.location || !belongs(P(e.location.coordinates))) return;
    hideSet.add(e.osmId);
  });
  const toHide = [...hideSet];
  if (toHide.length) {
    // numberedBy: 'village' qalır — növbəti hesablamada bina yenə yoxlanır (admin gizlətdikləri isə toxunulmaz)
    await KnownPlace.updateMany({ osmId: { $in: toHide }, source: 'auto' }, { $set: { active: false, edited: true, numberedBy: 'village' } });
  }
  knownPlaces.clearHouseCache();
  knownPlaces.clearSearchCache();
  return { ...result, applied: true, hidden: toHide.length, stale: toHide.length - hideIds.length };
}

module.exports = { numberVillage, resolveVillage };
