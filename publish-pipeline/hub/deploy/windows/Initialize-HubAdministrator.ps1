[CmdletBinding()]
param(
    [string]$RuntimeRoot = 'C:\ProgramData\PublishCenter\Hub',
    [string]$WorkspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path,
    [string]$Login = 'ui-admin',
    [string]$DisplayName = '系统管理员'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
Assert-HubAdministrator
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
if ($Login -notmatch '^[a-zA-Z0-9_.-]{3,64}$') { throw 'Invalid administrator login.' }
$secrets = Join-Path $RuntimeRoot 'secrets'
$credentialFile = Join-Path $secrets 'initial-admin.json'
if (Test-Path -LiteralPath $credentialFile) { throw "Initial administrator credential file already exists: $credentialFile" }
$pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
$env:PGPASSWORD = Read-HubSecret -Path (Join-Path $secrets 'db-app.secret')
try {
    $count = & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p $config.databasePort -U hub_app -d publishcenter_hub -tAc 'SELECT COUNT(*) FROM hub_users'
    if ($LASTEXITCODE -ne 0 -or [int]($count | Out-String).Trim() -ne 0) {
        throw 'Initialize-HubAdministrator is only for an empty user table. Add later users separately with the least required role.'
    }
} finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
$node = Join-Path $WorkspaceRoot 'runtime\node\node.exe'
$creator = Join-Path $WorkspaceRoot 'publish-pipeline\hub\api\dist\create-user-database.js'
if (-not (Test-Path -LiteralPath $creator)) { throw 'Hub API build is missing create-user-database.js. Run the Hub build first.' }
$env:HUB_DATABASE_URL = Read-HubSecret -Path (Join-Path $secrets 'hub-database-url.txt')
try {
    $json = & $node $creator --login $Login --display $DisplayName --role ADMIN --tenant '*'
    if ($LASTEXITCODE -ne 0) { throw 'Administrator creation command failed.' }
    $created = ($json | Out-String | ConvertFrom-Json)
} finally {
    Remove-Item Env:\HUB_DATABASE_URL -ErrorAction SilentlyContinue
}
if (-not $created.ok -or $created.user.role -ne 'ADMIN' -or -not $created.password_once) {
    throw 'Administrator creation returned an invalid result.'
}
$credential = [ordered]@{
    login = [string]$created.user.login
    password_once = [string]$created.password_once
    notice = 'Save this password in a private password manager, then delete this file. The database stores only a scrypt hash.'
}
Write-HubSecretFile -Path $credentialFile -Value ($credential | ConvertTo-Json -Compress)
$health = Test-HubHttpsHealth -HubUrl ([string]$config.hubUrl) -CaFile (Join-Path $RuntimeRoot 'tls\hub-ca.crt') -NodePath $node
if (-not $health.auth_configured) { throw 'Hub did not observe the new administrator without restart.' }
[ordered]@{
    ok = $true
    login = [string]$created.user.login
    role = 'ADMIN'
    tenantScope = '*'
    credentialFile = $credentialFile
    credentialPrinted = $false
    authConfiguredWithoutRestart = [bool]$health.auth_configured
} | ConvertTo-Json -Depth 4
