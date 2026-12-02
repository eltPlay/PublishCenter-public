# test_pull_geo_hotfix_rollback.ps1 -- fixture for restore_hotfix_backup.ps1 (1106).
#
# WHY THIS EXISTS
#   The rollback branch only runs when a bundle fails verification -- i.e. almost never in
#   normal operation. A gate that never fires is a gate that silently does nothing (this repo's
#   recurring failure shape), so the branch is forced here with temp dirs and a PS 5.1 child
#   process (the customer-side interpreter), and test-rules-lane.js spawns this fixture so it
#   runs with the lane regression instead of only when someone remembers.
#
# SCENARIOS
#   A overwritten file is restored byte-identical; created file is removed; BOTH failed new
#     copies are kept under _rejected-new\ (forensics, never deleted); exit 0.
#   B an entry whose backup copy is missing is reported and makes the run exit 1 (fail loud,
#     never a silent partial rollback).
#   C -DryRun changes nothing.
#   D a missing plan file means "this run wrote nothing" and exits 0.
#
# USAGE: powershell -NoProfile -ExecutionPolicy Bypass -File test_pull_geo_hotfix_rollback.ps1
# Pure ASCII on purpose (PS 5.1 reads BOM-less .ps1 as ANSI).
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

$script:total = 0; $script:fail = 0; $script:roots = @()
function Check([bool]$cond, [string]$name, [string]$detail) {
  $script:total++
  if ($cond) { Write-Host ('  ok   ' + $name) }
  else { $script:fail++; Write-Host ('  FAIL ' + $name + $(if ($detail) { ' -- ' + $detail } else { '' })) }
}
function Put([string]$p, [string]$content) {
  New-Item -ItemType Directory -Force (Split-Path -LiteralPath $p) | Out-Null
  [IO.File]::WriteAllText($p, $content, [Text.UTF8Encoding]::new($false))
}
function ReadOrNull([string]$p) {
  if (Test-Path -LiteralPath $p) { return [IO.File]::ReadAllText($p) }
  return $null
}
$restore = Join-Path $PSScriptRoot 'restore_hotfix_backup.ps1'
$ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function New-Case([string]$name) {
  $root = Join-Path $env:TEMP ('hfroll-' + $name + '-' + [guid]::NewGuid().ToString('N'))
  $script:roots += $root
  $ws     = Join-Path $root 'ws'
  $backup = Join-Path $root 'ws\_geo-hotfix-backup\case'
  New-Item -ItemType Directory -Force $backup | Out-Null
  return @{ root = $root; ws = $ws; backup = $backup }
}
function Run-Restore([hashtable]$c, [string[]]$extra) {
  $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $restore, '-WsRoot', $c.ws, '-PlanFile', (Join-Path $c.backup 'rollback-plan.json'))
  if ($extra) { $argv += $extra }
  $r = & $ps51 @argv 2>&1
  return @{ code = $LASTEXITCODE; out = ($r | Out-String) }
}
# 1112: no -WsRoot at all. The script must derive the root from -PlanFile alone, so a
# manual rollback on a renamed machine never writes into the old hardcoded directory.
function Run-Restore-NoRoot([hashtable]$c) {
  $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $restore, '-PlanFile', (Join-Path $c.backup 'rollback-plan.json'))
  $r = & $ps51 @argv 2>&1
  return @{ code = $LASTEXITCODE; out = ($r | Out-String) }
}
function Write-Plan([hashtable]$c, [object[]]$entries) {
  Put (Join-Path $c.backup 'rollback-plan.json') (@{ entries = $entries } | ConvertTo-Json -Depth 4)
}

