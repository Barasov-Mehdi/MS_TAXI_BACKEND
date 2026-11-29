/**
 * Yeni imkanlar: avtomatik surge, sifariş qeydi/seçimləri, avadanlıq + "Evə gedirəm" filtri, bahşiş,
 * sürücünün sərnişini qiymətləndirməsi, səfər PIN-i, dəvət proqramı, PIN-in yalnız sərnişinə görünməsi.
 */
const mockOrder = { findById: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(async () => ({})), exists: jest.fn(), countDocuments: jest.fn() };
const mockCustomer = { findOne: jest.fn(), findById: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(), countDocuments: jest.fn() };
const mockCustomerRating = { create: jest.fn(), findOne: jest.fn() };
const mockPromo = { create: jest.fn(), find: jest.fn() };
jest.mock('../src/models', () => ({
  Order: mockOrder,
  Customer: mockCustomer,
  CustomerRating: mockCustomerRating,
  PromoCode: mockPromo,
  User: { findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ firstName: 'Aysel' }) }) })) },
  Driver: { updateOne: jest.fn() },
}));
let mockSettings = {};
jest.mock('../src/services/settings.service', () => ({ getSettings: jest.fn(async () => mockSettings) }));
const mockRealtime = { toDriver: jest.fn(), toCustomer: jest.fn(), toOrder: jest.fn() };
jest.mock('../src/websocket/emitter', () => mockRealtime);
jest.mock('../src/websocket/adminFeed', () => ({}));
const mockPush = { notifyTip: jest.fn(async () => true), sendToCustomer: jest.fn(async () => true) };
jest.mock('../src/services/push.service', () => mockPush);
jest.mock('../src/services/dispatch.service', () => ({}));
jest.mock('../src/services/wallet.service', () => ({}));

const { multiplierFor } = require('../src/services/surge.service');
const { fitsDestinationFilter, hasEquipment } = require('../src/services/matching.service');
const orderService = require('../src/services/order.service');
const referral = require('../src/services/referral.service');
const { publicOrder, withTripPin } = require('../src/utils/publicOrder');

beforeEach(() => {
  jest.clearAllMocks();
  mockSettings = {};
});

describe('Avtomatik surge', () => {
  const st = { autoSurgeThreshold: 1.5, autoSurgeSlope: 0.25, autoSurgeMax: 1.8 };
  test('tələb təklifdən çox deyilsə ×1', () => {
    expect(multiplierFor(2, 5, st)).toBe(1);
    expect(multiplierFor(0, 0, st)).toBe(1);
  });
  test('tələb artdıqca çarpan artır, 0.1 addımla', () => {
    // (8+1)/(1+1) = 4.5 → 1 + (4.5-1.5)*0.25 = 1.75 → 1.8 (yuvarlaq)
    expect(multiplierFor(8, 1, st)).toBe(1.8);
    // (5+1)/(2+1) = 2 → 1.125 → 1.1
    expect(multiplierFor(5, 2, st)).toBe(1.1);
  });
  test('yuxarı həddi keçmir', () => {
    expect(multiplierFor(100, 0, st)).toBe(1.8);
  });
});

describe('Sifariş qeydi və seçimlər', () => {
  test('qeyd təmizlənir və 200 simvolla kəsilir', () => {
    expect(orderService.cleanNote('  2-ci   podyezd  ')).toBe('2-ci podyezd');
    expect(orderService.cleanNote('x'.repeat(300))).toHaveLength(200);
    expect(orderService.cleanNote(null)).toBe('');
  });
  test('yalnız tanınan seçimlər, təkrarsız', () => {
    expect(orderService.cleanOptions(['pet', 'PET', 'CHILD_SEAT', 'HACK'])).toEqual(['PET', 'CHILD_SEAT']);
    expect(orderService.cleanOptions('PET')).toEqual([]);
  });
});

describe('Avadanlıq və "Evə gedirəm" filtri', () => {
  test('uşaq oturacağı tələb olunursa, yalnız avadanlığı olan sürücü', () => {
    expect(hasEquipment({ equipment: ['CHILD_SEAT'] }, ['CHILD_SEAT'])).toBe(true);
    expect(hasEquipment({ equipment: [] }, ['CHILD_SEAT'])).toBe(false);
    expect(hasEquipment({}, [])).toBe(true);
  });
  const settings = { destinationFilterEnabled: true, destinationFilterMinProgressPct: 20 };
  // Sürücü Bakı mərkəzində, hədəf ~11 km şimalda
  const driver = { location: { coordinates: [49.85, 40.40] }, destinationFilter: { lat: 40.50, lng: 49.85 } };
  test('filtr yoxdursa hər sifariş uyğundur', () => {
    expect(fitsDestinationFilter({ location: driver.location }, { lat: 40.3, lng: 49.8 }, settings)).toBe(true);
  });
  test('hədəfə doğru aparan sifariş uyğundur', () => {
    expect(fitsDestinationFilter(driver, { lat: 40.46, lng: 49.85 }, settings)).toBe(true);
  });
  test('əks istiqamətə aparan sifariş uyğun deyil', () => {
    expect(fitsDestinationFilter(driver, { lat: 40.35, lng: 49.85 }, settings)).toBe(false);
  });
  test('ayar söndürülübsə filtr nəzərə alınmır', () => {
    expect(fitsDestinationFilter(driver, { lat: 40.35, lng: 49.85 }, { destinationFilterEnabled: false })).toBe(true);
  });
});

