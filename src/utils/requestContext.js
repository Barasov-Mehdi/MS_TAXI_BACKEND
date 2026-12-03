/**
 * Sorğu konteksti (AsyncLocalStorage): servis qatında (məs. sms.service) sorğunun IP-sini və Play Integrity
 * nəticəsini parametr ötürmədən oxumaq üçün. Sorğudan kənar çağırışlarda (fon işləri) get() → {}.
 */
const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

function middleware(req, res, next) {
  storage.run({ ip: req.ip || null, integrity: null }, () => next());
}

/** @returns {{ip?: string|null, integrity?: object|null}} */
function get() {
  return storage.getStore() || {};
}

/** Cari sorğunun kontekstinə dəyər yazır (kontekst yoxdursa heç nə etmir). */
function set(key, value) {
  const store = storage.getStore();
  if (store) store[key] = value;
}

module.exports = { middleware, get, set, storage };
