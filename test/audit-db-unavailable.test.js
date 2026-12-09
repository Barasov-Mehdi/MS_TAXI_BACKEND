// AUDIT regression: baza müvəqqəti əlçatmaz olanda auth 401 yox, 503 qaytarmalıdır (refresh storm qarşısı).
jest.mock('../src/models', () => ({ User: { findById: jest.fn() }, Customer: {}, Driver: {} }));
const jwt = require('jsonwebtoken');
const config = require('../src/config');
const models = require('../src/models');
const { authenticate } = require('../src/middleware/auth');
const { isDbUnavailable, errorHandler } = require('../src/utils/errors');

const run = (token) => new Promise((resolve) => {
  const req = { headers: { authorization: `Bearer ${token}` }, method: 'GET', originalUrl: '/customers/me' };
  authenticate(req, {}, (err) => resolve(err));
});

test('baza əlçatmazdır → 503 TEMPORARILY_UNAVAILABLE (401 deyil)', async () => {
  const e = Object.assign(new Error('Server selection timed out'), { name: 'MongoServerSelectionError' });
  models.User.findById.mockImplementation(() => { throw e; });
  const token = jwt.sign({ sub: '507f1f77bcf86cd799439011', role: 'CUSTOMER' }, config.jwt.accessSecret);
  const err = await run(token);
  expect(err).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE', status: 503 });
});

test('mongoose bufer timeout → 503', async () => {
  models.User.findById.mockImplementation(() => { throw new Error('Operation `users.findOne()` buffering timed out after 10000ms'); });
  const token = jwt.sign({ sub: '507f1f77bcf86cd799439011', role: 'CUSTOMER' }, config.jwt.accessSecret);
  expect(await run(token)).toMatchObject({ status: 503 });
});

test('saxta / vaxtı bitmiş token hələ də 401', async () => {
  expect(await run(jwt.sign({ sub: 'x' }, 'wrong-secret'))).toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
  const expired = jwt.sign({ sub: 'x', exp: Math.floor(Date.now() / 1000) - 10 }, config.jwt.accessSecret);
  expect(await run(expired)).toMatchObject({ status: 401 });
});

test('errorHandler Mongo şəbəkə xətasını 503-ə çevirir', () => {
  const e = Object.assign(new Error('connection 3 to 127.0.0.1:27017 closed'), { name: 'MongoNetworkError' });
  expect(isDbUnavailable(e)).toBe(true);
  const res = { statusCode: 0, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; }, headersSent: false };
  errorHandler(e, { method: 'GET', originalUrl: '/x' }, res, () => {});
  expect(res.statusCode).toBe(503);
});