describe('Bahşiş', () => {
  const order = { _id: 'o1', status: 'TRIP_STARTED', driverId: 'd1' };
  test('səfər zamanı bahşiş qoyulur, sürücüyə hadisə və push gedir', async () => {
    mockSettings = { tipsEnabled: true, maxTipMinor: 2000 };
    mockOrder.findOneAndUpdate.mockResolvedValue({ ...order, tipMinor: 300 });
    const r = await orderService.setTip({ order, amountMinor: 300 });
    expect(r.tipMinor).toBe(300);
    expect(mockRealtime.toDriver).toHaveBeenCalledWith('d1', 'order_tip', { orderId: 'o1', tipMinor: 300 });
    expect(mockPush.notifyTip).toHaveBeenCalled();
  });
  test('limitdən çox olmaz', async () => {
    mockSettings = { tipsEnabled: true, maxTipMinor: 2000 };
    await expect(orderService.setTip({ order, amountMinor: 5000 })).rejects.toMatchObject({ code: 'TIP_INVALID' });
  });
  test('səfər bitəndən sonra olmaz', async () => {
    mockSettings = { tipsEnabled: true };
    await expect(orderService.setTip({ order: { ...order, status: 'COMPLETED' }, amountMinor: 100 })).rejects.toMatchObject({ code: 'TIP_NOT_ALLOWED' });
  });
  test('söndürülübsə olmaz', async () => {
    mockSettings = { tipsEnabled: false };
    await expect(orderService.setTip({ order, amountMinor: 100 })).rejects.toMatchObject({ code: 'TIPS_DISABLED' });
  });
});

