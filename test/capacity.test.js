/**
 * Kapasite xülasəsi (Redis-siz rejim): soketlər rola görə sayılır, yük faizi və tövsiyə hesablanır.
 */
const cap = require('../src/services/capacity.service');

function fakeIo(roles) {
  const sockets = new Map(roles.map((r, i) => [String(i), { user: { role: r } }]));
  return { of: () => ({ sockets }) };
}

test('səviyyə hədləri', () => {
  expect(cap.levelOf(0.3)).toBe('ok');
  expect(cap.levelOf(0.65)).toBe('warn');
  expect(cap.levelOf(0.9)).toBe('critical');
});

test('az yükdə: normal, soketlər rola görə sayılır', async () => {
  cap._setIo(fakeIo(['DRIVER', 'DRIVER', 'CUSTOMER', 'ADMIN']));
  cap.sample();
  const o = await cap.overview();
  expect(o.totals).toEqual({ DRIVER: 2, CUSTOMER: 1, ADMIN: 1, total: 4 });
  expect(o.processes).toBe(1);
  expect(o.level).toBe('ok');
  expect(o.advice[0]).toMatch(/normal/);
});

test('yük 60%-i keçəndə dyno əlavə etmək tövsiyə olunur', async () => {
  const roles = [];
  // proses limiti utils/overload-dan gəlir (yaddaşsız mühitdə 4000): 3000 soket = 75%
  for (let i = 0; i < 3000; i++) roles.push(i % 2 ? 'DRIVER' : 'CUSTOMER');
  cap._setIo(fakeIo(roles));
  cap.sample();
  const o = await cap.overview();
  expect(o.loadPct).toBeGreaterThanOrEqual(60);
  expect(['warn', 'critical']).toContain(o.level);
  expect(o.advice.join(' ')).toMatch(/dyno/);
});
