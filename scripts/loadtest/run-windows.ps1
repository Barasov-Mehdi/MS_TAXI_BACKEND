# Yük testi — Windows (PowerShell) üçün TAM avtomatik.
# Tələb: Docker Desktop (işləyir vəziyyətdə) və Node.js. Backend qovluğunda işə salın:
#
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\loadtest\run-windows.ps1 -Label C -Drivers 2000 -Customers 8000 -Rate 8 -Duration 120
#
# Nə edir:
#   1) Docker-də AYRICA test MongoDB (replica set) və Redis açır (production bazasına TOXUNMUR)
#   2) .env faylını müvəqqəti kənara qoyur (production açarları: Atlas, SMS, Firebase, Mapbox istifadə olunmasın),
#      sonda geri qaytarır — xəta olsa belə
#   3) Saxta sürücü/müştəri yaradır, serveri işə salır, testi aparır, nəticəni göstərir
#   4) Sonda serveri və test konteynerlərini silir
#
# Parametrlər: -Drivers onlayn sürücü, -Customers açıq müştəri tətbiqi, -Rate saniyədə sifariş, -Duration saniyə
param(
  [string]$Label = "B",
  [int]$Drivers = 1000,
  [int]$Customers = 4000,
  [double]$Rate = 4,
  [int]$Duration = 90,
  [int]$Port = 3100
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

# ---- Yoxlamalar
docker version --format "{{.Server.Version}}" *> $null
if ($LASTEXITCODE -ne 0) { throw "Docker Desktop işləmir. Açın və yenidən cəhd edin." }
node --version *> $null
if (-not (Test-Path "node_modules")) { Step "npm install"; npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw "npm install alınmadı" } }

$EnvFile = Join-Path $Root ".env"
$EnvBackup = Join-Path $Root ".env.loadtest-backup"
if (Test-Path $EnvBackup) { throw ".env.loadtest-backup artıq var: əvvəlki test yarımçıq qalıb. Əvvəlcə onu .env adına qaytarın." }
$server = $null

try {
  # ---- 1) Test bazaları
  Step "Test MongoDB və Redis (Docker)"
  docker rm -f lt-mongo lt-redis *> $null
  docker run -d --name lt-mongo -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all | Out-Null
  docker run -d --name lt-redis -p 6379:6379 redis:7-alpine | Out-Null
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

  $env:NODE_ENV = "development"
  $env:PORT = "$Port"
  $env:MONGODB_URI = "mongodb://127.0.0.1:27017/taxi_loadtest?replicaSet=rs0"
  $env:REDIS_URL = "redis://127.0.0.1:6379"
  $env:REQUIRE_REDIS = "true"
  $env:JWT_ACCESS_SECRET = "loadtest-access-secret-0123456789abcdef0123456789"
  $env:JWT_REFRESH_SECRET = "loadtest-refresh-secret-0123456789abcdef012345678"
  $env:OTP_SECRET = "loadtest-otp-secret"
  $env:SERVER_ROUTING = "false"   # Mapbox/OSRM çağırılmır
  $env:ETA_PROVIDER = "off"
  $env:MONGO_POOL_SIZE = "50"

  # ---- 3) Məlumat
  Step "Tarif və nümunə məlumatlar"
  node src/jobs/seed.js
  if ($LASTEXITCODE -ne 0) { throw "seed alınmadı" }
  node scripts/sync-indexes.js
  Step "Saxta sürücü və müştərilər ($([Math]::Max($Drivers, 3000)) / $([Math]::Max($Customers, 8000)))"
  node scripts/loadtest/seed.js ([Math]::Max($Drivers, 3000)) ([Math]::Max($Customers, 8000))
  if ($LASTEXITCODE -ne 0) { throw "loadtest seed alınmadı" }

  # ---- Server
  Step "Server işə salınır (port $Port)"
  New-Item -ItemType Directory -Force -Path "scripts\loadtest\results" | Out-Null
  $log = Join-Path $Root "scripts\loadtest\results\server-$Label.log"
  $server = Start-Process -FilePath "node" -ArgumentList "src/server.js" -WorkingDirectory $Root -NoNewWindow -PassThru `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  $up = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/health" -TimeoutSec 2 | Out-Null; $up = $true; break } catch {}
  }
  if (-not $up) { throw "Server açılmadı. Log: $log.err" }

  # ---- Test
  Step "Test: $Drivers sürücü, $Customers açıq müştəri, saniyədə $Rate sifariş, $Duration san"
  node scripts/loadtest/prep.js $Drivers
  if ($LASTEXITCODE -ne 0) { throw "prep alınmadı" }
  $env:ACCESS_SECRET = $env:JWT_ACCESS_SECRET
  $env:API = "http://127.0.0.1:$Port"
  $env:LABEL = $Label; $env:DRIVERS = "$Drivers"; $env:OPEN_CUSTOMERS = "$Customers"
  $env:ORDER_RATE = "$Rate"; $env:DURATION = "$Duration"
  if (-not $env:TRIP_S) { $env:TRIP_S = "20" }
  if (-not $env:RAMP_S) { $env:RAMP_S = "30" }
  $result = Join-Path $Root "scripts\loadtest\results\$Label.json"
  node scripts/loadtest/load.js | Out-File -Encoding utf8 $result
  if ($LASTEXITCODE -ne 0) { throw "Test xəta ilə bitdi" }

  Step "NƏTİCƏ"
  node scripts/loadtest/summ.js $Label
  Write-Host "`nTam nəticə: $result"
  Write-Host "Server logu: $log"
}
finally {
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  if (Test-Path $EnvBackup) { Move-Item -Force $EnvBackup $EnvFile; Write-Host ".env geri qaytarıldı" }
  docker rm -f lt-mongo lt-redis *> $null
}
