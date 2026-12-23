const OrderStatus = {
  CREATED: 'CREATED',
  SEARCHING_DRIVER: 'SEARCHING_DRIVER',
  DRIVER_ASSIGNED: 'DRIVER_ASSIGNED',
  DRIVER_ON_THE_WAY: 'DRIVER_ON_THE_WAY',
  DRIVER_ARRIVED: 'DRIVER_ARRIVED',
  TRIP_STARTED: 'TRIP_STARTED',
  TRIP_COMPLETED: 'TRIP_COMPLETED',
  RATING_PENDING: 'RATING_PENDING',
  COMPLETED: 'COMPLETED',
  CUSTOMER_CANCELLED: 'CUSTOMER_CANCELLED',
  DRIVER_CANCELLED: 'DRIVER_CANCELLED',
  ADMIN_CANCELLED: 'ADMIN_CANCELLED',
  DISPUTED: 'DISPUTED',
  WAITING_FOR_ADMIN: 'WAITING_FOR_ADMIN',
  QUEUED: 'QUEUED',
  DRIVER_FINISHING_CURRENT_TRIP: 'DRIVER_FINISHING_CURRENT_TRIP',
  DRIVER_HEADING_TO_CUSTOMER: 'DRIVER_HEADING_TO_CUSTOMER',
  EXPIRED: 'EXPIRED',
};

const ALLOWED_TRANSITIONS = {
  [OrderStatus.CREATED]: [OrderStatus.SEARCHING_DRIVER, OrderStatus.CUSTOMER_CANCELLED],
  [OrderStatus.SEARCHING_DRIVER]: [
    OrderStatus.DRIVER_ASSIGNED,
    OrderStatus.QUEUED,
    OrderStatus.DRIVER_FINISHING_CURRENT_TRIP,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
    OrderStatus.EXPIRED,
  ],
  [OrderStatus.DRIVER_ASSIGNED]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.DRIVER_ON_THE_WAY,
    // Köhnə (admin təyin etdiyi) sifarişlər bu vəziyyətdə ilişib qalmasın: sürücü birbaşa "çatdım" deyə bilər
    OrderStatus.DRIVER_ARRIVED,
    OrderStatus.DRIVER_CANCELLED,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
  ],
  [OrderStatus.DRIVER_ON_THE_WAY]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.DRIVER_ARRIVED,
    OrderStatus.DRIVER_CANCELLED,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
  ],
  [OrderStatus.DRIVER_ARRIVED]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.TRIP_STARTED,
    OrderStatus.DRIVER_CANCELLED,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
  ],
  [OrderStatus.TRIP_STARTED]: [
    OrderStatus.TRIP_COMPLETED,
    OrderStatus.DRIVER_CANCELLED,
    // CUSTOMER_CANCELLED yoxdur: sərnişin maşındadır, tətbiqdən ləğv edib ödənişsiz gedə bilməz
    OrderStatus.ADMIN_CANCELLED,
    OrderStatus.DISPUTED,
  ],
  [OrderStatus.TRIP_COMPLETED]: [OrderStatus.RATING_PENDING, OrderStatus.COMPLETED],
  [OrderStatus.RATING_PENDING]: [OrderStatus.COMPLETED],
  [OrderStatus.COMPLETED]: [],
  [OrderStatus.CUSTOMER_CANCELLED]: [],
  [OrderStatus.DRIVER_CANCELLED]: [],
  [OrderStatus.ADMIN_CANCELLED]: [],
  [OrderStatus.DISPUTED]: [OrderStatus.WAITING_FOR_ADMIN, OrderStatus.COMPLETED, OrderStatus.ADMIN_CANCELLED],
  [OrderStatus.WAITING_FOR_ADMIN]: [OrderStatus.COMPLETED, OrderStatus.ADMIN_CANCELLED],
  [OrderStatus.QUEUED]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.DRIVER_HEADING_TO_CUSTOMER,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
    OrderStatus.DRIVER_CANCELLED,
  ],
  [OrderStatus.DRIVER_FINISHING_CURRENT_TRIP]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.DRIVER_HEADING_TO_CUSTOMER,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
    OrderStatus.DRIVER_CANCELLED,
  ],
  [OrderStatus.DRIVER_HEADING_TO_CUSTOMER]: [
    OrderStatus.SEARCHING_DRIVER, // sürücü ləğv etdi → növbəti sürücüyə ötürülür
    OrderStatus.DRIVER_ON_THE_WAY,
    OrderStatus.DRIVER_ARRIVED,
    OrderStatus.DRIVER_CANCELLED,
    OrderStatus.CUSTOMER_CANCELLED,
    OrderStatus.ADMIN_CANCELLED,
  ],
  [OrderStatus.EXPIRED]: [],
};

const TERMINAL = new Set([
  OrderStatus.COMPLETED,
  OrderStatus.CUSTOMER_CANCELLED,
  OrderStatus.DRIVER_CANCELLED,
  OrderStatus.ADMIN_CANCELLED,
  OrderStatus.EXPIRED,
]);

function canTransition(from, to) {
  return (ALLOWED_TRANSITIONS[from] || []).includes(to);
}

function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    const err = new Error(`Invalid order transition ${from} -> ${to}`);
    err.code = 'INVALID_STATE_TRANSITION';
    err.status = 409;
    throw err;
  }
}

function isActive(status) {
  return !TERMINAL.has(status);
}

/**
 * Səfər HƏQİQƏTƏN davam edir? isActive() bitmiş, amma qiymətləndirilməmiş (RATING_PENDING) səfəri də "aktiv" sayır:
 * buna görə son səfərini qiymətləndirməyən müştəri hesabını heç vaxt silə bilmirdi (ACTIVE_ORDER).
 */
function isOngoing(status) {
  return isActive(status) && status !== OrderStatus.TRIP_COMPLETED && status !== OrderStatus.RATING_PENDING;
}

module.exports = { OrderStatus, ALLOWED_TRANSITIONS, canTransition, assertTransition, isActive, isOngoing };
