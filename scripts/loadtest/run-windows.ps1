# Yuk testi - Windows (PowerShell), TAM avtomatik, KADEMELI.
# Teleb: Docker Desktop (aciq), Node.js 22. Backend qovlugunda ise salin:
#
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Steps "1000:1000,2000:2000,4000:4000,6000:6000"
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Steps "3000:6000" -SplitRedis -Duration 300
#
# Ne edir:
#   1) Docker-de AYRICA test MongoDB (replica set) ve Redis acir (production bazasina TOXUNMUR; -SplitRedis: 3 Redis)
#   2) .env faylini muveqqeti kenara qoyur (production acarlari istifade olunmasin), sonda geri qaytarir - xeta olsa bele
#   3) Saxta surucu / sernisin yaradir
#   4) Her kademe ucun: serveri (cluster rejimi) teze ise salir, bir nece generator + server olcumu (capmon) acir,
#      neticeni birlesdirir (merge.js) ve PASS / FAIL deyir. FAIL olan kademeden sonra dayanir (-KeepGoing: davam)
#   5) Sonda serveri ve test konteynerlerini silir
#
# Parametrler:
#   -Steps      "surucu:sernisin,surucu:sernisin,..." eyni vaxtli (aciq) tetbiqler
#   -Rate       saniyede sifaris (0 = avtomatik: her 4 000 tetbiqe 1/san, en azi 0.5)
#   -Duration   her kademenin muddeti (san)
#   -Workers    server prosesi sayi (0 = avtomatik: nuvelerin ucde biri - qalani generatorlara)
#   -Generators generator prosesi (0 = avtomatik: her 6 000 tetbiqe 1)
#   -Client     v2 (yeni tetbiq versiyalari) | v1 (kohne)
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
# Windows PowerShell 5.1: "Stop" rejiminde docker/taskkill kimi programlarin stderr ciktisi (meselen "No such container")
# skripti dayandirir. Ona gore "Continue" istifade olunur, vacib addimlar $LASTEXITCODE ve -ErrorAction Stop ile yoxlanilir.
$ErrorActionPreference = "Continue"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..") -ErrorAction Stop).Path
Set-Location $Root

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Warn($msg) { Write-Host "!! $msg" -ForegroundColor Yellow }
function Kill-Tree($p) { if ($p -and -not $p.HasExited) { & taskkill /PID $p.Id /T /F *> $null } }

# ---- Kademeleri oxu
$plan = @()
foreach ($s in $Steps.Split(",")) {
  $parts = $s.Trim().Split(":")
  if ($parts.Count -ne 2) { throw "Yanlis -Steps: '$s' (format: surucu:sernisin)" }
  $d = [int]$parts[0]; $c = [int]$parts[1]
  $r = if ($Rate -gt 0) { $Rate } else { [Math]::Max(0.5, [Math]::Round(($d + $c) / 4000, 1)) }
  $plan += [pscustomobject]@{ Drivers = $d; Customers = $c; Rate = $r }
}
$maxTotal = ($plan | ForEach-Object { $_.Drivers + $_.Customers } | Measure-Object -Maximum).Maximum

# ---- Yoxlamalar
docker version --format "{{.Server.Version}}" *> $null
if ($LASTEXITCODE -ne 0) { throw "Docker Desktop islemir. Docker Desktop-u acin, 'Engine running' yazisini gozleyin ve yeniden cehd edin." }
node --version *> $null
if ($LASTEXITCODE -ne 0) { throw "Node.js tapilmadi (https://nodejs.org, 22.x)" }
if (-not (Test-Path "node_modules")) { Step "npm install"; npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw "npm install alinmadi" } }

$cores = [Environment]::ProcessorCount
if ($Workers -le 0) { $Workers = [Math]::Max(1, [Math]::Floor($cores / 3)) }
Write-Host "Komputer: $cores nuve. Server prosesi: $Workers. Qalan nuveler generatorlar ucundur."

