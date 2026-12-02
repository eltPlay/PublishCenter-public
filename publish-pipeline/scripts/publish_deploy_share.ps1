# publish_deploy_share.ps1 -- COMPANY side of the daily downlink channel (0928 design).
#
# WHAT IT DOES
#   Publishes the current incremental update package and the newest OpenCode CLI
#   build into the SMB share that customer machines pull from:
#     <ShareRoot>\updates\PublishCenter-update-<ver>.zip   (+ LATEST.txt marker)
#     <ShareRoot>\cli\<ver>\opencode-cli.exe               (version dirs, launcher
#                                                           picks the highest one)
#   Idempotent: same-name files already on the share are skipped. Keeps the last
#   3 update zips on the share and prunes older ones.
#
# WHY THIS EXISTS
#   Customer machines are unattended. Code/rules/experience learned on the company
#   machine must reach them WITHOUT anyone dragging zips by hand, and the client
#   must never invent its own rules -- the authoritative copy of every rule lives
#   here, flows down as an update package, and flows back as FACTS only (git
#   backup + alert copies). See the deployment plan doc (0928) section 9.
#
# USAGE (from anywhere)
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish_deploy_share.ps1
#   -ShareRoot D:\ops-share\deploy         default; the shared folder on THIS machine
#   -CliRoot   D:\OpenCode\electron-userdata\cli   where the desktop app drops new CLI builds
#              NOTE 2026-10-17: OpenCode was uninstalled from THIS box (see 规范/发布管线运维.md
#              "1017 本机形态变更"). The default root no longer exists, so step [2] prints "skipped".
#              OpenChamber ships its own bundled CLI at D:\OpenChamber\App\resources\opencode-cli\
#              (OpenCode 2.0.29) - passing -CliRoot there changes what customer machines receive,
#              so it is a deliberate release decision, not a path fix; ask before doing it.
#
# NOTES
#   - Run it at the end of any round that bumped VERSION.json (after
#     make_update_package.py produced the new zip in 发布更新包/).
#   - The share root is machine-level infrastructure (like the E: migration
#     folder), NOT a workspace path, so the default here is fine and overridable.
param(
  [string]$ShareRoot = 'D:\ops-share\deploy',
  [string]$CliRoot   = 'D:\OpenCode\electron-userdata\cli',
  [int]$KeepUpdates  = 3
)
$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pkgDir   = Join-Path $root '发布更新包'
# 1026: VERSION.json lives under publish-pipeline/ (the root copy never existed here, so the
# stale-package gate below silently ran with $wsVer = $null and never refused anything).
$verJson  = Join-Path $root 'publish-pipeline\VERSION.json'
$updShare = Join-Path $ShareRoot 'updates'
$cliShare = Join-Path $ShareRoot 'cli'
foreach ($d in $updShare, $cliShare) { if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null } }

