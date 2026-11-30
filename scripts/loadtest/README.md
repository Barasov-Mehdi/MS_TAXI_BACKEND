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

## Sonuçlar nasıl okunur
- `counters.accepted` / `completed`: kabul edilen ve tamamlanan sipariş sayısı. Açılan sipariş sayısına yakın olmalı.
- `errors`: hatalar. `TIMEOUT` görüyorsan sunucu yetişemiyor demektir.
- `p95`: isteklerin %95'i bu kadar milisaniyede cevaplandı. 1000 ms altı iyi sayılır.
