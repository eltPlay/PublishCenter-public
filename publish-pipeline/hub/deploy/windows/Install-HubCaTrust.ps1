[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$CaFile,
    [string]$HubUrl = 'https://10.7.11.208:54443'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$resolved = (Resolve-Path -LiteralPath $CaFile).Path
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($resolved)
$now = Get-Date
if ($certificate.NotBefore -gt $now -or $certificate.NotAfter -lt $now) { throw 'The Hub CA certificate is not currently valid.' }
if ($certificate.Subject -ne $certificate.Issuer) { throw 'The supplied certificate is not the self-signed Hub root CA.' }
$storePath = 'Cert:\CurrentUser\Root'
$existing = Get-ChildItem -LiteralPath $storePath | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }
$imported = $false
if (-not $existing) {
    $store = [System.Security.Cryptography.X509Certificates.X509Store]::new(
        [System.Security.Cryptography.X509Certificates.StoreName]::Root,
        [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
    )
    try {
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $store.Add($certificate)
        $imported = $true
    } finally {
        $store.Close()
    }
}
$trusted = Get-ChildItem -LiteralPath $storePath | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }
if (-not $trusted) { throw 'The Hub CA was not found in the current user root store after import.' }
$health = Invoke-RestMethod -Uri ($HubUrl.TrimEnd('/') + '/api/v1/health') -Method Get -TimeoutSec 15
if ($health.storage -ne 'postgresql' -or -not $health.business_read_only -or $health.production_publishing) {
    throw 'Hub health returned an unexpected security boundary.'
}
[ordered]@{
    ok = $true
    currentUserOnly = $true
    imported = $imported
    thumbprint = $certificate.Thumbprint
    defaultCertificateValidation = $true
    certificateVerificationDisabled = $false
    hubUrl = $HubUrl
    health = $health
    note = 'Restart an already running browser before testing. Install only the public hub-ca.crt on other authorized computers; never distribute the CA private key.'
} | ConvertTo-Json -Depth 6
