[CmdletBinding()]
param(
    [string]$RuntimeRoot = 'C:\ProgramData\PublishCenter\Hub',
    [string]$WorkspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path,
    [int]$IntervalMinutes = 1
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
Assert-HubAdministrator
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
if ($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 60) { throw 'Monitor interval must be between 1 and 60 minutes.' }
$monitorRoot = Join-Path $RuntimeRoot 'monitor'
New-Item -ItemType Directory -Force -Path $monitorRoot | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Watch-HubDeployment.ps1') -Destination (Join-Path $monitorRoot 'Watch-HubDeployment.ps1') -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1') -Destination (Join-Path $monitorRoot 'HubDeployment.Common.ps1') -Force
Set-HubAcl -Path $monitorRoot -NetworkServiceAccess Full -Container
$dir = Get-ChildItem -Path $WorkspaceRoot -Directory | Where-Object { $_.Name.Length -eq 4 -and $_.Name -match '\p{IsCJKUnifiedIdeographs}' -and -not (Test-Path (Join-Path $_.FullName 'run_ps1_utf8.py')) } | Select-Object -First 1
if (-not $dir) { throw 'Cannot resolve the existing alerts channel.' }
$alertLog = Join-Path $dir.FullName 'opencode_channel_alerts.log'
if (-not (Test-Path -LiteralPath $alertLog)) { [IO.File]::WriteAllText($alertLog, '', [Text.UTF8Encoding]::new($false)) }
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
& $icacls $alertLog '/grant' '*S-1-5-20:M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot grant the monitor access to the existing alerts channel.' }
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$script = Join-Path $monitorRoot 'Watch-HubDeployment.ps1'
$arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $script + '" -RuntimeRoot "' + $RuntimeRoot + '" -WorkspaceRoot "' + $WorkspaceRoot + '" -AlertLog "' + $alertLog + '"'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName 'PublishCenter-Hub-Monitor' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'PublishCenter Hub health, bound Worker, backup and UNKNOWN alerts only.' -Force | Out-Null
Start-ScheduledTask -TaskName 'PublishCenter-Hub-Monitor'
[ordered]@{
    ok = $true
    taskName = 'PublishCenter-Hub-Monitor'
    principal = 'NETWORK SERVICE'
    intervalMinutes = $IntervalMinutes
    alertLog = $alertLog
    autoRecovery = $false
    productionPublishing = $false
} | ConvertTo-Json -Depth 4
