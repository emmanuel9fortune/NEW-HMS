# Creates a staff installer from the Electron runtime already downloaded by electron-builder.
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$desktopRoot = Join-Path $projectRoot 'apps\desktop'
$runtimeZip = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron\Cache') -Recurse -Filter 'electron-v45.8.1-win32-x64.zip' -ErrorAction Stop | Select-Object -First 1
if (-not $runtimeZip) { throw 'The Electron 45.8.1 Windows runtime is not cached yet. Run the approved desktop build once while online.' }

$buildDirectory = Join-Path $desktopRoot ('release-build-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$runtime = Join-Path $buildDirectory 'staff-runtime'
$source = Join-Path $buildDirectory 'app-source'
$installerOutput = Join-Path $buildDirectory 'installer'
New-Item -ItemType Directory -Path $runtime, $source | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($runtimeZip.FullName, $runtime)
Copy-Item -LiteralPath (Join-Path $desktopRoot 'main.cjs') -Destination $source
Copy-Item -LiteralPath (Join-Path $desktopRoot 'preload.cjs') -Destination $source
@'
{
  "name": "carepoint-staff",
  "version": "1.0.0",
  "main": "main.cjs"
}
'@ | Set-Content -LiteralPath (Join-Path $source 'package.json') -Encoding utf8
$resources = Join-Path $runtime 'resources'
& node (Join-Path $projectRoot 'scripts\create-staff-app-asar.mjs') $source (Join-Path $resources 'app.asar')
if ($LASTEXITCODE -ne 0) { throw 'Could not assemble the staff desktop app.' }
$electronExe = Join-Path $runtime 'electron.exe'
Rename-Item -LiteralPath $electronExe -NewName 'Carepoint Staff.exe'

Push-Location $desktopRoot
try {
  & npm exec -- electron-builder --win nsis --prepackaged $runtime "--config.directories.output=$installerOutput"
  if ($LASTEXITCODE -ne 0) { throw "electron-builder exited with code $LASTEXITCODE" }
} finally {
  Pop-Location
}
