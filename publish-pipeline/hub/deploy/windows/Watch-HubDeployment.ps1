[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot,
    [string]$AlertLog = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
$monitorRoot = Join-Path $RuntimeRoot 'monitor'
$statePath = Join-Path $monitorRoot 'state.json'
$checks = [ordered]@{}
$details = [ordered]@{}
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
    $script:checks[$Name] = $Ok
    $script:details[$Name] = $Detail
}
function Clean-Detail([string]$Text) {
    $value = [regex]::Replace($Text, '[\r\n]+', ' ')
    return $value.Substring(0, [Math]::Min(240, $value.Length))
}
try {
    $node = Join-Path $WorkspaceRoot 'runtime\node\node.exe'
    $ca = Join-Path $RuntimeRoot 'tls\hub-ca.crt'
    $health = Test-HubHttpsHealth -HubUrl ([string]$config.hubUrl) -CaFile $ca -NodePath $node
    $valid = $health.ok -and $health.worker_long_polling -and $health.worker_job_notifications -eq 'postgresql' -and -not $health.production_publishing
    Add-Check 'api' $valid ('https=' + $health.ok + ' longPoll=' + $health.worker_long_polling + ' notifications=' + $health.worker_job_notifications)
} catch { Add-Check 'api' $false (Clean-Detail $_.Exception.Message) }
try {
    $bad = @()
    foreach ($name in @('PublishCenter-Hub-PostgreSQL', 'PublishCenter-Hub-API')) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction Stop
        if ($task.State -ne 'Running') { $bad += ($name + '=' + $task.State) }
    }
    Add-Check 'services' ($bad.Count -eq 0) $(if ($bad.Count) { $bad -join ',' } else { 'PostgreSQL/API running' })
} catch { Add-Check 'services' $false (Clean-Detail $_.Exception.Message) }
$pg = $null
try {
    $pg = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
    $env:PGPASSWORD = Read-HubSecret -Path (Join-Path $RuntimeRoot 'secrets\db-app.secret')
    $query = @"
WITH bound AS (
  SELECT w.id, w.state, w.last_heartbeat_at,
         EXISTS (SELECT 1 FROM worker_sessions s WHERE s.worker_id = w.id AND s.revoked_at IS NULL AND s.expires_at > now()) AS session_valid
  FROM tenant_worker_bindings b JOIN workers w ON w.id = b.worker_id WHERE b.enabled
  GROUP BY w.id, w.state, w.last_heartbeat_at
)
SELECT json_build_object(
  'workers', COALESCE((SELECT json_agg(json_build_object('id', id, 'state', state, 'sessionValid', session_valid, 'freshHeartbeat', last_heartbeat_at > now() - interval '90 seconds')) FROM bound), '[]'::json),
  'unknownJobs', (SELECT COUNT(*) FROM execution_jobs WHERE status = 'UNKNOWN')
)
"@
    $json = & (Join-Path $pg 'psql.exe') -h 127.0.0.1 -p $config.databasePort -U hub_app -d publishcenter_hub -tAc $query
    if ($LASTEXITCODE -ne 0) { throw 'Database monitor query failed.' }
    $data = $json | ConvertFrom-Json
    $offline = @($data.workers | Where-Object { $_.state -ne 'ONLINE' -or -not $_.sessionValid -or -not $_.freshHeartbeat })
    Add-Check 'boundWorkers' ($offline.Count -eq 0) $(if ($offline.Count) { ($offline | ForEach-Object { $_.id + ':' + $_.state + ':session=' + $_.sessionValid + ':heartbeat=' + $_.freshHeartbeat }) -join ',' } else { 'bound=' + @($data.workers).Count + ' online' })
    Add-Check 'unknownJobs' ([int]$data.unknownJobs -eq 0) ('UNKNOWN=' + $data.unknownJobs)
} catch {
    Add-Check 'boundWorkers' $false (Clean-Detail $_.Exception.Message)
    Add-Check 'unknownJobs' $false (Clean-Detail $_.Exception.Message)
} finally { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
try {
    $latest = Get-ChildItem -LiteralPath ([string]$config.backupRoot) -Filter 'hub-*.dump' -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
    $backupTask = Get-ScheduledTaskInfo -TaskName 'PublishCenter-Hub-Backup' -ErrorAction Stop
    $ageHours = if ($latest) { ((Get-Date).ToUniversalTime() - $latest.LastWriteTimeUtc).TotalHours } else { [double]::PositiveInfinity }
    $valid = $latest -and $ageHours -le 26 -and ($backupTask.LastTaskResult -eq 0 -or $backupTask.LastTaskResult -eq 267011)
    Add-Check 'backup' $valid $(if ($latest) { 'ageHours=' + [Math]::Round($ageHours, 2) + ' taskResult=' + $backupTask.LastTaskResult } else { 'no backup'; })
} catch { Add-Check 'backup' $false (Clean-Detail $_.Exception.Message) }
if (-not $AlertLog) {
    $dir = Get-ChildItem -Path $WorkspaceRoot -Directory | Where-Object { $_.Name.Length -eq 4 -and $_.Name -match '\p{IsCJKUnifiedIdeographs}' -and -not (Test-Path (Join-Path $_.FullName 'run_ps1_utf8.py')) } | Select-Object -First 1
    if (-not $dir) { throw 'Cannot resolve the existing alerts channel.' }
    $AlertLog = Join-Path $dir.FullName 'opencode_channel_alerts.log'
}
$previous = $null
if (Test-Path -LiteralPath $statePath) {
    try { $previous = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $previous = $null }
}
$alerts = @()
function Write-Transition([string]$Kind, [string]$Name, [string]$Detail) {
    $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Kind + ' check=' + $Name + ' ' + (Clean-Detail $Detail)
    [IO.File]::AppendAllText($AlertLog, $line + "`r`n", [Text.UTF8Encoding]::new($false))
    $script:alerts += $line
}
foreach ($name in $checks.Keys) {
    $hadPrevious = $previous -and $previous.checks -and $previous.checks.PSObject.Properties[$name]
    $was = if ($hadPrevious) { [bool]$previous.checks.$name } else { $null }
    $now = [bool]$checks[$name]
    if ($was -eq $now) { continue }
    if ($now) {
        if ($hadPrevious) { Write-Transition 'HUB-RECOVERED' $name $details[$name] }
    } else {
        Write-Transition 'HUB-DOWN' $name $details[$name]
    }
}
$state = [ordered]@{ schemaVersion = 1; checkedAt = (Get-Date).ToUniversalTime().ToString('o'); checks = $checks }
$temp = $statePath + '.tmp'
[IO.File]::WriteAllText($temp, ($state | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $temp -Destination $statePath -Force
$ok = -not (@($checks.Values | Where-Object { -not $_ }).Count)
[ordered]@{ ok = $ok; checkedAt = $state.checkedAt; checks = $checks; details = $details; transitions = $alerts; alertLog = $AlertLog } | ConvertTo-Json -Depth 6
if (-not $ok) { exit 1 }
