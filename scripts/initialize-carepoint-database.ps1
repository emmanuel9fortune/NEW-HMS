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
  $initializerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $initializerPrincipal = "*$initializerSid"
  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
  & $icacls $envPath '/inheritance:r' '/grant:r' '*S-1-5-18:F' '*S-1-5-32-544:F' ($initializerPrincipal + ':F') 2>&1 | ForEach-Object { Log ([string]$_) }
  if ($LASTEXITCODE -ne 0) { throw "Could not grant the server startup account access to $envPath." }
  [System.IO.File]::ReadAllText($envPath) | Out-Null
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
  $triggers = @(
    (New-ScheduledTaskTrigger -AtStartup -RandomDelay (New-TimeSpan -Seconds 30)),
    (New-ScheduledTaskTrigger -AtLogOn)
  )
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  # The center PC may be a laptop. Keep the server running through battery
  # changes, and let Task Scheduler recover even if PowerShell itself is killed.
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  $task = New-ScheduledTask -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description 'Starts the Carepoint hospital application at Windows startup and when a user signs in.'
  Register-ScheduledTask -TaskName 'Carepoint Center Server' -InputObject $task -Force | Out-Null
  Start-ScheduledTask -TaskName 'Carepoint Center Server'
  $serverReady = $false
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    $tcpClient = [System.Net.Sockets.TcpClient]::new()
    try {
      $pendingConnect = $tcpClient.BeginConnect('127.0.0.1', 3000, $null, $null)
      if ($pendingConnect.AsyncWaitHandle.WaitOne(1000)) {
        $tcpClient.EndConnect($pendingConnect)
        $serverReady = $true
        break
      }
    } catch { }
    finally { $tcpClient.Dispose() }
    Start-Sleep -Seconds 1
  }
  if (-not $serverReady) {
    $serverLog = Join-Path $logDirectory 'center-server.log'
    if (Test-Path -LiteralPath $serverLog) {
      foreach ($line in (Get-Content -LiteralPath $serverLog -Tail 30)) { Log ("Server startup: " + [string]$line) }
    }
    throw "Carepoint database schema was applied, but the server did not open TCP port 3000. Review $serverLog."
  }
  Log 'Schema migration completed; the Carepoint server startup task was registered and started.'
  Write-Output 'Carepoint database initialization completed. The server is starting now.'
} catch {
  Log ("FAILED: " + $_.Exception.Message)
  Write-Error $_.Exception.Message
  exit 1
}
