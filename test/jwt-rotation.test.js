/** JWT açar rotasiyası: köhnə açarla imzalanmış token JWT_ACCESS_SECRET_PREVIOUS təyin olunanda keçir, silinəndə keçmir. */
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const { verifyAccess } = require('../src/utils/jwtKeys');

const OLD = 'old-secret-0123456789abcdef0123456789';
afterEach(() => { delete process.env.JWT_ACCESS_SECRET_PREVIOUS; });

test('cari açar həmişə keçir', () => {
  const t = jwt.sign({ sub: 'u1' }, config.jwt.accessSecret, { expiresIn: '5m' });
  expect(verifyAccess(t).sub).toBe('u1');
});
test('köhnə açar: PREVIOUS yoxdursa rədd, varsa keçir', () => {
  const t = jwt.sign({ sub: 'u2' }, OLD, { expiresIn: '5m' });
  expect(() => verifyAccess(t)).toThrow();
  process.env.JWT_ACCESS_SECRET_PREVIOUS = OLD;
  expect(verifyAccess(t).sub).toBe('u2');
});
test('cihaz tokeni (:device) də köhnə açarla keçir', () => {
  const t = jwt.sign({ sub: 'd1', scope: 'device', sid: 's' }, `${OLD}:device`, { expiresIn: '5m' });
  process.env.JWT_ACCESS_SECRET_PREVIOUS = OLD;
  expect(verifyAccess(t, ':device').sub).toBe('d1');
  expect(() => verifyAccess(t)).toThrow();
});
test('vaxtı bitmiş token köhnə açarla "xilas" edilmir', () => {
  const t = jwt.sign({ sub: 'u3', exp: Math.floor(Date.now() / 1000) - 10 }, config.jwt.accessSecret);
  process.env.JWT_ACCESS_SECRET_PREVIOUS = OLD;
  expect(() => verifyAccess(t)).toThrow(/expired/);
});
test('saxta açar heç vaxt keçmir', () => {
  process.env.JWT_ACCESS_SECRET_PREVIOUS = OLD;
  expect(() => verifyAccess(jwt.sign({ sub: 'x' }, 'attacker-secret'))).toThrow();
});
