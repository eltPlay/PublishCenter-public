Set-StrictMode -Version 2.0

function Assert-WorkerAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Worker deployment requires an elevated Administrator PowerShell.'
    }
}

function Get-WorkerDeploymentConfig {
    param([Parameter(Mandatory = $true)][string]$RuntimeRoot)
    $path = Join-Path $RuntimeRoot 'deployment.json'
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing Worker deployment marker: $path" }
    $config = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.product -ne 'PublishCenter Worker isolated Windows') { throw 'Unexpected Worker deployment marker.' }
    return $config
}

function Set-WorkerAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][ValidateSet('None', 'Read', 'Full')][string]$NetworkServiceAccess,
        [switch]$Container
    )
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $arguments = @($Path, '/inheritance:r', '/grant:r')
    if ($Container) {
        $arguments += @('*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', ('*' + $currentSid + ':(OI)(CI)F'))
        if ($NetworkServiceAccess -eq 'Read') { $arguments += '*S-1-5-20:(OI)(CI)RX' }
        if ($NetworkServiceAccess -eq 'Full') { $arguments += '*S-1-5-20:(OI)(CI)F' }
    } else {
        $arguments += @('*S-1-5-18:F', '*S-1-5-32-544:F', ('*' + $currentSid + ':F'))
        if ($NetworkServiceAccess -eq 'Read') { $arguments += '*S-1-5-20:R' }
        if ($NetworkServiceAccess -eq 'Full') { $arguments += '*S-1-5-20:F' }
    }
    $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
    & $icacls @arguments | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to set ACL on $Path" }
}
