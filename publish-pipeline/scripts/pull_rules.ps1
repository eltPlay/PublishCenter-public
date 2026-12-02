# pull_rules.ps1 -- CUSTOMER side of the "rules fast lane" (1102).
#
# WHAT IT DOES
#   GET <BaseUrl>/dl/rules/manifest.json, then install every rule file whose local SHA256
#   differs. Runs as SYSTEM from task PublishCenter-RulesPull-Daily at 04:20 -- after the
#   04:10 apply window and before the 04:30 class. (Legacy task name WorkBuddy-RulesPull-Daily
#   remains a fallback for machines awaiting the 1103 cutover window.)
#   04:10 apply window and before the 04:30 creation class -- so a rule edited on the
#   company machine yesterday afternoon is in force THIS morning instead of the day after.
#
# SAFETY RAILS
#   - company-machine guard (same shape as the other customer-side pullers)
#   - two phases: EVERY file is downloaded + hash-checked + syntax-checked in a staging
#     dir first; targets are touched only after the whole bundle passed (1102 D1 -- the
#     old loop replaced files as it went, so a bad third file left the first two applied
#     while the log said "nothing else was touched")
#   - apply failures roll the already-replaced files back from their backups, newest
#     first; a file that did not exist before is removed again
#   - protected paths (profiles/auth-state/input/out/node_modules + the official-site
#     config) are refused for the WHOLE bundle, reusing apply_update_package.py's list
#     (1102 D2 -- this lane used to be the only one without a protected-path gate)
#   - the previous copy is kept under _rules-backup\<ts>\<rel>
#   - writes are tmp + atomic replace, never a truncated target
#   - the file that lands is syntax-checked (.json parses, .py compiles) before it counts
#   - _geo-hotfix\state.json is MERGED, not replaced: apply_update_package.py keeps the
#     files named there instead of restoring the package copy. Without the overlay the
#     next apply silently reverts everything this lane delivered (1031 lesson).
#   - 1105 CROSS-LANE ANTI-DOWNGRADE: _geo-hotfix\state.json also records WHICH bundle
#     delivered each file (builtAt/bundle). This lane and geo-1008 share six
#     files; whichever task ran last used to win. A file is now SKIPPED when the local
#     copy still matches the ledger sha AND that bundle is NEWER than this manifest.
#     -Force downgrades on purpose. Hand-edited files (sha != ledger) are never protected.
#
# EXIT CODES: 0 ok (installed or unchanged) / 1 bad hash or syntax / 2 setup problem
#
# USAGE (customer machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File pull_rules.ps1
#   -DryRun     show the plan, write nothing
#   -WsRoot .
param(
  [string]$BaseUrl   = 'http://10.7.11.208:8443',
  [string]$TokenFile = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$WsRoot    = '.',
  [switch]$Force,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# Company machine is the authority; never let it "pull from itself" (it would also
# overwrite the working tree with stale share copies).
if (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine. Aborting.'
  exit 3
}
if (-not (Test-Path $WsRoot)) { Write-Host "[x] workspace not found: $WsRoot (pass -WsRoot)"; exit 2 }

# Per-machine token wins when present; an existing empty file must fail, not fall back.
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host "[x] machine token unreadable: $MachineTokenFile"; exit 2 }
  if (-not $token) { Write-Host "[x] machine token file empty: $MachineTokenFile"; exit 2 }
} else {
  if (-not (Test-Path -LiteralPath $TokenFile)) { Write-Host "[x] token file missing: $TokenFile"; exit 2 }
  $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}
$hdr = @{ 'x-wb-token' = $token }

$logDir = Join-Path $WsRoot '_rules'
New-Item -ItemType Directory -Force $logDir | Out-Null
$logPath = Join-Path $logDir 'pull.log'
function Say([string]$m) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m
  Write-Host $line
  if (-not $DryRun) { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 }
}

function Get-RemoteBytes([string]$url) {
  $r = Invoke-WebRequest -Uri $url -Headers $hdr -UseBasicParsing -TimeoutSec 60
  # RawContentStream bytes are exact; .Content on text would re-encode.
  $ms = New-Object IO.MemoryStream
  $r.RawContentStream.Position = 0
  $r.RawContentStream.CopyTo($ms)
  return $ms.ToArray()
}
function Get-DlUrl([string]$rel) {
  # PS 5.1 has no Join-String -- build the escaped path with [string]::Join.
  $parts = @($rel -split '/') | ForEach-Object { [uri]::EscapeDataString($_) }
  return [string]::Join('/', $parts)
}
function Sha256OfFile([string]$p) { return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() }

