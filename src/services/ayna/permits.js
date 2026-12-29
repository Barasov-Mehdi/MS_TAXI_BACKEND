/** Sürücülərin icazə məlumatları: doldurma, yoxlama, "icazəsiz onlayn olmasın" qaydası. */
const mongoose = require('mongoose');
const { DriverPermit, Driver, User, Vehicle } = require('../../models');
const { AppError } = require('../../utils/errors');
const { getSettings } = require('../settings.service');
const realtime = require('../../websocket/emitter');
const adminFeed = require('../../websocket/adminFeed');
const cfg = require('./config');
const regions = require('./regions');
const { post } = require('./transport');
const { cleanPlate } = require('./format');

const up = (v, max) => String(v == null ? '' : v).trim().toLocaleUpperCase('az').slice(0, max);
const bad = (field, message) => new AppError('VALIDATION_ERROR', message, 400, { field });

/** Formdan gələn sahələr (yalnız göndərilənlər). */
function clean(b = {}) {
  const out = {};
  const has = (k) => b[k] !== undefined;
  for (const [k, max] of [['patronymic', 60], ['carrierName', 160], ['note', 300]]) if (has(k)) out[k] = String(b[k] || '').trim().slice(0, max);
  for (const [k, max] of [['taxCertificateNo', 40], ['permitNo', 40], ['cardNo', 40], ['trainingNo', 40]]) if (has(k)) out[k] = up(b[k], max);
  if (has('licenseNo')) {
    out.licenseNo = up(b.licenseNo, 20).replace(/[\s-]/g, '');
    if (out.licenseNo && !/^[A-Z]{1,3}\d{5,8}$/.test(out.licenseNo)) throw bad('licenseNo', 'Sürücülük vəsiqəsi: seriya və nömrə, məs. AB123456');
  }
  if (has('voen')) {
    out.voen = String(b.voen || '').replace(/\s/g, '');
    if (out.voen && !/^\d{10}$/.test(out.voen)) throw bad('voen', 'VÖEN 10 rəqəmdir');
  }
  if (has('fin')) {
    out.fin = String(b.fin || '').trim().toUpperCase();
    if (out.fin && !/^[0-9A-Z]{7}$/.test(out.fin)) throw bad('fin', 'FİN 7 simvoldur');
  }
  for (const k of ['cardExpiresAt', 'trainingExpiresAt']) {
    if (has(k)) {
      const d = b[k] ? new Date(b[k]) : null;
      if (d && Number.isNaN(d.getTime())) throw bad(k, 'Tarix səhvdir');
      out[k] = d;
    }
  }
  return out;
}

const LABELS = {
  licenseNo: 'sürücülük vəsiqəsi', voen: 'VÖEN', taxCertificateNo: 'vergi şəhadətnaməsi', permitNo: 'buraxılış vəsiqəsi', cardNo: 'buraxılış kartı', trainingNo: 'xüsusi hazırlıq şəhadətnaməsi',
};
/** Çatışmayan və vaxtı keçmiş sənədlər (azərbaycanca). */
function problems(p, now = new Date()) {
  const out = Object.keys(LABELS).filter((k) => !p || !p[k]).map((k) => `${LABELS[k]} yoxdur`);
  if (p && p.cardExpiresAt && p.cardExpiresAt < now) out.push('buraxılış kartının vaxtı keçib');
  if (p && p.trainingExpiresAt && p.trainingExpiresAt < now) out.push('xüsusi hazırlıq şəhadətnaməsinin vaxtı keçib');
  return out;
}
const isValid = (p, now = new Date()) => !!p && p.status === 'APPROVED' && !problems(p, now).length;

const NO_PLATE = 'avtomobilin nömrə nişanı yoxdur';
/** Sürücülər → sənədsiz olanların səbəbi: Map(id → mətn). Sənədli olanlar siyahıda yoxdur. */
async function blockedReasons(drivers) {
  const out = new Map();
  if (!drivers.length) return out;
  const [rows, vehicles] = await Promise.all([
    DriverPermit.find({ driverId: { $in: drivers.map((d) => d._id) } }).lean(),
    Vehicle.find({ _id: { $in: drivers.map((d) => d.vehicleId).filter(Boolean) } }).select('plateNumber').lean(),
  ]);
  const byDriver = new Map(rows.map((p) => [String(p.driverId), p]));
  const plates = new Map(vehicles.map((v) => [String(v._id), cleanPlate(v.plateNumber)]));
  for (const d of drivers) {
    const p = byDriver.get(String(d._id));
    const plate = plates.get(String(d.vehicleId));
    if (isValid(p) && plate) continue;
    out.set(String(d._id), [...problems(p), !plate && NO_PLATE].filter(Boolean).join(', ') || 'sənədlər hələ təsdiqlənməyib');
  }
  return out;
}

