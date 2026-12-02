'use strict';
// test-drift-lane-scope.js -- 1112: the baseline drift gate must judge EXACTLY what is shipped.
//
// WHY: the gate's default roster is the 903-file UPDATE package whitelist, but
// hotfix_publish.ps1 only ships geo-1008 + rules (134 files). Judging the whole update
// roster over-blocks the hotfix lanes, AND misses lane-only files (skip-days.json is in
// geo-1008 but NOT in the update whitelist). --lane-scope fixes both directions.
//
// This fixture builds a throwaway bare repo with two probe files:
//   F1 = in the UPDATE roster only  -> default gate must flag it, lane gate must NOT
//   F2 = in the LANE roster only   -> lane gate must flag it, default gate must NOT
// so a gate that silently reverts to the full roster, or ignores --lane-scope, goes RED.
//
// Usage: node publish-pipeline/scripts/test-drift-lane-scope.js
//        node ... --against <dir-with-pre-change-copies>   (text assertions only; proves RED)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const GATE = path.join(WS, 'publish-pipeline', 'scripts', 'check_customer_baseline_drift.py');
const PUB = path.join(WS, 'publish-pipeline', 'scripts', 'hotfix_publish.ps1');
const MUP = path.join(WS, 'publish-pipeline', 'scripts', 'make_update_package.py');
const PY = path.join(WS, 'runtime', 'python', 'python.exe');
const F1 = 'publish-pipeline/scripts/hotfix_publish.ps1';   // update roster only
const F2 = 'publish-pipeline/skip-days.json';                // lane roster only
let fails = 0, total = 0;

function ck(cond, name, detail) {
  total++;
  if (cond) console.log('  ok   ' + name);
  // 1130：截断从 300 放宽到 4000——300 字符恰好把 Python traceback 的异常行切掉，
  // 报了「behaviour fixture ran」却看不到为什么（排障黑洞）。报错宁可长，不要残。
  else { fails++; console.log('  FAIL ' + name + (detail ? ' -- ' + String(detail).slice(0, 4000) : '')); }
}
function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }

// ---------- 1) wiring assertions (all text, can target a pre-change copy) ----------
const argv = process.argv.slice(2);
const ai = argv.indexOf('--against');
const against = ai >= 0 ? argv[ai + 1] : null;
const gatePath = against ? path.join(against, 'check_customer_baseline_drift.py') : GATE;
const pubPath = against ? path.join(against, 'hotfix_publish.ps1') : PUB;
const gate = read(gatePath), pub = read(pubPath), mup = read(MUP);
ck(gate.includes('def lane_rels_to_ws('), 'gate: lane roster helper exists', gatePath);
ck(gate.includes("'--lane-scope'"), 'gate: --lane-scope flag exists');
ck(gate.includes('lane_rels_to_ws() if a.lane_scope'), 'gate: scope actually switches the roster');
ck(gate.includes("'scope': 'lanes' if a.lane_scope else 'update-package'"), 'gate: json reports the scope');
ck(pub.includes('--strict --lane-scope'), 'publisher: hotfix_publish.ps1 passes --lane-scope', pubPath);
ck(mup.includes("script, '--strict', '--since-days'") && !mup.includes('--lane-scope'),
   'update package: still runs the FULL roster (must not pass --lane-scope)');
if (against) {
  console.log(`\n[against ${against}] ${total - fails}/${total} wiring assertions passed`);
  process.exit(fails === 0 ? 0 : 1);   // pre-change copy MUST fail these
}

