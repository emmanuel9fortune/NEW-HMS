param(
  [string]$InstallRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$DataRoot = (Join-Path $env:ProgramData 'Carepoint')
)
$ErrorActionPreference = 'Stop'
$installRoot = (Resolve-Path -LiteralPath $InstallRoot).Path
$envPath = Join-Path $DataRoot '.env'
$logDirectory = Join-Path $DataRoot 'logs'
$logFile = Join-Path $logDirectory 'manual-migration.log'
$nodePath = Join-Path $installRoot 'runtime\node.exe'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
function Log([string]$message) { "[$(Get-Date -Format o)] $message" | Add-Content -LiteralPath $logFile }
try {
  if (-not (Test-Path -LiteralPath $envPath)) { throw "Carepoint settings were not found at $envPath." }
  if (-not (Test-Path -LiteralPath $nodePath)) { throw 'The bundled Node runtime is missing.' }
  $databaseLine = Get-Content -LiteralPath $envPath | Where-Object { $_.StartsWith('DATABASE_URL=') } | Select-Object -First 1
  if (-not $databaseLine) { throw 'DATABASE_URL is missing from Carepoint settings.' }
  $env:DATABASE_URL = $databaseLine.Substring('DATABASE_URL='.Length)
  $env:CAREPOINT_ENV_PATH = $envPath
  Push-Location $installRoot
  try {
    Log 'Starting administrator-requested schema migration.'
    $output = & $nodePath '.\scripts\migrate.mjs' 2>&1
    $exitCode = $LASTEXITCODE
    foreach ($line in $output) { Log ([string]$line) }
    if ($exitCode -ne 0) { throw "Schema migration failed (exit code $exitCode). See $logFile." }
  } finally { Pop-Location }
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $startScript = Join-Path $installRoot 'scripts\start-center-server.ps1'
  $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startScript`" -ServerRoot `"$installRoot`" -EnvFile `"$envPath`" -LogDirectory `"$logDirectory`""
  $trigger = New-ScheduledTaskTrigger -AtStartup -RandomDelay (New-TimeSpan -Seconds 30)
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  $task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Starts the Carepoint hospital application on the centre PC at Windows startup.'
  Register-ScheduledTask -TaskName 'Carepoint Center Server' -InputObject $task -Force | Out-Null
  Start-ScheduledTask -TaskName 'Carepoint Center Server'
  Log 'Schema migration completed; the Carepoint server startup task was registered and started.'
  Write-Output 'Carepoint database initialization completed. The server is starting now.'
} catch {
  Log ("FAILED: " + $_.Exception.Message)
  Write-Error $_.Exception.Message
  exit 1
}
