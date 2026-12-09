# OSRM marşrut serveri (Baras)

Müştəri və sürücü tətbiqlərinin marşrutu, qiymət məsafəsi və dispatch ETA-sı bu serverdən gəlir (pulsuz).
Mapbox yalnız bu server cavab verməyəndə, gündə ən çox `MAPBOX_FALLBACK_DAILY_MAX` (default 3000) dəfə çağırılır.

Server qabağında nginx var: yalnız düzgün `X-OSRM-Key` başlığı ilə `/route` və `/table` sorğuları keçir
(OSRM-in öz girişi yoxdur — açıq URL-i başqaları pulsuz istifadə etməsin).

## Variant A — Heroku (ayrıca app)
Tələb: kompüterdə Docker Desktop və Heroku CLI.

```bash
cd osrm
cp ../azerbaijan-261128.osm.pbf azerbaijan.osm.pbf        # və ya geofabrik-dən təzəsini yükləyin
heroku create baras-osrm --region eu
heroku stack:set container -a baras-osrm
heroku config:set OSRM_KEY=$(openssl rand -hex 24) -a baras-osrm
heroku container:push web -a baras-osrm
heroku container:release web -a baras-osrm
heroku ps:type web=standard-2x -a baras-osrm               # 1 GB RAM (Standard-1X 512 MB sərhəddədir)
curl https://baras-osrm-XXXX.herokuapp.com/health          # → ok
```

Backend app-də (eyni açarla):
```bash
heroku config:set OSRM_URL=https://baras-osrm-XXXX.herokuapp.com OSRM_KEY=<eyni açar> -a <backend-app>
# İstəyə bağlı: OSRM tıxacı bilmir, vaxt Bakıda az çıxır. Tarifdə dəqiqə haqqı varsa:
heroku config:set OSRM_DURATION_FACTOR=1.3 -a <backend-app>
```

## Variant B — VPS (daha ucuz)
```bash
docker build -t baras-osrm .
docker run -d --name osrm --restart unless-stopped -p 80:8080 -e PORT=8080 -e OSRM_KEY=<açar> baras-osrm
```
Backend: `OSRM_URL=http://<server-ip>` + `OSRM_KEY=<açar>`.

## Yoxlama
```bash
curl -H "x-osrm-key: <açar>" "https://<osrm>/route/v1/driving/49.8671,40.4093;49.8531,40.3777?overview=false"
# açarsız → 401
```

## Xəritəni yeniləmək (ayda bir dəfə tövsiyə olunur)
Təzə `azerbaijan.osm.pbf` yükləyin və yenidən `container:push` + `container:release` edin.

Lisenziya: xəritə məlumatı © OpenStreetMap contributors (ODbL) — tətbiqlərdə göstərilməlidir.
