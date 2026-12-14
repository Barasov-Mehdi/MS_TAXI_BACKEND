# Yük testi — Windows (PowerShell), TAM avtomatik, KADEMƏLİ.
# Tələb: Docker Desktop (açıq), Node.js 22. Backend qovluğunda işə salın:
#
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Steps "1000:1000,2000:2000,4000:4000,6000:6000"
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Steps "3000:6000" -SplitRedis -Duration 300
#
# Nə edir:
#   1) Docker-də AYRICA test MongoDB (replica set) və Redis açır (production bazasına TOXUNMUR; -SplitRedis: 3 Redis)
#   2) .env faylını müvəqqəti kənara qoyur (production açarları istifadə olunmasın), sonda geri qaytarır — xəta olsa belə
#   3) Saxta sürücü / sərnişin yaradır
#   4) Hər kademe üçün: serveri (cluster rejimi) təzə işə salır, bir neçə generator + server ölçümü (capmon) açır,
#      nəticəni birləşdirir (merge.js) və PASS / FAIL deyir. FAIL olan kademedən sonra dayanır (-KeepGoing: davam)
#   5) Sonda serveri və test konteynerlərini silir
#
# Parametrlər:
#   -Steps      "sürücü:sərnişin,sürücü:sərnişin,..." eyni vaxtlı (açıq) tətbiqlər
#   -Rate       saniyədə sifariş (0 = avtomatik: hər 4 000 tətbiqə 1/san, ən azı 0.5)
#   -Duration   hər kademenin müddəti (san)
#   -Workers    server prosesi sayı (0 = avtomatik: nüvələrin üçdə biri — qalanı generatorlara)
#   -Generators generator prosesi (0 = avtomatik: hər 6 000 tətbiqə 1)
#   -Client     v2 (yeni tətbiq versiyaları) | v1 (köhnə)
param(
  [string]$Steps = "1000:1000,2000:2000,3000:3000,4000:4000",
  [double]$Rate = 0,
  [int]$Duration = 120,
  [int]$Workers = 0,
  [int]$Generators = 0,
  [string]$Client = "v2",
  [switch]$SplitRedis,
  [switch]$KeepGoing,
  [int]$Port = 3100
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "!! $msg" -ForegroundColor Yellow }
function Kill-Tree($p) { if ($p -and -not $p.HasExited) { & taskkill /PID $p.Id /T /F *> $null } }

# ---- Kademeləri oxu
$plan = @()
foreach ($s in $Steps.Split(",")) {
  $parts = $s.Trim().Split(":")
  if ($parts.Count -ne 2) { throw "Yanlış -Steps: '$s' (format: sürücü:sərnişin)" }
  $d = [int]$parts[0]; $c = [int]$parts[1]
  $r = if ($Rate -gt 0) { $Rate } else { [Math]::Max(0.5, [Math]::Round(($d + $c) / 4000, 1)) }
  $plan += [pscustomobject]@{ Drivers = $d; Customers = $c; Rate = $r }
}
$maxTotal = ($plan | ForEach-Object { $_.Drivers + $_.Customers } | Measure-Object -Maximum).Maximum

# ---- Yoxlamalar
docker version --format "{{.Server.Version}}" *> $null
if ($LASTEXITCODE -ne 0) { throw "Docker Desktop işləmir. Açın və yenidən cəhd edin." }
node --version *> $null
if ($LASTEXITCODE -ne 0) { throw "Node.js tapılmadı (https://nodejs.org, 22.x)" }
if (-not (Test-Path "node_modules")) { Step "npm install"; npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw "npm install alınmadı" } }

$cores = [Environment]::ProcessorCount
if ($Workers -le 0) { $Workers = [Math]::Max(1, [Math]::Floor($cores / 3)) }
Write-Host "Kompüter: $cores nüvə. Server prosesi: $Workers. Qalan nüvələr generatorlar üçündür."

# Windows: bir kompüterdən eyni ünvana açıla bilən bağlantı sayı "dinamik port" aralığı ilə məhduddur (default ~16 000)
$dyn = (netsh int ipv4 show dynamicport tcp) -join " "
$ports = 16384
if ($dyn -match "Number of Ports\s*:\s*(\d+)") { $ports = [int]$Matches[1] }
elseif ($dyn -match "(\d{4,5})\s*$") { $ports = [int]$Matches[1] }
if ($maxTotal + 3000 -gt $ports) {
  Warn "Ən böyük kademe $maxTotal bağlantıdır, Windows isə yalnız $ports dinamik port verir."
  Warn "Administrator PowerShell-də bir dəfə işə salın, sonra kompüteri yenidən başladın:"
  Warn "   netsh int ipv4 set dynamicport tcp start=10000 num=55535"
  throw "Port limiti çatmır"
}

