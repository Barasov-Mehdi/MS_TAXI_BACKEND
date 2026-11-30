/**
 * Yük testi düzəlişi: konum yazısı transaction ilə toqquşub vaxtında bitməyəndə (MaxTimeMSExpired / WriteConflict)
 * xəta qaytarılmır, yazı atılır; konum 8–15 san sonra yenidən gəlir.
 */
const mockUpdateOne = jest.fn();

jest.mock('../src/models', () => ({
  Driver: { updateOne: (...a) => mockUpdateOne(...a), find: jest.fn() },
  Customer: { updateOne: (...a) => mockUpdateOne(...a) },
  Order: { findById: jest.fn() },
}));
jest.mock('../src/services/settings.service', () => ({ getSettings: jest.fn(async () => ({ maxLocationAccuracyMeters: 80, orderQueueActivationDistance: 300 })) }));
jest.mock('../src/websocket/emitter', () => ({ toCustomer: jest.fn(), toOrder: jest.fn(), toDriver: jest.fn() }));
jest.mock('../src/websocket/adminFeed', () => ({ driverLocation: jest.fn() }));

const { updateDriverLocation, updateCustomerLocation } = require('../src/services/location.service');

const query = (impl) => {
  const q = { maxTimeMS: jest.fn(() => impl()) };
  return q;
};

beforeEach(() => mockUpdateOne.mockReset());

test('yazıya maxTimeMS tətbiq olunur', async () => {
  const q = query(async () => ({}));
  mockUpdateOne.mockReturnValue(q);
  await updateDriverLocation({ _id: 'd1', currentOrderId: null }, { latitude: 40.4, longitude: 49.8, accuracy: 5 });
  expect(q.maxTimeMS).toHaveBeenCalledWith(expect.any(Number));
});

test('MaxTimeMSExpired → xəta atılmır, sürücü obyekti qaytarılır', async () => {
  mockUpdateOne.mockReturnValue(query(async () => { throw Object.assign(new Error('timeout'), { code: 50, codeName: 'MaxTimeMSExpired' }); }));
  const d = await updateDriverLocation({ _id: 'd1', currentOrderId: null }, { latitude: 40.4, longitude: 49.8, accuracy: 5 });
  expect(d.location.coordinates).toEqual([49.8, 40.4]);
});

test('WriteConflict → müştəri konumu da xətasız keçir', async () => {
  mockUpdateOne.mockReturnValue(query(async () => { throw Object.assign(new Error('conflict'), { code: 112 }); }));
  await expect(updateCustomerLocation({ _id: 'c1' }, { latitude: 40.4, longitude: 49.8 })).resolves.toBeTruthy();
});

test('başqa xəta (məs. şəbəkə) gizlədilmir', async () => {
  mockUpdateOne.mockReturnValue(query(async () => { throw Object.assign(new Error('net'), { name: 'MongoNetworkError' }); }));
  await expect(updateCustomerLocation({ _id: 'c1' }, { latitude: 40.4, longitude: 49.8 })).rejects.toThrow('net');
});
