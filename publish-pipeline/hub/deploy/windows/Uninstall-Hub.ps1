[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot,
    [switch]$DeleteData,
    [switch]$DeleteBackups
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
Assert-HubAdministrator
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
$taskNames = @('PublishCenter-Hub-API', 'PublishCenter-Hub-Backup', 'PublishCenter-Hub-PostgreSQL')
if ($PSCmdlet.ShouldProcess('PublishCenter Hub isolated Windows tasks', 'Stop and unregister')) {
    foreach ($name in $taskNames) {
        $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if ($task) {
            Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
        }
    }
    $pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
    & (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p $config.databasePort -d postgres | Out-Null
    if ($LASTEXITCODE -eq 0) {
        & (Join-Path $pgBin 'pg_ctl.exe') -D ([string]$config.databasePath) -m fast -w -t 60 stop | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL did not stop cleanly; runtime data was preserved.' }
    }
}
if ($DeleteData -and $PSCmdlet.ShouldProcess($RuntimeRoot, 'Permanently delete Hub database, secrets and TLS keys')) {
    $runtimeAlias = Split-Path -Parent ([string]$config.databasePath)
    if ((Test-Path -LiteralPath $runtimeAlias) -and ((Get-Item -LiteralPath $runtimeAlias -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $runtimeAlias -Force
    }
    Remove-Item -LiteralPath $RuntimeRoot -Recurse -Force
}
if ($DeleteBackups -and $PSCmdlet.ShouldProcess([string]$config.backupRoot, 'Permanently delete Hub database backups')) {
    if (Test-Path -LiteralPath ([string]$config.backupRoot)) { Remove-Item -LiteralPath ([string]$config.backupRoot) -Recurse -Force }
}
[ordered]@{
    ok = $true
    tasks_removed = $taskNames
    runtime_deleted = [bool]$DeleteData
    backups_deleted = [bool]$DeleteBackups
    runtime_preserved = -not [bool]$DeleteData
    backups_preserved = -not [bool]$DeleteBackups
} | ConvertTo-Json -Depth 3
