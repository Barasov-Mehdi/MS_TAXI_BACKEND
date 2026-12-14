# Baras — miqyas planı (eyni vaxtlı tətbiq sayına görə)

Admin panel → **Kapasite** ekranı hər 10 saniyədə real yükü göstərir. Aşağıdakı addımlar həmin ekrandakı
**"Eyni vaxtlı cəmi"** rəqəminə görədir (qeydiyyatlı istifadəçi sayına görə yox).

Qayda: yük 60%-ə çatanda növbəti addımı edin; böyük keçiddən əvvəl staging-də paylanmış test
(`scripts/loadtest/README.md`) aparın.

> Ölçülüb (14.12.2026, 2 vCPU test maşını): 4 000 eyni vaxtlı tətbiq (2 000 sürücü + 2 000 sərnişin), 1 və 2 proses,
> bölünmüş Redis ilə — sifariş itkisi, ikiqat təyinat, ikiqat komissiya yoxdur. Daha yuxarı rəqəmlər TƏXMİNDİR.

| Eyni vaxtlı tətbiq | Backend | Redis | MongoDB Atlas | Əlavə ayarlar |
|---|---|---|---|---|
| ≤ 5 000 | 1–2 × Performance-M | 1 Redis | M10–M20 | — |
| 5 000 – 15 000 | 2–4 × Performance-M | 1 Redis | M20–M30 | `MONGO_POOL_SIZE` = 20–30 |
| 15 000 – 40 000 | 4–9 × Performance-M | **3 Redis** (bax addım 2) | M30 | `LOCATION_PERSIST_BATCH_MS=1000` |
| 40 000 – 100 000 | 10–25 × Performance-M | 3 Redis (konum və socket üçün böyük plan) | M40+ | addım 4 |
| > 100 000 | Heroku-dan öz infrastrukturuna köçmək sərfəlidir | Redis Cluster | Atlas sharding | addım 5 |

## Addım 1 — dyno əlavə etmək (kod dəyişmir)
```
heroku ps:type web=performance-m -a barastaxi
heroku ps:scale web=4 -a barastaxi
```
Hər dyno-da nüvə sayı qədər proses avtomatik açılır (`src/cluster.js`). Redis yoxdursa həmişə 1 proses.
Ümumi Mongo bağlantısı = proses sayı × `MONGO_POOL_SIZE` (default 50): Atlas planının limitini keçməsin.

## Addım 2 — Redis-i bölmək (≈ 15 000 tətbiqdən)
Kod hazırdır; yalnız yeni Redis əlavə edilir. Verilməyən ünvan `REDIS_URL`-ə düşür (köhnə davranış).

| Dəyişən | Nə üçün | Yük |
|---|---|---|
| `REDIS_URL` | rate-limit, lider kilidi, instansiyalar, kapasite | az |
| `REDIS_SOCKET_URL` | Socket.IO adapter (serverlər arası real-vaxt hadisələr) | pub/sub, böyük |
| `REDIS_LIVE_URL` | sürücü konumları (GEO), odometr, "yaxınlıqdakı sürücülər" keşi | əmrlər, ən böyük |

```
heroku addons:create heroku-redis:<plan> --as REDIS_SOCKET -a barastaxi   # → REDIS_SOCKET_URL
heroku addons:create heroku-redis:<plan> --as REDIS_LIVE   -a barastaxi   # → REDIS_LIVE_URL
heroku ps:restart -a barastaxi
```
Qeyd: konum Redis-i dəyişəndə sürücülərin canlı konumu ~15 saniyə ərzində yenidən dolur (növbəti konum
göndərişində). Socket adapter üçün Redis 7+ lazımdır (sharded pub/sub).

## Addım 3 — konumların toplu yazılması (≈ 10 000+ onlayn sürücü)
`heroku config:set LOCATION_PERSIST_BATCH_MS=1000 -a barastaxi`
Konum həmişə Redis-dədir; Mongo-ya 30 san-dən bir yazılır. Bu ayarla yazılar saniyədə bir `bulkWrite`-a
yığılır (100 000 sürücüdə saniyədə ~3 300 ayrıca yazı əvəzinə bir neçə toplu yazı). Bağlananda növbə yazılır.

## Addım 4 — 40 000+ (planlaşdırılmalı, kodun bir hissəsi hazırdır)
- Xəritə karoları üçün CDN (Cloudflare / Bunny): telefonlar baras-map-ə birbaşa getməsin.
- baras-map (OSRM): ən azı 2 dyno.
- Atlas: M40+, yavaş sorğular üçün Atlas Profiler; köhnə sifarişlərin arxivi (`ORDER_ARCHIVE_AFTER_DAYS`).
- Staging-də paylanmış test 20k → 40k → 60k.

## Addım 5 — 100 000+ (HƏLƏ EDİLMƏYİB)
- **Redis Cluster**: kod hazırda tək Redis klienti (`createClient`) işlədir; Cluster üçün `utils/redis.js`
  `createCluster`-ə keçirilməli və Lua / çox açarlı əmrlər yoxlanmalıdır.
- **Atlas sharding**: `orders` üçün shard açarı (məs. `{ cityId: 1, _id: 1 }` və ya hashed `_id`), sorğuların
  açara uyğunluğu yoxlanmalıdır.
- Konum axını üçün ayrıca servis (WebSocket serverlərindən ayrılmış).
- Bu səviyyə üçün heç bir test aparılmayıb.