# workspace version (used by the stale-package gate below and by section [5])
$wsVer = $null
if (Test-Path $verJson) {
  $m = (Get-Content $verJson -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
  if ($m) { $wsVer = $m.Matches[0].Groups[1].Value }
}
function Compare-PkgVer([string]$a, [string]$b) {
  # '<YYYY.MM.DD>-r<N>' -> -1/0/1, or $null when unparseable (caller then skips the gate).
  $pa = ([string]$a) -split '-r'; $pb = ([string]$b) -split '-r'
  if ($pa.Count -ne 2 -or $pb.Count -ne 2) { return $null }
  $da = [datetime]::ParseExact($pa[0], 'yyyy.MM.dd', [System.Globalization.CultureInfo]::InvariantCulture)
  $db = [datetime]::ParseExact($pb[0], 'yyyy.MM.dd', [System.Globalization.CultureInfo]::InvariantCulture)
  if ($da -lt $db) { return -1 }
  if ($da -gt $db) { return 1 }
  $ra = [int]$pa[1]; $rb = [int]$pb[1]
  if ($ra -lt $rb) { return -1 }
  if ($ra -gt $rb) { return 1 }
  return 0
}

# 1) update packages: newest-first copies of zips that are not on the share yet
$zips = @(Get-ChildItem $pkgDir -Filter 'PublishCenter-update-*.zip' -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending)
if ($zips.Count -eq 0) {
  Write-Host '[1] no update zip in 发布更新包/ -- run make_update_package.py first'
} else {
  $newest = $zips[0]
  # GATE (0928): refuse to publish a zip OLDER than the workspace version. The last
  # zip in 发布更新包/ was 2026.09.07 while VERSION.json was already 09.28-r19 --
  # pushing that stale package down would DOWNGRADE every customer machine on its
  # next pull, silently reverting platform adapters and taskbooks.
  $ver = $newest.Name -replace '^PublishCenter-update-' -replace '\.zip$'
  $gt = if ($wsVer) { Compare-PkgVer $ver $wsVer } else { $null }
  if ($null -ne $gt -and $gt -lt 0) {
    Write-Host ("[1] REFUSED: local zip {0} is older than workspace VERSION.json {1} -- run make_update_package.py first" -f $ver, $wsVer)
  } else {
  Copy-Item $newest.FullName (Join-Path $updShare $newest.Name) -Force
  # prune to the newest K on the share
  $onShare = @(Get-ChildItem $updShare -Filter 'PublishCenter-update-*.zip' |
               Sort-Object LastWriteTime -Descending)
  $onShare | Select-Object -Skip $KeepUpdates | Remove-Item -Force
  Set-Content -Path (Join-Path $updShare 'LATEST.txt') -Value $ver -Encoding ascii
  Write-Host ("[1] update {0} published (share keeps {1} newest)" -f $ver, [math]::Min($KeepUpdates, $onShare.Count))
  }
}

# 2) OpenCode CLI: highest version dir wins, new dir per version (never
#    overwrite a running exe -- customers hold the old one until they relaunch)
if (Test-Path $CliRoot) {
  $cliVer = Get-ChildItem $CliRoot -Directory |
            Where-Object { Test-Path (Join-Path $_.FullName 'opencode-cli.exe') } |
            Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
  if ($cliVer) {
    $dstDir = Join-Path $cliShare $cliVer.Name
    $dst    = Join-Path $dstDir 'opencode-cli.exe'
    if (Test-Path $dst) {
      Write-Host ("[2] cli {0} already on share" -f $cliVer.Name)
    } else {
      New-Item -ItemType Directory -Force $dstDir | Out-Null
      Copy-Item (Join-Path $cliVer.FullName 'opencode-cli.exe') $dst -Force
      Write-Host ("[2] cli {0} published to share (196 MB copy)" -f $cliVer.Name)
    }
    # 0929 HTTP channel: customers discover the newest cli via this marker instead of
    # directory listing (the HTTP server serves files, it does not list dirs).
    Set-Content -Path (Join-Path $cliShare 'LATEST.txt') -Value $cliVer.Name -Encoding ascii
  }
} else { Write-Host "[2] cli root not found: $CliRoot (skipped)" }

# 3) specs layer: 规范册/*.md + AGENTS.md -- the "rules/experience" body of text.
#    The update-package mechanism (make/apply) only covers publish-pipeline/, so
#    rule books ride this parallel channel: share keeps the copies + a SHA256
#    manifest, sync side overwrites ONLY files whose hash differs (with backup).
# === SPECS-LANE-BEGIN ===
# 1102 D3: one file, ONE lane. Files in the rules roster ship through publish_rules.ps1
# at 04:20; specs must skip them explicitly. Otherwise the 04:20 rule is reverted by the
# 05:40 specs hash (22 minutes of life). An unreadable roster is REFUSED, not treated as
# empty: "roster missing" silently restoring the double lane is exactly the failure.
# The marked block is extracted verbatim by test-specs-one-lane.js.
$rulesCfgPath = Join-Path $root 'publish-pipeline\rules-bundle.json'
if (-not (Test-Path -LiteralPath $rulesCfgPath)) {
  Write-Host ("[REFUSED] rules roster missing, cannot decide which files belong to the rules lane: {0}" -f $rulesCfgPath)
  exit 1
}
try { $rulesCfg = Get-Content -LiteralPath $rulesCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json }
catch { Write-Host ("[REFUSED] rules roster unreadable: {0}" -f $rulesCfgPath); exit 1 }
$rulesKeys = @($rulesCfg.files | ForEach-Object { ([string]$_ -replace '\\', '/') })
if ($rulesKeys.Count -eq 0) {
  Write-Host ("[REFUSED] rules roster lists 0 files (refusing to guess): {0}" -f $rulesCfgPath)
  exit 1
}
$specCandidates = @(Get-ChildItem (Join-Path $root '规范') -Filter '*.md' -ErrorAction SilentlyContinue) +
                  @(Get-Item (Join-Path $root 'AGENTS.md') -ErrorAction SilentlyContinue) |
                  Where-Object { $_ }
# Root comparison must survive casing and short (8.3) vs long paths: Get-ChildItem may
# hand back a different spelling than Resolve-Path did, and a missed match here silently
# puts a rules-lane file back on specs (the exact bug this block exists to stop).
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
$specSrc = @()
$specSkipped = @()
foreach ($f in $specCandidates) {
  $full = [IO.Path]::GetFullPath($f.FullName)
  $rel = if ($full.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { $full.Substring($rootFull.Length) -replace '\\', '/' }
         else { "规范/$($f.Name)" }
  if ($rulesKeys -contains $rel) { $specSkipped += $rel; continue }
  $specSrc += $f
}
# === SPECS-LANE-END ===
$specShare = Join-Path $ShareRoot 'specs'
if (-not (Test-Path $specShare)) { New-Item -ItemType Directory -Force $specShare | Out-Null }

# 3b) 内容层（1012 加）：知识库正文与示例企业D选题池/监测清单**结构上进不了更新包**
#     （make_update_package.py 的 INCLUDE_DIRS 只有 publish-pipeline 子目录＋cron＋opencode-client-config），
#     而客户机 sync 的落点映射是通用的（manifest 的 key 里 `/` 还原成目录、按 leaf 取文件），
#     ⇒ 挂在 specs 这条**每天拉**的通道上就能次日生效，不必等每周 apply。
#     逐条断言存在：匹配不到就整次 REFUSED——「少了文件还全绿」正是我们治过的那类静默失效。
#     ⚠ 包内共享文件名＝leaf，所以新增条目必须保证 leaf 在全表里唯一（别加 README.md 这种通用名）。
$contentPatterns = @(
  '知识库\示例企业D知识库\02-企业AI知识库.md',
  '产物库\文档\示例企业D-标题问句池v2-*.txt',
  '产物库\文档\示例企业D-GEO监测问题清单现行*条-*.txt',
  '产物库\文档\示例企业D-GEO语义组合表处置分析-*.md',
  # 1013 加：顺企产品关键词正本——客户机日班的 keywords 就抄这份，1013 实测它带「东莞公装设计施工」，
  # 而用词红线（md2batch.ENTERPRISE_TERMS＝只写「工装」）在成批路径会 error 拦下整批 ⇒ 两份必须同向。
  '产物库\文档\示例企业D-顺企网产品关键词-*.md'
)
$contentFiles = @()
$contentMissing = @()
foreach ($pat in $contentPatterns) {
  $hits = @(Get-ChildItem -Path (Join-Path $root $pat) -File -ErrorAction SilentlyContinue) |
          Sort-Object LastWriteTime
  if ($hits.Count -eq 0) { $contentMissing += $pat; continue }
  $contentFiles += $hits[-1]          # 同名多份日期件时只推最新一份
}
if ($contentMissing.Count -gt 0) {
  Write-Host "[REFUSED] 内容层缺件（不是跳过，是失败）："
  foreach ($m in $contentMissing) { Write-Host ("           - {0}" -f $m) }
  exit 1
}
# Same one-lane rule for the content layer: if someone ever puts one of these paths in the
# rules roster too, ship it from exactly one place or refuse. (D3 guard, no fixture: the
# patterns are paths in the real tree, not something a fake tree can exercise meaningfully.)
$contentClash = @()
foreach ($cf in $contentFiles) {
  $crel = ($cf.FullName.Substring($root.Length + 1) -replace '\\', '/')
  if ($rulesKeys -contains $crel) { $contentClash += $crel }
}
if ($contentClash.Count -gt 0) {
  Write-Host "[REFUSED] the rules roster also lists content-layer file(s); one file must live in ONE lane:"
  foreach ($c in $contentClash) { Write-Host ("           - {0}" -f $c) }
  exit 1
}

$manifest = foreach ($f in ($specSrc + $contentFiles)) {
  $key = if ($f.Name -eq 'AGENTS.md') { 'AGENTS.md' }
         elseif ($f.FullName.StartsWith($root)) { ($f.FullName.Substring($root.Length + 1) -replace '\\', '/') }
         else { "规范/$($f.Name)" }
  Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $specShare $f.Name) -Force
  $h = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
  '{0}|{1}|{2}' -f $key, $h, $f.Length
}
Set-Content -Path (Join-Path $specShare 'manifest.txt') -Value $manifest -Encoding UTF8
$specAgents = @($specSrc | Where-Object { $_.Name -eq 'AGENTS.md' }).Count
Write-Host ("[4] specs published: {0} files（规范册 {1}＋AGENTS {2}＋内容层 {3}；manifest 带 SHA256；rules 车道跳过 {4} 件{5}）" -f `
  ($specSrc.Count + $contentFiles.Count), ($specSrc.Count - $specAgents), $specAgents, $contentFiles.Count,
  $specSkipped.Count, $(if ($specSkipped.Count) { '：' + ($specSkipped -join '、') } else { '' }))

# 5) current workspace version marker for quick human checks
if ($wsVer) { Write-Host ("[5] workspace VERSION: {0}" -f $wsVer) }

# 6) rules fast lane (1102): <ShareRoot>\rules\manifest.json + files\, pulled by the
#    customer's PublishCenter-RulesPull-Daily task (legacy WorkBuddy-RulesPull-Daily) at
#    04:20 -- before the 04:30 class. The
#    roster lives in publish-pipeline/rules-bundle.json. Runs as a CHILD process on
#    purpose: publish_rules.ps1 is also standalone (its exit codes must not kill this
#    script mid-publish), and a failed roster has to fail THIS publish loudly rather
#    than ship yesterday's rules under today's version.
$hotfixScript = Join-Path $PSScriptRoot 'hotfix_publish.ps1'
$rulesScript  = Join-Path $PSScriptRoot 'publish_rules.ps1'
if ((Test-Path $hotfixScript) -or (Test-Path $rulesScript)) {
  # PS 5.1: with $ErrorActionPreference='Stop' (set at the top of this script) ANY line the
  # child writes to stderr becomes a terminating error once redirected with 2>&1 -- a
  # warning would be misread as "the lane crashed". Drop to Continue for the call.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $laneLabel = 'hotfix lanes'
  try {
    if (Test-Path $hotfixScript) {
      # 1105: ONE entry rebuilds geo-1008 AND rules from the same tree, so the six shared
      # files can never drift between the two bundles. -NoPush: customers pull at 04:10/04:20.
      $laneLabel = 'hotfix lanes (geo-1008 + rules)'
      $rOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $hotfixScript -Lanes both -ShareRoot $ShareRoot -NoPush 2>&1
    } else {
      $laneLabel = 'rules lane'
      $rOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $rulesScript -ShareRoot $ShareRoot 2>&1
    }
    $rRc = $LASTEXITCODE
    $rOut | ForEach-Object { Write-Host ("     " + $_) }
  } catch {
    $rRc = 1
    Write-Host ('     unexpected: ' + $_.Exception.Message)
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($rRc) { Write-Host ("[6] REFUSED: {0} exit={1} -- fix the bundle/roster and re-run" -f $laneLabel, $rRc); exit 1 }
} else { Write-Host "[6] hotfix publishers missing (skipped)" }
Write-Host 'DONE publish_deploy_share'
