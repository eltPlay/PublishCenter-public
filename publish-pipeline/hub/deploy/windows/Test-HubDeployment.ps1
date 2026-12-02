[CmdletBinding()]
param(
    [string]$RuntimeRoot = 'C:\ProgramData\PublishCenter\Hub',
    [string]$WorkspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path,
    [switch]$RestartApi,
    [switch]$SkipRestore
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
Assert-HubAdministrator
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
$node = Join-Path $WorkspaceRoot 'runtime\node\node.exe'
$caCert = Join-Path $RuntimeRoot 'tls\hub-ca.crt'
if ($RestartApi) {
    Stop-ScheduledTask -TaskName 'PublishCenter-Hub-API' -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName 'PublishCenter-Hub-API'
}
$health = $null
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    try { $health = Test-HubHttpsHealth -HubUrl ([string]$config.hubUrl) -CaFile $caCert -NodePath $node; break } catch { Start-Sleep -Seconds 1 }
}
if (-not $health) { throw 'Hub HTTPS health failed.' }
$databaseListeners = @(Get-NetTCPConnection -State Listen -LocalPort $config.databasePort -ErrorAction SilentlyContinue)
if (-not $databaseListeners) { throw 'PostgreSQL is not listening.' }
foreach ($listener in $databaseListeners) {
    if ($listener.LocalAddress -notin @('127.0.0.1', '::1')) { throw 'PostgreSQL is exposed on a non-loopback address.' }
}
$tasks = @('PublishCenter-Hub-PostgreSQL', 'PublishCenter-Hub-API', 'PublishCenter-Hub-Backup') | ForEach-Object {
    $task = Get-ScheduledTask -TaskName $_ -ErrorAction Stop
    [ordered]@{ name = $_.ToString(); state = $task.State.ToString() }
}
$backupJson = & (Join-Path $PSScriptRoot 'Backup-HubDatabase.ps1') -RuntimeRoot $RuntimeRoot -WorkspaceRoot $WorkspaceRoot
if ($LASTEXITCODE -ne 0) { throw 'Backup command failed.' }
$backup = $backupJson | ConvertFrom-Json
$restore = $null
if (-not $SkipRestore) {
    $pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
    $secrets = Join-Path $RuntimeRoot 'secrets'
    $restoreName = 'publishcenter_hub_restore_' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $created = $false
    try {
        $env:PGPASSWORD = Read-HubSecret -Path (Join-Path $secrets 'db-admin.secret')
        & (Join-Path $pgBin 'createdb.exe') -h 127.0.0.1 -p $config.databasePort -U postgres -O hub_app -E UTF8 -T template0 $restoreName | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the isolated restore database.' }
        $created = $true
        $env:PGPASSWORD = Read-HubSecret -Path (Join-Path $secrets 'db-app.secret')
        & (Join-Path $pgBin 'pg_restore.exe') -h 127.0.0.1 -p $config.databasePort -U hub_app -d $restoreName --no-owner --exit-on-error $backup.file | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not restore the Hub backup.' }
        $counts = & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p $config.databasePort -U hub_app -d $restoreName -tAc 'SELECT (SELECT COUNT(*) FROM schema_migrations), (SELECT COUNT(*) FROM tenants), (SELECT COUNT(*) FROM jobs), (SELECT COUNT(*) FROM execution_jobs), (SELECT COUNT(*) FROM workers), (SELECT COUNT(*) FROM hub_users), (SELECT COUNT(*) FROM tenant_worker_bindings)'
        if ($LASTEXITCODE -ne 0) { throw 'Could not query the restored Hub database.' }
        $parts = ($counts | Out-String).Trim().Split('|')
        if ($parts.Count -ne 7 -or [int]$parts[0] -lt 5) { throw 'Restored Hub migration or row counts are invalid.' }
        $restore = [ordered]@{ ok = $true; migrations = [int]$parts[0]; tenants = [int]$parts[1]; jobs = [int]$parts[2]; executionJobs = [int]$parts[3]; workers = [int]$parts[4]; users = [int]$parts[5]; workerBindings = [int]$parts[6]; isolatedDatabaseDropped = $false }
    } finally {
        Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
        if ($created) {
            $env:PGPASSWORD = Read-HubSecret -Path (Join-Path $secrets 'db-admin.secret')
            & (Join-Path $pgBin 'dropdb.exe') -h 127.0.0.1 -p $config.databasePort -U postgres $restoreName | Out-Null
            $dropped = $LASTEXITCODE -eq 0
            Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
            if (-not $dropped) { throw 'The isolated restore database could not be dropped.' }
            if ($restore) { $restore.isolatedDatabaseDropped = $true }
        }
    }
}
[ordered]@{
    ok = $true
    hubUrl = $config.hubUrl
    caValidated = $true
    certificateVerificationDisabled = $false
    health = $health
    databaseLoopbackOnly = $true
    tasks = $tasks
    apiRestartChecked = [bool]$RestartApi
    backup = $backup
    restore = $restore
} | ConvertTo-Json -Depth 6