# 1) wait (briefly) while the 04:10 apply is still writing the same tree. Atomic writes
#    mean nothing gets torn, but a pull finishing BEFORE apply would just be reverted.
# 1103 task-name migration: new PublishCenter-* name first, legacy WorkBuddy-* fallback.
$applyTaskNames = @('PublishCenter-ShareSync-ApplyDaily', 'WorkBuddy-ShareSync-ApplyDaily', 'WorkBuddy-ShareSync-MondayApply')
$applyTask = $null
$applyTaskName = $null
foreach ($n in $applyTaskNames) {
  $applyTask = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
  if ($applyTask) { $applyTaskName = $n; break }
}
if ($applyTask -and -not $DryRun) {
  for ($i = 0; $i -lt 12; $i++) {
    $t = Get-ScheduledTask -TaskName $applyTaskName -ErrorAction SilentlyContinue
    if (-not $t -or $t.State -ne 'Running') { break }
    Say ('waiting: ' + $applyTaskName + ' still running (' + ($i + 1) + '/12)')
    Start-Sleep -Seconds 30
  }
}

# 2) manifest
$manifestUrl = $BaseUrl + '/dl/rules/' + [uri]::EscapeDataString('manifest.json')
try { $raw = Get-RemoteBytes $manifestUrl }
catch { Say ('[x] manifest fetch failed: ' + $_.Exception.Message); exit 2 }
$mf = ([Text.Encoding]::UTF8.GetString($raw)) | ConvertFrom-Json
$files = @($mf.files)
if ($files.Count -eq 0) { Say '[x] manifest lists no files -- refusing to run on an empty bundle'; exit 2 }
Say ('manifest: channel=' + $mf.channel + ' version=' + $mf.version + ' files=' + $files.Count + ' built=' + $mf.builtAt)

# 3) plan + staging: NOTHING under the workspace is touched until every file passed.
#    1102 D1: the old loop applied while planning; a later bad hash left a half bundle
#    while the log claimed "nothing else was touched".
#    1102 D2: protected paths refuse the whole bundle (same list as apply_update_package.py).
#    The marked block is extracted verbatim by test-rules-lane.js -- keep it self-contained.
# === RULES-APPLY-BEGIN ===
$PROTECTED_PREFIXES = @('profiles/', 'auth-state/', 'input/', 'out/', 'node_modules/', '_update-backup/')
$PROTECTED_FILES    = @('sites/official-site/config.json')
function Test-ProtectedRel([string]$rel) {
  $n = ($rel -replace '\\', '/').Trim().ToLowerInvariant()
  if (-not $n) { return '' }
  $candidates = @($n)
  $pipe = 'publish-pipeline/'
  if ($n.StartsWith($pipe)) { $candidates += $n.Substring($pipe.Length) }
  foreach ($c in $candidates) {
    foreach ($f in $PROTECTED_FILES) { if ($c -eq $f) { return $f } }
    foreach ($p in $PROTECTED_PREFIXES) {
      $base = $p.TrimEnd('/')
      if ($c -eq $base -or $c.StartsWith($p)) { return $p }
    }
  }
  return ''
}

