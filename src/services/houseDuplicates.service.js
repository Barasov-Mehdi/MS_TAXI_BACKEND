/**
 * Təkrar ev nömrələri: eyni şəhər + kənd + küçə + nömrə ilə bir neçə GÖRÜNƏN ev ("Aydın Muradov 13" iki dəfə).
 *
 *  findDuplicates({ scope, box, filters })  — qrupları qaytarır, hər qrupda saxlanılması təklif edilən ev (keepId)
 *  resolveDuplicates({ removeIds, mode })    — artıqları birdəfəlik silir (mode 'delete') və ya gizlədir ('hide')
 *
 * Saxlanılma üstünlüyü: əl ilə əlavə edilən (admin) > OSM real nömrəsi > admin-in düzəltdiyi avtomatik ev >
 * "Bütün kəndi" alətinin nəticəsi > digər avtomatik; bərabər olanda — ən son yenilənən.
 */
const mongoose = require('mongoose');
const { KnownPlace } = require('../models');
const { AppError } = require('../utils/errors');
const { normalizeText } = require('../utils/placeText');
const { haversineMeters } = require('../utils/geo');
const knownPlaces = require('./knownPlace.service');
const houseAdmin = require('./houseAdmin.service');
const localOsm = require('./localOsm.service');

const FETCH_LIMIT = 200000;
const GROUP_LIMIT = 3000;
const MAX_REMOVE = 20000;

const { normStreet, normNum } = require('./streetKey');
const normArea = (s) => normalizeText(s);

function rank(p) {
  if (p.source === 'admin') return 5;
  if (p.source === 'osm') return 4;
  if (p.source === 'auto' && p.edited === true && !p.numberedBy && p.estimated === false) return 3;
  if (p.numberedBy === 'village') return 2;
  return 1;
}

const time = (p) => new Date(p.updatedAt || p.importedAt || 0).getTime() || 0;