# --- scenario A: restore + remove + keep failed copies -------------------------
$c = New-Case 'a'
Put (Join-Path $c.ws 'a\one.txt') 'NEW-BROKEN'
Put (Join-Path $c.backup 'a\one.txt') 'OLD-GOOD'
Put (Join-Path $c.ws 'b\two.txt') 'NEW-BROKEN-2'
Write-Plan $c @(@{ rel = 'a/one.txt'; kind = 'overwritten' }, @{ rel = 'b/two.txt'; kind = 'created' })
$r = Run-Restore $c @()
Check ($r.code -eq 0) 'A exit 0' $r.out
Check ((ReadOrNull (Join-Path $c.ws 'a\one.txt')) -eq 'OLD-GOOD') 'A overwritten file restored byte-identical' (ReadOrNull (Join-Path $c.ws 'a\one.txt'))
Check ((ReadOrNull (Join-Path $c.ws 'b\two.txt')) -eq $null) 'A created file removed'
Check ((ReadOrNull (Join-Path $c.backup '_rejected-new\a\one.txt')) -eq 'NEW-BROKEN') 'A failed new copy kept (overwritten)'
Check ((ReadOrNull (Join-Path $c.backup '_rejected-new\b\two.txt')) -eq 'NEW-BROKEN-2') 'A failed new copy kept (created)'
Check ($r.out -match 'restored=1 removed=1') 'A counts reported' $r.out

# --- scenario B: missing backup copy fails loud --------------------------------
$c = New-Case 'b'
Put (Join-Path $c.ws 'c\three.txt') 'NEW-BROKEN'
Write-Plan $c @(@{ rel = 'c/three.txt'; kind = 'overwritten' })
$r = Run-Restore $c @()
Check ($r.code -eq 1) 'B exit 1 when a backup copy is missing' $r.out
Check ($r.out -match 'backup missing') 'B names the missing backup' $r.out
Check ((ReadOrNull (Join-Path $c.ws 'c\three.txt')) -eq 'NEW-BROKEN') 'B leaves the file alone when it cannot restore'

# --- scenario C: -DryRun changes nothing ---------------------------------------
$c = New-Case 'c'
Put (Join-Path $c.ws 'a\one.txt') 'NEW-BROKEN'
Put (Join-Path $c.backup 'a\one.txt') 'OLD-GOOD'
Write-Plan $c @(@{ rel = 'a/one.txt'; kind = 'overwritten' })
$r = Run-Restore $c @('-DryRun')
Check ($r.code -eq 0) 'C exit 0' $r.out
Check ((ReadOrNull (Join-Path $c.ws 'a\one.txt')) -eq 'NEW-BROKEN') 'C -DryRun leaves the failed copy in place'
Check ($r.out -match 'DRY RUN') 'C says DRY RUN' $r.out

# --- scenario D: no plan file = nothing was written ----------------------------
$c = New-Case 'd'
$r = Run-Restore $c @()
Check ($r.code -eq 0) 'D exit 0 with no plan file' $r.out
Check ($r.out -match 'nothing to roll back') 'D explains itself' $r.out

# --- scenario E: no -WsRoot, root derived from -PlanFile (1112 rename fix) -----
$c = New-Case 'e'
# Test-Ws needs the puller as proof that the derived path really is a workspace.
Put (Join-Path $c.ws 'publish-pipeline\scripts\pull_geo_hotfix.ps1') '# marker'
Put (Join-Path $c.ws 'a\one.txt') 'NEW-BROKEN'
Put (Join-Path $c.backup 'a\one.txt') 'OLD-GOOD'
Write-Plan $c @(@{ rel = 'a/one.txt'; kind = 'overwritten' })
$r = Run-Restore-NoRoot $c
Check ($r.code -eq 0) 'E exit 0 without -WsRoot' $r.out
Check ((ReadOrNull (Join-Path $c.ws 'a\one.txt')) -eq 'OLD-GOOD') 'E restores into the derived workspace' (ReadOrNull (Join-Path $c.ws 'a\one.txt'))
Check ($r.out -match 'restored=1') 'E counts the restore' $r.out

foreach ($d in $script:roots) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue }
Write-Host ('test_pull_geo_hotfix_rollback: ' + ($script:total - $script:fail) + '/' + $script:total + ' passed')
if ($script:fail) { exit 1 }
exit 0
