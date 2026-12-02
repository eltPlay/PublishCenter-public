param(
    [Parameter(Mandatory = $true)][ValidateSet('Database', 'Api')][string]$Service,
    [Parameter(Mandatory = $true)][string]$RuntimeRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'HubDeployment.Common.ps1')
$config = Get-HubDeploymentConfig -RuntimeRoot $RuntimeRoot
$logRoot = Join-Path $RuntimeRoot 'logs'
$stdout = Join-Path $logRoot ($Service.ToLowerInvariant() + '.stdout.log')
$stderr = Join-Path $logRoot ($Service.ToLowerInvariant() + '.stderr.log')
$eventLog = Join-Path $logRoot 'service-events.log'
function Write-ServiceEvent([string]$Message) {
    Add-Content -LiteralPath $eventLog -Value ((Get-Date).ToUniversalTime().ToString('o') + ' ' + $Message) -Encoding UTF8
}
try {
    foreach ($path in @($stdout, $stderr)) {
        if (Test-Path -LiteralPath $path) {
            $previous = $path + '.previous'
            if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Force }
            Move-Item -LiteralPath $path -Destination $previous -Force
        }
    }
    if ($Service -eq 'Database') {
        $postgres = Join-Path (Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot) 'postgres.exe'
        $arguments = @('-D', [string]$config.databasePath)
        Write-ServiceEvent 'Database service starting.'
        $process = Start-Process -FilePath $postgres -ArgumentList $arguments -NoNewWindow -PassThru -Wait -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    } else {
        $pgBin = Get-HubPostgresBin -WorkspaceRoot $WorkspaceRoot
        $ready = $false
        for ($attempt = 0; $attempt -lt 90; $attempt++) {
            & (Join-Path $pgBin 'pg_isready.exe') -h 127.0.0.1 -p $config.databasePort -d postgres | Out-Null
            if ($LASTEXITCODE -eq 0) { $ready = $true; break }
            Start-Sleep -Seconds 1
        }
        if (-not $ready) { throw 'PostgreSQL did not become ready within 90 seconds.' }
        $secrets = Join-Path $RuntimeRoot 'secrets'
        $env:HUB_DATABASE_URL = Read-HubSecret -Path (Join-Path $secrets 'hub-database-url.txt')
        $env:HUB_HOST = $config.hubHost
        $env:HUB_PORT = [string]$config.hubPort
        $env:HUB_ALLOWED_ORIGINS = $config.hubUrl
        $env:HUB_SECURE_COOKIES = '1'
        $env:HUB_TLS_KEY_FILE = Join-Path $RuntimeRoot 'tls\hub-server.key'
        $env:HUB_TLS_CERT_FILE = Join-Path $RuntimeRoot 'tls\hub-server.crt'
        $node = Join-Path $WorkspaceRoot 'runtime\node\node.exe'
        $env:PATH = (Join-Path $WorkspaceRoot 'runtime\node') + ';' + $env:PATH
        $npm = Join-Path $WorkspaceRoot 'runtime\node\npm.cmd'
        $hubRoot = Join-Path $WorkspaceRoot 'publish-pipeline\hub'
        Write-ServiceEvent 'Database migrations starting.'
        & $npm --prefix $hubRoot run db:migrate | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Database migrations failed; API startup aborted.' }
        Write-ServiceEvent 'Database migrations completed.'
        $server = Join-Path $WorkspaceRoot 'publish-pipeline\hub\api\dist\server.js'
        Write-ServiceEvent 'API service starting.'
        $process = Start-Process -FilePath $node -ArgumentList @($server) -NoNewWindow -PassThru -Wait -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    }
    Write-ServiceEvent ($Service + ' service exited unexpectedly with code ' + $process.ExitCode + '.')
    exit 1
} catch {
    Write-ServiceEvent ($Service + ' service failed: ' + $_.Exception.Message)
    exit 1
} finally {
    Remove-Item Env:\HUB_DATABASE_URL -ErrorAction SilentlyContinue
}
