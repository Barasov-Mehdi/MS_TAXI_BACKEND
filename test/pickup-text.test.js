/* Müştərinin telefonu ünvanı tapmağa macal tapmayıbsa sürücü yenə real ünvan görür; axtarış sifarişi heç vaxt dayandırmır. */
jest.mock('../src/services/knownPlace.service', () => ({ reverse: jest.fn() }));
const { reverse } = require('../src/services/knownPlace.service');
const { resolvePickupText } = require('../src/services/order.service');
const P = { lat: 40.4, lng: 49.85, label: 'Cari məkan' };

test('ünvan yoxdursa bazadan tapılır', async () => {
  reverse.mockResolvedValue({ label: 'Nizami küçəsi 12', address: 'Nizami küçəsi 12, Bakı' });
  expect(await resolvePickupText(P)).toEqual({ label: 'Nizami küçəsi 12', address: 'Nizami küçəsi 12, Bakı' });
});
test('müştərinin seçdiyi ünvana toxunulmur', async () => {
  reverse.mockClear();
  expect(await resolvePickupText({ ...P, label: 'Ev', address: 'Ev 5' })).toEqual({ label: 'Ev', address: 'Ev 5' });
  expect(reverse).not.toHaveBeenCalled();
});
test('axtarış ilişsə, xəta versə və ya heç nə tapmasa sifariş gözləmir', async () => {
  const same = { label: 'Cari məkan', address: '' };
  reverse.mockRejectedValue(new Error('db'));
  expect(await resolvePickupText(P)).toEqual(same);
  reverse.mockResolvedValue(null);
  expect(await resolvePickupText(P)).toEqual(same);
  reverse.mockReturnValue(new Promise(() => {}));
  const t = Date.now();
  expect(await resolvePickupText(P)).toEqual(same);
  expect(Date.now() - t).toBeLessThan(2000);
});
