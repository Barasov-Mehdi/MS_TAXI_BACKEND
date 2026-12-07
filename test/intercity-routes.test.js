/** Şəhərlərarası API: rol yoxlaması, marşrutlar, admin səlahiyyəti (servis mock edilib). */
jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    const role = req.headers['x-role'];
    if (!role) {
      const { AppError } = require('../src/utils/errors');
      return next(new AppError('UNAUTHORIZED', 'Missing token', 401));
    }
    req.user = { _id: 'u1', role, adminCityId: req.headers['x-city'] || null };
    if (role === 'CUSTOMER') req.customer = { _id: 'c1' };
    if (role === 'DRIVER') req.driver = { _id: 'd1' };
    next();
  },
  requireRoles: (...roles) => (req, res, next) => {
    const { AppError } = require('../src/utils/errors');
    return roles.includes(req.user.role) ? next() : next(new AppError('FORBIDDEN', 'Insufficient role', 403));
  },
}));
jest.mock('../src/services/maintenance.service', () => ({ blockDuringMaintenance: (req, res, next) => next() }));
jest.mock('../src/models', () => ({ AuditLog: { create: jest.fn(async () => ({})) }, Driver: {}, Order: {} }));
jest.mock('../src/services/intercity/intercity.service', () => ({
  DEFAULTS: {},
  getConfig: jest.fn(async () => ({ enabled: true })),
  updateConfig: jest.fn(async (p) => p),
  listCitiesForApps: jest.fn(async () => ({ cities: [] })),
  searchTrips: jest.fn(async () => ({ trips: [] })),
  holdSeats: jest.fn(async () => ({ hold: {} })),
  confirmBooking: jest.fn(async () => ({ booking: { id: 'b1' } })),
  createTrip: jest.fn(async () => ({ id: 't1' })),
  adminStats: jest.fn(async () => ({})),
}));

const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../src/utils/errors');
const svc = require('../src/services/intercity/intercity.service');
const { customerRouter, driverRouter, adminRouter } = require('../src/routes/intercity.routes');

const app = express();
app.use(express.json());
app.use('/customers/intercity', customerRouter);
app.use('/drivers/intercity', driverRouter);
app.use('/admin/intercity', adminRouter);
app.use(errorHandler);

describe('intercity API', () => {
  test('token olmadan 401', async () => {
    await request(app).get('/customers/intercity/cities').expect(401);
  });
  test('rollar: müştəri sürücü API-sinə, sürücü müştəri API-sinə girə bilmir', async () => {
    await request(app).post('/drivers/intercity/trips').set('x-role', 'CUSTOMER').send({}).expect(403);
    await request(app).post('/customers/intercity/bookings').set('x-role', 'DRIVER').send({}).expect(403);
    await request(app).get('/admin/intercity/stats').set('x-role', 'DRIVER').expect(403);
  });
  test('müştəri axtarış və təsdiq; servisə sahibin öz profili ötürülür', async () => {
    await request(app).get('/customers/intercity/trips?fromCityId=a&toCityId=b').set('x-role', 'CUSTOMER').expect(200);
    expect(svc.searchTrips).toHaveBeenCalledWith({ _id: 'c1' }, expect.objectContaining({ fromCityId: 'a' }));
    const r = await request(app).post('/customers/intercity/bookings').set('x-role', 'CUSTOMER').send({ tripId: 't1', passengers: [] }).expect(201);
    expect(r.body.data.booking.id).toBe('b1');
  });
  test('sürücü elanı', async () => {
    await request(app).post('/drivers/intercity/trips').set('x-role', 'DRIVER').send({ fromCityId: 'a' }).expect(201);
    expect(svc.createTrip).toHaveBeenCalledWith({ _id: 'd1' }, { fromCityId: 'a' });
  });
  test('ayarları yalnız baş admin dəyişir', async () => {
    await request(app).put('/admin/intercity/config').set('x-role', 'ADMIN').set('x-city', '507f1f77bcf86cd799439011').send({ enabled: false }).expect(403);
    await request(app).put('/admin/intercity/config').set('x-role', 'ADMIN').send({ enabled: false }).expect(200);
    expect(svc.updateConfig).toHaveBeenCalledWith({ enabled: false });
  });
});
