// AUDIT regression: müştəri ləğvi köhnə (stale) sənədlə gəldikdə başlamış səfəri ləğv etməməlidir.
// Əvvəl: order.save() yalnız _id ilə yazırdı → TRIP_STARTED sifariş CUSTOMER_CANCELLED olurdu (pulsuz səfər).
jest.mock('../src/models', () => ({
  Order: { findById: jest.fn(), findOneAndUpdate: jest.fn() },
  OrderStatusHistory: { create: jest.fn(async () => [{}]) },
  Driver: { updateOne: jest.fn(async () => ({})), findById: jest.fn() },
  Customer: {}, Rating: {}, TripEarning: {}, OrderIssue: {}, User: {},
}));
jest.mock('../src/websocket/emitter', () => ({ toCustomer: jest.fn(), toDriver: jest.fn(), toOrder: jest.fn(), toAdminCity: jest.fn() }));
jest.mock('../src/websocket/adminFeed', () => ({ orderChanged: jest.fn(), driverChanged: jest.fn(), issue: jest.fn(), feedback: jest.fn() }));
jest.mock('../src/services/settings.service', () => ({ getSettings: jest.fn(async () => ({ maxRedispatch: 5 })) }));
jest.mock('../src/services/fees.service', () => ({ cancellationFeeFor: jest.fn(async () => ({ amountMinor: 0 })), addCustomerDebt: jest.fn() }));
jest.mock('../src/services/push.service', () => ({ notifyOrderCancelled: jest.fn(async () => true) }));
jest.mock('../src/services/dispatch.service', () => ({ releaseDriverLock: jest.fn(), startDispatch: jest.fn(), dispatchConfig: () => ({}) }));

const mongoose = require('mongoose');
const models = require('../src/models');
const orderService = require('../src/services/order.service');

const chainable = (value) => ({ session: () => Promise.resolve(value), then: (res, rej) => Promise.resolve(value).then(res, rej) });

beforeEach(() => {
  jest.clearAllMocks();
  models.Driver.findById.mockReturnValue(chainable({ _id: 'drv', currentOrderId: null, queuedOrderIds: [], save: jest.fn() }));
});

function sessionMock() {
  return { startTransaction: jest.fn(), commitTransaction: jest.fn(), abortTransaction: jest.fn(), endSession: jest.fn() };
}

test('ləğv yazısı şərtlidir: status və versiya oxunduğu kimi olmalıdır ($where)', async () => {
  const session = sessionMock();
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  const order = { _id: 'o1', status: 'DRIVER_ARRIVED', driverId: 'drv', customerId: 'cus', version: 7, save: jest.fn().mockResolvedValue() };
  await orderService.cancelOrder({ order, user: { _id: 'u' }, role: 'CUSTOMER', reason: 'x' });
  expect(order.$where).toEqual({ status: 'DRIVER_ARRIVED', version: 7 });
  expect(order.save).toHaveBeenCalledWith({ session });
  expect(session.commitTransaction).toHaveBeenCalled();
});

test('sürücü bu arada səfəri başladıbsa (şərt uyğun gəlmir) → 409 ORDER_STATE_CHANGED, commit yoxdur', async () => {
  const session = sessionMock();
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  const notFound = Object.assign(new Error('No document found'), { name: 'DocumentNotFoundError' });
  const order = { _id: 'o2', status: 'DRIVER_ARRIVED', driverId: 'drv', customerId: 'cus', version: 3, save: jest.fn().mockRejectedValue(notFound) };
  await expect(orderService.cancelOrder({ order, user: { _id: 'u' }, role: 'CUSTOMER', reason: 'x' }))
    .rejects.toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 409 });
  expect(session.commitTransaction).not.toHaveBeenCalled();
  expect(session.abortTransaction).toHaveBeenCalled();
  expect(models.Driver.updateOne).not.toHaveBeenCalled();
});

test('paralel commit olunmamış dəyişiklik (WriteConflict) → 409, 5xx deyil', async () => {
  const session = sessionMock();
  jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
  const wc = Object.assign(new Error('WriteConflict'), { code: 112, codeName: 'WriteConflict' });
  const order = { _id: 'o3', status: 'DRIVER_ON_THE_WAY', driverId: 'drv', customerId: 'cus', version: 1, save: jest.fn().mockRejectedValue(wc) };
  await expect(orderService.cancelOrder({ order, user: { _id: 'u' }, role: 'CUSTOMER', reason: 'x' }))
    .rejects.toMatchObject({ code: 'ORDER_STATE_CHANGED', status: 409 });
});
