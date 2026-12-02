param([Parameter(Mandatory = $true)][string]$RuntimeRoot)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'WorkerDeployment.Common.ps1')
$config = Get-WorkerDeploymentConfig -RuntimeRoot $RuntimeRoot
$logRoot = Join-Path $RuntimeRoot 'logs'
$stdout = Join-Path $logRoot 'worker.stdout.log'
$stderr = Join-Path $logRoot 'worker.stderr.log'
$eventLog = Join-Path $logRoot 'service-events.log'
function Write-WorkerEvent([string]$Message) {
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
    $node = Join-Path $RuntimeRoot 'node\node.exe'
    $cli = Join-Path $RuntimeRoot 'app\worker\dist\cli.js'
    $state = Join-Path $RuntimeRoot 'secrets\worker.json'
    $arguments = @($cli, 'run', '--state', ('"{0}"' -f $state), '--capabilities', (@($config.capabilities) -join ','))
    if ([string]$config.legacyWorkspace) {
        $arguments += @('--legacy-workspace', ('"{0}"' -f [string]$config.legacyWorkspace))
    }
    Write-WorkerEvent 'Worker service starting.'
    $process = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $RuntimeRoot -NoNewWindow -PassThru -Wait -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    Write-WorkerEvent ('Worker service exited unexpectedly with code ' + $process.ExitCode + '.')
    exit 1
} catch {
    Write-WorkerEvent ('Worker service failed: ' + $_.Exception.Message)
    exit 1
}
