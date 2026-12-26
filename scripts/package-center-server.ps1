# Builds a self-contained Windows installer for a fresh, empty Carepoint database.
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$serverPackage = Get-Content (Join-Path $projectRoot 'apps\server\package.json') -Raw | ConvertFrom-Json
$rootPackage = Get-Content (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json
$buildDirectory = Join-Path $projectRoot ('apps\server\release-build-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$payload = Join-Path $buildDirectory 'payload'
$postgresRoot = 'C:\Program Files\PostgreSQL\19'
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$nsiPath = Join-Path $PSScriptRoot 'center-server-installer.nsi'
$installerPath = Join-Path $buildDirectory 'Carepoint Center Server Setup.exe'

if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'apps\server\dist\index.js'))) { throw 'Run npm run build before packaging the server.' }
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'apps\web\dist\index.html'))) { throw 'Run npm run build before packaging the server.' }
if (-not (Test-Path -LiteralPath (Join-Path $postgresRoot 'bin\initdb.exe'))) { throw 'PostgreSQL 19 is required on the build computer to package its runtime.' }

New-Item -ItemType Directory -Path (Join-Path $payload 'apps\server'), (Join-Path $payload 'apps\web'), (Join-Path $payload 'migrations'), (Join-Path $payload 'scripts'), (Join-Path $payload 'runtime'), (Join-Path $payload 'postgres') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $projectRoot 'apps\server\dist') -Destination (Join-Path $payload 'apps\server') -Recurse
Copy-Item -LiteralPath (Join-Path $projectRoot 'apps\server\src') -Destination (Join-Path $payload 'apps\server') -Recurse
Copy-Item -LiteralPath (Join-Path $projectRoot 'apps\web\dist') -Destination (Join-Path $payload 'apps\web') -Recurse
Copy-Item -Path (Join-Path $projectRoot 'migrations\*') -Destination (Join-Path $payload 'migrations') -Recurse
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'tsx-windows-compat.mjs') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'migrate.ts') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'migrate.mjs') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'assert-migration-target.ts') -Destination (Join-Path $payload 'scripts')
@(
  'import-mongo-antenatal.ts', 'import-mongo-billing.ts', 'import-mongo-clinical-notes.ts',
  'import-mongo-patient-diagnoses.ts', 'import-mongo-patient-lab-scan.ts',
  'import-mongo-patient-medications.ts', 'import-mongo-patient-requests.ts',
  'import-mongo-patient-urine.ts', 'import-mongo-patients.ts', 'import-mongo-prescriptions.ts',
  'import-mongo-staff.ts', 'import-mongo-vitals.ts', 'import-ofm-catalogs.ts', 'import-ofm-utils.ts', 'staff-linkage.ts'
) | ForEach-Object { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $_) -Destination (Join-Path $payload 'scripts') }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'setup-center-server.ps1') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'start-center-server.ps1') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'initialize-carepoint-database.ps1') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'stop-center-server-before-upgrade.ps1') -Destination (Join-Path $payload 'scripts')
Copy-Item -LiteralPath $nodePath -Destination (Join-Path $payload 'runtime\node.exe')
$mongoExportPath = Join-Path $env:ProgramFiles 'MongoDB\Server\7.0\bin\mongoexport.exe'
if (-not (Test-Path -LiteralPath $mongoExportPath)) { throw "MongoDB Database Tools (mongoexport.exe) are required to package the migration feature. Expected: $mongoExportPath" }
Copy-Item -LiteralPath $mongoExportPath -Destination (Join-Path $payload 'runtime\mongoexport.exe')
foreach ($folder in @('bin', 'lib', 'share')) {
  Copy-Item -LiteralPath (Join-Path $postgresRoot $folder) -Destination (Join-Path $payload 'postgres') -Recurse
}
New-Item -ItemType Directory -Path (Join-Path $payload 'postgres\installer') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $postgresRoot 'installer\vcredist_x64.exe') -Destination (Join-Path $payload 'postgres\installer')

$runtimeDependencies = @{}
foreach ($dependency in $serverPackage.dependencies.PSObject.Properties) { $runtimeDependencies[$dependency.Name] = $dependency.Value }
$runtimeDependencies['tsx'] = $rootPackage.devDependencies.tsx
$installPackage = [ordered]@{
  name = 'carepoint-center-server'
  version = '1.0.0'
  private = $true
  type = 'module'
  dependencies = $runtimeDependencies
}
$installPackage | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $payload 'package.json') -Encoding utf8

Push-Location $payload
try {
  & npm install --omit=dev --no-audit --no-fund --offline
  if ($LASTEXITCODE -ne 0) { throw "Server dependency packaging failed with exit code $LASTEXITCODE." }
} finally {
  Pop-Location
}

$nsisPath = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\nsis') -Filter 'makensis.exe' -Recurse -ErrorAction Stop | Where-Object Length -gt 100000 | Select-Object -First 1 -ExpandProperty FullName
if (-not $nsisPath) { throw 'NSIS is not available. Build the staff installer first to cache NSIS.' }
& $nsisPath "/DPAYLOAD=$payload" "/DOUTPUT=$installerPath" $nsiPath
if ($LASTEXITCODE -ne 0) { throw "NSIS installer packaging failed with exit code $LASTEXITCODE." }
Write-Output "Created empty-database centre installer: $installerPath"
