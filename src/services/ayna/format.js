/**
 * Bazadakı hadisə → AYNA-ya gedən yazı. Sərnişinin adı, nömrəsi və ünvanı HEÇ VAXT daxil edilmir.
 * Rəsmi siyahının bəndləri (NK № 144, 13.03.2024) şərhlərdə göstərilib.
 */
const { Order, Driver, Vehicle, DriverPermit } = require('../../models');

/** Sifarişin statusu → rəsmi 4 status (bənd 2). null → AYNA üçün hadisə deyil (sürücü axtarılır və s.). */
const ORDER_STATUS = {
  DRIVER_ASSIGNED: 'ACTIVE',
  DRIVER_ON_THE_WAY: 'ACTIVE',
  DRIVER_HEADING_TO_CUSTOMER: 'ACTIVE',
  DRIVER_ARRIVED: 'ACTIVE',
  TRIP_STARTED: 'IN_PROGRESS',
  TRIP_COMPLETED: 'COMPLETED',
  RATING_PENDING: 'COMPLETED',
  COMPLETED: 'COMPLETED',
  CUSTOMER_CANCELLED: 'CANCELLED',
  DRIVER_CANCELLED: 'CANCELLED',
  ADMIN_CANCELLED: 'CANCELLED',
};

/** Status tarixçəsinin sətri → rəsmi status və ya null (rəsmi status dəyişməyib). */
function officialStatus(h) {
  const from = ORDER_STATUS[h.fromStatus] || null;
  const to = ORDER_STATUS[h.toStatus] || null;
  // Sürücü qəbul edib imtina etdi: sifariş başqa sürücüyə gedir, bu avtomobil üçün imtinadır
  if (h.toStatus === 'SEARCHING_DRIVER') return from === 'ACTIVE' ? 'CANCELLED' : null;
  if (!to) return null;
  // Sürücü tapılmamış ləğv: avtomobil / sürücü olmayıb, bildiriləcək daşıma yoxdur
  if (to === 'CANCELLED' && !from) return null;
  // Admin başqa sürücü təyin etdi: status eynidir, avtomobil yeni
  if (h.toStatus === 'DRIVER_ASSIGNED' && from === 'ACTIVE') return 'ACTIVE';
  return to === from ? null : to;
}

/** Avtomobilin sifariş statusu (bənd 8). */
function vehicleStatus(driver, orderStatus) {
  if (!driver || !driver.isOnline) return 'FREE'; // boşdur (sifariş qəbul etmir)
  if (!driver.currentOrderId) return 'ACCEPTING'; // sifarişi qəbul edir
  return ORDER_STATUS[orderStatus] === 'IN_PROGRESS' ? 'BUSY_PASSENGER' : 'BUSY_NO_PASSENGER';
}

const cleanPlate = (p) => String(p || '').replace(/#del\d*$/, '');
const manat = (minor) => (Number.isFinite(minor) ? Math.round(minor) / 100 : null);
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Sürücülərin rəsmi məlumatı: id → { plate, licenseNo, voen, taxCertificateNo } */
async function identities(driverIds) {
  const ids = [...new Set(driverIds.filter(Boolean).map(String))];
  const out = new Map();
  if (!ids.length) return out;
  const [drivers, permits] = await Promise.all([
    Driver.find({ _id: { $in: ids } }).select('vehicleId').lean(),
    DriverPermit.find({ driverId: { $in: ids } }).select('driverId voen taxCertificateNo licenseNo').lean(),
  ]);
  const vehicles = await Vehicle.find({ _id: { $in: drivers.map((d) => d.vehicleId).filter(Boolean) } }).select('plateNumber').lean();
  const plate = new Map(vehicles.map((v) => [String(v._id), cleanPlate(v.plateNumber)]));
  const permit = new Map(permits.map((p) => [String(p.driverId), p]));
  drivers.forEach((d) => {
    const p = permit.get(String(d._id)) || {};
    out.set(String(d._id), {
      plate: plate.get(String(d.vehicleId)) || null, // bənd 6
      licenseNo: p.licenseNo || null, // bənd 9
      voen: p.voen || null, // bənd 5
      taxCertificateNo: p.taxCertificateNo || null,
    });
  });
  return out;
}

const party = (id) => ({
  vehicle: { plate: (id && id.plate) || null },
  driver: { licenseNo: (id && id.licenseNo) || null },
  carrier: { voen: (id && id.voen) || null, taxCertificateNo: (id && id.taxCertificateNo) || null },
});

function orderPart(o) {
  if (!o) return { route: null, tariff: null, fare: null, paymentMethod: null };
  const s = o.pricingSnapshot || {};
  const point = (p) => (p && Array.isArray(p.coordinates) ? { lng: p.coordinates[0], lat: p.coordinates[1] } : null);
  return {
    // bənd 7: marşrut (mövqe və sürət ayrıca, real vaxtda göndərilir)
    route: {
      from: point(o.pickup),
      stops: (o.stops || []).slice(0, -1).map((x) => ({ lng: x.lng, lat: x.lat })),
      to: point(o.destination),
      distanceMeters: o.tripMeters || o.distanceMeters || null,
    },
    // bənd 4: tarif, gediş haqqı, ödəniş üsulu
    tariff: { name: s.vehicleType || o.vehicleType || null, baseFare: manat(s.baseFareMinor), distanceFare: manat(s.distanceFareMinor), timeFare: manat(s.timeFareMinor), stopFare: manat(s.stopFareMinor), multiplier: s.demandMultiplier || s.surgeMultiplier || 1 },
    fare: manat(s.finalPriceMinor),
    paymentMethod: o.paymentMethod === 'CASH' ? 'CASH' : 'CASHLESS',
  };
}

/** Növbədəki hadisələr ({ kind, key, at, driverId, orderId, data }) → göndəriləcək sətirlər. */
async function build(events) {
  const orderIds = events.filter((e) => e.kind === 'order').map((e) => e.orderId);
  const [who, orders] = await Promise.all([
    identities(events.map((e) => e.driverId)),
    orderIds.length
      ? Order.find({ _id: { $in: orderIds } }).select('pickup destination stops distanceMeters tripMeters pricingSnapshot vehicleType paymentMethod').lean()
      : [],
  ]);
  const byId = new Map(orders.map((o) => [String(o._id), o]));
  return events.map((e) => {
    const base = { eventId: e.key, ...party(who.get(String(e.driverId))) };
    if (e.kind === 'order') {
      return { ...base, orderId: String(e.orderId), status: e.data.status, statusAt: iso(e.at), ...orderPart(byId.get(String(e.orderId))) }; // bənd 2, 3
    }
    if (e.kind === 'vehicle') return { ...base, status: e.data.status, statusAt: iso(e.at) }; // bənd 1, 8
    return { ...base, period: e.data.period, startAt: iso(e.data.startAt), endAt: iso(e.data.endAt) }; // bənd 10
  });
}

module.exports = { ORDER_STATUS, officialStatus, vehicleStatus, identities, party, build, cleanPlate, manat };
