/**
 * Yüksək yük düzəlişləri:
 *  - dispatch çox instansiyada: vaxtı çatmış sifarişi yalnız "sahiblənən" server emal edir
 *  - auth: istifadəçi qısa müddət keşdən; sessiya uyğun gəlməyəndə bazadan təzə oxunur
 */
process.env.JWT_ACCESS_SECRET = 'test-access-secret-0123456789abcdef0123';

const mockOrderUpdate = jest.fn();
const mockUserReads = jest.fn();
const mockUsers = {};

function mockQuery(result) {
  const q = Promise.resolve(result);
  q.select = () => q; q.lean = () => q; q.sort = () => q; q.limit = () => q;
  return q;
}

jest.mock('../src/models', () => {
  // Real mongoose modelinə bənzər: findById(...).lean() və hydrate
  const User = {
    findById: (id) => {
      const q = { lean: async () => { mockUserReads(id); return mockUsers[String(id)] ? { ...mockUsers[String(id)] } : null; } };
      return q;
    },
    hydrate: (obj) => ({ ...obj, hydrated: true }),
  };
  return {
    User,
    Customer: { findOne: async () => ({ _id: 'c1' }) },
    Driver: { findOne: () => ({ select: () => ({}) }) },
    Order: {
      find: () => mockQuery([{ _id: 'o1' }, { _id: 'o2' }, { _id: 'o3' }]),
      updateOne: (...a) => mockOrderUpdate(...a),
      findById: () => mockQuery(null), // advanceOffer: sifariş yoxdur → tez qayıdır
    },
    OrderStatusHistory: {},
  };
});
jest.mock('../src/services/settings.service', () => ({ getSettings: jest.fn(async () => ({})) }));

describe('dispatch: çox instansiya sahiblənməsi', () => {
  test('claim rejimində yalnız sahiblənilən sifarişlər emal olunur', async () => {
    const dispatch = require('../src/services/dispatch.service');
    // o2-ni başqa server artıq götürüb
    mockOrderUpdate.mockImplementation(async (filter) => ({ modifiedCount: String(filter._id) === 'o2' ? 0 : 1 }));
    const processed = await dispatch.processDueOrders({ claim: true });
    expect(processed).toBe(2);
    expect(mockOrderUpdate).toHaveBeenCalledTimes(3);
    const f = mockOrderUpdate.mock.calls[0][0];
    expect(f.$or).toEqual([{ dispatchClaimUntil: null }, { dispatchClaimUntil: { $lte: expect.any(Date) } }]);
  });

  test('köhnə (lider) rejimdə sahiblənmə yazısı yoxdur', async () => {
    const dispatch = require('../src/services/dispatch.service');
    mockOrderUpdate.mockClear();
    const processed = await dispatch.processDueOrders({ claim: false });
    expect(processed).toBe(3);
    expect(mockOrderUpdate).not.toHaveBeenCalled();
  });
});

describe('auth: istifadəçi keşi', () => {
  const jwt = require('jsonwebtoken');
  const { authenticate } = require('../src/middleware/auth');
  const run = (token) => new Promise((resolve) => {
    const req = { headers: { authorization: `Bearer ${token}` }, originalUrl: '/customers/me', method: 'GET' };
    authenticate(req, {}, (err) => resolve({ err, req }));
  });

  beforeEach(() => mockUserReads.mockClear());

  test('5 san ərzində ikinci sorğu bazaya getmir', async () => {
    mockUsers.u1 = { _id: 'u1', role: 'CUSTOMER', isActive: true };
    const t = jwt.sign({ sub: 'u1', role: 'CUSTOMER' }, process.env.JWT_ACCESS_SECRET);
    const a = await run(t);
    const b = await run(t);
    expect(a.err).toBeUndefined();
    expect(b.err).toBeUndefined();
    expect(mockUserReads).toHaveBeenCalledTimes(1);
    expect(b.req.user.hydrated).toBe(true);
  });

  test('sürücü yeni cihazdan daxil olub (sessiya dəyişib): keşə baxmadan təzə oxunur', async () => {
    mockUsers.u2 = { _id: 'u2', role: 'DRIVER', isActive: true, activeSessionId: 's1' };
    const old = jwt.sign({ sub: 'u2', role: 'DRIVER', sid: 's1' }, process.env.JWT_ACCESS_SECRET);
    await run(old); // keşə düşür (s1)
    mockUsers.u2.activeSessionId = 's2'; // yeni cihaz
    const fresh = jwt.sign({ sub: 'u2', role: 'DRIVER', sid: 's2' }, process.env.JWT_ACCESS_SECRET);
    const r = await run(fresh);
    expect(r.err && r.err.code).not.toBe('SESSION_REPLACED');
    expect(mockUserReads).toHaveBeenCalledTimes(2); // uyğunsuzluqda bazadan təzə oxundu
  });

  test('deaktiv hesab keşdə qalmır: təzə oxunur və rədd edilir', async () => {
    mockUsers.u3 = { _id: 'u3', role: 'CUSTOMER', isActive: false };
    const t = jwt.sign({ sub: 'u3', role: 'CUSTOMER' }, process.env.JWT_ACCESS_SECRET);
    const r = await run(t);
    expect(r.err && r.err.code).toBe('USER_DISABLED');
  });
});
