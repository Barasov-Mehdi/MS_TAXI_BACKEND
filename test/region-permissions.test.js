/** Bölgə admininin bölmələri: nə açıqdır, nə bağlıdır (server tərəfi). */
const express = require('express');
const request = require('supertest');
const scope = require('../src/middleware/adminScope');

const CITY = 'aaaaaaaaaaaaaaaaaaaaaaaa';
let user;
const app = express();
app.use('/admin', (req, res, next) => { req.user = user; next(); }, scope.regionGate, (req, res) => res.json({ ok: 1 }));
app.use((e, req, res, next) => res.status(e.status || 500).json({ code: e.code }));
const code = async (m, p) => (await request(app)[m](`/admin${p}`)).status;
const region = (adminPermissions) => ({ role: 'ADMIN', adminCityId: CITY, adminPermissions });
const ID = '111111111111111111111111';

const NEVER = [
  ['get', '/pricing-rules'], ['post', '/pricing-rules'], ['patch', `/pricing-rules/${ID}`], ['get', '/promo-codes'], ['get', '/region-discounts'], ['post', '/region-discounts'], ['delete', `/region-discounts/${ID}`], ['post', '/promo-codes'],
  ['get', '/settings'], ['patch', '/settings'], ['get', '/admins'], ['post', '/admins'], ['patch', `/admins/${ID}`], ['post', '/cities'],
  ['put', '/maintenance'], ['put', '/map'], ['get', '/capacity'], ['get', '/app-version'], ['get', '/push/status'], ['post', '/push/test'],
  ['get', '/PRICING-RULES/'], ['get', '/sabah-elave-olunan-bolme'],
];
const CORE = [
  ['get', '/me'], ['get', '/stats'], ['get', '/orders'], ['post', `/orders/${ID}/cancel`], ['get', '/drivers'], ['get', `/drivers/${ID}/overview`],
  ['patch', `/drivers/${ID}`], ['get', '/documents/queue'], ['get', '/support/threads'], ['get', '/live'], ['get', '/cities'], ['patch', `/cities/${CITY}`],
  ['post', `/users/${ID}/disable`], ['get', '/audit'], ['get', '/maintenance'],
];
const BY = {
  customers: [['get', '/customers'], ['get', '/customer-support/threads']],
  feedback: [['get', '/ratings'], ['patch', `/complaints/${ID}`], ['get', '/issues']],
  wallet: [['post', `/drivers/${ID}/wallet/top-up`], ['post', `/drivers/${ID}/wallet/TOP-UP/`], ['get', '/wallet-transactions']],
  reports: [['get', '/reports']],
  news: [['post', '/news'], ['post', '/support/broadcast']],
};

test('baş admin üçün heç nə bağlı deyil', async () => {
  user = { role: 'ADMIN', adminCityId: null };
  for (const [m, p] of [...NEVER, ...CORE, ...Object.values(BY).flat()]) expect([p, await code(m, p)]).toEqual([p, 200]);
});
test('bölgə admini: qiymət, promo, ayar, admin bölmələri BÜTÜN icazələrlə belə bağlıdır', async () => {
  user = region(scope.PERMISSIONS);
  for (const [m, p] of NEVER) expect([p, await code(m, p)]).toEqual([p, 403]);
});
test('əsas iş heç bir icazə olmadan da açıqdır', async () => {
  user = region([]);
  for (const [m, p] of CORE) expect([p, await code(m, p)]).toEqual([p, 200]);
  for (const [m, p] of Object.values(BY).flat()) expect([p, await code(m, p)]).toEqual([p, 403]);
});
test('hər icazə yalnız öz bölməsini açır', async () => {
  for (const perm of Object.keys(BY)) {
    user = region([perm]);
    for (const [k, list] of Object.entries(BY)) for (const [m, p] of list) expect([perm, p, await code(m, p)]).toEqual([perm, p, k === perm ? 200 : 403]);
  }
});
test('köhnə bölgə admini (icazə seçilməyib) standart dəsti alır', () => {
  expect(scope.permissionsOf({})).toEqual(['customers', 'feedback', 'wallet']);
  expect(scope.permissionsOf({ adminPermissions: ['map', 'pricing'] })).toEqual(['map']);
});
test('xəritə, şəhərlərarası və reklam router-ləri', async () => {
  const run = async (mw, u) => { let e; await mw({ user: u }, {}, (x) => { e = x; }); return e ? e.status : 200; };
  expect(await run(scope.requirePermission('map'), region(null))).toBe(403);
  expect(await run(scope.requirePermission('map'), region(['map']))).toBe(200);
  expect(await run(scope.requirePermission('intercity'), { adminCityId: null })).toBe(200);
  const fs = require('fs');
  for (const f of ['places', 'mapSearch', 'trafficLights', 'roadAlerts']) expect(fs.readFileSync(require.resolve(`../src/routes/admin.${f}.routes.js`), 'utf8')).toMatch(/router\.use\(authenticate, requireRoles\('ADMIN'\), requirePermission\('map'\)\)/);
  for (const f of ['admin.billboards', 'sponsoredPlaces']) expect(fs.readFileSync(require.resolve(`../src/routes/${f}.routes.js`), 'utf8')).toMatch(/requireRoles\('ADMIN'\), requireSuperAdmin\)/);
});
