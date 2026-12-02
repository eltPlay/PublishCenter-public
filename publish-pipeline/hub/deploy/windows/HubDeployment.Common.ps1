Set-StrictMode -Version 2.0

function Assert-HubAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Hub deployment requires an elevated Administrator PowerShell.'
    }
}

function Get-HubDeploymentConfig {
    param([Parameter(Mandatory = $true)][string]$RuntimeRoot)
    $path = Join-Path $RuntimeRoot 'deployment.json'
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing Hub deployment marker: $path" }
    $config = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.product -ne 'PublishCenter Hub isolated Windows') { throw 'Unexpected Hub deployment marker.' }
    return $config
}

function Read-HubSecret {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { throw "Missing restricted Hub secret file: $Path" }
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::ASCII).Trim()
}

function Write-HubSecretFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Value,
        [switch]$NetworkServiceRead
    )
    [IO.File]::WriteAllText($Path, $Value, [Text.Encoding]::ASCII)
    if ($NetworkServiceRead) {
        Set-HubAcl -Path $Path -NetworkServiceAccess Read
    } else {
        Set-HubAcl -Path $Path -NetworkServiceAccess None
    }
}

function Set-HubAcl {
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

function Get-HubPostgresBin {
    param([Parameter(Mandatory = $true)][string]$WorkspaceRoot)
    return Join-Path $WorkspaceRoot 'runtime\postgresql-17.6\pgsql\bin'
}

function Test-HubHttpsHealth {
    param(
        [Parameter(Mandatory = $true)][string]$HubUrl,
        [Parameter(Mandatory = $true)][string]$CaFile,
        [Parameter(Mandatory = $true)][string]$NodePath
    )
    $script = @'
import https from 'node:https';
import { readFileSync } from 'node:fs';
const target = process.env.HUB_TEST_URL;
const ca = readFileSync(process.env.HUB_TEST_CA, 'utf8');
const request = https.get(target, { ca, timeout: 10000 }, (response) => {
  const chunks = [];
  response.on('data', (chunk) => chunks.push(chunk));
  response.on('end', () => {
    try {
      const text = Buffer.concat(chunks).toString('utf8');
      const health = JSON.parse(text);
      if (response.statusCode !== 200) throw new Error(`Hub health HTTP ${response.statusCode}`);
      if (health.storage !== 'postgresql') throw new Error('Hub is not in PostgreSQL mode');
      if (health.business_read_only !== true || health.production_publishing !== false) throw new Error('Hub production boundary is not closed');
      if (typeof health.auth_configured !== 'boolean') throw new Error('Hub auth_configured is missing');
      process.stdout.write(JSON.stringify(health));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  });
});
request.on('timeout', () => request.destroy(new Error('Hub HTTPS health timed out')));
request.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
'@
    $env:HUB_TEST_URL = $HubUrl.TrimEnd('/') + '/api/v1/health'
    $env:HUB_TEST_CA = $CaFile
    try {
        $json = $script | & $NodePath --input-type=module -
        if ($LASTEXITCODE -ne 0) { throw 'Hub HTTPS health check failed with CA validation enabled.' }
        return $json | ConvertFrom-Json
    } finally {
        Remove-Item Env:\HUB_TEST_URL -ErrorAction SilentlyContinue
        Remove-Item Env:\HUB_TEST_CA -ErrorAction SilentlyContinue
    }
}
