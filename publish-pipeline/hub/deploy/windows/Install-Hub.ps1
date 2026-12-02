[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$HubHost,
    [int]$HubPort = 54443,
    [int]$DatabasePort = 55433,
    [string]$RuntimeRoot = 'C:\ProgramData\PublishCenter\Hub',
    [string]$RuntimeAlias = 'C:\pc-hub',
    [string]$BackupRoot = '.Backups\Hub',
    [string]$WorkspaceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path,
    [switch]$SeedSynthetic
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
Assert-HubAdministrator
if ($RuntimeRoot -match '\s' -or $WorkspaceRoot -match '\s') { throw 'RuntimeRoot and WorkspaceRoot must not contain spaces.' }
if ($HubPort -eq 443 -or $HubPort -eq 9876 -or $HubPort -eq 9877 -or $HubPort -eq 8443) { throw 'Refusing to reuse an existing production or system port.' }
if ($DatabasePort -eq 5432) { throw 'Use an isolated database port, not the default production port.' }
$HubUrl = 'https://' + $HubHost + ':' + $HubPort
$HubRoot = Join-Path $WorkspaceRoot 'publish-pipeline\hub'
$pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
$node = Join-Path $WorkspaceRoot 'runtime\node\node.exe'
$npm = Join-Path $WorkspaceRoot 'runtime\node\npm.cmd'
$openssl = Join-Path $WorkspaceRoot 'runtime\git\usr\bin\openssl.exe'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
foreach ($binary in @($node, $npm, $openssl, (Join-Path $pgBin 'postgres.exe'), (Join-Path $pgBin 'initdb.exe'))) {
    if (-not (Test-Path -LiteralPath $binary)) { throw "Missing deployment dependency: $binary" }
}
$configPath = Join-Path $RuntimeRoot 'deployment.json'
$existing = Test-Path -LiteralPath $configPath
if ($existing) {
    $old = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
    if ($old.hubHost -ne $HubHost -or [int]$old.hubPort -ne $HubPort -or [int]$old.databasePort -ne $DatabasePort -or [string]$old.backupRoot -ne $BackupRoot) {
        throw 'Existing Hub deployment parameters differ; refusing to overwrite its configuration.'
    }
} else {
    if ((Test-Path -LiteralPath $RuntimeRoot) -and (Get-ChildItem -LiteralPath $RuntimeRoot -Recurse -Force -File | Select-Object -First 1)) {
        throw 'RuntimeRoot contains files and has no Hub deployment marker.'
    }
    foreach ($port in @($HubPort, $DatabasePort)) {
        $listener = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
        if ($listener) { throw "Required port $port is already listening." }
    }
}
$directories = @($RuntimeRoot, (Join-Path $RuntimeRoot 'secrets'), (Join-Path $RuntimeRoot 'tls'), (Join-Path $RuntimeRoot 'logs'), $BackupRoot)
New-Item -ItemType Directory -Path $directories -Force | Out-Null
Set-HubAcl -Path $RuntimeRoot -NetworkServiceAccess Read -Container
Set-HubAcl -Path (Join-Path $RuntimeRoot 'secrets') -NetworkServiceAccess Read -Container
Set-HubAcl -Path (Join-Path $RuntimeRoot 'tls') -NetworkServiceAccess Read -Container
Set-HubAcl -Path (Join-Path $RuntimeRoot 'logs') -NetworkServiceAccess Full -Container
Set-HubAcl -Path $BackupRoot -NetworkServiceAccess Full -Container
$config = [ordered]@{
    product = 'PublishCenter Hub isolated Windows'
    schemaVersion = 1
    hubHost = $HubHost
    hubPort = $HubPort
    hubUrl = $HubUrl
    databasePort = $DatabasePort
    databaseName = 'publishcenter_hub'
    backupRoot = $BackupRoot
    databasePath = (Join-Path $RuntimeAlias 'database')
    createdAt = if ($existing) { [string]$old.createdAt } else { (Get-Date).ToUniversalTime().ToString('o') }
    updatedAt = (Get-Date).ToUniversalTime().ToString('o')
}
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 3), (New-Object Text.UTF8Encoding($false)))
Set-HubAcl -Path $configPath -NetworkServiceAccess Read
$secrets = Join-Path $RuntimeRoot 'secrets'
function New-HubPassword {
    $bytes = New-Object byte[] 36
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return [Convert]::ToBase64String($bytes)
}
$adminSecretPath = Join-Path $secrets 'db-admin.secret'
$appSecretPath = Join-Path $secrets 'db-app.secret'
if (-not (Test-Path -LiteralPath $adminSecretPath)) { Write-HubSecretFile -Path $adminSecretPath -Value (New-HubPassword) }
if (-not (Test-Path -LiteralPath $appSecretPath)) { Write-HubSecretFile -Path $appSecretPath -Value (New-HubPassword) -NetworkServiceRead }
$adminPassword = Read-HubSecret -Path $adminSecretPath
$appPassword = Read-HubSecret -Path $appSecretPath
$databaseUrl = 'postgresql://hub_app:' + [Uri]::EscapeDataString($appPassword) + '@127.0.0.1:' + $DatabasePort + '/publishcenter_hub'
Write-HubSecretFile -Path (Join-Path $secrets 'hub-database-url.txt') -Value $databaseUrl -NetworkServiceRead
if (Test-Path -LiteralPath $RuntimeAlias) {
    $aliasItem = Get-Item -LiteralPath $RuntimeAlias -Force
    if (-not ($aliasItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or [string]$aliasItem.Target -ne $RuntimeRoot) {
        throw 'RuntimeAlias exists but does not point to RuntimeRoot.'
    }
} else {
    New-Item -ItemType Junction -Path $RuntimeAlias -Target $RuntimeRoot | Out-Null
}
$database = Join-Path $RuntimeAlias 'database'
if ((Test-Path -LiteralPath $database) -and -not (Test-Path -LiteralPath (Join-Path $database 'PG_VERSION'))) {
    if (Get-ChildItem -LiteralPath $database -Force | Select-Object -First 1) {
        throw 'Database directory is non-empty but has no PG_VERSION; refusing to overwrite it.'
    }
    Remove-Item -LiteralPath $database -Force
}
if (-not (Test-Path -LiteralPath (Join-Path $database 'PG_VERSION'))) {
    $initPasswordFile = Join-Path ([IO.Path]::GetTempPath()) ('publishcenter-initdb-' + [Guid]::NewGuid().ToString('N') + '.pw')
    try {
        [IO.File]::WriteAllText($initPasswordFile, $adminPassword, [Text.Encoding]::ASCII)
        $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
        & $icacls $initPasswordFile '/inheritance:r' '/grant:r' ('*' + $currentSid + ':F') '*S-1-5-18:F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not protect the one-time initdb password file.' }
        & (Join-Path $pgBin 'initdb.exe') -D $database -U postgres --pwfile=$initPasswordFile --auth-host=scram-sha-256 --auth-local=scram-sha-256 --encoding=UTF8 --locale=C --data-checksums | Out-File -LiteralPath (Join-Path $RuntimeRoot 'logs\initdb.log') -Encoding UTF8
        if ($LASTEXITCODE -ne 0) { throw 'initdb failed; see the restricted initdb log.' }
    } finally {
        if (Test-Path -LiteralPath $initPasswordFile) { Remove-Item -LiteralPath $initPasswordFile -Force }
    }
}
$postgresConfig = @(
    "listen_addresses = '127.0.0.1'",
    "port = $DatabasePort",
    "max_connections = 50",
    "password_encryption = 'scram-sha-256'",
    "logging_collector = off",
    "log_destination = 'stderr'",
    "log_min_messages = warning"
)
[IO.File]::WriteAllLines((Join-Path $database 'postgresql.conf'), $postgresConfig, [Text.Encoding]::ASCII)
$hba = @('host all all 127.0.0.1/32 scram-sha-256', 'host all all ::1/128 scram-sha-256')
[IO.File]::WriteAllLines((Join-Path $database 'pg_hba.conf'), $hba, [Text.Encoding]::ASCII)
Set-HubAcl -Path $database -NetworkServiceAccess Full -Container
function Register-HubServiceTask {
    param([string]$Name, [string]$Service, [Microsoft.Management.Infrastructure.CimInstance]$Trigger)
    $wrapper = Join-Path $PSScriptRoot 'Start-HubService.ps1'
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $wrapper + '" -Service ' + $Service + ' -RuntimeRoot "' + $RuntimeRoot + '" -WorkspaceRoot "' + $WorkspaceRoot + '"'
    $action = New-ScheduledTaskAction -Execute $powerShell -Argument $arguments
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Principal $principal -Settings $settings -Description 'PublishCenter isolated Hub; production publishing disabled.' -Force | Out-Null
}
Register-HubServiceTask -Name 'PublishCenter-Hub-PostgreSQL' -Service 'Database' -Trigger (New-ScheduledTaskTrigger -AtStartup)
& (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p $DatabasePort -d postgres | Out-Null
if ($LASTEXITCODE -ne 0) { Start-ScheduledTask -TaskName 'PublishCenter-Hub-PostgreSQL' }
$dbReady = $false
for ($attempt = 0; $attempt -lt 90; $attempt++) {
    & (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p $DatabasePort -d postgres | Out-Null
    if ($LASTEXITCODE -eq 0) { $dbReady = $true; break }
    Start-Sleep -Seconds 1
}
if (-not $dbReady) { throw 'PostgreSQL service did not become ready.' }
$env:PGPASSWORD = $adminPassword
try {
    $role = & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p $DatabasePort -U postgres -d postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'hub_app'"
    if ($LASTEXITCODE -ne 0) { throw 'Could not query the application role.' }
    if (($role | Out-String).Trim() -ne '1') {
        $escaped = $appPassword.Replace("'", "''")
        "CREATE ROLE hub_app LOGIN PASSWORD '$escaped' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;" | & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p $DatabasePort -U postgres -d postgres -v ON_ERROR_STOP=1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the application role.' }
    }
    $databaseExists = & (Join-Path $pgBin 'psql.exe') -h 127.0.0.1 -p $DatabasePort -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'publishcenter_hub'"
    if ($LASTEXITCODE -ne 0) { throw 'Could not query the Hub database.' }
    if (($databaseExists | Out-String).Trim() -ne '1') {
        & (Join-Path $pgBin 'createdb.exe') -h 127.0.0.1 -p $DatabasePort -U postgres -O hub_app -E UTF8 -T template0 publishcenter_hub | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the Hub database.' }
    }
} finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
$env:PATH = (Join-Path $WorkspaceRoot 'runtime\node') + ';' + $env:PATH
if (-not (Test-Path -LiteralPath (Join-Path $HubRoot 'node_modules'))) {
    & $npm --prefix $HubRoot ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
}
& $npm --prefix $HubRoot run build
if ($LASTEXITCODE -ne 0) { throw 'Hub build failed.' }
$env:HUB_DATABASE_URL = $databaseUrl
try {
    & $npm --prefix $HubRoot run db:migrate
    if ($LASTEXITCODE -ne 0) { throw 'Hub database migration failed.' }
    if ($SeedSynthetic) {
        & $npm --prefix $HubRoot run worker:control -- synthetic-setup
        if ($LASTEXITCODE -ne 0) { throw 'Synthetic tenant setup failed.' }
    }
} finally {
    Remove-Item Env:\HUB_DATABASE_URL -ErrorAction SilentlyContinue
}
$tls = Join-Path $RuntimeRoot 'tls'
$caKey = Join-Path $tls 'hub-ca.key'
$caCert = Join-Path $tls 'hub-ca.crt'
$serverKey = Join-Path $tls 'hub-server.key'
$serverCsr = Join-Path $tls 'hub-server.csr'
$serverCert = Join-Path $tls 'hub-server.crt'
if (-not (Test-Path -LiteralPath $caKey) -and -not (Test-Path -LiteralPath $caCert)) {
    & $openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -sha256 -keyout $caKey -out $caCert -subj '/CN=PublishCenter Hub Local CA' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Local CA generation failed.' }
}
if (-not (Test-Path -LiteralPath $caKey) -or -not (Test-Path -LiteralPath $caCert)) { throw 'Incomplete local CA material.' }
Set-HubAcl -Path $caKey -NetworkServiceAccess None
Set-HubAcl -Path $caCert -NetworkServiceAccess Read
if (-not (Test-Path -LiteralPath $serverCert)) {
    $parsedAddress = $null
    $isIpAddress = [Net.IPAddress]::TryParse($HubHost, [ref]$parsedAddress)
    $san = if ($isIpAddress) { 'IP:' + $HubHost } else { 'DNS:' + $HubHost }
    $lines = @('[req]', 'prompt = no', 'default_md = sha256', 'distinguished_name = dn', 'req_extensions = req_ext', '[dn]', 'CN = PublishCenter Hub', '[req_ext]', ('subjectAltName = ' + $san), '[server_ext]', 'basicConstraints = critical,CA:false', 'keyUsage = critical,digitalSignature,keyEncipherment', 'extendedKeyUsage = serverAuth', ('subjectAltName = ' + $san))
    $serverConfig = Join-Path $tls 'hub-server.cnf'
    [IO.File]::WriteAllLines($serverConfig, $lines, [Text.Encoding]::ASCII)
    & $openssl req -new -newkey rsa:2048 -nodes -keyout $serverKey -out $serverCsr -config $serverConfig | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Hub server key generation failed.' }
    & $openssl x509 -req -in $serverCsr -CA $caCert -CAkey $caKey -CAcreateserial -days 825 -sha256 -extensions server_ext -extfile $serverConfig -out $serverCert | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Hub server certificate signing failed.' }
}
Set-HubAcl -Path $serverKey -NetworkServiceAccess Read
Set-HubAcl -Path $serverCert -NetworkServiceAccess Read
Register-HubServiceTask -Name 'PublishCenter-Hub-API' -Service 'Api' -Trigger (New-ScheduledTaskTrigger -AtStartup)
$backupWrapper = Join-Path $PSScriptRoot 'Backup-HubDatabase.ps1'
$backupArguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $backupWrapper + '" -RuntimeRoot "' + $RuntimeRoot + '" -WorkspaceRoot "' + $WorkspaceRoot + '"'
$backupAction = New-ScheduledTaskAction -Execute $powerShell -Argument $backupArguments
$backupPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\NETWORK SERVICE' -LogonType ServiceAccount -RunLevel Limited
$backupSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1) -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName 'PublishCenter-Hub-Backup' -Action $backupAction -Trigger (New-ScheduledTaskTrigger -Daily -At '02:00') -Principal $backupPrincipal -Settings $backupSettings -Description 'PublishCenter isolated Hub ACL-protected local database backup.' -Force | Out-Null
Stop-ScheduledTask -TaskName 'PublishCenter-Hub-API' -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName 'PublishCenter-Hub-API'
$health = $null
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    try { $health = Test-HubHttpsHealth -HubUrl $HubUrl -CaFile $caCert -NodePath $node; break } catch { Start-Sleep -Seconds 1 }
}
if (-not $health) { throw 'Hub API did not pass the CA-validated HTTPS health check.' }
[ordered]@{
    ok = $true
    hubUrl = $HubUrl
    runtimeRoot = $RuntimeRoot
    backupRoot = $BackupRoot
    databaseListen = '127.0.0.1:' + $DatabasePort
    tasks = @('PublishCenter-Hub-PostgreSQL', 'PublishCenter-Hub-API', 'PublishCenter-Hub-Backup')
    seedSynthetic = [bool]$SeedSynthetic
    health = $health
    secretsPrinted = $false
} | ConvertTo-Json -Depth 5
