param(
  [string]$ServerRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$EnvFile = '',
  [string]$LogDirectory = (Join-Path $ServerRoot 'logs')
)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath $ServerRoot).Path
$bundledNode = Join-Path $projectRoot 'runtime\node.exe'
$nodePath = if (Test-Path -LiteralPath $bundledNode) { $bundledNode } else { (Get-Command node.exe -ErrorAction Stop).Source }
if ($EnvFile) { $env:CAREPOINT_ENV_PATH = $EnvFile }
$logPath = Join-Path $logDirectory 'center-server.log'

New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
Set-Location -LiteralPath $projectRoot
while ($true) {
  "`r`n[$(Get-Date -Format o)] Starting Carepoint center server." | Add-Content -LiteralPath $logPath
  & $nodePath (Join-Path $projectRoot 'apps\server\dist\index.js') *>> $logPath
  "[$(Get-Date -Format o)] Server exited with code $LASTEXITCODE; retrying in 10 seconds." | Add-Content -LiteralPath $logPath
  Start-Sleep -Seconds 10
}