$ts     = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $WsRoot ('_rules-backup\' + $ts)
$staged = @(); $applied = @(); $unchanged = @(); $bad = @(); $badSyn = @(); $skippedOlder = @()

# 1105 CROSS-LANE ANTI-DOWNGRADE. Read the shared hotfix ledger before planning: it records,
# per file, the sha this machine last received from ANY hotfix bundle plus that bundle's
# builtAt/channel. The rules lane and geo-1008 share six files; the last task to run used to
# win (04:20 rules reverted a 04:10 geo delivery, and the next morning's geo reverted rules).
# Skip rule: the local copy still equals the ledger sha (nobody edited it by hand) AND the
# ledger's bundle is newer than this manifest. -Force downgrades on purpose.
$statePath = Join-Path $WsRoot '_geo-hotfix\state.json'
$prevFiles = @{}
if (Test-Path -LiteralPath $statePath) {
  try {
    $prev = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $prev.files.PSObject.Properties) {
      $prevFiles[$p.Name] = @{
        sha256   = [string]$p.Value.sha256
        builtAt  = [string]$p.Value.builtAt
        bundle   = [string]$p.Value.bundle
      }
    }
  } catch { }
}
function ConvertTo-HotfixUtc([string]$s) {
  if (-not $s) { return $null }
  try { return ([datetimeoffset]::Parse($s, [Globalization.CultureInfo]::InvariantCulture)).UtcDateTime } catch { return $null }
}
$bundleTs = ConvertTo-HotfixUtc ([string]$mf.builtAt)
foreach ($f in $files) {
  $rel = [string]$f.rel
  # manifest comes over the wire: never let it name a path outside the workspace
  if (-not $rel -or $rel -match '^[/\\]' -or $rel -match '\.\.' -or $rel -match ':' -or $rel -match '^[A-Za-z]:') {
    $bad += ('unsafe rel in manifest: ' + $rel); continue
  }
  $guard = Test-ProtectedRel $rel
  if ($guard) {
    $bad += ('protected path in manifest: ' + $rel + ' (matched ' + $guard + ')'); continue
  }
  $target = Join-Path $WsRoot ($rel -replace '/', '\')
  $want   = ([string]$f.sha256).ToLower()
  $exists = Test-Path -LiteralPath $target
  $localSha = ''
  if ($exists) {
    $localSha = Sha256OfFile $target
    if ($localSha -eq $want) { $unchanged += $rel; continue }
    $rec = $prevFiles[$rel]
    if (-not $Force -and $rec -and ([string]$rec.sha256).ToLower() -eq $localSha) {
      $recTs = ConvertTo-HotfixUtc ([string]$rec.builtAt)
      if ($recTs -and $bundleTs -and $recTs -gt $bundleTs) {
        $skippedOlder += [pscustomobject]@{ rel = $rel; bundle = [string]$rec.bundle; builtAt = [string]$rec.builtAt }
        continue
      }
    }
  }
  $url   = $BaseUrl + '/dl/rules/files/' + (Get-DlUrl $rel)
  try { $bytes = Get-RemoteBytes $url }
  catch { $bad += ('download failed: ' + $rel + ' (' + $_.Exception.Message + ')'); continue }
  $got = (Get-FileHash -InputStream ([IO.MemoryStream]::new($bytes)) -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $want) { $bad += ('hash mismatch: ' + $rel); continue }
  $staged += [pscustomobject]@{ rel = $rel; target = $target; bytes = $bytes }
  Say ('  plan   ' + $rel + ' (' + $bytes.Length + ' bytes)')
}
Say ('plan: apply=' + $staged.Count + ' unchanged=' + $unchanged.Count + ' bad=' + $bad.Count + $(if ($skippedOlder.Count) { ' skip-older=' + $skippedOlder.Count } else { '' }))
foreach ($s in $skippedOlder) {
  Say ('  skip  ' + $s.rel + ' -- local copy came from ' + $s.bundle + ' ' + $s.builtAt + ' (newer bundle; -Force to downgrade)')
}
if ($bad.Count -gt 0) {
  foreach ($b in $bad) { Say ('  [x] ' + $b) }
  Say '[x] abort: nothing was touched, fix the share/manifest first'
  exit 1
}
if ($DryRun) { Say 'DRY RUN - nothing written'; exit 0 }

# 4) staging + syntax proof BEFORE any target is replaced: a rule file that does not
#    parse is worse than an old one, and a syntax failure must not leave a half bundle.
$stageDir = Join-Path $logDir ('.staging-' + $ts)
try {
  foreach ($s in $staged) {
    $sp = Join-Path $stageDir ($s.rel -replace '/', '\')
    New-Item -ItemType Directory -Force (Split-Path -LiteralPath $sp) | Out-Null
    [IO.File]::WriteAllBytes($sp, $s.bytes)
  }
  $py = Join-Path $WsRoot 'runtime\python\python.exe'
  $env:PYTHONIOENCODING = 'utf-8'
  foreach ($s in $staged) {
    $sp = Join-Path $stageDir ($s.rel -replace '/', '\')
    if ($s.rel -like '*.json') {
      try { $null = [IO.File]::ReadAllText($sp, [Text.Encoding]::UTF8) | ConvertFrom-Json }
      catch { $badSyn += ('json parse: ' + $s.rel) }
    } elseif ($s.rel -like '*.py') {
      if (Test-Path -LiteralPath $py) {
        & $py -m py_compile $sp 2>&1 | Out-Null
        if ($LASTEXITCODE) { $badSyn += ('py_compile: ' + $s.rel) }
      } else {
        # A missing interpreter is not "nothing to check": fail loudly.
        $badSyn += ('python runtime missing, cannot verify: ' + $s.rel + ' (' + $py + ')')
      }
    }
  }
  if ($badSyn.Count -gt 0) {
    foreach ($b in $badSyn) { Say ('  [x] ' + $b) }
    Say '[x] abort: syntax check failed, nothing was touched'
    exit 1
  }

  # 5) commit: replace each target; on an IO failure restore what this run already
  #    replaced (newest first) so the tree never stays half-new / half-old.
  foreach ($s in $staged) {
    try {
      if (Test-Path -LiteralPath $s.target) {
        $bk = Join-Path $backup ($s.rel -replace '/', '\')
        New-Item -ItemType Directory -Force (Split-Path -LiteralPath $bk) | Out-Null
        Copy-Item -LiteralPath $s.target -Destination $bk -Force
      }
      New-Item -ItemType Directory -Force (Split-Path -LiteralPath $s.target) | Out-Null
      $tmp = $s.target + '.tmp.' + $PID
      [IO.File]::WriteAllBytes($tmp, $s.bytes)
      # [NullString]::Value, not $null: PS 5.1 turns $null into '' for a [string] parameter,
      # and File.Replace(..., '') throws "The path is not of a legal form" (seen 1102).
      if (Test-Path -LiteralPath $s.target) { [IO.File]::Replace($tmp, $s.target, [NullString]::Value) } else { [IO.File]::Move($tmp, $s.target) }
      $applied += $s.rel
    } catch {
      Say ('  [x] apply failed: ' + $s.rel + ' - ' + $_.Exception.Message)
      $rolled = 0
      for ($i = $applied.Count - 1; $i -ge 0; $i--) {
        $r  = [string]$applied[$i]
        $t  = Join-Path $WsRoot ($r -replace '/', '\')
        $bk = Join-Path $backup ($r -replace '/', '\')
        try {
          if (Test-Path -LiteralPath $bk) { [IO.File]::Copy($bk, $t, $true) }
          else { Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue }
          $rolled++
        } catch { Say ('  [x] rollback failed: ' + $r + ' - ' + $_.Exception.Message) }
      }
      Say ('[x] abort: rolled back ' + $rolled + '/' + $applied.Count + ' applied file(s)')
      exit 1
    }
  }
} finally {
  if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($applied.Count -gt 0) { Say ('previous copies kept under: ' + $backup) }
# === RULES-APPLY-END ===

# 5) overlay for apply_update_package.py -- MERGE with the previous state, never replace:
#    a rules pull must not drop the geo-1008 hotfix entries written by pull_geo_hotfix.ps1.
# 1105: the ledger was READ inside the apply block (it drove anti-downgrade); reuse it here.
$stateDir  = Join-Path $WsRoot '_geo-hotfix'
New-Item -ItemType Directory -Force $stateDir | Out-Null
$statePath = Join-Path $stateDir 'state.json'
$skippedSet = @{}
foreach ($s in $skippedOlder) { $skippedSet[[string]$s.rel] = $true }
foreach ($f in $files) {
  $rel = [string]$f.rel
  if ($skippedSet.ContainsKey($rel)) { continue }   # keep the newer provenance
  $prevFiles[$rel] = @{
    sha256   = ([string]$f.sha256).ToLower()
    builtAt  = [string]$mf.builtAt
    bundle   = [string]$mf.channel
  }
}
# Top-level builtAt = newest per-file delivery, NOT "now": apply_update_package.py compares
# it with the package pack time; pull time would wrongly outrank a package built in between.
$built = $null
foreach ($v in $prevFiles.Values) {
  $t = ConvertTo-HotfixUtc ([string]$v.builtAt)
  if ($t -and (-not $built -or $t -gt $built)) { $built = $t }
}
if (-not $built) { $built = (Get-Date).ToUniversalTime() }
$builtIso = ([datetimeoffset]$built).ToString('yyyy-MM-ddTHH:mm:sszzz')
$state = @{ builtAt = $builtIso; files = $prevFiles }
$stateTmp = $statePath + '.tmp.' + $PID
[IO.File]::WriteAllText($stateTmp, ($state | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($stateTmp, $statePath, [NullString]::Value) } else { [IO.File]::Move($stateTmp, $statePath) }
Say ('overlay: ' + $statePath + ' (' + $prevFiles.Count + ' files, built=' + $builtIso + ')')

# 6) last_pull.json -- what the next morning's forensics reads without opening the log
$last = [ordered]@{
  at        = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  channel   = [string]$mf.channel
  version   = [string]$mf.version
  builtAt   = [string]$mf.builtAt
  applied   = $applied
  unchanged = $unchanged.Count
  skippedOlder = $skippedOlder.Count
  total     = $files.Count
}
[IO.File]::WriteAllText((Join-Path $logDir 'last_pull.json'),
  ($last | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))

# keep the log bounded: this task runs every day for years
if (Test-Path -LiteralPath $logPath) {
  $li = Get-Item -LiteralPath $logPath
  if ($li.Length -gt 512KB) {
    $keep = @(Get-Content -LiteralPath $logPath -Encoding UTF8 | Select-Object -Last 400)
    Set-Content -LiteralPath $logPath -Value $keep -Encoding UTF8
  }
}
Say ('[OK] rules up to date (version=' + $mf.version + ')')
exit 0
