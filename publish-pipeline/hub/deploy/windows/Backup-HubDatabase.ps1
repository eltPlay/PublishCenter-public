param(
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
$backupRoot = [string]$config.backupRoot
New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
Set-HubAcl -Path $backupRoot -NetworkServiceAccess Full -Container
$pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
$secrets = Join-Path $RuntimeRoot 'secrets'
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
$final = Join-Path $backupRoot ("hub-$stamp.dump")
$temporary = Join-Path $backupRoot ("hub-$stamp-" + [Guid]::NewGuid().ToString('N') + '.tmp')
$env:PGPASSWORD = Read-HubSecret -Path (Join-Path $secrets 'db-app.secret')
try {
    & (Join-Path $pgBin 'pg_dump.exe') -h 127.0.0.1 -p $config.databasePort -U hub_app -d publishcenter_hub -F c -Z 9 -f $temporary
    if ($LASTEXITCODE -ne 0) { throw 'pg_dump failed.' }
    Move-Item -LiteralPath $temporary -Destination $final
    Set-HubAcl -Path $final -NetworkServiceAccess Read
    & (Join-Path $pgBin 'pg_restore.exe') --list $final | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'pg_restore could not read the new backup.' }
    $hash = (Get-FileHash -LiteralPath $final -Algorithm SHA256).Hash.ToLowerInvariant()
    $hashFile = $final + '.sha256'
    [IO.File]::WriteAllText($hashFile, $hash + '  ' + [IO.Path]::GetFileName($final), [Text.Encoding]::ASCII)
    Set-HubAcl -Path $hashFile -NetworkServiceAccess Read
    $cutoff = (Get-Date).AddDays(-14)
    Get-ChildItem -LiteralPath $backupRoot -Filter 'hub-*.dump' -File | Where-Object { $_.LastWriteTime -lt $cutoff } | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force
        if (Test-Path -LiteralPath ($_.FullName + '.sha256')) { Remove-Item -LiteralPath ($_.FullName + '.sha256') -Force }
    }
    [ordered]@{ ok = $true; file = $final; bytes = (Get-Item -LiteralPath $final).Length; sha256 = $hash; archive_list_verified = $true } | ConvertTo-Json -Compress
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
