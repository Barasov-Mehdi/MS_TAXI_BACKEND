# BARAS - xarita serveri (OSRM + karolar) yuk testi. PRODUCTION baras-map'e DOKUNMAZ.
#
#   powershell -ExecutionPolicy Bypass -File harita-test.ps1
#
# Onceden (bir defe): baras-map-test uygulamasi kurulmus olmali (talimat mesajda).
# Yaptiklari:
#   1. Test xarita serverini sirayla farkli dyno tiplerinde calistirir (eco, basic, standard-1x, standard-2x, performance-m, 2 x standard-2x)
#   2. Her biri icin staging'den 1 test makinesi pilleli yuk verir (25 -> 1600 sorgu/san), hata >1% veya p95 >1.5 san olunca durur
#   3. Sonuclar -> harita-sonuc.txt
#   4. Sonda test xarita serverini kapatir (web=0, para odenmez)
# Atlas / staging web dynolari GEREKMEZ (test makinesi sadece xarita serverine sorgu gonderir).
param(
  [string]$MapApp = "baras-map-test",
  [string]$Runner = "baras-staging-us",
  [string]$Configs = "eco:1,basic:1,standard-1x:1,standard-2x:1,performance-m:1,standard-2x:2",
  [string]$Steps = "25,50,100,200,400,800,1200,1600",
  [int]$StepSec = 40,
  [string]$Mode = "mix"
)
$ErrorActionPreference = "Continue"
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "!! $m" -ForegroundColor Yellow }
function Hk([string[]]$a, [int]$sec = 60) {
  $j = Start-Job -ScriptBlock { param($x) & heroku @x 2>&1 | Out-String } -ArgumentList (,$a)
  if (Wait-Job $j -Timeout $sec) { $o = Receive-Job $j } else { Stop-Job $j; $o = ""; Warn "heroku $($a[0]) $sec san-de cavab vermedi (davam)" }
  Remove-Job $j -Force
  return [string]$o
}

if ($MapApp -eq "baras-map" -or $MapApp -match "barastaxi") { throw "Bu PRODUCTION uygulamasi! Dayandirildi." }
if ($Runner -match "barastaxi") { throw "Production app! Dayandirildi." }
$start = Get-Date
$out = Join-Path (Get-Location) "harita-sonuc.txt"
"BARAS xarita serveri testi - $(Get-Date -Format 'yyyy-MM-dd HH:mm') - rejim $Mode" | Set-Content -Encoding UTF8 $out

try {
  Step "Test xarita serveri bilgileri okunur ($MapApp)"
  $info = Hk @("apps:info", "-a", $MapApp, "--json") 60
  try { $url = (($info | ConvertFrom-Json).app.web_url).TrimEnd('/') } catch { $url = $null }
  if (-not $url) { throw "$MapApp bulunamadi. Once kurulum adimlarini yapin." }
  $key = (Hk @("config:get", "OSRM_KEY", "-a", $MapApp) 60).Trim()
  if (-not $key) { throw "$MapApp uzerinde OSRM_KEY yok" }
  Write-Host "   adres: $url"

  foreach ($cfg in $Configs.Split(',')) {
    $type, $n = $cfg.Split(':'); if (-not $n) { $n = 1 }
    $label = "$n x $type"
    Step "Dyno: $label"
    Hk @("ps:scale", "web=$($n):$type", "-a", $MapApp) 120 | Write-Host
    $ok = $false
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep 10
      $ps = Hk @("ps", "-a", $MapApp)
      $up = ([regex]::Matches($ps, 'web\.\d+: up')).Count
      $h = $null; try { $h = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 "$url/health").StatusCode } catch {}
      Write-Host "   web up: $up / $n | health: $h"
      if ($up -ge [int]$n -and $h -eq 200) { $ok = $true; break }
    }
    if (-not $ok) { Warn "$label hazir olmadi - atlanir"; "`n===== $label : HAZIR OLMADI =====" | Add-Content -Encoding UTF8 $out; continue }
    Start-Sleep 20  # yeni dyno(lar) tamamen isinsin (OSRM verisi RAM'e)

    $stepCount = $Steps.Split(',').Count
    $timeout = $stepCount * ($StepSec + 15) + 180
    Write-Host "   test calisiyor (en fazla ~$([int]($timeout/60)) dk)..."
    $e = "MAP_URL=$url;MAP_KEY=$key;LABEL=$label;MODE=$Mode;STEPS=$Steps;STEP_S=$StepSec"
    $res = Hk @("run", "--no-tty", "-s", "standard-2x", "-e", $e, "-a", $Runner, "--", "node", "scripts/loadtest/maptest.js") $timeout
    $res | Add-Content -Encoding UTF8 $out
    if ($res -match '"maxOkRps":(\d+)') { Write-Host "   $label -> problemsiz en yuksek: $($Matches[1]) sorgu/san" -ForegroundColor Green }
    else { Warn "   $label sonucu okunamadi - harita-sonuc.txt'ye bakin" }
    ($res -split "`n" | Where-Object { $_ -match '^(OK |XX )' }) | ForEach-Object { Write-Host "   $_" }
  }
  Step "Bitti. Bu dosyayi gonderin: $out"
}
finally {
  Step "Test xarita serveri kapatilir (web=0)"
  Hk @("ps:scale", "web=0", "-a", $MapApp) 120 | Write-Host
  Write-Host "Toplam sure: $([int]((Get-Date) - $start).TotalMinutes) dakika"
}
