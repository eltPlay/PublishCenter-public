[CmdletBinding()]
param(
    [string]$PackageRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
    [string]$RuntimeRoot = 'C:\ProgramData\PublishCenter\Worker',
    [Parameter(Mandatory = $true)][string]$HubUrl,
    [Parameter(Mandatory = $true)][string]$Label,
    [string[]]$Capabilities = @('synthetic.echo'),
    [string]$LegacyWorkspace = '',
    [switch]$InteractiveUser,
    [string]$RunAs = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'WorkerDeployment.Common.ps1')
Assert-WorkerAdministrator
$taskName = 'PublishCenter-Hub-Worker'
$HubUrl = $HubUrl.TrimEnd('/')
$uri = [Uri]$HubUrl
if ($uri.Scheme -ne 'https') { throw 'A persistent Worker requires HTTPS and CA validation.' }
if ($Label.Length -lt 1 -or $Label.Length -gt 80) { throw 'Worker label length is invalid.' }
$Capabilities = @($Capabilities | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique)
if ($Capabilities.Count -lt 1 -or $Capabilities.Count -gt 64) { throw 'Worker capability count is invalid.' }
foreach ($capability in $Capabilities) {
    if ($capability -notin @('synthetic.echo', 'legacy.shunqi.fill_only', 'content.validate') -and $capability -notmatch '^legacy\.[a-z]+\.(dry_run|publish)$') { throw "Unsupported Worker capability: $capability" }
}
$hasLegacy = @($Capabilities | Where-Object { $_ -like 'legacy.*' }).Count -gt 0
if ($hasLegacy -and -not $LegacyWorkspace) { throw 'Legacy lanes require an explicit workspace.' }
# 1126：平台 profile 的 Cookie 受桌面用户 DPAPI 保护，NETWORK SERVICE 读不到（1012 事故同源）。
# 客户侧 SYSTEM 道亦硬拒浏览器类命令；故 legacy lane 必须登记为桌面用户 Interactive 任务。
if ($hasLegacy -and -not $InteractiveUser) { throw 'The legacy lanes read a DPAPI-bound desktop-user profile; register the task with -InteractiveUser.' }
if ($InteractiveUser -and -not $RunAs) {
    $RunAs = (Get-CimInstance Win32_ComputerSystem).UserName
    if (-not $RunAs) { throw 'No interactive desktop user detected; pass -RunAs explicitly.' }
}
$payload = Join-Path $PackageRoot 'payload'
$payloadNode = Join-Path $payload 'node\node.exe'
$payloadWorker = Join-Path $payload 'worker'
$payloadCa = Join-Path $payload 'tls\hub-ca.crt'
foreach ($path in @($payloadNode, $payloadWorker, $payloadCa)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Worker package is incomplete: $path" }
}
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($payloadCa)
$now = Get-Date
if ($certificate.NotBefore -gt $now -or $certificate.NotAfter -lt $now -or $certificate.Subject -ne $certificate.Issuer) {
    throw 'The supplied Hub CA is invalid or is not a self-signed root.'
}
$nodeVersion = (& $payloadNode --version | Out-String).Trim()
if ($nodeVersion -notmatch '^v(2[2-9]|[3-9][0-9])\.') { throw "Worker package Node runtime is unsupported: $nodeVersion" }
$existingConfig = $null
if (Test-Path -LiteralPath $RuntimeRoot) {
    $existingConfig = Get-WorkerDeploymentConfig -RuntimeRoot $RuntimeRoot
    if ($existingConfig.hubUrl -ne $HubUrl -or $existingConfig.label -ne $Label -or $existingConfig.taskName -ne $taskName) {
        throw 'Existing Worker identity does not match this installation request.'
    }
} else {
    New-Item -ItemType Directory -Path $RuntimeRoot | Out-Null
}
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask -and -not $existingConfig) { throw 'Refusing to replace a Worker task without a matching deployment marker.' }
if ($existingTask) { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue }
foreach ($name in @('app', 'node', 'tls', 'secrets', 'logs', 'deploy')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $RuntimeRoot $name) | Out-Null
}
$app = Join-Path $RuntimeRoot 'app'
if (Test-Path -LiteralPath (Join-Path $app 'worker')) { Remove-Item -LiteralPath (Join-Path $app 'worker') -Recurse -Force }
Copy-Item -LiteralPath $payloadWorker -Destination $app -Recurse
Copy-Item -LiteralPath $payloadNode -Destination (Join-Path $RuntimeRoot 'node\node.exe') -Force
Copy-Item -LiteralPath $payloadCa -Destination (Join-Path $RuntimeRoot 'tls\hub-ca.crt') -Force
foreach ($name in @('WorkerDeployment.Common.ps1', 'Start-Worker.ps1', 'Test-WorkerDeployment.ps1', 'Uninstall-Worker.ps1')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $RuntimeRoot ('deploy\' + $name)) -Force
}
$config = [ordered]@{
    product = 'PublishCenter Worker isolated Windows'
    schemaVersion = 1
    hubUrl = $HubUrl
    label = $Label
    capabilities = $Capabilities
    legacyWorkspace = $LegacyWorkspace
    interactiveUser = [bool]$InteractiveUser
    runAs = $(if ($InteractiveUser) { $RunAs } else { '' })
    taskName = $taskName
    packageSha256 = (Get-FileHash -LiteralPath (Join-Path $RuntimeRoot 'app\worker\dist\cli.js') -Algorithm SHA256).Hash.ToLowerInvariant()
}
[IO.File]::WriteAllText((Join-Path $RuntimeRoot 'deployment.json'), ($config | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
$statePath = Join-Path $RuntimeRoot 'secrets\worker.json'
$caPath = Join-Path $RuntimeRoot 'tls\hub-ca.crt'
$node = Join-Path $RuntimeRoot 'node\node.exe'
$cli = Join-Path $RuntimeRoot 'app\worker\dist\cli.js'
if (-not (Test-Path -LiteralPath $statePath)) {
    $initText = & $node $cli init --state $statePath --hub $HubUrl --label $Label --ca $caPath
    if ($LASTEXITCODE -ne 0) { throw ($initText | Out-String) }
}
$state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($state.schemaVersion -ne 1 -or -not $state.enrollmentToken -or $state.hubUrl -ne $HubUrl -or $state.label -ne $Label) {
    throw 'Worker state does not match this installation.'
}
$sha = [Security.Cryptography.SHA256]::Create()
try { $enrollmentHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$state.enrollmentToken)))).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
Set-WorkerAcl -Path $RuntimeRoot -NetworkServiceAccess Read -Container
Set-WorkerAcl -Path $app -NetworkServiceAccess Read -Container
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'node') -NetworkServiceAccess Read -Container
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'tls') -NetworkServiceAccess Read -Container
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'deploy') -NetworkServiceAccess Read -Container
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'logs') -NetworkServiceAccess Full -Container
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'secrets') -NetworkServiceAccess Full -Container
Set-WorkerAcl -Path $statePath -NetworkServiceAccess Full
Set-WorkerAcl -Path (Join-Path $RuntimeRoot 'deployment.json') -NetworkServiceAccess Read
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$wrapper = Join-Path $RuntimeRoot 'deploy\Start-Worker.ps1'
$arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $wrapper + '" -RuntimeRoot "' + $RuntimeRoot + '"'
if ($InteractiveUser) {
    # 桌面用户上下文：隐藏 vbs 启动器（window 0 + WAIT），避免常驻控制台窗口被误关；
    # 与 install_inbox_user_task.ps1 的 user 道做法同源。
    $vbs = Join-Path $RuntimeRoot 'deploy\run_worker_hidden.vbs'
    $vbsLines = @(
        "' run_worker_hidden.vbs -- hidden launcher for the interactive PublishCenter Worker (1126)."
        "' Generated by Install-Worker.ps1; re-register instead of hand-editing."
        'Set sh = CreateObject("WScript.Shell")'
        ('sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""{0}"" -RuntimeRoot ""{1}""", 0, True' -f $wrapper, $RuntimeRoot)
    )
    Set-Content -LiteralPath $vbs -Value $vbsLines -Encoding ascii
    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //Nologo "{0}"' -f $vbs)
    $principal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType Interactive -RunLevel Highest
    $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogOn -User $RunAs))
} else {
    $action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Limited
    $triggers = @(New-ScheduledTaskTrigger -AtStartup)
}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Description 'PublishCenter isolated outbound-only non-submit Worker.' -Force | Out-Null
[ordered]@{
    ok = $true
    runtimeRoot = $RuntimeRoot
    hubUrl = $HubUrl
    label = $Label
    capabilities = $Capabilities
    enrollmentHash = $enrollmentHash
    taskName = $taskName
    taskRegistered = $true
    taskStarted = $false
    secretsPrinted = $false
    realPublishing = $false
    next = 'Approve this enrollment hash on the Hub, then start the registered task.'
} | ConvertTo-Json -Depth 5
