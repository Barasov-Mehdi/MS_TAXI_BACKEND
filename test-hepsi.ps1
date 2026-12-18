# BARAS - buyuk yuk testi + senaryo testi (E2E) BIR ARADA, staging uzerinde.
#
#   powershell -ExecutionPolicy Bypass -File test-hepsi.ps1
#
# Yaptiklari:
#   1. Staging'i buyutur (16 x Standard-2X), hepsi "up" olana kadar bekler
#   2. Yuk testini baslatir: 22 000 surucu + 28 000 musteri, saniyede 25 siparis, 12 dakika (9 yuk makinesi)
#   3. Yuk basladiginda ("== KADEME" satiri) senaryo testini baslatir (harita, canli takip, 500 m sira, Eve gidiyorum)
#   4. Ikisi de bitene kadar bekler, loglari test-yuk20.txt ve test-e2e-yuk.txt dosyalarina yazar
#   5. Sonunda yuk makinelerini durdurur ve staging'i kapatir (web=0)
# Onceden ELLE: Atlas'ta staging kumesi M40 ve hazir olmali.
param(
  [string]$App = "baras-staging-us",
  [string]$Api = "https://baras-staging-us-37a3aedca68b.herokuapp.com",
  [int]$Dynos = 16,
  [int]$Rate = 25,
  [string]$Load = "22000:28000",
  [int]$Shards = 9,
  [int]$Duration = 720,
  [switch]$KeepRunning
)
$ErrorActionPreference = "Continue"
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "!! $m" -ForegroundColor Yellow }
function DynoOf($text) { if ($text -match 'run\.\d+') { return $Matches[0] } return $null }
function LogsOf($dyno) { return (heroku logs -n 1500 -a $App --dyno $dyno 2>$null | Out-String) }

if ($App -match "barastaxi") { throw "Production app! Dayandirildi." }
$start = Get-Date

