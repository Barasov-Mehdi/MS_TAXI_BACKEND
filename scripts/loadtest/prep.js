// Hər testdən əvvəl: bütün sürücülər offline (qeydiyyatdan keçmiş, amma işləməyən sürücülər kimi),
// testdə istifadə olunan ilk N sürücü onlayn və təzə mövqeli; köhnə test sifarişləri silinir.
// İstifadə: node scripts/loadtest/prep.js <N>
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
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');
const N = Number(process.argv[2]);
(async () => {
  const acc = JSON.parse(fs.readFileSync(path.join(__dirname, 'accounts.json'), 'utf8'));
  const c = await MongoClient.connect(process.env.MONGODB_URI);
  const db = c.db();
  const now = new Date();
  await db.collection('drivers').updateMany({}, { $set: { isOnline: false, currentOrderId: null, queuedOrderIds: [], offerOrderId: null, offerLockUntil: null } });
  // PREP_ONLINE=0: sürücülər özləri qoşulanda onlayn olur (load.js). Əks halda uzun ramp-da hələ qoşulmamış minlərlə
  // sürücü "bağlantısı itib" sayılırdı — real həyatda olmayan süni kütləvi kəsinti.
  const ids = process.env.PREP_ONLINE === '0' ? [] : acc.drivers.slice(0, N).map((d) => new ObjectId(d.id));
  await db.collection('drivers').updateMany({ userId: { $in: ids } }, { $set: { isOnline: true, onlineSince: now, locationUpdatedAt: now, locationFixAt: now, 'locationMeta.timestamp': new Date(now - 60000) } });
  for (const col of ['orders', 'orderstatushistories', 'tripearnings', 'wallettransactions', 'auditlogs']) await db.collection(col).deleteMany({});
  await c.close();
})().catch((e) => { console.error(e); process.exit(1); });
