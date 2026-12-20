/* Sürücünün naviqasiya marşrutu: yoxlama və saxlama (Redis yoxdursa yaddaş). */
const assert = require('assert');
const svc = require('../src/services/driverRoute.service');

describe('driverRoute.service', () => {
  beforeEach(() => svc._mem.clear());

  it('düzgün polyline və faza qəbul olunur', () => {
    const r = svc.sanitize({ poly: '_p~iF~ps|U_ulLnnqC_mqNvxq`@', phase: 'pickup' });
    assert.deepStrictEqual(r, { poly: '_p~iF~ps|U_ulLnnqC_mqNvxq`@', phase: 'pickup', done: 0 });
    assert.strictEqual(svc.sanitize({ poly: 'abc', phase: 'trip', done: 2 }).done, 2);
  });

  it('səhv məlumat rədd olunur (boş, yad simvol, çox uzun, faza yoxdur)', () => {
    assert.strictEqual(svc.sanitize(null), null);
    assert.strictEqual(svc.sanitize({ poly: '', phase: 'pickup' }), null);
    assert.strictEqual(svc.sanitize({ poly: 'abc def', phase: 'pickup' }), null); // boşluq polyline simvolu deyil
    assert.strictEqual(svc.sanitize({ poly: '<script>', phase: 'pickup' }), null);
    assert.strictEqual(svc.sanitize({ poly: 'a'.repeat(svc.MAX_POLY + 1), phase: 'pickup' }), null);
    assert.strictEqual(svc.sanitize({ poly: 'abc', phase: 'x' }), null);
    assert.strictEqual(svc.sanitize({ poly: 'abc', phase: 'trip', done: -1 }).done, 0);
  });

  it('saxlanılır və oxunur (Redis yoxdursa yaddaş)', async () => {
    await svc.save('64b000000000000000000001', { poly: 'abc', phase: 'trip', done: 0, at: 1 });
    assert.deepStrictEqual(await svc.load('64b000000000000000000001'), { poly: 'abc', phase: 'trip', done: 0, at: 1 });
    assert.strictEqual(await svc.load('64b000000000000000000002'), null);
  });
});
