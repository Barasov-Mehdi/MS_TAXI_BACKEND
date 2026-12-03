#!/usr/bin/env bash
# OSRM marşrut serveri üçün Azərbaycan xəritəsini hazırlayır (bir dəfə; xəritəni yeniləmək üçün təkrar işə salın).
# İstifadə: bash scripts/osrm/prepare.sh /yol/azerbaijan-latest.osm.pbf
# Tələb: Docker. Hazırlıq ~2–5 dəq, ~2 GB RAM. Nəticə ./osrm-data qovluğundadır.
set -euo pipefail
PBF="${1:-azerbaijan-latest.osm.pbf}"
IMAGE="ghcr.io/project-osrm/osrm-backend:v5.27.1"
[ -f "$PBF" ] || { echo "Fayl tapılmadı: $PBF (https://download.geofabrik.de/asia/azerbaijan.html)"; exit 1; }
mkdir -p osrm-data
cp "$PBF" osrm-data/azerbaijan.osm.pbf
docker run --rm -t -v "$PWD/osrm-data:/data" "$IMAGE" osrm-extract -p /opt/car.lua /data/azerbaijan.osm.pbf
docker run --rm -t -v "$PWD/osrm-data:/data" "$IMAGE" osrm-partition /data/azerbaijan.osrm
docker run --rm -t -v "$PWD/osrm-data:/data" "$IMAGE" osrm-customize /data/azerbaijan.osrm
echo
echo "Hazırdır. Serveri işə salın:"
echo "  docker run -d --name osrm --restart unless-stopped -p 5000:5000 -v \"$PWD/osrm-data:/data\" $IMAGE osrm-routed --algorithm mld --max-table-size 100 /data/azerbaijan.osrm"
echo "Yoxlama (Zaqatala daxilində marşrut):"
echo "  curl 'http://127.0.0.1:5000/route/v1/driving/46.6431,41.6336;46.6500,41.6400?overview=false'"
echo "Backend-də: OSRM_URL=http://<server-ip>:5000  (ETA_PROVIDER boş qalsa avtomatik osrm seçilir)"