try {
  # ---------------------------------------------------------------- 1. Sunucu
  Step "Staging buyudulur: $Dynos x Standard-2X"
  heroku ps:stop run -a $App *> $null
  heroku ps:scale "web=$($Dynos):standard-2x" -a $App
  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep 15
    $ps = (heroku ps -a $App 2>$null | Out-String)
    $up = ([regex]::Matches($ps, 'web\.\d+: up')).Count
    Write-Host "   web up: $up / $Dynos"
    if ($up -ge $Dynos) { $ok = $true; break }
  }
  if (-not $ok) { throw "Dynolar 10 dakikada hazir olmadi" }
  Start-Sleep 30

  # ---------------------------------------------------------------- 2. Yuk testi
  $R = "big20-" + (Get-Date -Format HHmmss)
  Step "Yuk testi basladi: $Load, $Rate siparis/san, $Duration san, $Shards makine (RUN_ID=$R)"
  $envs = "SHARDS=$Shards;SHARD=0;RUN_ID=$R;RATE=$Rate;DURATION=$Duration"
  $MAIN = DynoOf (heroku run:detached -s standard-2x -e $envs -a $App -- node scripts/loadtest/cloud-run.js $Api $Load 2>&1 | Out-String)
  if (-not $MAIN) { throw "Yuk testi baslamadi" }
  Write-Host "   esas yuk makinesi: $MAIN"
  for ($i = 1; $i -lt $Shards; $i++) {
    $e = "SHARDS=$Shards;SHARD=$i;RUN_ID=$R;RATE=$Rate;DURATION=$Duration"
    $d = DynoOf (heroku run:detached -s standard-2x -e $e -a $App -- node scripts/loadtest/cloud-run.js $Api $Load 2>&1 | Out-String)
    Write-Host "   yuk makinesi $i : $d"
  }

  # ---------------------------------------------------------------- 3. Yuk baslayinca senaryo testi
  Step "Yukun baslamasi gozlenilir (hesaplar yaradilir)..."
  $started = $false
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep 10
    $l = LogsOf $MAIN
    if ($l -match "KADEME") { $started = $true; break }
    if ($l -match "XETA|XƏTA|Error R1[0-9]|crashed") { Warn "yuk makinesinde xeta gorundu - loga baxin" }
  }
  if (-not $started) { throw "Yuk testi 15 dakikada baslamadi" }
  Write-Host "   yuk basladi. Senaryo testi 60 san sonra (butun telefonlar qosulsun)"
  Start-Sleep 60
  Step "Senaryo testi (E2E) basladi"
  $E2E = DynoOf (heroku run:detached -s standard-2x -a $App -- node scripts/e2e/scenarios.js $Api 2>&1 | Out-String)
  if (-not $E2E) { Warn "Senaryo testi baslamadi" } else { Write-Host "   senaryo makinesi: $E2E" }

  # ---------------------------------------------------------------- 4. Bitmesini gozle
  Step "Ikisinin de bitmesi gozlenilir (~15 dakika). Pencereni baglamayin."
  $loadDone = $false; $e2eDone = -not $E2E
  for ($i = 0; $i -lt 180; $i++) {
    Start-Sleep 15
    $ll = LogsOf $MAIN
    if (-not $loadDone -and $ll -match "SUMMARY_JSON") { $loadDone = $true; $ll | Set-Content -Encoding UTF8 test-yuk20.txt; Write-Host "   YUK TESTI BITDI" -ForegroundColor Green }
    if ($E2E -and -not $e2eDone) {
      $el = LogsOf $E2E
      if ($el -match "E2E_JSON") { $e2eDone = $true; $el | Set-Content -Encoding UTF8 test-e2e-yuk.txt; Write-Host "   SENARYO TESTI BITDI" -ForegroundColor Green }
      else {
        $last = ($el -split "`n" | Where-Object { $_ -match "✅|❌|===" } | Select-Object -Last 1)
        if ($last) { Write-Host "   e2e: $($last.Trim())" }
      }
    }
    if (-not $loadDone) {
      $last2 = ($ll -split "`n" | Where-Object { $_ -match '"t":' } | Select-Object -Last 1)
      if ($last2 -match '"t":(\d+)') { Write-Host "   yuk: $($Matches[1]) san" }
    }
    if ($loadDone -and $e2eDone) { break }
  }
  if (-not $loadDone) { Warn "Yuk testi vaxtinda bitmedi"; LogsOf $MAIN | Set-Content -Encoding UTF8 test-yuk20.txt }
  if ($E2E -and -not $e2eDone) { Warn "Senaryo testi vaxtinda bitmedi"; LogsOf $E2E | Set-Content -Encoding UTF8 test-e2e-yuk.txt }

  # ---------------------------------------------------------------- Qisa netice
  Step "NETICE"
  $y = Get-Content test-yuk20.txt -Raw -ErrorAction SilentlyContinue
  if ($y -match "=====\s*(D\S+):\s*(PASS|FAIL|INVALID)") { Write-Host "   Yuk testi: $($Matches[2])" -ForegroundColor $(if ($Matches[2] -eq 'PASS') { 'Green' } else { 'Red' }) }
  $z = Get-Content test-e2e-yuk.txt -Raw -ErrorAction SilentlyContinue
  if ($z -match "E2E_JSON \{`"passed`":(\d+),`"total`":(\d+)") { Write-Host "   Senaryo testi: $($Matches[1]) / $($Matches[2]) kecdi" -ForegroundColor $(if ($Matches[1] -eq $Matches[2]) { 'Green' } else { 'Yellow' }) }
  Write-Host "   Dosyalar: $(Join-Path (Get-Location) 'test-yuk20.txt') ve test-e2e-yuk.txt - bunlari gonderin"
}
finally {
  # ---------------------------------------------------------------- 5. Kapat
  if (-not $KeepRunning) {
    Step "Staging kapatilir"
    heroku ps:stop run -a $App *> $null
    heroku ps:scale web=0 -a $App
    Warn "Atlas'ta staging kumesini PAUSE etmeyi unutmayin"
  }
  Write-Host "Toplam sure: $([int]((Get-Date) - $start).TotalMinutes) dakika"
}
