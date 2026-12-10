#!/usr/bin/env bash
# Mərhələli STAGING yük testi. Hər mərhələ: 2 sifariş/s (STEADY_S, default 15 dəq) + 8 sifariş/s pik (PEAK_S, default 5 dəq).
# Sonra ən böyük KEÇƏN mərhələdə uzun sabitlik testi (SOAK_S, default 45 dəq).
# İstifadə (repo kökündən, STAGING ünvanları ilə):
#   LOADTEST_TARGET=staging API=https://stg-1...,https://stg-2... ACCESS_SECRET=<staging JWT_ACCESS_SECRET> \
#   MONITOR_REDIS_URL=<staging redis> MONITOR_MONGODB_URI=<staging mongo> bash scripts/loadtest/stages.sh
# Hazırlıq: staging bazasında `npm run loadtest:seed -- 6000 20000`. Production bazasında HEÇ VAXT işlətməyin.
# Keçmə meyarı: tamamlanma ≥ 98%, xəta < 0.5%, POST /customers/orders p95 < 1000 ms, ws location ack p95 < 1000 ms.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${API:?API (staging ünvanları) təyin edin}"
: "${ACCESS_SECRET:?staging JWT_ACCESS_SECRET}"
STEADY_S="${STEADY_S:-900}"; PEAK_S="${PEAK_S:-300}"; SOAK_S="${SOAK_S:-2700}"
TRIP_S="${TRIP_S:-600}"; PICKUP_S="${PICKUP_S:-180}"   # real səfər ~10 dəq, gəliş ~3 dəq
STAGES=("500 1000" "1000 2000" "2000 3500" "3500 5000" "5000 10000")
OUT=scripts/loadtest/results; mkdir -p "$OUT"
LAST_PASS=""
pass() { node -e '
  const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  const p=(k)=>r.latencyMs[k]?r.latencyMs[k].p95:0;
  const ok=(r.completionRatePct??0)>=98 && r.errorRatePct<0.5 && p("POST /customers/orders")<1000 && p("ws location ack")<1000;
  console.log(`${r.label}: tamamlanma=${r.completionRatePct}% xəta=${r.errorRatePct}% sifariş p95=${p("POST /customers/orders")}ms konum p95=${p("ws location ack")}ms → ${ok?"KEÇDİ":"KEÇMƏDİ"}`);
  process.exit(ok?0:1);' "$1"; }
run() { # label drivers customers rate duration
  node scripts/loadtest/prep.js "$2"
  LABEL="$1" DRIVERS="$2" OPEN_CUSTOMERS="$3" ORDER_RATE="$4" DURATION="$5" TRIP_S="$TRIP_S" PICKUP_S="$PICKUP_S" RAMP_S="${RAMP_S:-120}" \
    node --max-old-space-size=4096 scripts/loadtest/load.js > "$OUT/$1.json" 2> "$OUT/$1.log"
  pass "$OUT/$1.json"
}
for s in "${STAGES[@]}"; do
  set -- $s; D=$1; C=$2
  run "S${D}-steady2" "$D" "$C" 2 "$STEADY_S" || { echo "Mərhələ $D/$C sabit yükdə keçmədi — dayandırılır"; break; }
  run "S${D}-peak8"   "$D" "$C" 8 "$PEAK_S"   || { echo "Mərhələ $D/$C pikdə keçmədi — dayandırılır"; break; }
  LAST_PASS="$D $C"
done
if [ -n "$LAST_PASS" ]; then set -- $LAST_PASS; run "SOAK-${1}" "$1" "$2" 2 "$SOAK_S" || true; fi
echo "Nəticələr: $OUT (hər test üçün .json + .timeline.jsonl)"
