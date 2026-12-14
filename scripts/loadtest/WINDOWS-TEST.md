# Kendi bilgisayarında yük testi (Windows)

Test tamamen bilgisayarında çalışır: ayrı bir test MongoDB'si ve Redis (Docker), sahte sürücü/müşteri hesapları,
backend (cluster modu) ve yük üreticisi. **Production veritabanına dokunmaz.** `.env` dosyan test boyunca kenara
alınır ve sonunda (hata olsa bile) geri konur.

## Gerekenler (bir kez)
1. **Docker Desktop** (WSL2 ile) — kurulu ve açık olmalı.
2. **Node.js 22 LTS**.
3. En az 8 GB RAM (16 GB önerilir). Laptop ise şarja tak, ağır programları kapat.
4. Backend klasörüne son değişiklikleri kopyala (zip'teki `taxi/` klasörü), sonra backend klasöründe:
   ```
   npm install
   ```

## Çalıştırma
Backend klasöründe PowerShell aç:
```
powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1
```
Varsayılan kademeler: 1.000+1.000 → 2.000+2.000 → 3.000+3.000 → 4.000+4.000 (sürücü + açık müşteri uygulaması).
Bir kademe geçmezse büyükleri çalıştırmaz. Her kademe yaklaşık 4–5 dakika sürer.

Daha büyük test (3 ayrı Redis ile):
```
powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Steps "2000:4000,4000:6000,6000:8000" -SplitRedis
```
Parametreler: `-Steps`, `-Duration 120` (saniye), `-Rate 0` (0 = otomatik sipariş hızı), `-Workers 0`
(sunucu süreci; 0 = çekirdeklerin üçte biri), `-Generators 0`, `-Client v2`, `-SplitRedis`, `-KeepGoing`.

### 12.000'den fazla eşzamanlı bağlantı için (bir kez)
Windows bir bilgisayardan ~16.000 bağlantıya izin verir. Betik bunu kontrol eder ve gerekirse durur.
**Yönetici (Administrator)** PowerShell'de çalıştır, sonra bilgisayarı yeniden başlat:
```
netsh int ipv4 set dynamicport tcp start=10000 num=55535
```

## Sonuçlar
Sonunda bir tablo çıkar ve tüm dosyalar `scripts\loadtest\results\<tarih-saat>\` klasörüne yazılır.
**Bu klasörü bana gönder** (en az `overall.json` ve `*-summary.json` dosyaları).

| Sonuç | Anlamı |
|---|---|
| **PASS** | Siparişlerin ≥%90'ı tamamlandı, sipariş oluşturma p95 < 2 sn, socket hatası < %5 |
| **FAIL** | Sunucu bu yükü taşıyamadı (sebep satırında yazar) |
| **INVALID** | Sunucu sağlıklıydı ama yükü üreten bilgisayar yetişmedi. Sonuç sunucu hakkında bir şey söylemez. `-Workers` değerini azalt veya ikinci bir bilgisayardan yük ver |

Not: sunucu, veritabanı ve yük üreticisi aynı bilgisayarda çalıştığı için çekirdekleri paylaşırlar.
Bu yüzden ölçülen değer, gerçek sunucudakinden düşük çıkar (temkinli bir sonuçtur).
