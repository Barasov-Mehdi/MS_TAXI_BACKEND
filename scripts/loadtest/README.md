# Yük testi

**DİQQƏT:** `seed.js` ve `prep.js` sürücü ve sipariş verilerini siler. Sadece lokal veya test veritabanında çalışır (production adresi verilirse kendiliğinden durur).

Araç, uygulamaların gerçek davranışını taklit eder:
- **Sürücü:** socket bağlantısı kurar, konum gönderir (meşgulken ~8 sn'de, boştayken ~15 sn'de bir), sipariş gelince kabul eder, sonra varış → başlat → bitir.
- **Açık müşteri uygulaması:** 8 sn'de bir "yakındaki sürücüler" sorar.
- **Sipariş:** saniyede `ORDER_RATE` sipariş açılır.

## Çalıştırma
1. Lokal MongoDB (replica set) ve Redis'i başlat, `.env` dosyasında `MONGODB_URI` adresi localhost olsun.
2. `node src/jobs/seed.js` komutunu bir kez çalıştır (fiyat kuralları için).
3. `npm run loadtest:seed -- 3000 8000` (3000 sürücü, 8000 müşteri).
4. Sunucuyu başlat: `npm start`.
5. Testi çalıştır: `bash scripts/loadtest/run.sh B 1000 4000 4 90` → 1000 sürücü, 4000 açık müşteri, saniyede 4 sipariş, 90 sn.
6. Sonucu oku: `python3 scripts/loadtest/summ.py B`

## Birden fazla sunucuyla test
`API` değişkenine adresleri virgülle yaz. Sürücüler ve müşteriler sunuculara sırayla dağıtılır; müşteri, sürücüsünden farklı sunucuya düşer. Böylece sunucular arası mesajlaşma da test edilir:
```
API=http://127.0.0.1:3000,http://127.0.0.1:3001 bash scripts/loadtest/run.sh M 1000 4000 6 90
```
`counters.custSawDriverLocation`: sürücüsünün canlı konumunu alan müşteri sayısı. Tamamlanan sipariş sayısına eşit olmalı.

## Sonuçlar nasıl okunur
- `counters.accepted` / `completed`: kabul edilen ve tamamlanan sipariş sayısı. Açılan sipariş sayısına yakın olmalı.
- `errors`: hatalar. `TIMEOUT` görüyorsan sunucu yetişemiyor demektir.
- `p95`: isteklerin %95'i bu kadar milisaniyede cevaplandı. 1000 ms altı iyi sayılır.

## Dağıtık test (25.000 sürücü + 25.000 müşteri) — STAGING-də

Bir maşın ~5–7 min soket aça bilir (fayl limiti, CPU). 50 min tətbiq üçün test ayrı maşınlardan aparılır və
generator backend-in resursunu işlətmir.

1. Staging: ayrıca Heroku tətbiqi + ayrıca Atlas klasteri (ünvanında `staging` sözü olsun) + Redis. Production-a toxunmayın.
2. Staging bazasına hesablar: `MONGODB_URI=<staging> LOADTEST_TARGET=staging node scripts/loadtest/seed.js 26000 60000`
   (`accounts.json` yaranır — hər generator maşınına eyni faylı kopyalayın).
3. Hər generator maşınında (məs. 8 ədəd 4 vCPU-lu VPS, `ulimit -n 65535`):
   ```
   LOADTEST_TARGET=staging CLIENT=v2 GEN_COUNT=8 GEN_INDEX=<0..7> API=https://<staging-app>.herokuapp.com \
   ACCESS_SECRET=<staging JWT_ACCESS_SECRET> LABEL=g<i> DRIVERS=3125 OPEN_CUSTOMERS=3125 ORDER_RATE=1 DURATION=900 \
   node scripts/loadtest/load.js > results/g<i>.json
   ```
   Kademələr: 2k+2k → 5k+5k → 10k+10k → 15k+15k → 25k+25k (hər generator üçün rəqəmi GEN_COUNT-a bölün).
4. Eyni vaxtda `MONITOR_REDIS_URL` / `MONITOR_MONGODB_URI` ilə bir generator Redis/Mongo metrikalarını da yazır.
5. Bir kademədə xəta / timeout artırsa yükü artırmayın: darboğazı tapın (Heroku Metrics, Atlas Profiler).
