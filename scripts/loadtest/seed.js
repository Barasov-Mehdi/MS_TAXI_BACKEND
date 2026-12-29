// Yük testi üçün test verisi: N sürücü + M müştəri, Bakı mərkəzi ətrafında.
// İstifadə: npm run loadtest:seed -- <sürücü> <müştəri>   (məs. 3000 8000)
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
// Təhlükəsizlik: bu skript drivers/orders kolleksiyalarını SİLİR. Yalnız lokal/test bazasında işləyir.
const _uri = process.env.MONGODB_URI || '';
// AUDIT: əvvəl LOADTEST_ALLOW_PROD=true ilə İSTƏNİLƏN bazada (production da) sürücü/sifariş məlumatları silinə bilərdi.
// İndi lokal olmayan baza yalnız LOADTEST_TARGET=staging VƏ ünvanında staging/stg/loadtest sözü olduqda qəbul olunur.
const _local = /\/\/(localhost|127\.0\.0\.1|mongo)(:|\/)/.test(_uri);
const _staging = process.env.LOADTEST_TARGET === 'staging' && /(staging|stg|loadtest)/i.test(_uri);
if (!_local && !_staging) {
  console.error('[loadtest] Baza lokal deyil və staging kimi tanınmadı. Yalnız LOADTEST_TARGET=staging və ünvanında "staging"/"stg"/"loadtest" olan bazada işləyir. Production-da işlətməyin!');
  process.exit(1);
}
const appDir = path.join(__dirname, '..', '..');
const N_DRIVERS = Number(process.argv[2] || 3000);
const N_CUSTOMERS = Number(process.argv[3] || 8000);
process.env.MONGO_AUTO_INDEX = 'true';
const mongoose = require('mongoose');
const { User, Driver, Customer } = require(path.join(appDir, 'src/models'));

const CENTER = { lat: 40.4093, lng: 49.8671 }; // Bakı
const rnd = (r) => (Math.random() - 0.5) * 2 * r;

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await Promise.all([User, Driver, Customer].map((m) => m.syncIndexes()));
  await Promise.all([User.deleteMany({ phone: /^\+99490/ }), Driver.deleteMany({}), Customer.deleteMany({})]);

  const users = [];
  for (let i = 0; i < N_DRIVERS; i++) {
    users.push({ _id: new mongoose.Types.ObjectId(), role: 'DRIVER', phone: `+99490${String(i).padStart(7, '0')}`, phoneVerified: true, firstName: 'LT', lastName: `D${i}`, activeSessionId: `lt-d-${i}` });
  }
  for (let i = 0; i < N_CUSTOMERS; i++) {
    users.push({ _id: new mongoose.Types.ObjectId(), role: 'CUSTOMER', phone: `+99490${String(5000000 + i).padStart(7, '0')}`, phoneVerified: true, username: `lt_c_${i}`, usernameLower: `lt_c_${i}`, firstName: 'LT', lastName: `C${i}` });
  }
  for (let i = 0; i < users.length; i += 2000) await User.insertMany(users.slice(i, i + 2000), { ordered: false });

  const now = new Date();
  const drivers = users.filter((u) => u.role === 'DRIVER').map((u) => {
    const lat = CENTER.lat + rnd(0.06);
    const lng = CENTER.lng + rnd(0.08);
    return {
      userId: u._id, isOnline: true, isVerified: true, isActive: true, onlineSince: now,
      walletBalanceMinor: 1_000_000, ratingAvg: 4.8, ratingCount: 50,
      location: { type: 'Point', coordinates: [lng, lat] },
      locationMeta: { accuracy: 10, heading: 0, speed: 0, timestamp: now },
      locationUpdatedAt: now, locationFixAt: now,
    };
  });
  for (let i = 0; i < drivers.length; i += 2000) await Driver.insertMany(drivers.slice(i, i + 2000), { ordered: false });
  // AYNA yük testi: sənədsiz sürücü sifariş ala bilmədiyi üçün hamısına saxta sənəd və avtomobil
  if (process.env.LOADTEST_AYNA === '1') {
    const { Vehicle, DriverPermit } = require(path.join(appDir, 'src/models'));
    await Promise.all([Vehicle.deleteMany({}), DriverPermit.deleteMany({})]);
    const cur = await Driver.find().select('_id').lean();
    for (let i = 0; i < cur.length; i += 2000) {
      const part = cur.slice(i, i + 2000);
      const cars = part.map((d, k) => ({ _id: new mongoose.Types.ObjectId(), driverId: d._id, make: 'LT', model: 'LT', color: 'Ağ', plateNumber: `98-LT-${i + k}`, year: 2020 }));
      await Vehicle.insertMany(cars, { ordered: false });
      await Driver.bulkWrite(part.map((d, k) => ({ updateOne: { filter: { _id: d._id }, update: { $set: { vehicleId: cars[k]._id } } } })), { ordered: false });
      await DriverPermit.insertMany(part.map((d, k) => ({ driverId: d._id, licenseNo: `LT${1000000 + i + k}`, voen: '1234567890', taxCertificateNo: 'LT', permitNo: 'LT', cardNo: 'LT', trainingNo: 'LT', status: 'APPROVED' })), { ordered: false });
    }
  }
  const customers = users.filter((u) => u.role === 'CUSTOMER').map((u) => ({ userId: u._id }));
  for (let i = 0; i < customers.length; i += 2000) await Customer.insertMany(customers.slice(i, i + 2000), { ordered: false });

  const out = {
    drivers: users.filter((u) => u.role === 'DRIVER').map((u) => ({ id: String(u._id), sid: u.activeSessionId })),
    customers: users.filter((u) => u.role === 'CUSTOMER').map((u) => ({ id: String(u._id) })),
  };
  require('fs').writeFileSync(path.join(__dirname, 'accounts.json'), JSON.stringify(out));
  console.log(`seed: ${N_DRIVERS} sürücü, ${N_CUSTOMERS} müştəri`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
