/**
 * AYNA tələblərinin tətbiq olunduğu bölgələr (ayar: aynaRegions = { mode: 'ALL' | 'LIST', cityIds: [] }).
 *  ALL  — bütün ölkə (standart)
 *  LIST — yalnız məcburi bölgələr: LOCKED + adminin əlavə etdiyi. Qalan bölgələrdə sənəd tələb olunmur və məlumat göndərilmir.
 *
 * Qayda BÖLGƏYƏ görədir, sürücüyə görə yox: sifariş məcburi bölgədə götürülürsə və ya sürücü oradadırsa / oranın sürücüsüdürsə
 * tələb işləyir. Bölgəsi bilinməyən hal məcburi sayılır.
 * Göndərilməyən heç nə itmir: sifariş tarixçəsi bazada qalır, qayda dəyişsə /admin/ayna/backfill ilə göndərilir.
 */
const { City, Driver } = require('../../models');
const { getSettings } = require('../settings.service');
const live = require('../liveLocation.service');
const cityService = require('../city.service');
const cfg = require('./config');

// Siyahıdan çıxarıla bilməz. Xırdalan və Abşeron Bakı ilə bitişikdir: Bakının kənarı ən yaxın mərkəzə görə onlara düşə bilir.
const LOCKED = [
  'Bakı', 'Sumqayıt', 'Gəncə', 'Xırdalan', 'Abşeron',
  'Naxçıvan', 'Babək', 'Culfa', 'Kəngərli', 'Ordubad', 'Sədərək', 'Şahbuz', 'Şərur',
];

let locked = { at: 0, ids: [] };
async function lockedIds() {
  if (Date.now() - locked.at > 60_000) locked = { at: Date.now(), ids: (await City.find({ name: { $in: LOCKED } }).select('_id').lean()).map((c) => String(c._id)) };
  return locked.ids;
}

/** null → bütün ölkə; əks halda məcburi şəhərlərin id-ləri. */
async function mandatory(settings) {
  const r = settings && settings.aynaRegions;
  if (!r || r.mode !== 'LIST') return null;
  return new Set([...(await lockedIds()), ...(r.cityIds || []).map(String)]);
}

/** cityIds: məlum bölgələr (boşlar atılır). Biri məcburidirsə və ya heç biri bilinmirsə → tələb işləyir. */
function decide(ids, cityIds) {
  if (!ids) return true;
  const known = cityIds.filter(Boolean).map(String);
  return !known.length || known.some((id) => ids.has(id));
}

const pointCity = async (lat, lng) => {
  if (!lat || !lng) return null;
  const c = await cityService.cityForPoint(lat, lng);
  return c ? c.id : null;
};

/** Sifarişin götürüldüyü bölgə. */
async function orderCity(o) {
  if (!o) return null;
  if (o.cityId) return o.cityId;
  const c = o.pickup && o.pickup.coordinates;
  return c ? pointCity(c[1], c[0]) : null;
}

/** drivers: { _id, cityId, location } → tələbin işlədiyi sürücülərin id-ləri (öz bölgəsi və ya hazırkı yeri). */
async function driversInScope(drivers, settings) {
  const ids = await mandatory(settings || (await getSettings()));
  if (!ids) return new Set(drivers.map((d) => String(d._id)));
  const pos = live.ready() ? await live.getMany(drivers.map((d) => d._id)) : new Map();
  const out = new Set();
  for (const d of drivers) {
    const p = pos.get(String(d._id));
    const c = (d.location && d.location.coordinates) || [];
    const here = await pointCity(p ? p.lat : c[1], p ? p.lng : c[0]);
    if (decide(ids, [d.cityId, here])) out.add(String(d._id));
  }
  return out;
}
async function driverIdsInScope(driverIds) {
  if (!(await mandatory(await getSettings()))) return new Set(driverIds.map(String));
  return driversInScope(await Driver.find({ _id: { $in: driverIds } }).select('cityId location').lean());
}

/** orders: { _id, cityId, pickup, driverId } → məlumatı AYNA-ya aid olan sifarişlərin id-ləri. */
async function ordersInScope(orders) {
  const ids = await mandatory(await getSettings());
  if (!ids) return new Set(orders.map((o) => String(o._id)));
  const drivers = new Map((await Driver.find({ _id: { $in: orders.map((o) => o.driverId).filter(Boolean) } }).select('cityId').lean()).map((d) => [String(d._id), d.cityId]));
  const out = new Set();
  for (const o of orders) if (decide(ids, [await orderCity(o), drivers.get(String(o.driverId))])) out.add(String(o._id));
  return out;
}

/** Bu sifarişi götürmək üçün sənəd lazımdırmı? (cityId — götürmə nöqtəsinin bölgəsi) */
async function orderNeedsPermit(cityId, settings) {
  return cfg.permitRequired(settings) && decide(await mandatory(settings), [cityId]);
}

/** Panel üçün: { mode, cities: [{ _id, name, on, locked }] } */
async function view(settings) {
  const r = settings.aynaRegions || {};
  const on = new Set((r.cityIds || []).map(String));
  const cities = await City.find().sort({ sortOrder: 1, name: 1 }).select('name').lean();
  return {
    mode: r.mode === 'LIST' ? 'LIST' : 'ALL',
    cities: cities.map((c) => ({ _id: String(c._id), name: c.name, locked: LOCKED.includes(c.name), on: LOCKED.includes(c.name) || on.has(String(c._id)) })),
  };
}

module.exports = { LOCKED, decide, mandatory, orderCity, driversInScope, driverIdsInScope, ordersInScope, orderNeedsPermit, view };