/** Qayda aktivdirsə (cfg.permitRequired) və sürücü sənədsizdirsə → səbəb, əks halda null. */
async function onlineBlock(driverId, settings) {
  if (!cfg.permitRequired(settings)) return null;
  const d = await Driver.findById(driverId).select('vehicleId cityId location').lean();
  if (d && !(await regions.driversInScope([d], settings)).size) return null; // bu bölgədə tələb yoxdur
  return (await blockedReasons([d || { _id: driverId }])).get(String(driverId)) || null;
}

/** Sifariş məcburi bölgədə götürülürsə → sənədsiz sürücülər (id → səbəb). */
async function blockedForOrder(drivers, orderCityId, settings) {
  if (!(await regions.orderNeedsPermit(orderCityId, settings))) return new Map();
  // Sənədli sürücü 20 san yadda qalır: hər sifariş axtarışında və qəbulda eyni sənədlər yenidən oxunmasın
  // (sənəd ləğv olunanda enforce() onsuz da ən geci 20 san-dən bir işləyir)
  const now = Date.now();
  const rest = drivers.filter((d) => !(okUntil.get(String(d._id)) > now));
  if (!rest.length) return new Map();
  const blocked = await blockedReasons(rest);
  if (okUntil.size > 50_000) okUntil.clear();
  for (const d of rest) if (!blocked.has(String(d._id))) okUntil.set(String(d._id), now + 20_000);
  return blocked;
}
const okUntil = new Map();

/**
 * Onlayn qalan sənədsiz sürücüləri oflayn edir (qayda açılanda, sənədin vaxtı bitəndə, admin "Sənədsiz" seçəndə).
 * Sifarişi olan sürücüyə toxunulmur: səfəri bitirir, sonrakı yoxlamada oflayn olur (yeni sifariş də qəbul edə bilmir).
 */
async function enforce(onlyId = null) {
  const settings = await getSettings();
  if (!cfg.permitRequired(settings)) return 0;
  const presence = require('../driverPresence.service');
  const q = { isOnline: true, currentOrderId: null, ...(onlyId ? { _id: onlyId } : {}) };
  let n = 0;
  let last = null;
  for (;;) {
    const drivers = await Driver.find(last ? { $and: [q, { _id: { $gt: last } }] } : q).sort({ _id: 1 }).limit(500).select('vehicleId cityId location').lean();
    if (!drivers.length) return n;
    last = drivers[drivers.length - 1]._id;
    const scope = await regions.driversInScope(drivers, settings);
    for (const id of (await blockedReasons(drivers.filter((d) => scope.has(String(d._id))))).keys()) {
      // Şərt təkrar yoxlanılır: bu arada sifariş alıbsa toxunulmur
      const r = await Driver.updateOne({ _id: id, isOnline: true, currentOrderId: null }, { $set: presence.offlineSet(presence.REASON.ADMIN) });
      if (!r.modifiedCount) continue;
      n += 1;
      realtime.toDriver(id, 'driver_offline', { reason: 'NOT_VERIFIED' });
      adminFeed.driverChanged(id, 'offline');
      await require('../dispatch.service').advanceOffersOfDriver(id, 'DRIVER_OFFLINE').catch(() => {});
    }
  }
}

const view = (p, now = new Date()) => (p ? {
  patronymic: p.patronymic, carrierName: p.carrierName, voen: p.voen, taxCertificateNo: p.taxCertificateNo, licenseNo: p.licenseNo,
  permitNo: p.permitNo, cardNo: p.cardNo, cardExpiresAt: p.cardExpiresAt, trainingNo: p.trainingNo, trainingExpiresAt: p.trainingExpiresAt,
  status: p.status, source: p.source, checkedAt: p.checkedAt, note: p.note, problems: problems(p, now), valid: isValid(p, now),
} : { status: null, problems: problems(null), valid: false });

