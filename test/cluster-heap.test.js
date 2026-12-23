// Yaddaş limiti dyno ölçüsünə görə: Heroku-da Node 1 GB limiti görmür və zibili gec yığırdı.
const { heapLimitMb } = require('../src/cluster');
jest.mock('../src/server', () => ({ main: () => {} }));
test('heap limiti proseslər arasında bölünür və dyno yaddaşının yarısını keçmir', () => {
  expect(heapLimitMb(14336, 8)).toBe(896);
  expect(heapLimitMb(2560, 2)).toBe(640);
  expect(heapLimitMb(512, 1)).toBe(256);
  expect(heapLimitMb(65536, 1)).toBe(4096);
});
test('Procfile tək prosesə də limit verir', () => {
  const p = require('fs').readFileSync(require('path').join(__dirname, '../Procfile'), 'utf8');
  expect(p).toMatch(/^web: node .*--max-old-space-size=\$\(\( \$\{MEMORY_AVAILABLE:-1024\} \/ 2 \)\) src\/cluster\.js/m);
});
