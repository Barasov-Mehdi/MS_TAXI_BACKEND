/**
 * Dövlət Vergi Xidmətinə aylıq məlumat (Vergi Məcəlləsi 16.1.11-13): hər ay üçün növbəti ayın 20-dən gec olmayaraq.
 * Hər avtomobil üzrə: nişan, marka, model; operator və xidmət haqqı; sürücü (ad, FİN, VÖEN), gediş haqqı (nağd / nağdsız), gəlir.
 * Rəqəmlər qazanc jurnalından (TripEarning) götürülür, ay Bakı vaxtı iləndir.
 */
const { TripEarning, Driver, User, Vehicle, DriverPermit } = require('../../models');
const { getSettings } = require('../settings.service');
const { AppError } = require('../../utils/errors');
const { cleanPlate, manat } = require('./format');

const BAKU_MS = 4 * 3600 * 1000;

function range(month) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ''));
  if (!m) throw new AppError('VALIDATION_ERROR', 'Ay: YYYY-MM formatında', 400);
  const [y, mo] = [Number(m[1]), Number(m[2])];
  return { year: y, month: mo, from: new Date(Date.UTC(y, mo - 1, 1) - BAKU_MS), to: new Date(Date.UTC(y, mo, 1) - BAKU_MS) };
}

async function build(month) {
  const r = range(month);
  const sum = (cond) => ({ $sum: { $cond: [cond, '$grossMinor', 0] } });
  const rows = await TripEarning.aggregate([
    { $match: { completedAt: { $gte: r.from, $lt: r.to } } },
    { $group: { _id: '$driverId', trips: { $sum: 1 }, gross: { $sum: '$grossMinor' }, cash: sum({ $eq: ['$paymentMethod', 'CASH'] }), commission: { $sum: '$commissionMinor' }, net: { $sum: '$netMinor' } } },
    { $sort: { gross: -1 } },
  ]).allowDiskUse(true);
  const ids = rows.map((x) => x._id);
  const drivers = await Driver.find({ _id: { $in: ids } }).select('userId vehicleId').lean();
  const [users, vehicles, permits, st] = await Promise.all([
    User.find({ _id: { $in: drivers.map((d) => d.userId) } }).select('firstName lastName').lean(),
    Vehicle.find({ _id: { $in: drivers.map((d) => d.vehicleId).filter(Boolean) } }).select('plateNumber make model').lean(),
    DriverPermit.find({ driverId: { $in: ids } }).select('+fin').lean(),
    getSettings(),
  ]);
  const by = (l, k = '_id') => new Map(l.map((x) => [String(x[k]), x]));
  const [D, U, V, P] = [by(drivers), by(users), by(vehicles), by(permits, 'driverId')];
  const op = st.aynaOperator || {};
  const items = rows.map((x) => {
    const d = D.get(String(x._id)) || {};
    const u = U.get(String(d.userId)) || {};
    const v = V.get(String(d.vehicleId)) || {};
    const p = P.get(String(x._id)) || {};
    return {
      plate: cleanPlate(v.plateNumber), make: v.make || '', model: v.model || '',
      operatorName: op.name || '', operatorAddress: op.address || '', operatorFin: op.fin || '', operatorVoen: op.voen || '', serviceFee: manat(x.commission),
      driverName: [u.lastName, u.firstName, p.patronymic].filter(Boolean).join(' '), driverFin: p.fin || '', driverVoen: p.voen || '',
      fareTotal: manat(x.gross), fareCashless: manat(x.gross - x.cash), fareCash: manat(x.cash), income: manat(x.net),
      year: r.year, month: r.month, trips: x.trips,
    };
  });
  const missing = items.filter((i) => !i.plate || !i.driverFin || !i.driverVoen).length;
  return { month, items, missing, operatorReady: !!(op.name && op.voen) };
}

const COLUMNS = [
  ['plate', 'Dövlət qeydiyyat nişanı'], ['make', 'Marka'], ['model', 'Model'], ['operatorName', 'Operator'], ['operatorAddress', 'Operatorun ünvanı'], ['operatorFin', 'Operatorun FİN'],
  ['operatorVoen', 'Operatorun VÖEN'], ['serviceFee', 'Xidmət haqqı (AZN)'], ['driverName', 'Sürücü'], ['driverFin', 'Sürücünün FİN'], ['driverVoen', 'Sürücünün VÖEN'],
  ['fareTotal', 'Cəmi gediş haqqı (AZN)'], ['fareCashless', 'Nağdsız (AZN)'], ['fareCash', 'Nağd (AZN)'], ['income', 'Gəlir (AZN)'], ['year', 'İl'], ['month', 'Ay'],
];
/** Excel üçün CSV. "=", "+", "-", "@" ilə başlayan mətn düstur kimi açılmasın deyə qorunur. */
function toCsv(items) {
  const cell = (v) => {
    if (typeof v === 'number') return String(v);
    const s = String(v ?? '');
    return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  return `\ufeff${[COLUMNS.map((c) => cell(c[1])).join(';'), ...items.map((i) => COLUMNS.map((c) => cell(i[c[0]])).join(';'))].join('\r\n')}\r\n`;
}

module.exports = { build, toCsv, range };
