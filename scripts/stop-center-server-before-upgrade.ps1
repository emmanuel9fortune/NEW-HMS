param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [Parameter(Mandatory = $true)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$installRoot = [System.IO.Path]::GetFullPath($InstallRoot)
$logDirectory = Join-Path $DataRoot 'logs'
$logFile = Join-Path $logDirectory 'upgrade-stop.log'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null

function Write-UpgradeLog([string]$Message) {
  "[$(Get-Date -Format o)] $Message" | Add-Content -LiteralPath $logFile
}

try {
  Write-UpgradeLog 'Preparing to stop Carepoint services before updating files.'
  $taskName = 'Carepoint Center Server'
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($task -and $task.State -in @('Running', 'Queued')) {
    Write-UpgradeLog "Stopping scheduled task '$taskName'."
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    $taskStopped = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      if (-not $task -or $task.State -notin @('Running', 'Queued')) { $taskStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    if (-not $taskStopped) { throw 'The Carepoint server scheduled task did not stop within 30 seconds.' }
  } else {
    Write-UpgradeLog 'No running Carepoint server scheduled task was found.'
  }

  # Task cancellation can leave its Node child process alive briefly. Stop only a
  # Node process whose command line points to this Carepoint installation.
  $serverEntry = Join-Path $installRoot 'apps\server\dist\index.js'
  $serverProcesses = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($serverEntry, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  foreach ($process in $serverProcesses) {
    Write-UpgradeLog "Stopping Carepoint Node process $($process.ProcessId)."
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
  }

  $postgres = Get-Service -Name 'CarepointPostgreSQL' -ErrorAction SilentlyContinue
  if ($postgres -and $postgres.Status -ne 'Stopped') {
    Write-UpgradeLog "Stopping PostgreSQL service (current state: $($postgres.Status))."
    # Stop-Service is idempotent for a service that is already transitioning to Stopped.
    # `sc stop` can return exit code 1 for that harmless race and abort an upgrade.
    Stop-Service -Name 'CarepointPostgreSQL' -Force -ErrorAction SilentlyContinue

    $serviceStopped = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
      $postgres = Get-Service -Name 'CarepointPostgreSQL' -ErrorAction Stop
      if ($postgres.Status -eq 'Stopped') { $serviceStopped = $true; break }
      Start-Sleep -Seconds 1
    }
    if (-not $serviceStopped) { throw "PostgreSQL service did not stop within 60 seconds; state is '$($postgres.Status)'." }
  } else {
    Write-UpgradeLog 'PostgreSQL service is already stopped or not installed.'
  }

  Start-Sleep -Seconds 2
  Write-UpgradeLog 'Carepoint server and PostgreSQL are stopped for file replacement.'
} catch {
  Write-UpgradeLog "STOP FAILED: $($_.Exception.Message)"
  if ($_.ScriptStackTrace) { Write-UpgradeLog $_.ScriptStackTrace }
  Write-Error $_.Exception.Message
  exit 1
}
