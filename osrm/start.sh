#!/bin/sh
# Heroku dyno: OSRM daxili portda (5000), nginx Heroku-nun $PORT-unda açar yoxlaması ilə.
set -e
: "${PORT:?PORT yoxdur}"
: "${OSRM_KEY:?OSRM_KEY təyin edin: heroku config:set OSRM_KEY=... -a <osrm-app>}"
envsubst '${PORT} ${OSRM_KEY}' < /etc/osrm/nginx.conf.template > /tmp/nginx.conf
osrm-routed --algorithm mld --max-table-size 100 --ip 127.0.0.1 --port 5000 /data/azerbaijan.osrm &
OSRM_PID=$!
# OSRM yüklənənə qədər gözlə (adətən 1–3 san)
i=0; until wget -q -O /dev/null "http://127.0.0.1:5000/route/v1/driving/49.8671,40.4093;49.8531,40.3777?overview=false" 2>/dev/null; do
  i=$((i+1)); [ $i -gt 60 ] && echo "OSRM başlamadı" && exit 1; sleep 1
done
echo "OSRM hazırdır, nginx $PORT portunda"
nginx -c /tmp/nginx.conf -g 'daemon off;' &
NGINX_PID=$!
# İkisindən biri dayanarsa konteyner dayansın (Heroku yenidən başladır)
while kill -0 $OSRM_PID 2>/dev/null && kill -0 $NGINX_PID 2>/dev/null; do sleep 5; done
exit 1
