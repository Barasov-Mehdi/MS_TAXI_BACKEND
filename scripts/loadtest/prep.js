// Hər testdən əvvəl: bütün sürücülər offline (qeydiyyatdan keçmiş, amma işləməyən sürücülər kimi),
// testdə istifadə olunan ilk N sürücü onlayn və təzə mövqeli; köhnə test sifarişləri silinir.
// İstifadə: node scripts/loadtest/prep.js <N>
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
// Təhlükəsizlik: bu skript drivers/orders kolleksiyalarını SİLİR. Yalnız lokal/test bazasında işləyir.
const _uri = process.env.MONGODB_URI || '';
if (!/\/\/(localhost|127\.0\.0\.1|mongo)(:|\/)/.test(_uri) && process.env.LOADTEST_ALLOW_PROD !== 'true') {
  console.error('[loadtest] MONGODB_URI lokal baza deyil. Production bazasında işlətməyin! (məcburi: LOADTEST_ALLOW_PROD=true)');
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
  const ids = acc.drivers.slice(0, N).map((d) => new ObjectId(d.id));
  await db.collection('drivers').updateMany({ userId: { $in: ids } }, { $set: { isOnline: true, onlineSince: now, locationUpdatedAt: now, locationFixAt: now, 'locationMeta.timestamp': new Date(now - 60000) } });
  for (const col of ['orders', 'orderstatushistories', 'tripearnings', 'wallettransactions', 'auditlogs']) await db.collection(col).deleteMany({});
  await c.close();
})().catch((e) => { console.error(e); process.exit(1); });