# Windows: bir komputerden eyni unvana acila bilen baglanti sayi "dinamik port" araligi ile mehduddur (default ~16 000)
$dyn = (netsh int ipv4 show dynamicport tcp) -join " "
$ports = 16384
if ($dyn -match "Number of Ports\s*:\s*(\d+)") { $ports = [int]$Matches[1] }
elseif ($dyn -match "(\d{4,5})\s*$") { $ports = [int]$Matches[1] }
if ($maxTotal + 3000 -gt $ports) {
  Warn "En boyuk kademe $maxTotal baglantidir, Windows ise yalniz $ports dinamik port verir."
  Warn "Administrator PowerShell-de bir defe ise salin, sonra komputeri yeniden basladin:"
  Warn "   netsh int ipv4 set dynamicport tcp start=10000 num=55535"
  throw "Port limiti catmir"
}

$EnvFile = Join-Path $Root ".env"
$EnvBackup = Join-Path $Root ".env.loadtest-backup"
if (Test-Path $EnvBackup) { throw ".env.loadtest-backup artiq var: evvelki test yarimciq qalib. Evvelce onu .env adina qaytarin." }
$server = $null
$procs = @()
$runId = Get-Date -Format "yyyyMMdd-HHmm"
$ResDir = Join-Path $Root "scripts\loadtest\results\$runId"
New-Item -ItemType Directory -Force -Path $ResDir -ErrorAction Stop | Out-Null
$redisNames = @("lt-redis")
if ($SplitRedis) { $redisNames = @("lt-redis", "lt-redis-socket", "lt-redis-live") }

