/**
 * Yük testi düzəlişi: Mongo transaction toqquşması (WriteConflict / TransientTransactionError) avtomatik təkrarlanır,
 * digər xətalar dərhal ötürülür.
 */
const { retryTransient, isTransientTxnError } = require('../src/services/order.service');

const transient = () => Object.assign(new Error('WriteConflict'), { hasErrorLabel: (l) => l === 'TransientTransactionError' });

describe('retryTransient', () => {
  test('toqquşmadan sonra uğurla bitir', async () => {
    let calls = 0;
    const r = await retryTransient(async () => {
      calls += 1;
      if (calls < 3) throw transient();
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(calls).toBe(3);
  });

  test('cəhdlər tükənəndə son xətanı atır', async () => {
    let calls = 0;
    await expect(retryTransient(async () => { calls += 1; throw transient(); })).rejects.toThrow('WriteConflict');
    expect(calls).toBe(4);
  });

  test('adi xəta (məs. 409) təkrarlanmır', async () => {
    let calls = 0;
    const e = Object.assign(new Error('ORDER_NOT_AVAILABLE'), { status: 409 });
    await expect(retryTransient(async () => { calls += 1; throw e; })).rejects.toBe(e);
    expect(calls).toBe(1);
  });

  test('WriteConflict kodu (112) da tanınır', () => {
    expect(isTransientTxnError({ code: 112 })).toBe(true);
    expect(isTransientTxnError({ code: 11000 })).toBe(false);
    expect(isTransientTxnError(null)).toBe(false);
  });
});
