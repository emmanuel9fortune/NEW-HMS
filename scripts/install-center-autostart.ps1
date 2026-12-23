# Registers the centre server to launch quietly whenever this Windows account signs in.
# A machine-wide pre-login task requires administrator rights; this user startup entry does not.
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$launcher = Join-Path $projectRoot 'scripts\start-center-server.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source

if (-not (Test-Path -LiteralPath (Join-Path $projectRoot 'apps\server\dist\index.js'))) {
  throw 'Production server files were not found. Run npm run build on the centre PC first.'
}
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot '.env'))) {
  throw 'The centre PC .env configuration is missing. Configure the database and JWT secret first.'
}

$isAdministrator = ([System.Security.Principal.WindowsPrincipal]::new([System.Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$startupMode = 'when this Windows account signs in'
$registered = $false
if ($isAdministrator) {
  try {
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Starts the Carepoint hospital server at Windows startup and retries after failure.'
    Register-ScheduledTask -TaskName 'Carepoint Center Server' -InputObject $task -Force | Out-Null
    Start-ScheduledTask -TaskName 'Carepoint Center Server'
    $startupMode = 'at Windows startup, before account sign-in'
    $registered = $true
  } catch {
    Write-Warning "Could not create the pre-login startup task: $($_.Exception.Message)"
  }
  try {
    $firewallRule = Get-NetFirewallRule -DisplayName 'Carepoint Hospital Server LAN' -ErrorAction SilentlyContinue
    if (-not $firewallRule) {
      New-NetFirewallRule -DisplayName 'Carepoint Hospital Server LAN' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3000 -Profile Private -RemoteAddress LocalSubnet | Out-Null
    }
  } catch {
    Write-Warning "Could not add the private-LAN firewall rule: $($_.Exception.Message)"
  }
}

if (-not $registered) {
  $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $startupCommand = "`"$powershell`" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
  Set-ItemProperty -Path $runKey -Name 'Carepoint Center Server' -Value $startupCommand
}

# Start this account's hidden, restart-on-failure server process now.
try {
  Invoke-RestMethod -Uri 'http://127.0.0.1:3000/healthz' -TimeoutSec 2 | Out-Null
} catch {
  $arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
  Start-Process -FilePath $powershell -ArgumentList $arguments -WindowStyle Hidden
}
Write-Output "Carepoint is configured to start in the background $startupMode."
Write-Output 'LAN address: http://<centre-PC-LAN-IP>:3000'
Write-Output "Logs: $(Join-Path $projectRoot 'logs\center-server.log')"
