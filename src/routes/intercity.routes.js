/**
 * Şəhərlərarası paylaşımlı taksi API-ləri. Autentifikasiya mövcud sistemdəndir (authenticate + rol).
 *
 * MÜŞTƏRİ  /customers/intercity
 *   GET    /cities                         şəhərlər, istiqamətlər, qiymət həddləri, xidmət aktivdirmi
 *   GET    /trips?fromCityId&toCityId&date=YYYY-MM-DD&seats=1&gender=any|female|male
 *   GET    /trips/:id                      elan + oturacaq sxemi (+ müştərinin öz seçimi / sifarişləri)
 *   POST   /trips/:id/hold   {seats:[code]}  oturacaqları müvəqqəti seçmək (əvvəlki seçim əvəz olunur)
 *   DELETE /trips/:id/hold                 seçimi ləğv etmək
 *   POST   /bookings  {tripId, passengers:[{seat, gender:'F'|'M', name?}], expectedTotalMinor?}  təsdiq
 *   GET    /bookings?scope=active|history
 *   GET    /bookings/:id
 *   POST   /bookings/:id/cancel  {reason?}
 *
 * SÜRÜCÜ   /drivers/intercity
 *   GET    /config                         elan forması: şəhərlər, qiymət həddləri, avtomobil, limit, sxem
 *   GET    /status                         adi sifarişlər şəhərlərarası səfərə görə bloklanıbmı (+ gecə istirahət xəbərdarlığı)
 *   GET    /trips?scope=active|history
 *   POST   /trips  {fromCityId, toCityId, date, time, seatPriceMinor, note?, publish?}
 *   GET    /trips/:id                      elan + oturacaqlar + sərnişinlər
 *   PATCH  /trips/:id {seatPriceMinor?, date?, time?, note?}
 *   POST   /trips/:id/activate | /deactivate | /cancel {reason?} | /start | /complete
 *
 * ADMİN    /admin/intercity   (ayarlar və istiqamətlər — yalnız baş admin; elanlar — şəhər səlahiyyəti ilə)
 *   GET/PUT /config                        xidmət aktiv/deaktiv, standart limit, qiymət həddləri, komissiya...
 *   GET    /layouts                        oturacaq sxemləri
 *   GET/POST /routes, PATCH/DELETE /routes/:id   şəhərlər arası istiqamətlər
 *   GET    /stats
 *   GET    /trips?status&driverId&fromCityId&toCityId&dateFrom&dateTo&cityId&page&limit
 *   GET    /trips/:id
 *   PATCH  /trips/:id {maxPassengers}       elan üzrə sərnişin limiti
 *   POST   /trips/:id/cancel {reason?}
 *   GET    /bookings?status&tripId&customerId&driverId&page&limit
 *   GET/PUT /drivers/:driverId/vehicle {layout?, seats?, maxPassengers?}   avtomobilin sxemi və limiti
 *   GET    /drivers/:driverId/trips        sürücünün elan tarixçəsi
 */
const express = require('express');
const { authenticate, requireRoles } = require('../middleware/auth');
const { requireSuperAdmin, requirePermission, loadDriverInScope } = require('../middleware/adminScope');
const { ok } = require('../utils/errors');
const { blockDuringMaintenance } = require('../services/maintenance.service');
const svc = require('../services/intercity/intercity.service');
const L = require('../services/intercity/layouts');
const { AuditLog } = require('../models');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

// ------------------------------------------------------------------ müştəri

const customerRouter = express.Router();
customerRouter.use(authenticate, requireRoles('CUSTOMER'));

customerRouter.get('/cities', wrap(async (req, res) => ok(res, await svc.listCitiesForApps())));
customerRouter.get('/trips', wrap(async (req, res) => ok(res, await svc.searchTrips(req.customer, req.query))));
customerRouter.get('/trips/:id', wrap(async (req, res) => ok(res, await svc.customerTripDetail(req.customer, req.params.id))));
customerRouter.post('/trips/:id/hold', blockDuringMaintenance, wrap(async (req, res) => {
  ok(res, await svc.holdSeats(req.customer, req.user, req.params.id, (req.body || {}).seats));
}));
customerRouter.delete('/trips/:id/hold', wrap(async (req, res) => ok(res, await svc.releaseHold(req.customer, req.params.id))));
customerRouter.post('/bookings', blockDuringMaintenance, wrap(async (req, res) => {
  ok(res, await svc.confirmBooking(req.customer, req.body || {}), {}, 201);
}));
customerRouter.get('/bookings', wrap(async (req, res) => ok(res, await svc.customerBookings(req.customer, req.query))));
customerRouter.get('/bookings/:id', wrap(async (req, res) => ok(res, await svc.customerBookingDetail(req.customer, req.params.id))));
customerRouter.post('/bookings/:id/cancel', wrap(async (req, res) => {
  ok(res, await svc.cancelBookingByCustomer(req.customer, req.params.id, String((req.body || {}).reason || '').slice(0, 300)));
}));

// ------------------------------------------------------------------ sürücü

const driverRouter = express.Router();
driverRouter.use(authenticate, requireRoles('DRIVER'));

