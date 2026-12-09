# Baras backend — audit düzəlişləri (v2)

`files/` — dəyişdirilmiş və yeni faylların TAM versiyaları (repo kökündən eyni yollara köçürün).
`baras-audit-fixes.patch` — eyni dəyişikliklər: `git apply baras-audit-fixes.patch`

Yoxlama: `npm test` → 59 suite / 486 test keçir.

## Deploy addımları (Heroku)
1. Staging-də yoxlayın, sonra deploy. `release` fazası (`scripts/sync-indexes.js`) yeni indeksləri avtomatik qurur:
   `driverdailystats` (2), `orders.passenger.phone`, `orders.passenger.name` (partial, kiçik).
2. Config vars: `MONGO_POOL_SIZE=120` (tövsiyə). Hamısı istəyə bağlıdır, defaultlar test edilib:
   `WALLET_MAX_MINOR` (1000000 = 10 000 AZN), `LOCATION_WRITE_MAX_INFLIGHT` (8), `LOCATION_WRITE_MAX_MS` (300),
   `ROLLUP_INTERVAL_MS` (600000), `ROLLUP_BACKFILL_DAYS` (400), `DAILY_ROLLUP=false` (söndürmək üçün).
3. Hesabat xülasəsini bir dəfə qurun (lider instansiya özü də 10 dəqiqədə 30 gün geriyə doldurur):
   `heroku run node scripts/rollup-daily.js`
   Hazır olmayan günlər avtomatik canlı hesablanır — xülasə qurulana qədər hesabatlar sadəcə köhnə sürətdə işləyir.
4. Rollback: əvvəlki release-ə qayıdın. Yeni kolleksiya (`driverdailystats`, `daily_rollup_meta`) zərərsizdir, silinə bilər.
