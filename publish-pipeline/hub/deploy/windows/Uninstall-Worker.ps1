[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [switch]$DeleteRuntime
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'WorkerDeployment.Common.ps1')
Assert-WorkerAdministrator
$config = Get-WorkerDeploymentConfig -RuntimeRoot $RuntimeRoot
$taskName = [string]$config.taskName
if ($PSCmdlet.ShouldProcess($taskName, 'Stop and unregister the isolated Worker task')) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
}
if ($DeleteRuntime -and $PSCmdlet.ShouldProcess($RuntimeRoot, 'Permanently delete Worker code, state and logs')) {
    Remove-Item -LiteralPath $RuntimeRoot -Recurse -Force
}
[ordered]@{
    ok = $true
    taskRemoved = $taskName
    runtimeDeleted = [bool]$DeleteRuntime
    statePreserved = -not [bool]$DeleteRuntime
} | ConvertTo-Json -Depth 3
