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
$serverEntry = Join-Path $projectRoot 'apps\server\dist\index.js'

New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
Set-Location -LiteralPath $projectRoot
while ($true) {
  "`r`n[$(Get-Date -Format o)] Starting Carepoint center server." | Add-Content -LiteralPath $logPath
  try {
    if (-not (Test-Path -LiteralPath $nodePath)) { throw "Bundled Node runtime was not found: $nodePath" }
    if (-not (Test-Path -LiteralPath $serverEntry)) { throw "Carepoint server entry point was not found: $serverEntry" }
    if ($EnvFile) {
      if (-not (Test-Path -LiteralPath $EnvFile)) { throw "Carepoint settings file was not found: $EnvFile" }
      [System.IO.File]::ReadAllText($EnvFile) | Out-Null
      "[$(Get-Date -Format o)] Settings file is readable by startup account $([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)." | Add-Content -LiteralPath $logPath
    }
    & $nodePath $serverEntry *>> $logPath
    $serverExitCode = $LASTEXITCODE
    "[$(Get-Date -Format o)] Server exited with code $serverExitCode; retrying in 10 seconds." | Add-Content -LiteralPath $logPath
  } catch {
    "[$(Get-Date -Format o)] Server launch failed: $($_.Exception.Message)" | Add-Content -LiteralPath $logPath
    if ($_.ScriptStackTrace) { "[$(Get-Date -Format o)] $($_.ScriptStackTrace)" | Add-Content -LiteralPath $logPath }
  }
  Start-Sleep -Seconds 10
}
