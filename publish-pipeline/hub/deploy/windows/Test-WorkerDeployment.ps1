[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [switch]$RequireRunning
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'WorkerDeployment.Common.ps1')
Assert-WorkerAdministrator
$config = Get-WorkerDeploymentConfig -RuntimeRoot $RuntimeRoot
$task = Get-ScheduledTask -TaskName ([string]$config.taskName) -ErrorAction Stop
if ($RequireRunning -and $task.State -ne 'Running') { throw 'Worker task is not running.' }
if ($config.interactiveUser) {
    if ([string]$task.Principal.UserId -ne [string]$config.runAs -or $task.Principal.LogonType -ne 'Interactive') { throw 'Interactive Worker task principal does not match deployment.json runAs.' }
} elseif ([string]$task.Principal.UserId -notin @('NT AUTHORITY\NETWORK SERVICE', 'NETWORK SERVICE', 'S-1-5-20')) { throw 'Worker task is not restricted to NetworkService.' }
$statePath = Join-Path $RuntimeRoot 'secrets\worker.json'
$state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($state.schemaVersion -ne 1 -or -not $state.enrollmentToken -or $state.hubUrl -ne $config.hubUrl -or $state.label -ne $config.label) {
    throw 'Worker state does not match the deployment marker.'
}
$node = Join-Path $RuntimeRoot 'node\node.exe'
$version = (& $node --version | Out-String).Trim()
if ($version -notmatch '^v(2[2-9]|[3-9][0-9])\.') { throw "Unsupported Node runtime: $version" }
[ordered]@{
    ok = $true
    task = [ordered]@{ name = $task.TaskName; state = $task.State.ToString(); principal = $task.Principal.UserId; atStartup = @($task.Triggers).Count -gt 0 }
    hubUrl = $config.hubUrl
    label = $config.label
    capabilities = @($config.capabilities)
    workerId = if ($state.workerId) { [string]$state.workerId } else { $null }
    enrolled = [bool]$state.workerId
    stateSchema = $state.schemaVersion
    secretsPresent = [bool]$state.enrollmentToken
    secretsPrinted = $false
    nodeVersion = $version
    caFilePresent = Test-Path -LiteralPath (Join-Path $RuntimeRoot 'tls\hub-ca.crt')
} | ConvertTo-Json -Depth 5