/** Sürücünün öz ekranı üçün. required: bu sürücüyə onlayn olmaq üçün lazımdırmı. FİN geri qaytarılmır, yalnız yazılıb-yazılmadığı. */
async function forDriver(driverId) {
  const [p, d, settings] = await Promise.all([
    DriverPermit.findOne({ driverId }).select('+fin').lean(),
    Driver.findById(driverId).select('cityId location').lean(),
    getSettings(),
  ]);
  const required = cfg.permitRequired(settings) && !!d && (await regions.driversInScope([d], settings)).size > 0;
  return { ...view(p), hasFin: !!(p && p.fin), required };
}

/** Sürücü özü doldurur / dəyişir: yoxlanana qədər PENDING. Heç nə dəyişməyibsə təsdiq qalır. */
async function saveByDriver(driverId, body) {
  const { note, ...data } = clean(body);
  const cur = (await DriverPermit.findOne({ driverId }).select('+fin').lean()) || {};
  const same = (a, b) => (a instanceof Date || b instanceof Date ? +new Date(a || 0) === +new Date(b || 0) : (a || '') === (b || ''));
  const changed = Object.keys(data).some((k) => !same(cur[k], data[k]));
  if (changed || !cur._id) {
    await DriverPermit.updateOne(
      { driverId },
      { $set: { ...data, status: 'PENDING', source: 'MANUAL', checkedAt: null, checkedBy: null } },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }
  return forDriver(driverId);
}

/** Admin doldurur; status: APPROVED | REJECTED | PENDING verilə bilər. Natamam sənəd təsdiqlənmir. */
async function saveByAdmin(driverId, body, adminId) {
  const data = clean(body);
  const cur = await DriverPermit.findOne({ driverId }).lean();
  const status = ['PENDING', 'APPROVED', 'REJECTED'].includes(body.status) ? body.status : (cur && cur.status) || 'PENDING';
  if (status === 'APPROVED') {
    const left = problems({ ...(cur || {}), ...data });
    if (left.length) throw bad('status', `Təsdiqləmək olmaz: ${left.join(', ')}`);
  }
  const p = await DriverPermit.findOneAndUpdate(
    { driverId },
    { $set: { ...data, status, source: 'MANUAL', checkedAt: status === 'PENDING' ? null : new Date(), checkedBy: status === 'PENDING' ? null : adminId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return view(p);
}

/** Buraxılış kartını və xüsusi hazırlıq şəhadətnaməsini AYNA-da yoxlayır (cavab: { cardValid, trainingValid }). */
async function checkWithAyna(driverId) {
  if (cfg.mode() !== 'live') throw new AppError('AYNA_NOT_CONFIGURED', 'AYNA bağlantısı hələ qurulmayıb (AYNA_API_URL)', 409);
  const p = await DriverPermit.findOne({ driverId });
  if (!p) throw new AppError('NOT_FOUND', 'Sürücünün icazə məlumatı doldurulmayıb', 404);
  const d = await Driver.findById(driverId).select('vehicleId').lean();
  const v = d && d.vehicleId ? await Vehicle.findById(d.vehicleId).select('plateNumber').lean() : null;
  let r;
  try {
    r = await post('check', { cardNo: p.cardNo, trainingNo: p.trainingNo, licenseNo: p.licenseNo, plate: cleanPlate(v && v.plateNumber) });
  } catch (e) {
    throw new AppError('AYNA_UNAVAILABLE', `AYNA yoxlaması alınmadı: ${e.message}`, 502);
  }
  // Gözlənilən cavab yoxdursa heç nə dəyişmir (səhvən təsdiq / rədd olmasın)
  if (typeof r.cardValid !== 'boolean' || typeof r.trainingValid !== 'boolean') throw new AppError('AYNA_UNAVAILABLE', 'AYNA-nın cavabı tanınmadı — format.js / transport.js uyğunlaşdırılmalıdır', 502);
  const left = problems(p);
  p.status = r.cardValid && r.trainingValid && !left.length ? 'APPROVED' : 'REJECTED';
  p.source = 'AYNA';
  p.checkedAt = new Date();
  p.note = [!r.cardValid && 'AYNA: buraxılış kartı etibarsızdır', !r.trainingValid && 'AYNA: hazırlıq şəhadətnaməsi etibarsızdır', ...left].filter(Boolean).join(', ').slice(0, 300);
  await p.save();
  return view(p.toObject());
}

/** Admin siyahısı. filter: missing (natamam / yoxlanmayıb) | expiring (30 gündə bitir) | ok | hamısı */
async function list({ filter = '', q = '', page = 1 } = {}, driverQuery = {}) {
  const LIMIT = 50;
  const now = new Date();
  const soon = new Date(now.getTime() + 30 * 86400000);
  const match = { ...driverQuery, deletedAt: null };
  const text = String(q || '').trim().slice(0, 40);
  if (text) {
    const rx = { $regex: text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const [users, vehicles] = await Promise.all([
      User.find({ role: 'DRIVER', $or: [{ firstName: rx }, { lastName: rx }, { phone: rx }] }).select('_id').limit(500).lean(),
      Vehicle.find({ plateNumber: rx }).select('driverId').limit(500).lean(),
    ]);
    match.$or = [{ userId: { $in: users.map((u) => u._id) } }, { _id: { $in: vehicles.map((v) => v.driverId) } }];
  }
  // Aggregation ObjectId-ləri özü çevirmir
  if (typeof match.cityId === 'string') match.cityId = new mongoose.Types.ObjectId(match.cityId);
  const full = Object.fromEntries(Object.keys(LABELS).map((k) => [`p.${k}`, { $nin: [null, ''] }]));
  const ok = { ...full, 'p.status': 'APPROVED', 'p.cardExpiresAt': { $not: { $lt: now } }, 'p.trainingExpiresAt': { $not: { $lt: now } } };
  const cond = {
    missing: { $nor: [ok] },
    ok,
    expiring: { $or: [{ 'p.cardExpiresAt': { $gte: now, $lt: soon } }, { 'p.trainingExpiresAt': { $gte: now, $lt: soon } }] },
  }[filter] || {};
  const pg = Math.max(1, Math.floor(Number(page)) || 1);
  const [res] = await Driver.aggregate([
    { $match: match },
    { $lookup: { from: DriverPermit.collection.name, localField: '_id', foreignField: 'driverId', as: 'p' } },
    { $set: { p: { $first: '$p' } } },
    { $match: cond },
    { $facet: { total: [{ $count: 'n' }], rows: [{ $sort: { createdAt: -1 } }, { $skip: (pg - 1) * LIMIT }, { $limit: LIMIT }, { $project: { userId: 1, vehicleId: 1, 'p._id': 1 } }] } },
  ]);
  const rows = res.rows;
  const [users, vehicles, permits] = await Promise.all([
    User.find({ _id: { $in: rows.map((r) => r.userId) } }).select('firstName lastName phone').lean(),
    Vehicle.find({ _id: { $in: rows.map((r) => r.vehicleId).filter(Boolean) } }).select('plateNumber make model').lean(),
    DriverPermit.find({ driverId: { $in: rows.map((r) => r._id) } }).lean(),
  ]);
  const by = (list2, k = '_id') => new Map(list2.map((x) => [String(x[k]), x]));
  const [U, V, P] = [by(users), by(vehicles), by(permits, 'driverId')];
  return {
    items: rows.map((r) => {
      const u = U.get(String(r.userId)) || {};
      const v = V.get(String(r.vehicleId));
      return {
        driverId: r._id, name: [u.firstName, u.lastName].filter(Boolean).join(' '), phone: u.phone || '',
        plate: v ? v.plateNumber : null, car: v ? [v.make, v.model].filter(Boolean).join(' ') : '', permit: view(P.get(String(r._id)), now),
      };
    }),
    total: res.total[0] ? res.total[0].n : 0, page: pg, limit: LIMIT,
  };
}

const isActive = (settings) => cfg.permitRequired(settings);

module.exports = { isActive, clean, problems, isValid, blockedReasons, blockedForOrder, onlineBlock, enforce, view, forDriver, saveByDriver, saveByAdmin, checkWithAyna, list };