try {
  # ---- 1) Test bazalari
  Step "Test MongoDB ve Redis (Docker)"
  docker rm -f lt-mongo lt-redis lt-redis-socket lt-redis-live *> $null
  docker run -d --name lt-mongo -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "MongoDB konteyneri acilmadi (27017 portu basqa programla mesgul ola biler)" }
  docker run -d --name lt-redis -p 6379:6379 redis:7-alpine | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Redis konteyneri acilmadi (6379 portu mesgul ola biler)" }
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
  if (-not $ready) { throw "Test MongoDB hazir olmadi (docker logs lt-mongo)" }

  # ---- 2) Production .env kenara
  if (Test-Path $EnvFile) { Move-Item $EnvFile $EnvBackup -ErrorAction Stop }

  $env:NODE_ENV = "production"            # development rejimi her sorgunu loglayir -> CPU yeyir, netice real olmur
  $env:PORT = "$Port"
  $env:MONGODB_URI = "mongodb://127.0.0.1:27017/taxi_loadtest?replicaSet=rs0"
  $env:REDIS_URL = "redis://127.0.0.1:6379"
  if ($SplitRedis) { $env:REDIS_SOCKET_URL = "redis://127.0.0.1:6380"; $env:REDIS_LIVE_URL = "redis://127.0.0.1:6381"; $env:LOCATION_PERSIST_BATCH_MS = "1000" }
  else { Remove-Item Env:REDIS_SOCKET_URL, Env:REDIS_LIVE_URL, Env:LOCATION_PERSIST_BATCH_MS -ErrorAction SilentlyContinue }
  $env:REQUIRE_REDIS = "true"
  $env:JWT_ACCESS_SECRET = "loadtest-access-secret-0123456789abcdef0123456789"
  $env:JWT_REFRESH_SECRET = "loadtest-refresh-secret-0123456789abcdef012345678"
  $env:OTP_SECRET = "loadtest-otp-secret-0123456789abcdef"
  $env:SMS_API_KEY = "loadtest-not-used"   # production rejimi teleb edir; SMS gonderilmir
  $env:ADMIN_PASSWORD = "LoadTestAdmin#2026xyz"
  $env:CORS_ORIGIN = "*"
  $env:SERVER_ROUTING = "false"            # Mapbox/OSRM cagirilmir
  $env:ETA_PROVIDER = "off"
  $env:MONGO_POOL_SIZE = "30"
  $env:BARAS_WORKERS = "$Workers"
  $env:CLIENT = $Client
  $env:ACCESS_SECRET = $env:JWT_ACCESS_SECRET
  if (-not $env:TRIP_S) { $env:TRIP_S = "20" }
  if (-not $env:RAMP_S) { $env:RAMP_S = "30" }

  # ---- 3) Melumat
  Step "Tarif ve admin"
  node src/jobs/seed.js
  if ($LASTEXITCODE -ne 0) { throw "seed alinmadi" }
  node scripts/sync-indexes.js
  $needD = ($plan | ForEach-Object { $_.Drivers } | Measure-Object -Maximum).Maximum
  # Her generator oz hesab dilimini isledir: her birine +50 ehtiyat (en cox 20 generator) -> +1000
  $needC = ($plan | ForEach-Object { $_.Customers + [Math]::Ceiling($_.Rate * ([int]$env:TRIP_S + 3 + 260)) + 1000 } | Measure-Object -Maximum).Maximum
  $needD = [Math]::Max($needD, 1000); $needC = [Math]::Max($needC, 2000)
  Step "Saxta hesablar: $needD surucu / $needC sernisin"
  node scripts/loadtest/seed.js $needD $needC
  if ($LASTEXITCODE -ne 0) { throw "loadtest seed alinmadi" }

  $summary = @()
  foreach ($st in $plan) {
    $total = $st.Drivers + $st.Customers
    $gens = if ($Generators -gt 0) { $Generators } else { [Math]::Max(1, [Math]::Ceiling($total / 6000)) }
    $perD = [Math]::Floor($st.Drivers / $gens); $perC = [Math]::Floor($st.Customers / $gens)
    $label = "D$($st.Drivers)-C$($st.Customers)"
    # Baglantilar tedricen acilsin: her 100 tetbiq ucun 1 san (en azi 30 san) - eks halda yuk komputeri ozu bogulur
    $env:RAMP_S = "$([Math]::Max(30, [Math]::Ceiling($total / 100)))"
    Step "KADEME $label : $($perD * $gens) surucu + $($perC * $gens) sernisin, $($st.Rate)/san sifaris, $Duration san, $gens generator, $Workers server prosesi"

    # Server (her kademe teze)
    node scripts/loadtest/prep.js ($perD * $gens)
    if ($LASTEXITCODE -ne 0) { throw "prep alinmadi" }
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
    if (-not $up) { throw "Server acilmadi. Log: $log.err" }
    Start-Sleep -Seconds 5   # butun prosesler qalxsin

    # Server olcumu + generatorlar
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
    if ($verdict -eq "INVALID") { Warn "Netice etibarsizdir: server saglam idi, amma yuk yaradan prosesler yetismedi (bax: sebeb). -Workers azaldin ve ya ikinci komputerden yuk verin." }
    if ($verdict -ne "PASS" -and -not $KeepGoing) { Warn "Bu kademe kecmedi - daha boyuk kademeler ise salinmir (-KeepGoing ile davam etmek olar)."; break }
  }

  Step "UMUMI NETICE"
  $summary | Format-Table -AutoSize
  $summary | ConvertTo-Json | Out-File -Encoding utf8 (Join-Path $ResDir "overall.json")
  Write-Host "Butun fayllar: $ResDir"
  Write-Host "Bu qovlugu (ve ya overall.json + *-summary.json fayllarini) mene gonderin."
}
finally {
  foreach ($p in $procs) { Kill-Tree $p }
  Kill-Tree $server
  if (Test-Path $EnvBackup) { Move-Item -Force $EnvBackup $EnvFile; Write-Host ".env geri qaytarildi" }
  docker rm -f lt-mongo lt-redis lt-redis-socket lt-redis-live *> $null
}
