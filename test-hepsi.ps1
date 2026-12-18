# BARAS - buyuk yuk testi + senaryo testi (E2E) BIR ARADA, staging uzerinde. (v2)
#
#   powershell -ExecutionPolicy Bypass -File test-hepsi.ps1
#
# Yaptiklari:
#   1. Staging'i buyutur (16 x Standard-2X), hepsi "up" olana kadar bekler
#   2. Yuk testini (1 koordinator + 9 yuk makinesi) VE senaryo testini ayni anda baslatir. Senaryo testi yukun baslamasini
#      Redis uzerinden kendisi bekler (yuk testi basta surucu hesaplarini siler).
#   3. Test makineleri bitene kadar bekler (heroku ps ile, her cagri en fazla 60 san - takilmaz)
#   4. Sonuclari Redis'ten okur -> test-sonuc.txt (Heroku logu yuk altinda saniyeler icinde doluyor)
#   5. Sonunda staging'i kapatir (web=0)
# Onceden ELLE: Atlas'ta staging kumesi M40 ve hazir olmali.
param(
  [string]$App = "baras-staging-us",
  [string]$Api = "https://baras-staging-us-37a3aedca68b.herokuapp.com",
  [int]$Dynos = 16,
  [int]$Rate = 25,
  [string]$Load = "22000:28000",
  [int]$Shards = 10,   # 1 koordinator + 9 yuk makinesi
  [int]$Duration = 720,
  [switch]$KeepRunning
)
$ErrorActionPreference = "Continue"
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "!! $m" -ForegroundColor Yellow }
function DynoOf($text) { if ($text -match 'run\.\d+') { return $Matches[0] } return $null }

# heroku komutu, en fazla $sec saniye (asili kalan CLI cagrisi butun testi durdurmasin)
function Hk([string[]]$a, [int]$sec = 60) {
  $j = Start-Job -ScriptBlock { param($x) & heroku @x 2>&1 | Out-String } -ArgumentList (,$a)
  if (Wait-Job $j -Timeout $sec) { $o = Receive-Job $j } else { Stop-Job $j; $o = ""; Warn "heroku $($a[0]) $sec san-de cavab vermedi (davam)" }
  Remove-Job $j -Force
  return [string]$o
}

if ($App -match "barastaxi") { throw "Production app! Dayandirildi." }
$start = Get-Date
$out = Join-Path (Get-Location) "test-sonuc.txt"

try {
  # ---------------------------------------------------------------- 1. Sunucu
  Step "Staging buyudulur: $Dynos x Standard-2X"
  Hk @("ps:stop", "run", "-a", $App) | Out-Null
  Hk @("ps:scale", "web=$($Dynos):standard-2x", "-a", $App) 120 | Write-Host
  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep 15
    $ps = Hk @("ps", "-a", $App)
    $up = ([regex]::Matches($ps, 'web\.\d+: up')).Count
    Write-Host "   web up: $up / $Dynos"
    if ($up -ge $Dynos) { $ok = $true; break }
  }
  if (-not $ok) { throw "Dynolar 10 dakikada hazir olmadi" }
  Start-Sleep 30

  # ---------------------------------------------------------------- 2. Yuk + senaryo testi
  $R = "big20-" + (Get-Date -Format HHmmss)
  Step "Yuk testi: $Load, $Rate siparis/san, $Duration san, $Shards makine (RUN_ID=$R)"
  $mine = @()
  for ($i = 0; $i -lt $Shards; $i++) {
    $e = "SHARDS=$Shards;SHARD=$i;RUN_ID=$R;RATE=$Rate;DURATION=$Duration"
    $d = DynoOf (Hk @("run:detached", "-s", "standard-2x", "-e", $e, "-a", $App, "--", "node", "scripts/loadtest/cloud-run.js", $Api, $Load) 120)
    Write-Host "   yuk makinesi $i : $d"
    if ($d) { $mine += $d }
  }
  if ($mine.Count -eq 0) { throw "Yuk testi baslamadi" }

  Step "Senaryo testi (yukun baslamasini kendisi bekler)"
  $E2E = DynoOf (Hk @("run:detached", "-s", "standard-2x", "-e", "WAIT_LOAD_RUN_ID=$R", "-a", $App, "--", "node", "scripts/e2e/scenarios.js", $Api) 120)
  Write-Host "   senaryo makinesi: $E2E"
  if ($E2E) { $mine += $E2E }

  # ---------------------------------------------------------------- 3. Bitmesini gozle
  Step "Test makinelerinin bitmesi gozlenilir (~20-25 dakika). Pencereyi kapatmayin."
  for ($i = 0; $i -lt 100; $i++) {
    Start-Sleep 30
    $ps = Hk @("ps", "-a", $App)
    if (-not $ps) { continue }
    # heroku ps bicimi: "run.2136 (Standard-2X): up ..." - ad ve bosluk/parantez/iki nokta ile eslesir
    $left = @($mine | Where-Object { $ps -match ([regex]::Escape($_) + '[\s(:]') })
    $min = [int]((Get-Date) - $start).TotalMinutes
    Write-Host "   $min dk | calisan test makinesi: $($left.Count) / $($mine.Count)"
    if ($left.Count -eq 0 -and $min -ge 12) { break }
    if ($left.Count -eq 0) { Write-Host "   (12 dakikadan once bitmis gorunuyor - tekrar kontrol edilir)" }
  }

  # ---------------------------------------------------------------- 4. Sonuclar (Redis)
  Step "Sonuclar okunur (Redis)"
  $res = Hk @("run", "--no-tty", "-s", "standard-1x", "-a", $App, "--", "node", "scripts/e2e/results.js") 240
  $res | Set-Content -Encoding UTF8 $out
  Write-Host "   kaydedildi: $out"

  Step "NETICE"
  if ($res -match "---\s*(D\S+):\s*(PASS|FAIL|INVALID)") { Write-Host "   Yuk testi ($($Matches[1])): $($Matches[2])" -ForegroundColor $(if ($Matches[2] -eq 'PASS') { 'Green' } else { 'Red' }) }
  else { Warn "Yuk testi sonucu bulunamadi - test-sonuc.txt'ye bakin" }
  if ($res -match 'E2E_JSON \{"passed":(\d+),"total":(\d+)') { Write-Host "   Senaryo testi: $($Matches[1]) / $($Matches[2]) gecti" -ForegroundColor $(if ($Matches[1] -eq $Matches[2]) { 'Green' } else { 'Yellow' }) }
  else { Warn "Senaryo testi sonucu bulunamadi - test-sonuc.txt'ye bakin" }
  Write-Host "   Bu dosyayi gonderin: $out"
}
finally {
  # ---------------------------------------------------------------- 5. Kapat
  if (-not $KeepRunning) {
    Step "Staging kapatilir"
    Hk @("ps:stop", "run", "-a", $App) | Out-Null
    Hk @("ps:scale", "web=0", "-a", $App) 120 | Write-Host
    Warn "Atlas'ta staging kumesini PAUSE etmeyi unutmayin"
  }
  Write-Host "Toplam sure: $([int]((Get-Date) - $start).TotalMinutes) dakika"
}
