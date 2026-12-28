/**
 * AYNA tələblərinin tətbiq olunduğu bölgələr — siyahını baş admin özü seçir.
 *  ayar: aynaRegions = { v: 2, mode: 'ALL' | 'LIST', cityIds: [], basis }
 *  ALL  — bütün ölkə (standart)
 *  LIST — yalnız seçilən bölgələr. Qalanlarında sənəd tələb olunmur və məlumat göndərilmir.
 * AYNA-nın məcburi dediyi əsas bölgələrdən (CORE) biri çıxarılanda əsas (yazılı cavabın nömrəsi / tarixi) yazılmalıdır:
 * yoxlama zamanı "niyə göndərilmir" sualına cavab jurnalda qalır.
 *
 * Qayda BÖLGƏYƏ görədir, sürücüyə görə yox: sifariş məcburi bölgədə götürülürsə və ya sürücü oradadırsa / oranın sürücüsüdürsə
 * tələb işləyir. Bölgəsi bilinməyən hal məcburi sayılır.
 * Göndərilməyən heç nə itmir: sifariş tarixçəsi bazada qalır, qayda dəyişsə /admin/ayna/backfill ilə göndərilir.
 */
const { City, Driver } = require('../../models');
const { AppError } = require('../../utils/errors');
const { getSettings } = require('../settings.service');
const live = require('../liveLocation.service');
const cityService = require('../city.service');
const cfg = require('./config');

const CORE = ['Bakı', 'Sumqayıt', 'Gəncə', 'Naxçıvan'];
/** İlk açılışda seçili gələnlər (təklif): əsas bölgələr + onlara bitişik / daxil olanlar. Hamısı dəyişdirilə bilər. */
const SUGGESTED = [...CORE, 'Xırdalan', 'Abşeron', 'Babək', 'Culfa', 'Kəngərli', 'Ordubad', 'Sədərək', 'Şahbuz', 'Şərur'];

const idCache = new Map(); // adlar → { at, ids }
async function idsOf(names) {
  const key = names.length;
  const c = idCache.get(key);
  if (c && Date.now() - c.at < 60_000) return c.ids;
  const ids = (await City.find({ name: { $in: names } }).select('_id').lean()).map((x) => String(x._id));
  idCache.set(key, { at: Date.now(), ids });
  return ids;
}

/** Seçilmiş siyahı. Köhnə yazı (v yoxdur): kilidli bölgələr siyahıda ayrıca saxlanılmırdı. */
async function selected(r) {
  const own = (r.cityIds || []).map(String);
  return new Set(r.v === 2 ? own : [...(await idsOf(SUGGESTED)), ...own]);
}

/** null → bütün ölkə; əks halda məcburi şəhərlərin id-ləri. */
async function mandatory(settings) {
  const r = settings && settings.aynaRegions;
  return !r || r.mode !== 'LIST' ? null : selected(r);
}

/** Panel seçimini yoxlayıb yazılacaq ayarı qaytarır. */
async function prepare({ mode, cityIds, basis } = {}) {
  const bad = (code, m) => new AppError(code, m, 400);
  const ids = Array.isArray(cityIds) ? [...new Set(cityIds.map(String))] : null;
  if (!['ALL', 'LIST'].includes(mode) || !ids || ids.length > 300 || !ids.every((x) => /^[0-9a-f]{24}$/i.test(x))) throw bad('VALIDATION_ERROR', 'regions: { mode, cityIds }');
  const text = String(basis || '').trim().slice(0, 300);
  if (mode === 'LIST') {
    if (!ids.length) throw bad('VALIDATION_ERROR', 'Ən azı bir bölgə seçin');
    const missing = (await City.find({ name: { $in: CORE }, _id: { $nin: ids } }).select('name').lean()).map((c) => c.name);
    if (missing.length && text.length < 5) throw bad('BASIS_REQUIRED', `${missing.join(', ')} siyahıda yoxdur: AYNA-nın yazılı cavabının nömrəsini və ya tarixini yazın`);
  }
  return { v: 2, mode, cityIds: ids, basis: text };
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

/** Panel üçün: { mode, basis, cities: [{ _id, name, on, core }] }. "Bütün ölkə" rejimində ilk seçim SUGGESTED-dir. */
async function view(settings) {
  const r = settings.aynaRegions || {};
  const on = await selected(r);
  const cities = await City.find().sort({ sortOrder: 1, name: 1 }).select('name').lean();
  return {
    mode: r.mode === 'LIST' ? 'LIST' : 'ALL',
    basis: r.basis || '',
    cities: cities.map((c) => ({ _id: String(c._id), name: c.name, core: CORE.includes(c.name), on: on.has(String(c._id)) })),
  };
}

module.exports = { CORE, SUGGESTED, prepare, decide, mandatory, orderCity, driversInScope, driverIdsInScope, ordersInScope, orderNeedsPermit, view };
