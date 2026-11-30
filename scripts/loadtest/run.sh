#!/usr/bin/env bash
# İstifadə (layihə qovluğundan): bash scripts/loadtest/run.sh ETİKET SÜRÜCÜ AÇIQ_MÜŞTƏRİ SİFARİŞ_SANİYƏ MÜDDƏT_SAN
# Server ayrıca işləməlidir (npm start). JWT_ACCESS_SECRET .env-dəki ilə eyni olmalıdır.
set -e
cd "$(dirname "$0")/../.."
set -a; [ -f .env ] && . ./.env; set +a
mkdir -p scripts/loadtest/results
node scripts/loadtest/prep.js "$2"
ACCESS_SECRET="$JWT_ACCESS_SECRET" API="${API:-http://127.0.0.1:${PORT:-3000}}" \
  LABEL="$1" DRIVERS="$2" OPEN_CUSTOMERS="$3" ORDER_RATE="$4" DURATION="$5" TRIP_S="${TRIP_S:-20}" RAMP_S="${RAMP_S:-30}" \
  node scripts/loadtest/load.js > "scripts/loadtest/results/$1.json"
echo "Nəticə: scripts/loadtest/results/$1.json"