describe('Sürücü sərnişini qiymətləndirir', () => {
  const done = { _id: 'o1', driverId: 'd1', customerId: 'c1', status: 'COMPLETED', completedAt: new Date() };
  test('bitmiş səfərdən sonra qiymət yazılır və orta reytinq yenilənir', async () => {
    mockOrder.findById.mockResolvedValue(done);
    mockCustomerRating.create.mockResolvedValue({ score: 4, comment: '' });
    const r = await orderService.rateCustomer({ orderId: 'o1', driver: { _id: 'd1' }, score: 4 });
    expect(r.score).toBe(4);
    expect(mockCustomer.updateOne).toHaveBeenCalledWith({ _id: 'c1' }, expect.any(Array));
  });
  test('başqasının sifarişi olmaz', async () => {
    mockOrder.findById.mockResolvedValue(done);
    await expect(orderService.rateCustomer({ orderId: 'o1', driver: { _id: 'd2' }, score: 4 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  test('24 saatdan sonra olmaz', async () => {
    mockOrder.findById.mockResolvedValue({ ...done, completedAt: new Date(Date.now() - 25 * 3600 * 1000) });
    await expect(orderService.rateCustomer({ orderId: 'o1', driver: { _id: 'd1' }, score: 4 })).rejects.toMatchObject({ code: 'RATING_EXPIRED' });
  });
  test('ikinci dəfə: mövcud qiymət qaytarılır (təkrar sayılmır)', async () => {
    mockOrder.findById.mockResolvedValue(done);
    mockCustomerRating.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 11000 }));
    mockCustomerRating.findOne.mockResolvedValue({ score: 5 });
    const r = await orderService.rateCustomer({ orderId: 'o1', driver: { _id: 'd1' }, score: 3 });
    expect(r.score).toBe(5);
    expect(mockCustomer.updateOne).not.toHaveBeenCalled();
  });
});

describe('Səfər PIN-i', () => {
  const withPin = (o) => ({ select: () => Promise.resolve(o) });
  const base = { _id: 'o1', driverId: 'd1', status: 'DRIVER_ARRIVED', startPin: '4821', pinAttempts: 0 };
  test('düzgün PIN keçir', async () => {
    mockOrder.findById.mockReturnValue(withPin(base));
    await expect(orderService.verifyTripPin('o1', { _id: 'd1' }, '4821')).resolves.toBeUndefined();
  });
  test('səhv PIN sayılır və rədd olunur', async () => {
    mockOrder.findById.mockReturnValue(withPin(base));
    await expect(orderService.verifyTripPin('o1', { _id: 'd1' }, '1111')).rejects.toMatchObject({ code: 'TRIP_PIN_INVALID' });
    expect(mockOrder.updateOne).toHaveBeenCalledWith({ _id: 'o1' }, { $inc: { pinAttempts: 1 } });
  });
  test('PIN yazılmayıbsa TRIP_PIN_REQUIRED', async () => {
    mockOrder.findById.mockReturnValue(withPin(base));
    await expect(orderService.verifyTripPin('o1', { _id: 'd1' }, '')).rejects.toMatchObject({ code: 'TRIP_PIN_REQUIRED' });
  });
  test('çox səhv cəhddən sonra bloklanır', async () => {
    mockOrder.findById.mockReturnValue(withPin({ ...base, pinAttempts: 10 }));
    await expect(orderService.verifyTripPin('o1', { _id: 'd1' }, '4821')).rejects.toMatchObject({ code: 'TRIP_PIN_LOCKED' });
  });
  test('PIN-siz köhnə sifariş keçir', async () => {
    mockOrder.findById.mockReturnValue(withPin({ ...base, startPin: null }));
    await expect(orderService.verifyTripPin('o1', { _id: 'd1' }, '')).resolves.toBeUndefined();
  });
  test('PIN yalnız ayar açıq olanda və səfər başlamazdan əvvəl sərnişinə göstərilir', () => {
    const o = { _id: 'o1', status: 'DRIVER_ARRIVED', startPin: '4821', pricingSnapshot: {} };
    expect(withTripPin(o, publicOrder(o), true).startPin).toBe('4821');
    expect(withTripPin(o, publicOrder(o), false).startPin).toBeUndefined();
    expect(withTripPin({ ...o, status: 'TRIP_STARTED' }, publicOrder(o), true).startPin).toBeUndefined();
    // publicOrder özü PIN-i heç vaxt daxil etmir
    expect(publicOrder(o).startPin).toBeUndefined();
  });
});

describe('Dəvət proqramı', () => {
  const young = { _id: 'c2', createdAt: new Date(), referredBy: null };
  test('addan kod prefiksi (Azərbaycan hərfləri latına)', () => {
    expect(referral.prefixFromName('Şəhla')).toBe('SEHLA');
    expect(referral.prefixFromName('')).toBe('BARAS');
  });
  test('dostun kodu qəbul olunur', async () => {
    mockSettings = { referralEnabled: true, referralApplyDays: 30, referralRewardMinor: 200 };
    mockOrder.exists.mockResolvedValue(null);
    mockCustomer.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: 'c1' }) }) });
    mockCustomer.updateOne.mockResolvedValue({ modifiedCount: 1 });
    await expect(referral.applyCode(young, ' aysel7k2 ')).resolves.toMatchObject({ applied: true, rewardMinor: 200 });
    expect(mockCustomer.findOne).toHaveBeenCalledWith({ referralCode: 'AYSEL7K2', deletedAt: null });
  });
  test('öz kodu olmaz', async () => {
    mockSettings = { referralEnabled: true };
    mockOrder.exists.mockResolvedValue(null);
    mockCustomer.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: 'c2' }) }) });
    await expect(referral.applyCode(young, 'X1234')).rejects.toMatchObject({ code: 'REFERRAL_SELF' });
  });
  test('ilk səfərdən sonra olmaz', async () => {
    mockSettings = { referralEnabled: true };
    mockOrder.exists.mockResolvedValue({ _id: 'o9' });
    await expect(referral.applyCode(young, 'X1234')).rejects.toMatchObject({ code: 'REFERRAL_TOO_LATE' });
  });
  test('ilk səfərdən sonra hər ikisi promo kod alır (bir dəfə)', async () => {
    mockSettings = { referralEnabled: true, referralRewardMinor: 200, referralRewardDays: 60 };
    mockCustomer.findOneAndUpdate.mockResolvedValue({ _id: 'c2', userId: 'u2', referredBy: 'c1' });
    mockOrder.countDocuments.mockResolvedValue(0);
    mockCustomer.findById.mockReturnValue({ select: () => ({ lean: async () => ({ userId: 'u1', deletedAt: null }) }) });
    mockPromo.create.mockImplementation(async (d) => d);
    const out = await referral.rewardAfterTrip({ _id: 'o1', customerId: 'c2' });
    expect(mockPromo.create).toHaveBeenCalledTimes(2);
    expect(out.invitee.eligibleUserIds).toEqual(['u2']);
    expect(out.inviter.eligibleUserIds).toEqual(['u1']);
    expect(out.invitee.discountValue).toBe(200);
    expect(mockPush.sendToCustomer).toHaveBeenCalledTimes(2);
  });
  test('mükafat artıq verilibsə heç nə edilmir', async () => {
    mockSettings = { referralEnabled: true, referralRewardMinor: 200 };
    mockCustomer.findOneAndUpdate.mockResolvedValue(null);
    await expect(referral.rewardAfterTrip({ _id: 'o1', customerId: 'c2' })).resolves.toBeNull();
    expect(mockPromo.create).not.toHaveBeenCalled();
  });
});