// ---------- 2) behaviour: throwaway bare repo ----------
function run(args, opts) {
  const o = opts || {};
  return spawnSync(o.exe || 'git', o.exe ? args : ['-c', 'safe.directory=*', ...args], {
    encoding: 'utf8', input: o.input, timeout: 120000,
    env: Object.assign({}, process.env, o.env || {}),
  });
}
function must(r, label) {
  if (r.status !== 0) throw new Error(label + ': ' + ((r.stderr || '') + (r.stdout || '')).slice(0, 300));
  return (r.stdout || '').trim();
}
function parseJson(raw) {
  const i = raw.indexOf('{');
  if (i < 0) throw new Error('no JSON in gate output: ' + raw.slice(0, 3000));
  return JSON.parse(raw.slice(i));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-lane-'));
const opsRoot = path.join(tmp, 'wbops');
const bare = path.join(opsRoot, 'probe', 'probe.git');   // repos() scans <ops_root>/<machine>/*.git
const idx = path.join(tmp, 'index');
try {
  fs.mkdirSync(opsRoot, { recursive: true });
  must(run(['init', '--bare', bare]), 'git init --bare');
  must(run(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', 'refs/heads/master']), 'symbolic-ref');
  const idxEnv = { GIT_INDEX_FILE: idx };
  const uuid = require('crypto').randomBytes(6).toString('hex');
  for (const rel of [F1, F2]) {
    const content = fs.readFileSync(path.join(WS, rel), 'utf8') + `\n# DRIFT-PROBE-${uuid}-${rel}\n`;
    const sha = must(run(['--git-dir=' + bare, 'hash-object', '-w', '--stdin'], { input: content }), 'hash-object ' + rel);
    must(run(['--git-dir=' + bare, 'update-index', '--add', '--cacheinfo', '100644', sha, rel], { env: idxEnv }), 'update-index ' + rel);
  }
  const tree = must(run(['--git-dir=' + bare, 'write-tree'], { env: idxEnv }), 'write-tree');
  const commitEnv = Object.assign({}, idxEnv, {
    GIT_AUTHOR_NAME: 'probe', GIT_AUTHOR_EMAIL: 'probe@local',
    GIT_COMMITTER_NAME: 'probe', GIT_COMMITTER_EMAIL: 'probe@local',
  });
  const commit = must(run(['--git-dir=' + bare, 'commit-tree', tree, '-m', 'probe'], { env: commitEnv }), 'commit-tree');
  must(run(['--git-dir=' + bare, 'update-ref', 'refs/heads/master', commit]), 'update-ref');

  const base = [GATE, '--ops-root', opsRoot, '--json'];
  const rDef = run(base, { exe: PY });
  const def = parseJson((rDef.stdout || '') + (rDef.stderr || ''));
  const rLane = run(base.concat(['--lane-scope']), { exe: PY });
  const lane = parseJson((rLane.stdout || '') + (rLane.stderr || ''));

  const aheadOf = (o) => (o.machines[0] && o.machines[0].ahead ? o.machines[0].ahead.map((x) => x.path) : []);
  ck(def.scope === 'update-package', 'default scope reports update-package', def.scope);
  ck(lane.scope === 'lanes', '--lane-scope reports lanes', lane.scope);
  ck(def.whitelist_size > lane.whitelist_size,
     'default roster is larger than the lane roster', `${def.whitelist_size} vs ${lane.whitelist_size}`);
  ck(aheadOf(def).includes(F1), 'DEFAULT gate flags the update-only probe file', aheadOf(def).join(','));
  ck(!aheadOf(def).includes(F2), 'DEFAULT gate does not flag the lane-only probe file', aheadOf(def).join(','));
  ck(aheadOf(lane).includes(F2), 'LANE gate flags the lane-only probe file', aheadOf(lane).join(','));
  ck(!aheadOf(lane).includes(F1), 'LANE gate does not flag the update-only probe file', aheadOf(lane).join(','));
  ck(lane.blocking === 1, 'LANE gate blocks exactly the one lane-only drift', lane.blocking);
} catch (e) {
  ck(false, 'behaviour fixture ran', e.message);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* cleanup is best-effort */ }
}
console.log(`\ntest-drift-lane-scope: ${total - fails}/${total} passed`);
process.exit(fails ? 1 : 0);
