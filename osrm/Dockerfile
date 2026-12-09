# Baras OSRM marşrut serveri (Azərbaycan) — Heroku konteyneri və ya istənilən Docker hostu üçün.
# Xəritə məlumatı imic qurularkən hazırlanır (~1 dəq, ~1.5 GB RAM); serverdə RAM ~300–400 MB.
# Qurulma: bu qovluğa azerbaijan.osm.pbf qoyun (https://download.geofabrik.de/asia/azerbaijan.html)

FROM ghcr.io/project-osrm/osrm-backend:v5.27.1 AS build
COPY azerbaijan.osm.pbf /data/azerbaijan.osm.pbf
RUN osrm-extract -p /opt/car.lua /data/azerbaijan.osm.pbf \
 && osrm-partition /data/azerbaijan.osrm \
 && osrm-customize /data/azerbaijan.osrm \
 && rm -f /data/azerbaijan.osm.pbf

FROM ghcr.io/project-osrm/osrm-backend:v5.27.1
RUN apt-get update \
 && apt-get install -y --no-install-recommends nginx-light gettext-base wget \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /data /data
COPY nginx.conf.template /etc/osrm/nginx.conf.template
COPY start.sh /usr/local/bin/start-osrm
RUN chmod +x /usr/local/bin/start-osrm
# Heroku konteyneri root olmayan istifadəçi ilə işlədir: nginx yalnız /tmp-yə yazır
CMD ["/usr/local/bin/start-osrm"]
