param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [Parameter(Mandatory = $true)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$installRoot = (Resolve-Path -LiteralPath $InstallRoot).Path
$dataRoot = [System.IO.Path]::GetFullPath($DataRoot)
$postgresRoot = Join-Path $installRoot 'postgres'
$pgBin = Join-Path $postgresRoot 'bin'
$dataDirectory = Join-Path $dataRoot 'postgres-data'
$envPath = Join-Path $dataRoot '.env'
$logDirectory = Join-Path $dataRoot 'logs'
$nodePath = Join-Path $installRoot 'runtime\node.exe'
$serviceName = 'CarepointPostgreSQL'

function New-Secret([int]$byteCount = 32) {
  $bytes = [byte[]]::new($byteCount)
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Invoke-Native([string]$FilePath, [string[]]$Arguments, [string]$FailureMessage) {
  $nativeOutput = & $FilePath @Arguments 2>&1
  $nativeExitCode = $LASTEXITCODE
  foreach ($line in $nativeOutput) {
    if ($setupLog) { "[$(Get-Date -Format o)] $line" | Add-Content -LiteralPath $setupLog }
  }
  if ($nativeExitCode -ne 0) { throw "$FailureMessage (exit code $nativeExitCode). See '$setupLog' for PostgreSQL's diagnostic output." }
}

function Find-FreshDataDirectory([string]$Root) {
  $firstCandidate = Join-Path $Root 'postgres-data'
  if (-not (Test-Path -LiteralPath $firstCandidate)) { return $firstCandidate }
  for ($attempt = 1; $attempt -le 999; $attempt++) {
    $candidate = Join-Path $Root ("postgres-data-install-$attempt")
    if (-not (Test-Path -LiteralPath $candidate)) { return $candidate }
  }
  throw 'Could not find a new PostgreSQL data directory for this installation.'
}

New-Item -ItemType Directory -Path $dataRoot, $logDirectory -Force | Out-Null
$setupLog = Join-Path $logDirectory 'setup.log'
"[$(Get-Date -Format o)] Starting Carepoint setup." | Add-Content -LiteralPath $setupLog
$setupStep = 'checking bundled runtimes'
try {
if (-not (Test-Path -LiteralPath $nodePath)) { throw 'The bundled Node runtime is missing.' }
if (-not (Test-Path -LiteralPath (Join-Path $pgBin 'initdb.exe'))) { throw 'The bundled PostgreSQL runtime is missing.' }

# Install the bundled Visual C++ runtime dependency silently; 0 and 3010 are success codes.
$vcRuntime = Join-Path $postgresRoot 'installer\vcredist_x64.exe'
if (Test-Path -LiteralPath $vcRuntime) {
$setupStep = 'installing the Microsoft Visual C++ runtime'
  $vcProcess = Start-Process -FilePath $vcRuntime -ArgumentList @('/install', '/quiet', '/norestart') -Wait -PassThru
  if ($vcProcess.ExitCode -notin @(0, 1638, 3010)) { throw "Visual C++ runtime setup failed with exit code $($vcProcess.ExitCode)." }
}

$setupStep = 'checking for a previous incomplete PostgreSQL setup'
$existingService = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
$configuredDataDirectory = $null
if (Test-Path -LiteralPath $envPath) {
  $configuredPgData = Get-Content -LiteralPath $envPath | Where-Object { $_.StartsWith('PGDATA=') } | Select-Object -First 1
  if ($configuredPgData) { $configuredDataDirectory = $configuredPgData.Substring('PGDATA='.Length) }
}
if ($configuredDataDirectory) {
  $dataDirectory = $configuredDataDirectory
} elseif ($existingService -and -not (Test-Path -LiteralPath $envPath)) {
  # A previous failed setup may have registered our service before it could write settings.
  # Unregister only this install's bundled service and keep its PostgreSQL data untouched.
  $serviceInfo = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
  $expectedExecutable = Join-Path $pgBin 'pg_ctl.exe'
  if (-not $serviceInfo -or $serviceInfo.PathName -notlike "*$expectedExecutable*") {
    throw "A service named '$serviceName' exists but does not belong to this Carepoint install. It was left unchanged."
  }
  if ($existingService.Status -ne 'Stopped') { Stop-Service -Name $serviceName -Force }
  Invoke-Native (Join-Path $pgBin 'pg_ctl.exe') @('unregister', '-N', $serviceName) 'Could not unregister the previous incomplete Carepoint PostgreSQL service'
  $existingService = $null
  $dataDirectory = Find-FreshDataDirectory $dataRoot
} elseif (-not (Test-Path -LiteralPath $envPath)) {
  # An earlier failed install can leave an unconfigured directory behind. Preserve it and
  # create the clean database in a new sibling directory instead of overwriting any files.
  $dataDirectory = Find-FreshDataDirectory $dataRoot
}

if (-not $existingService) {
  if (Test-Path -LiteralPath $dataDirectory) {
    if (-not (Test-Path -LiteralPath $envPath)) { throw "PostgreSQL data already exists at '$dataDirectory' but the protected Carepoint settings are missing. Setup stopped to preserve the database." }
    & icacls.exe $dataDirectory '/grant' 'NT AUTHORITY\NETWORK SERVICE:(OI)(CI)F' '/T' | Out-Null
    Invoke-Native (Join-Path $pgBin 'pg_ctl.exe') @('register', '-N', $serviceName, '-D', $dataDirectory, '-U', 'NT AUTHORITY\NetworkService', '-S', 'a', '-e', $serviceName) 'Could not restore the PostgreSQL Windows service'
  } else {
    $setupStep = 'initializing the fresh PostgreSQL database'
    & (Join-Path $pgBin 'pg_isready.exe') '-h' '127.0.0.1' '-p' '5434' *> $null
    if ($LASTEXITCODE -eq 0) { throw 'Port 5434 is already used by another PostgreSQL server. Setup stopped without changing it.' }
    New-Item -ItemType Directory -Path $dataDirectory -Force | Out-Null
    $setupSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $setupSidPrincipal = "*$setupSid"
    Invoke-Native (Join-Path $env:SystemRoot 'System32\icacls.exe') @($dataRoot, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', ($setupSidPrincipal + ':(OI)(CI)F')) 'Could not protect the Carepoint data folder'
    $postgresPassword = New-Secret
    $passwordFile = Join-Path $dataRoot 'postgres-init-password.tmp'
    if (Test-Path -LiteralPath $passwordFile) { Remove-Item -LiteralPath $passwordFile -Force }
    Set-Content -LiteralPath $passwordFile -Value $postgresPassword -Encoding ascii
    Invoke-Native (Join-Path $env:SystemRoot 'System32\icacls.exe') @($passwordFile, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F', ($setupSidPrincipal + ':F')) 'Could not protect the PostgreSQL initialization password file'
    if (([System.IO.File]::ReadAllText($passwordFile)).Trim() -ne $postgresPassword) {
      throw 'The setup account could not verify the protected PostgreSQL initialization password file.'
    }
    "[$(Get-Date -Format o)] Protected PostgreSQL initialization password file for the elevated setup account (SID $setupSid)." | Add-Content -LiteralPath $setupLog
    try {
      Invoke-Native (Join-Path $pgBin 'initdb.exe') @('--pgdata', $dataDirectory, '--username', 'postgres', '--encoding', 'UTF8', '--auth-local', 'scram-sha-256', '--auth-host', 'scram-sha-256', '--pwfile', $passwordFile) 'PostgreSQL initialization failed'
    } finally {
      Remove-Item -LiteralPath $passwordFile -Force -ErrorAction SilentlyContinue
    }
    Add-Content -LiteralPath (Join-Path $dataDirectory 'postgresql.conf') -Value "`nport = 5434`nlisten_addresses = '127.0.0.1'`n"
    & icacls.exe $dataDirectory '/grant' 'NT AUTHORITY\NETWORK SERVICE:(OI)(CI)F' '/T' | Out-Null
    Invoke-Native (Join-Path $pgBin 'pg_ctl.exe') @('register', '-N', $serviceName, '-D', $dataDirectory, '-U', 'NT AUTHORITY\NetworkService', '-S', 'a', '-e', $serviceName) 'Could not register the PostgreSQL Windows service'
    $env:PGPASSWORD = $postgresPassword
  }
  Start-Service -Name $serviceName
  $setupStep = 'starting PostgreSQL and creating the empty Carepoint database'
  $ready = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    & (Join-Path $pgBin 'pg_isready.exe') '-h' '127.0.0.1' '-p' '5434' '-U' 'postgres' *> $null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Seconds 2
  }
  if (-not $ready) { throw 'The bundled PostgreSQL database did not become ready.' }

  if (-not (Test-Path -LiteralPath $envPath)) {
    $appPassword = New-Secret
    $sqlFile = Join-Path $dataRoot 'create-carepoint-db.tmp.sql'
    @"
CREATE ROLE carepoint_app LOGIN PASSWORD '$appPassword';
CREATE DATABASE carepoint OWNER carepoint_app;
"@ | Set-Content -LiteralPath $sqlFile -Encoding ascii
    Invoke-Native (Join-Path $pgBin 'psql.exe') @('-h', '127.0.0.1', '-p', '5434', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', $sqlFile) 'Could not create the Carepoint database'
    Remove-Item -LiteralPath $sqlFile -Force
    Remove-Item Env:\PGPASSWORD

    $jwtSecret = New-Secret
    $initialPasskey = New-Secret 18
    $databaseUrl = "postgres://carepoint_app:$appPassword@127.0.0.1:5434/carepoint"
    @"
DATABASE_URL=$databaseUrl
PGDATA=$dataDirectory
JWT_SECRET=$jwtSecret
SUPER_ADMIN_NAME=Hospital Administrator
SUPER_ADMIN_PASSKEY=$initialPasskey
HOST=0.0.0.0
PORT=3000
DISCOVERY_PORT=32001
COOKIE_SECURE=false
"@ | Set-Content -LiteralPath $envPath -Encoding ascii
    Invoke-Native (Join-Path $env:SystemRoot 'System32\icacls.exe') @($envPath, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F', ($setupSidPrincipal + ':F')) 'Could not protect the Carepoint settings file'
    [System.IO.File]::ReadAllText($envPath) | Out-Null
    @"
Initial Carepoint Super Admin passkey

$initialPasskey

Keep this passkey private. Use it for the first Super Admin sign-in, then rotate it from App Settings.
"@ | Set-Content -LiteralPath (Join-Path $dataRoot 'initial-admin-passkey.txt') -Encoding ascii
    Invoke-Native (Join-Path $env:SystemRoot 'System32\icacls.exe') @((Join-Path $dataRoot 'initial-admin-passkey.txt'), '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F', ($setupSidPrincipal + ':F')) 'Could not protect the initial Super Admin passkey file'
  }
} else {
  if (-not (Test-Path -LiteralPath $envPath)) { throw "Existing '$serviceName' was found but its Carepoint settings are missing. Setup stopped without modifying the database." }
  if ($existingService.Status -ne 'Running') { Start-Service -Name $serviceName }
}

$setupStep = 'registering LAN firewall rules'
$existingServerTask = Get-ScheduledTask -TaskName 'Carepoint Center Server' -ErrorAction SilentlyContinue
if ($existingServerTask) {
  Stop-ScheduledTask -TaskName 'Carepoint Center Server' -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName 'Carepoint Center Server' -Confirm:$false
}

foreach ($rule in @(
  @{ Name = 'Carepoint Hospital Server LAN'; Protocol = 'TCP'; Port = 3000 },
  @{ Name = 'Carepoint LAN Discovery'; Protocol = 'UDP'; Port = 32001 }
)) {
  $firewallRule = Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
  if (-not $firewallRule) {
    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Action Allow -Protocol $rule.Protocol -LocalPort $rule.Port -Profile Any -RemoteAddress LocalSubnet | Out-Null
    continue
  }

  # Windows can classify a clinic's LAN as Public. Keep the rule limited to
  # LocalSubnet, but make it active regardless of the network profile.
  $firewallRule | Set-NetFirewallRule -Enabled True -Profile Any -Direction Inbound -Action Allow | Out-Null
  $firewallRule | Set-NetFirewallAddressFilter -RemoteAddress LocalSubnet | Out-Null
}

Write-Output 'Carepoint Center Server files and a fresh empty database are installed. The installer will now apply the local schema and start the server; MongoDB data import remains an administrator action.'
"[$(Get-Date -Format o)] Carepoint setup completed successfully." | Add-Content -LiteralPath $setupLog
} catch {
  $message = $_.Exception.Message
  "[$(Get-Date -Format o)] SETUP FAILED during $setupStep`: $message" | Add-Content -LiteralPath $setupLog
  if ($_.ScriptStackTrace) { "[$(Get-Date -Format o)] $($_.ScriptStackTrace)" | Add-Content -LiteralPath $setupLog }
  Write-Error $message
  exit 1
}