describe('Sifarişə görə təhlükəsizlik PIN-i', () => {
  const { canEnterPin } = require('../src/services/matching.service');
  const st = { tripPinEnabled: false, pinMinDriverVersionCode: 13 };
  test('standart: PIN tələb olunmur', () => {
    expect(orderService.pinRequiredFor({ requirePin: false }, { appVersionCode: 13 }, st)).toBe(false);
  });
  test('sərnişin açıbsa PIN məcburidir', () => {
    expect(orderService.pinRequiredFor({ requirePin: true }, { appVersionCode: 13 }, st)).toBe(true);
  });
  test('admin hamı üçün açıbsa PIN məcburidir', () => {
    expect(orderService.pinRequiredFor({ requirePin: false }, { appVersionCode: 14 }, { ...st, tripPinEnabled: true })).toBe(true);
  });
  test('köhnə sürücü tətbiqində yoxlanış atlanır (səfər ilişib qalmasın)', () => {
    expect(orderService.pinRequiredFor({ requirePin: true }, { appVersionCode: 12 }, st)).toBe(false);
  });
  test('PIN-li sifariş yalnız yeni versiyalı sürücüyə təklif olunur', () => {
    expect(canEnterPin({ appVersionCode: 13 }, st)).toBe(true);
    expect(canEnterPin({ appVersionCode: 12 }, st)).toBe(false);
    expect(canEnterPin({}, st)).toBe(false);
  });
  test('PIN sərnişinə: sifariş PIN tələb edirsə göstərilir, etmirsə yox', () => {
    const o = { _id: 'o1', status: 'DRIVER_ASSIGNED', startPin: '1234', pricingSnapshot: {} };
    expect(withTripPin({ ...o, requirePin: true }, publicOrder(o), false).startPin).toBe('1234');
    expect(withTripPin({ ...o, requirePin: false }, publicOrder(o), false).startPin).toBeUndefined();
  });
});

describe('Uşaq rejimi', () => {
  test('PIN axtarış zamanı da görünür (valideyn əvvəlcədən göndərsin), cavabda childMode var', () => {
    const o = { _id: 'o1', status: 'SEARCHING_DRIVER', startPin: '5555', requirePin: true, childMode: true, pricingSnapshot: {} };
    const out = withTripPin(o, publicOrder(o), false);
    expect(out.startPin).toBe('5555');
    expect(out.childMode).toBe(true);
  });
  test('səfər başlayandan sonra PIN göstərilmir', () => {
    const o = { _id: 'o1', status: 'TRIP_STARTED', startPin: '5555', requirePin: true, childMode: true, pricingSnapshot: {} };
    expect(withTripPin(o, publicOrder(o), false).startPin).toBeUndefined();
  });
  test('uşaq rejimi PIN-i məcburi edir', () => {
    expect(orderService.pinRequiredFor({ requirePin: true }, { appVersionCode: 13 }, { pinMinDriverVersionCode: 13 })).toBe(true);
  });
});

describe('Uşaq rejimi: əlavə tədbirlər', () => {
  const { trustedForChild } = require('../src/services/matching.service');
  const st = { childModeMinDriverRating: 4.7, childModeMinDriverTrips: 20 };
  test('yalnız yüksək reytinqli və təcrübəli sürücü', () => {
    expect(trustedForChild({ ratingAvg: 4.9, ratingCount: 50 }, st)).toBe(true);
    expect(trustedForChild({ ratingAvg: 4.5, ratingCount: 50 }, st)).toBe(false);
    expect(trustedForChild({ ratingAvg: 5, ratingCount: 3 }, st)).toBe(false); // yeni sürücü
  });
  test('həddlər 0 → filtr yoxdur', () => {
    expect(trustedForChild({ ratingAvg: 3, ratingCount: 0 }, { childModeMinDriverRating: 0, childModeMinDriverTrips: 0 })).toBe(true);
  });
  test('valideynə uşağın adı ilə bildiriş gedir', async () => {
    mockPush.sendToCustomer.mockResolvedValue(true);
    await orderService.notifyParent({ _id: 'o1', customerId: 'c1', passenger: { name: 'Əli' }, stops: [{ label: 'Məktəb' }] }, 'completed');
    expect(mockPush.sendToCustomer).toHaveBeenCalledWith('c1', expect.objectContaining({ title: 'Əli çatdı ✅', body: 'Səfər bitdi: Məktəb', type: 'child_trip' }));
  });
});