driverRouter.get('/config', wrap(async (req, res) => ok(res, await svc.driverConfig(req.driver))));
driverRouter.get('/status', wrap(async (req, res) => ok(res, await svc.driverIntercityStatus(req.driver))));
driverRouter.get('/trips', wrap(async (req, res) => ok(res, await svc.driverTrips(req.driver, req.query))));
driverRouter.post('/trips', wrap(async (req, res) => ok(res, { trip: await svc.createTrip(req.driver, req.body || {}) }, {}, 201)));
driverRouter.get('/trips/:id', wrap(async (req, res) => ok(res, { trip: await svc.driverTripDetail(req.driver, req.params.id) })));
driverRouter.patch('/trips/:id', wrap(async (req, res) => ok(res, { trip: await svc.updateTrip(req.driver, req.params.id, req.body || {}) })));
driverRouter.post('/trips/:id/activate', wrap(async (req, res) => ok(res, { trip: await svc.activateTrip(req.driver, req.params.id) })));
driverRouter.post('/trips/:id/deactivate', wrap(async (req, res) => ok(res, { trip: await svc.deactivateTrip(req.driver, req.params.id) })));
driverRouter.post('/trips/:id/cancel', wrap(async (req, res) => {
  ok(res, { trip: await svc.cancelTripByDriver(req.driver, req.params.id, (req.body || {}).reason) });
}));
driverRouter.post('/trips/:id/start', wrap(async (req, res) => ok(res, { trip: await svc.startTrip(req.driver, req.params.id) })));
driverRouter.post('/trips/:id/complete', wrap(async (req, res) => ok(res, { trip: await svc.completeTrip(req.driver, req.params.id) })));

// ------------------------------------------------------------------ admin

const adminRouter = express.Router();
adminRouter.use(authenticate, requireRoles('ADMIN'), requirePermission('intercity'));

async function audit(req, action, entityType, entityId, oldValue, newValue, reason) {
  try {
    await AuditLog.create({ actorId: req.user._id, actorRole: 'ADMIN', action, entityType, entityId, oldValue, newValue, reason, ip: req.ip });
  } catch (e) {
    console.error('[intercity] audit', e && e.message);
  }
}

adminRouter.get('/config', wrap(async (req, res) => ok(res, { config: await svc.getConfig(), defaults: svc.DEFAULTS })));
adminRouter.put('/config', requireSuperAdmin, wrap(async (req, res) => {
  const old = await svc.getConfig();
  const config = await svc.updateConfig(req.body || {});
  await audit(req, 'INTERCITY_CONFIG', 'SystemSetting', null, old, config);
  ok(res, { config });
}));
adminRouter.get('/layouts', wrap(async (req, res) => {
  ok(res, { layouts: Object.values(L.LAYOUTS).map((l) => ({ ...L.publicLayout(l), passengerSeats: L.passengerSeatCodes(l).length })) });
}));

adminRouter.get('/routes', wrap(async (req, res) => ok(res, { routes: await svc.adminRoutes() })));
adminRouter.post('/routes', requireSuperAdmin, wrap(async (req, res) => {
  const route = await svc.adminCreateRoute(req.body || {});
  await audit(req, 'INTERCITY_ROUTE_CREATE', 'IntercityRoute', route._id, null, route);
  ok(res, { route }, {}, 201);
}));
adminRouter.patch('/routes/:id', requireSuperAdmin, wrap(async (req, res) => {
  const { old, route } = await svc.adminUpdateRoute(req.params.id, req.body || {});
  await audit(req, 'INTERCITY_ROUTE_UPDATE', 'IntercityRoute', route._id, old, route);
  ok(res, { route });
}));
adminRouter.delete('/routes/:id', requireSuperAdmin, wrap(async (req, res) => {
  const old = await svc.adminDeleteRoute(req.params.id);
  await audit(req, 'INTERCITY_ROUTE_DELETE', 'IntercityRoute', old._id, old, null);
  ok(res, { deleted: true });
}));

adminRouter.get('/stats', wrap(async (req, res) => ok(res, await svc.adminStats(req))));
adminRouter.get('/trips', wrap(async (req, res) => ok(res, await svc.adminTrips(req, req.query))));
adminRouter.get('/trips/:id', wrap(async (req, res) => ok(res, { trip: await svc.adminTripDetail(req, req.params.id) })));
adminRouter.patch('/trips/:id', wrap(async (req, res) => {
  const { old, trip } = await svc.adminSetTripMaxPassengers(req, req.params.id, (req.body || {}).maxPassengers);
  await audit(req, 'INTERCITY_TRIP_LIMIT', 'IntercityTrip', trip.id, { maxPassengers: old }, { maxPassengers: trip.maxPassengers });
  ok(res, { trip });
}));
adminRouter.post('/trips/:id/cancel', wrap(async (req, res) => {
  const reason = String((req.body || {}).reason || '').slice(0, 300);
  const trip = await svc.adminCancelTrip(req, req.params.id, reason);
  await audit(req, 'INTERCITY_TRIP_CANCEL', 'IntercityTrip', trip.id, null, { status: trip.status }, reason);
  ok(res, { trip });
}));
adminRouter.get('/bookings', wrap(async (req, res) => ok(res, await svc.adminBookings(req, req.query))));

adminRouter.get('/drivers/:driverId/vehicle', wrap(async (req, res) => {
  const driver = await loadDriverInScope(req, req.params.driverId, { allowDeleted: true });
  ok(res, await svc.adminVehicleConfig(driver));
}));
adminRouter.put('/drivers/:driverId/vehicle', wrap(async (req, res) => {
  const driver = await loadDriverInScope(req, req.params.driverId);
  const old = await svc.adminVehicleConfig(driver).catch(() => null);
  const next = await svc.adminSetVehicleConfig(driver, req.body || {});
  await audit(req, 'INTERCITY_VEHICLE_CONFIG', 'Vehicle', next.vehicleId, old, next);
  ok(res, next);
}));
adminRouter.get('/drivers/:driverId/trips', wrap(async (req, res) => {
  const driver = await loadDriverInScope(req, req.params.driverId, { allowDeleted: true });
  ok(res, await svc.adminTrips(req, { ...req.query, driverId: String(driver._id) }));
}));

module.exports = { customerRouter, driverRouter, adminRouter };