function azRegex(text) {
  // ə/e, ı/i, ş/s, ç/c, ö/o, ü/u, ğ/g fərqi nəzərə alınmır
  const map = { e: '[eəEƏ]', ə: '[eəEƏ]', i: '[iıİI]', ı: '[iıİI]', s: '[sşSŞ]', ş: '[sşSŞ]', c: '[cçCÇ]', ç: '[cçCÇ]', o: '[oöOÖ]', ö: '[oöOÖ]', u: '[uüUÜ]', ü: '[uüUÜ]', g: '[gğGĞ]', ğ: '[gğGĞ]' };
  const src = String(text || '')
    .trim()
    .toLowerCase()
    .split('')
    .map((c) => map[c] || c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('');
  return new RegExp(src, 'i');
}

/**
 * Evin kəndi / şəhəri. Köhnə qeydlərdə kənd yazılmayıb (ünvan sadəcə "Zaqatala" və ya boş) —
 * onda kənd evin YERİNƏ görə tapılır (ən yaxın yaşayış məntəqəsi), yoxsa "Aydın Muradov 13" (köhnə, kəndsiz)
 * ilə "Aydın Muradov küç. 13, Yuxarı Tala" fərqli sayılır və təkrar görünmür.
 */
async function areaResolver() {
  const cache = new Map();
  return async (p) => {
    const a = houseAdmin.areaOfDoc(p);
    if (a.village && a.city) return { ...a, guessed: false };
    const c = p.location && p.location.coordinates;
    if (!c) return { ...a, guessed: false };
    const k = `${c[0].toFixed(3)},${c[1].toFixed(3)}`; // ~100 m xana
    if (!cache.has(k)) {
      cache.set(k, await localOsm.nearestArea({ lng: c[0], lat: c[1] }).catch(() => ({ village: '', city: '' })));
    }
    const g = cache.get(k);
    return { village: a.village || g.village || '', city: a.city || g.city || '', guessed: !a.village && !!g.village };
  };
}

function toItem(p) {
  const [lng, lat] = (p.location && p.location.coordinates) || [null, null];
  const a = p.area || houseAdmin.areaOfDoc(p);
  return {
    id: String(p._id),
    name: p.name || '',
    street: p.street || '',
    houseNumber: p.houseNumber || '',
    village: a.village,
    city: a.city,
    areaGuessed: !!a.guessed, // kənd qeyddə yox idi — yerinə görə tapıldı
    source: p.source,
    origin: p.source === 'admin' ? 'manual' : p.source === 'osm' ? 'osm' : p.numberedBy === 'village' ? 'village' : p.edited === true && p.estimated === false ? 'auto-edited' : 'auto',
    osmId: p.osmId || '',
    lat,
    lng,
    updatedAt: p.updatedAt || null,
  };
}

async function findDuplicates({ scope, box, filters = {} } = {}) {
  const q = { kind: 'address', active: { $ne: false }, houseNumber: { $type: 'string', $ne: '' } };
  if (scope !== 'all') {
    const b = houseAdmin.parseBox(box || {});
    q.location = {
      $geoWithin: {
        $geometry: {
          type: 'Polygon',
          coordinates: [[[b.minLng, b.minLat], [b.maxLng, b.minLat], [b.maxLng, b.maxLat], [b.minLng, b.maxLat], [b.minLng, b.minLat]]],
        },
      },
    };
  }
  const and = [];
  const noVillage = [{ village: { $exists: false } }, { village: null }, { village: '' }];
  if (filters.street) and.push({ $or: [{ street: azRegex(filters.street) }, { name: azRegex(filters.street) }] });
  // Kəndi yazılmayan köhnə qeydlər də gətirilir — kəndi yerinə görə tapılıb aşağıda yoxlanılır
  if (filters.village) and.push({ $or: [{ village: azRegex(filters.village) }, { address: azRegex(filters.village) }, ...noVillage] });
  if (filters.city) and.push({ $or: [{ city: azRegex(filters.city) }, { address: azRegex(filters.city) }, ...noVillage] });
  if (and.length) q.$and = and;
  const villageRe = filters.village ? azRegex(filters.village) : null;
  const cityRe = filters.city ? azRegex(filters.city) : null;

  const rows = await KnownPlace.find(q)
    .select('name street houseNumber village city address source osmId edited estimated numberedBy location updatedAt importedAt')
    .limit(FETCH_LIMIT)
    .lean();

  const groups = new Map();
  const areaOf = await areaResolver();
  for (const p of rows) {
    const street = p.street || houseAdmin.streetFromName(p.name, p.houseNumber) || '';
    const n = normNum(p.houseNumber);
    const s = normStreet(street);
    if (!n || !s) continue;
    // eslint-disable-next-line no-await-in-loop
    const a = await areaOf(p);
    if (villageRe && !villageRe.test(a.village)) continue;
    if (cityRe && !cityRe.test(a.city)) continue;
    p.area = a;
    p.street = street;
    const key = `${normArea(a.city)}|${normArea(a.village)}|${s}|${n}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  const out = [];
  let extra = 0;
  groups.forEach((list, key) => {
    if (list.length < 2) return;
    const sorted = [...list].sort((x, y) => rank(y) - rank(x) || time(y) - time(x));
    let spreadM = 0;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const [a1, b1] = list[i].location.coordinates;
        const [a2, b2] = list[j].location.coordinates;
        spreadM = Math.max(spreadM, haversineMeters(b1, a1, b2, a2));
      }
    }
    extra += list.length - 1;
    const first = toItem(sorted[0]);
    const named = sorted.map(toItem).find((i) => !i.areaGuessed) || first;
    out.push({
      key,
      street: first.street,
      houseNumber: first.houseNumber,
      village: named.village,
      city: named.city,
      spreadM: Math.round(spreadM),
      keepId: first.id,
      items: sorted.map(toItem),
    });
  });
  out.sort(
    (a, b) =>
      a.city.localeCompare(b.city, 'az') ||
      a.village.localeCompare(b.village, 'az') ||
      normStreet(a.street).localeCompare(normStreet(b.street), 'az') ||
      (parseInt(a.houseNumber, 10) || 0) - (parseInt(b.houseNumber, 10) || 0)
  );
  return {
    groups: out.slice(0, GROUP_LIMIT),
    totalGroups: out.length,
    extra, // silinsə / gizlədilsə qalan təkrar sayı
    scanned: rows.length,
    unknownArea: rows.filter((p) => p.area && !p.area.village).length, // kəndi tapılmayan evlər
    truncated: rows.length >= FETCH_LIMIT,
  };
}

async function resolveDuplicates({ removeIds, mode } = {}) {
  const ids = [...new Set((Array.isArray(removeIds) ? removeIds : []).map(String))].filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new AppError('VALIDATION_ERROR', 'Ev seçilməyib', 400);
  if (ids.length > MAX_REMOVE) throw new AppError('VALIDATION_ERROR', `Bir dəfəyə ən çox ${MAX_REMOVE} ev`, 400);
  const q = { _id: { $in: ids }, kind: 'address' };
  let changed = 0;
  if (mode === 'hide') {
    // Admin gizlətdi: "Bütün kəndi" aləti bu binanı bir daha nömrələmir
    const r = await KnownPlace.updateMany(q, { $set: { active: false, edited: true }, $unset: { numberedBy: 1 } });
    changed = r.modifiedCount || r.nModified || 0;
  } else {
    // Silinən avtomatik bina "Bütün kəndi" yenidən hesablananda yeni (təkrarsız) nömrə alır
    const r = await KnownPlace.deleteMany(q);
    changed = r.deletedCount || 0;
  }
  knownPlaces.clearHouseCache();
  knownPlaces.clearSearchCache();
  return { requested: ids.length, changed, mode: mode === 'hide' ? 'hide' : 'delete' };
}

module.exports = { findDuplicates, resolveDuplicates, normStreet, normNum };
