# BARAS — 150–200 bin eş zamanlı kullanıcıya büyüme planı

Bu belge iki şeyi ayırır: **ölçülen** ve **hesaplanan (TAHMİN)**. 150–200 bin eş zamanlı kullanıcı bugün **ölçülmedi**;
her kademe aşağıdaki test yöntemiyle doğrulanmadan "hazır" sayılmamalıdır.

## 1. Bugün ölçülenler (staging, Heroku US + Atlas M10 us-east-1)

| Kurulum | Eş zamanlı uygulama | Sonuç |
|---|---|---|
| 2 × Standard-2X | 7.000 | PASS — sipariş p95 83 ms, %98,6 tamamlandı, CPU ort. %49 |
| 2 × Standard-2X | 6.000 + saniyede 10 sipariş | FAIL (CPU doldu) |
| 2 × Standard-2X | kapasitenin 1,7 katı | koruma çalıştı, sürücülerin hepsi bağlı, %98 tamamlandı |

Ölçülen birim: **1 süreç (1 Standard-2X) ≈ 3.500 eş zamanlı uygulama**, saniyede ~1 sipariş ile.

## 2. Bu turda koddaki ölçek iyileştirmeleri

1. **Redis komutlarında %72 azalma** (yerel ölçüm, 2.000 uygulama, 60 sn): 534 bin → 148 bin komut; saniyede 24.700 → 4.250.
   - Sürücü konum okumalarına süreç içi 1 saniyelik önbellek (`LIVE_READ_CACHE_MS`, varsayılan 1000).
     Komutların %85'i "yakındaki sürücüler" için aynı sürücünün tekrar tekrar okunmasıydı.
   - Konum yazma: 4 ayrı komut yerine tek paket; TTL her güncellemede değil, ömrünün üçte biri geçince yenileniyor.
2. **Çok makineli yük testi** (`scripts/loadtest/cloud-run.js`, `SHARDS`): bir yük makinesi ~7.000 sanal telefona dayanıyor.
   Artık N makine aynı anda, staging Redis üzerinden senkronize çalışıyor ve sonuçlar tek raporda birleşiyor.
   200 bin için ~30 yük makinesi gerekir (her biri birkaç sent/saat).
3. Önceki turlardan: yatay büyüme (cluster + Redis adapter), aşırı yük koruması (sürücü önceliği),
   paralel sipariş oluşturma, Redis'i amaca göre bölme (`REDIS_SOCKET_URL`, `REDIS_LIVE_URL`).

## 3. Kademe kademe altyapı (TAHMİN — her satır test edilmeli)

Hesap temeli: süreç başına ~3.500 uygulama; süreç başına Redis bağlantısı ~4 (Redis 3'e bölününce);
süreç başına Mongo bağlantısı = `MONGO_POOL_SIZE` + ~5. Fiyatlar yaklaşıktır; satın almadan önce Heroku / Atlas
fiyat sayfasından kontrol et.

| Eş zamanlı | Web | Redis | MongoDB Atlas | Ayarlar | ~Aylık |
|---|---|---|---|---|---|
| 7 bin | 2 × Standard-2X (**ölçüldü**) | 1 × premium-0 | M10 | — | ~$170 |
| 15 bin | 5 × Standard-2X | 1 × premium-1 | M20 | — | ~$450 |
| 30 bin | 9 × Standard-2X | 3'e böl: main premium-1, socket premium-2, live premium-2 | M30 | `MONGO_POOL_SIZE=20` | ~$1.100 |
| 60 bin | 18 × Standard-2X **veya** 3 × Performance-L | main premium-2, socket premium-3, live premium-3 | M30 | `MONGO_POOL_SIZE=15` | ~$2.000 |
| 100 bin | 30 × Standard-2X **veya** 5 × Performance-L | main premium-3, socket premium-5, live premium-5 | M40 | `MONGO_POOL_SIZE=12`, `LIVE_LOCATION_PERSIST_MS=60000` | ~$4.000 |
| 150–200 bin | 45–60 × Standard-2X **veya** 8–10 × Performance-L | socket ve live premium-7 seviyesi | M50 | `MONGO_POOL_SIZE=10`, `LIVE_LOCATION_PERSIST_MS=60000` | ~$7.000–10.000 |

Notlar:
- **Performance dyno'ları** hesabın ödeme geçmişi oluşunca açılıyor (bugün reddedildi). Performance-L'de
  `BARAS_WORKERS=8` ayarla (bir dyno'da 8 süreç). Daha az dyno = daha az Redis ve Mongo bağlantısı.
- **Mongo bağlantı bütçesi:** süreç sayısı × (`MONGO_POOL_SIZE` + 5) < tier sınırının %80'i
  (M10/M20 1.500 · M30 3.000 · M40 6.000 · M50 16.000).
- **Redis bağlantı bütçesi:** süreç sayısı × ~2 (her Redis örneği için) < planın bağlantı sınırının %80'i
  (premium-0'da ~40).
- **Heroku:** bir uygulamada varsayılan dyno sınırı vardır; 30+ dyno için Heroku destekten artış iste.
- Bölgeyi değiştirme: web, Redis ve Atlas **aynı bölgede** olmalı (ölçüldü: farklı bölge = sorgu başına ~90 ms).

## 4. 150–200 bin için açık riskler (kod veya altyapı işi gerekebilir)

1. **Tek Redis'in hızı:** optimizasyondan sonra kullanıcı başına ~2 Redis komutu/saniye ölçüldü →
   200 bin'de toplam ~400 bin/s. 3 örneğe bölününce her biri ~130 bin/s. Bu, tek bir Redis için üst sınıra
   yakın. Gerekirse **canlı konumu şehre göre birden çok Redis'e bölmek** (kod işi, bugün yok).
2. **Değişiklik akışları (change streams):** her süreç 2 tane açıyor; 100+ süreçte Atlas'ta yük oluşturur.
   Gerekirse tek bir lider sürecin dinleyip Redis üzerinden dağıtması (kod işi, bugün yok).
3. **Kapasitenin çok üstünde yük** (6 katı): router seviyesinde bağlantı gecikmeleri görüldü, nedeni henüz
   bulunmadı. Bu yüzden büyütmeyi **önceden** yap; korumaya güvenme.
4. Pazar gerçeği: Azerbaycan'da toplam taksi sayısı ~40–60 bin. 150–200 bin **eş zamanlı** kullanıcı, ülkedeki
   bütün sürücülerin ve çok sayıda müşterinin aynı anda açık olması demek.

## 5. Her kademeyi doğrulama yöntemi

1. Staging'i hedef kademenin altyapısına büyüt (dyno, Redis, Atlas).
2. Hedef / 7.000 kadar yük makinesi aç (örnek: 30 bin → 5 makine):

```
$R = "r" + (Get-Date -Format HHmmss)
$APP = "baras-staging-us"
$API = "https://baras-staging-us-37a3aedca68b.herokuapp.com"
foreach ($i in 1..4) { heroku run:detached -s standard-2x -e "SHARDS=5;SHARD=$i;RUN_ID=$R" -a $APP -- node scripts/loadtest/cloud-run.js $API auto }
heroku run -s standard-2x -e "SHARDS=5;SHARD=0;RUN_ID=$R;AUTO_START=10000" -a $APP -- node scripts/loadtest/cloud-run.js $API auto
```

3. Sonuçta "MAKSİMUM" satırı ve Kapasite ekranı: CPU, Redis işlem/s, Mongo bağlantı.
4. Bir sonraki kademeye ancak bu kademe PASS olunca geç.