$EnvFile = Join-Path $Root ".env"
$EnvBackup = Join-Path $Root ".env.loadtest-backup"
if (Test-Path $EnvBackup) { throw ".env.loadtest-backup artıq var: əvvəlki test yarımçıq qalıb. Əvvəlcə onu .env adına qaytarın." }
$server = $null
$procs = @()
$runId = Get-Date -Format "yyyyMMdd-HHmm"
$ResDir = Join-Path $Root "scripts\loadtest\results\$runId"
New-Item -ItemType Directory -Force -Path $ResDir | Out-Null
$redisNames = @("lt-redis")
if ($SplitRedis) { $redisNames = @("lt-redis", "lt-redis-socket", "lt-redis-live") }

try {
  # ---- 1) Test bazaları
  Step "Test MongoDB və Redis (Docker)"
  docker rm -f lt-mongo lt-redis lt-redis-socket lt-redis-live *> $null
  docker run -d --name lt-mongo -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all | Out-Null
  docker run -d --name lt-redis -p 6379:6379 redis:7-alpine | Out-Null
  if ($SplitRedis) {
    docker run -d --name lt-redis-socket -p 6380:6379 redis:7-alpine | Out-Null
    docker run -d --name lt-redis-live -p 6381:6379 redis:7-alpine | Out-Null
  }
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 2
    $out = docker exec lt-mongo mongosh --quiet --eval "try { rs.status().ok } catch (e) { rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]}).ok }" 2>$null
    if ("$out" -match "1") {
      $primary = docker exec lt-mongo mongosh --quiet --eval "db.hello().isWritablePrimary" 2>$null
      if ("$primary" -match "true") { $ready = $true; break }
    }
  }
  if (-not $ready) { throw "Test MongoDB hazır olmadı (docker logs lt-mongo)" }

  # ---- 2) Production .env kənara
  if (Test-Path $EnvFile) { Move-Item $EnvFile $EnvBackup }

  $env:NODE_ENV = "production"            # development rejimi hər sorğunu loglayır → CPU yeyir, nəticə real olmur
  $env:PORT = "$Port"
  $env:MONGODB_URI = "mongodb://127.0.0.1:27017/taxi_loadtest?replicaSet=rs0"
  $env:REDIS_URL = "redis://127.0.0.1:6379"
  if ($SplitRedis) { $env:REDIS_SOCKET_URL = "redis://127.0.0.1:6380"; $env:REDIS_LIVE_URL = "redis://127.0.0.1:6381"; $env:LOCATION_PERSIST_BATCH_MS = "1000" }
  else { Remove-Item Env:REDIS_SOCKET_URL, Env:REDIS_LIVE_URL, Env:LOCATION_PERSIST_BATCH_MS -ErrorAction SilentlyContinue }
  $env:REQUIRE_REDIS = "true"
  $env:JWT_ACCESS_SECRET = "loadtest-access-secret-0123456789abcdef0123456789"
  $env:JWT_REFRESH_SECRET = "loadtest-refresh-secret-0123456789abcdef012345678"
  $env:OTP_SECRET = "loadtest-otp-secret-0123456789abcdef"
  $env:SMS_API_KEY = "loadtest-not-used"   # production rejimi tələb edir; SMS göndərilmir
  $env:ADMIN_PASSWORD = "LoadTestAdmin#2026xyz"
  $env:CORS_ORIGIN = "*"
  $env:SERVER_ROUTING = "false"            # Mapbox/OSRM çağırılmır
  $env:ETA_PROVIDER = "off"
  $env:MONGO_POOL_SIZE = "30"
  $env:BARAS_WORKERS = "$Workers"
  $env:CLIENT = $Client
  $env:ACCESS_SECRET = $env:JWT_ACCESS_SECRET
  if (-not $env:TRIP_S) { $env:TRIP_S = "20" }
  if (-not $env:RAMP_S) { $env:RAMP_S = "30" }

  # ---- 3) Məlumat
  Step "Tarif və admin"
  node src/jobs/seed.js
  if ($LASTEXITCODE -ne 0) { throw "seed alınmadı" }
  node scripts/sync-indexes.js
  $needD = ($plan | ForEach-Object { $_.Drivers } | Measure-Object -Maximum).Maximum
  # Hər generator öz hesab dilimini işlədir: hər birinə +50 ehtiyat (ən çox 20 generator) → +1000
  $needC = ($plan | ForEach-Object { $_.Customers + [Math]::Ceiling($_.Rate * ([int]$env:TRIP_S + 3 + 260)) + 1000 } | Measure-Object -Maximum).Maximum
  $needD = [Math]::Max($needD, 1000); $needC = [Math]::Max($needC, 2000)
  Step "Saxta hesablar: $needD sürücü / $needC sərnişin"
  node scripts/loadtest/seed.js $needD $needC
  if ($LASTEXITCODE -ne 0) { throw "loadtest seed alınmadı" }

  $summary = @()
  foreach ($st in $plan) {
    $total = $st.Drivers + $st.Customers
    $gens = if ($Generators -gt 0) { $Generators } else { [Math]::Max(1, [Math]::Ceiling($total / 6000)) }
    $perD = [Math]::Floor($st.Drivers / $gens); $perC = [Math]::Floor($st.Customers / $gens)
    $label = "D$($st.Drivers)-C$($st.Customers)"
    # Bağlantılar tədricən açılsın: hər 100 tətbiq üçün 1 san (ən azı 30 san) — əks halda yük kompüteri özü boğulur
    $env:RAMP_S = "$([Math]::Max(30, [Math]::Ceiling($total / 100)))"
    Step "KADEME $label : $($perD * $gens) sürücü + $($perC * $gens) sərnişin, $($st.Rate)/san sifariş, $Duration san, $gens generator, $Workers server prosesi"

    # Server (hər kademe təzə)
    node scripts/loadtest/prep.js ($perD * $gens)
    if ($LASTEXITCODE -ne 0) { throw "prep alınmadı" }
    docker exec lt-redis redis-cli flushall *> $null
    if ($SplitRedis) { docker exec lt-redis-socket redis-cli flushall *> $null; docker exec lt-redis-live redis-cli flushall *> $null }
    $log = Join-Path $ResDir "server-$label.log"
    $server = Start-Process -FilePath "node" -ArgumentList "src/cluster.js" -WorkingDirectory $Root -NoNewWindow -PassThru `
      -RedirectStandardOutput $log -RedirectStandardError "$log.err"
    $up = $false
    for ($i = 0; $i -lt 90; $i++) {
      Start-Sleep -Seconds 1
      try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/health" -TimeoutSec 2 | Out-Null; $up = $true; break } catch {}
    }
    if (-not $up) { throw "Server açılmadı. Log: $log.err" }
    Start-Sleep -Seconds 5   # bütün proseslər qalxsın

    # Server ölçümü + generatorlar
    $env:API = "http://127.0.0.1:$Port"
    $env:DURATION = "$Duration"
    $capFile = Join-Path $ResDir "cap-$label.json"
    $procs = @()
    $procs += Start-Process -FilePath "node" -ArgumentList "scripts/loadtest/capmon.js" -WorkingDirectory $Root -NoNewWindow -PassThru `
      -RedirectStandardOutput $capFile -RedirectStandardError "$capFile.err"
    $genFiles = @()
    for ($g = 0; $g -lt $gens; $g++) {
      $env:GEN_COUNT = "$gens"; $env:GEN_INDEX = "$g"
      $env:LABEL = "$label-g$g"; $env:DRIVERS = "$perD"; $env:OPEN_CUSTOMERS = "$perC"
      $env:ORDER_RATE = "$([Math]::Round($st.Rate / $gens, 3))"
      $gf = Join-Path $ResDir "$label-g$g.json"
      $genFiles += $gf
      $procs += Start-Process -FilePath "node" -ArgumentList "--max-old-space-size=4096", "scripts/loadtest/load.js" -WorkingDirectory $Root -NoNewWindow -PassThru `
        -RedirectStandardOutput $gf -RedirectStandardError "$gf.err"
    }
    $procs | Wait-Process
    Kill-Tree $server; $server = $null
    Start-Sleep -Seconds 3

    node scripts/loadtest/merge.js $label $capFile @genFiles
    $sumFile = Join-Path $Root "scripts\loadtest\results\$label-summary.json"
    if (Test-Path $sumFile) { Copy-Item $sumFile $ResDir -Force }
    $res = if (Test-Path $sumFile) { Get-Content $sumFile -Raw | ConvertFrom-Json } else { $null }
    $verdict = if ($res) { $res.verdict } else { "FAIL" }
    $summary += [pscustomobject]@{
      Kademe = $label; Netice = $verdict
      EyniVaxtli = $total
      Sifaris = if ($res) { "$($res.orders.completed)/$($res.orders.created)" } else { "-" }
      SifarisP95ms = if ($res -and $res.latency.'POST /customers/orders') { $res.latency.'POST /customers/orders'.p95 } else { "-" }
      ServerCPU = if ($res -and $res.server) { "$($res.server.avgCpuPct)%" } else { "-" }
      LoopP95ms = if ($res -and $res.server) { $res.server.maxLoopP95Ms } else { "-" }
    }
    if ($verdict -eq "INVALID") { Warn "Nəticə etibarsızdır: server sağlam idi, amma yük yaradan proseslər yetişmədi (bax: səbəb). -Workers azaldın və ya ikinci kompüterdən yük verin." }
    if ($verdict -ne "PASS" -and -not $KeepGoing) { Warn "Bu kademe keçmədi — daha böyük kademələr işə salınmır (-KeepGoing ilə davam etmək olar)."; break }
  }

  Step "ÜMUMİ NƏTİCƏ"
  $summary | Format-Table -AutoSize
  $summary | ConvertTo-Json | Out-File -Encoding utf8 (Join-Path $ResDir "overall.json")
  Write-Host "Bütün fayllar: $ResDir"
  Write-Host "Bu qovluğu (və ya overall.json + *-summary.json fayllarını) mənə göndərin."
}
finally {
  foreach ($p in $procs) { Kill-Tree $p }
  Kill-Tree $server
  if (Test-Path $EnvBackup) { Move-Item -Force $EnvBackup $EnvFile; Write-Host ".env geri qaytarıldı" }
  docker rm -f lt-mongo lt-redis lt-redis-socket lt-redis-live *> $null
}
