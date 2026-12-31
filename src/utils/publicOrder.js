/**
 * Müştəriyə qaytarılan sifariş: yalnız tətbiqin ehtiyacı olan sahələr.
 * Əvvəl bazadakı sənəd olduğu kimi gedirdi: offeredToDriverIds / rejectedDriverIds (hansı sürücülərin
 * imtina etdiyi), currentOfferDriverId, idempotencyKey, dispatchSeq, commissionApplied və s. müştəriyə görünürdü.
 */
const PICK = [
  '_id', 'customerId', 'driverId', 'status',
  'pickup', 'destination', 'pickupAddress', 'pickupLabel', 'stops',
  'distanceMeters', 'durationMin', 'vehicleType', 'paymentMethod', 'passenger', 'promoCode',
  'note', 'options', 'tipMinor', 'requirePin', 'childMode',
  'acceptedAt', 'arrivedAt', 'startedAt', 'completedAt', 'cancelledAt', 'cancelReason', 'cancelledBy',
  'searchDeadlineAt', 'tripMeters', 'stoppedEarly', 'continuedToOrderId', 'continuedFromOrderId',
  'scheduledRideId', 'ratingId', 'version', 'createdAt', 'updatedAt',
];

const SNAPSHOT_PICK = [
  'baseFareMinor', 'distanceFareMinor', 'timeFareMinor', 'stopFareMinor', 'waitingFareMinor', 'discountMinor',
  'surgeMultiplier', 'demandMultiplier', 'finalPriceMinor', 'originalFinalPriceMinor', 'initialFinalPriceMinor', 'cancellationDebtMinor',
  'vehicleType',
];

function plain(doc) {
  if (!doc) return null;
  return typeof doc.toObject === 'function' ? doc.toObject() : doc;
}

// Axtarış zamanı da göstərilir: valideyn PIN-i uşağa sürücü təyin olunmazdan əvvəl göndərə bilsin
const PIN_VISIBLE = new Set([
  'CREATED', 'SEARCHING_DRIVER', 'DRIVER_ASSIGNED', 'DRIVER_ON_THE_WAY', 'DRIVER_HEADING_TO_CUSTOMER', 'DRIVER_ARRIVED',
]);

/**
 * Səfər PIN-i yalnız SƏRNİŞİNƏ, ayar açıq olanda və səfər başlamazdan əvvəl göstərilir.
 * (Sənəd '+startPin' ilə oxunmayıbsa sahə yoxdur — sürücüyə gedən cavablara heç vaxt düşmür.)
 */
function withTripPin(doc, out, pinEnabled) {
  const o = plain(doc);
  const required = Boolean(pinEnabled) || Boolean(o && o.requirePin);
  if (required && o && o.startPin && PIN_VISIBLE.has(o.status)) out.startPin = o.startPin;
  return out;
}

function publicOrder(doc, extra = {}) {
  const o = plain(doc);
  if (!o) return null;
  const out = {};
  for (const k of PICK) if (o[k] !== undefined) out[k] = o[k];
  out.id = o._id;
  const snap = o.pricingSnapshot || {};
  out.pricingSnapshot = {};
  for (const k of SNAPSHOT_PICK) if (snap[k] !== undefined && snap[k] !== null) out.pricingSnapshot[k] = snap[k];
  if (o.cancellationFee && o.cancellationFee.amountMinor) {
    out.cancellationFee = { amountMinor: o.cancellationFee.amountMinor, reason: o.cancellationFee.reason };
  }
  const changes = o.routeChanges || [];
  out.routeChangeCount = changes.length;
  if (changes.length) {
    const last = changes[changes.length - 1];
    out.lastRouteChange = { at: last.at, fromPriceMinor: last.fromPriceMinor, toPriceMinor: last.toPriceMinor };
  }
  return { ...out, ...extra };
}

/**
 * Sürücüyə gedən sifariş: yalnız yekun qiymət. Endirim / promo kod olduğu göstərilmir
 * (endirimsiz hissələr də çıxarılır, yoxsa cəmdən endirim hesablana bilər).
 */
const DRIVER_SNAPSHOT_PICK = ['finalPriceMinor', 'vehicleType', 'waitingFareMinor', 'cancellationDebtMinor'];
function driverOrder(doc) {
  const o = plain(doc);
  if (!o) return o;
  const { promoCode, pricingSnapshot, ...rest } = o; // eslint-disable-line no-unused-vars
  if (!pricingSnapshot) return rest;
  const snap = {};
  for (const k of DRIVER_SNAPSHOT_PICK) if (pricingSnapshot[k] !== undefined) snap[k] = pricingSnapshot[k];
  return { ...rest, pricingSnapshot: snap };
}

module.exports = { publicOrder, withTripPin, driverOrder };
