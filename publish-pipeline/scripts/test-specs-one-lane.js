#!/usr/bin/env node
// test-specs-one-lane.js —— 一书一车道：specs 必须显式跳过 rules 名册（1102 D3）。
//
// 事故：`规范/各平台写法规范.md` 同时被两条车道管理——04:20 rules 快车道下发新版，
// 05:40 specs 又按旧哈希覆盖回旧版（`sync_deploy_share.ps1` 哈希不同即覆盖）。
// 公司机昨天下午改的规则，客户机只有 22 分钟是新的，之后一整天都是旧的，且全程不报错。
//
// 做法：从 `publish_deploy_share.ps1` 里**原样抠出** SPECS-LANE 标记块，在子 PowerShell
// 里用真实工作空间与假树各跑一遍。判据是「同一条规则只出现在一条车道」，不是 grep 某个单词。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-specs-one-lane.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const SRC = path.join(__dirname, 'publish_deploy_share.ps1');
const ROSTER = path.join(WS, 'publish-pipeline', 'rules-bundle.json');
const text = fs.readFileSync(SRC, 'utf8');
const BEGIN = '# === SPECS-LANE-BEGIN ===';
const END = '# === SPECS-LANE-END ===';
const bi = text.indexOf(BEGIN);
const ei = text.indexOf(END);
if (bi < 0 || ei < 0 || ei < bi) {
  console.log('  FAIL 找不到 SPECS-LANE 标记块（脚本结构变了，先更新夹具）');
  process.exit(1);
}
const block = text.slice(bi + BEGIN.length, ei);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'specs-lane-'));
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};

function run(root) {
  const harness = path.join(TMP, 'h-' + Math.random().toString(36).slice(2) + '.ps1');
  const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";   // 反斜杠在单引号里是字面量
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    `$root = ${psQuote(root)}`,
    block,
    'foreach ($f in $specSrc) { Write-Host ("SRC:" + $f.FullName) }',
    'foreach ($r in $specSkipped) { Write-Host ("SKIP:" + $r) }',
    "Write-Host 'REACHED-END'",
    'exit 0',
    ''
  ].join('\r\n');
  fs.writeFileSync(harness, '\ufeff' + ps, 'utf8');
  const env = { ...process.env };
  delete env.PSModulePath;   // 继承 pwsh 的 PSModulePath 会让 5.1 找不到自己的模块
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
    encoding: 'utf8', timeout: 120000, env,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return {
    code: r.status,
    out,
    src: lines.filter((l) => l.startsWith('SRC:')).map((l) => l.slice(4)),
    skip: lines.filter((l) => l.startsWith('SKIP:')).map((l) => l.slice(5)),
  };
}

/** 与脚本同一套 key 规则：相对工作空间根、斜杠归一。 */
function keyOf(root, full) {
  const rel = path.relative(root, full).split(path.sep).join('/');
  return rel;
}

// ---- 1) 真实工作空间：交集必须为空，且规范册那本只出现在一条车道 ----
{
  const roster = JSON.parse(fs.readFileSync(ROSTER, 'utf8')).files.map((x) => x.replace(/\\/g, '/'));
  const r = run(WS);
  ck(r.code === 0, `真实树跑通（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(/REACHED-END/.test(r.out), '真实树走完标记块（没有中途 exit）');
  const srcKeys = r.src.map((p) => keyOf(WS, p));
  const inter = srcKeys.filter((k) => roster.includes(k));
  ck(inter.length === 0, '真实工作空间：specs 与 rules 名册交集为空', '交集=' + inter.join(','));
  const inRoster = roster.includes('规范/各平台写法规范.md');
  const inSpecs = srcKeys.includes('规范/各平台写法规范.md');
  // 不写死「应该在哪条车道」：只钉「恰好一条」。哪天决定反过来，改 JSON 即可，夹具仍成立。
  if (inRoster) {
    ck(r.skip.includes('规范/各平台写法规范.md') && !inSpecs,
      '那本被两条车道抢的规范册在 rules 名册里 ⇒ specs 侧跳过', 'skipped=' + r.skip.join(','));
  } else {
    ck(inSpecs, '名册里没有它 ⇒ specs 照常下发（车道已换，行为跟着名单走）', 'src=' + srcKeys.join(','));
  }
  ck(inRoster !== inSpecs, '`各平台写法规范.md` 恰好只属于一条车道', `rules=${inRoster} specs=${inSpecs}`);
  ck(srcKeys.includes('AGENTS.md'), 'AGENTS.md 仍在 specs 车道（它不在名册里）');
  ck(srcKeys.filter((k) => k.startsWith('规范/')).length > 1,
    '其它规范册没被误伤（跳过是按名册逐件，不是整目录）');
}

// ---- 2) 假树：名册里没列的文件照旧走 specs，列了的逐件跳过 ----
{
  const root = path.join(TMP, 'fake');
  const mk = (rel, body) => {
    const p = path.join(root, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  mk('规范/a.md', '# a');
  mk('规范/b.md', '# b');
  mk('AGENTS.md', '# agents');
  mk('publish-pipeline/rules-bundle.json', JSON.stringify({
    channel: 'rules', files: ['规范/a.md', 'publish-pipeline/cron/x.md'],
  }));
  const r = run(root);
  const src = r.src.map((p) => keyOf(root, p));
  ck(r.code === 0, `假树跑通（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(!src.includes('规范/a.md') && r.skip.includes('规范/a.md'), '名册里的 规范/a.md 被跳过');
  ck(src.includes('规范/b.md'), '名册外的 规范/b.md 照旧下发');
  ck(src.includes('AGENTS.md'), 'AGENTS.md 照旧下发');
}

// ---- 3) 名册里写 AGENTS.md ⇒ 它也属 rules 车道，specs 必须让路 ----
{
  const root = path.join(TMP, 'agents-roster');
  const mk = (rel, body) => {
    const p = path.join(root, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  mk('规范/a.md', '# a');
  mk('AGENTS.md', '# agents');
  mk('publish-pipeline/rules-bundle.json', JSON.stringify({ channel: 'rules', files: ['AGENTS.md'] }));
  const r = run(root);
  const src = r.src.map((p) => keyOf(root, p));
  ck(!src.includes('AGENTS.md') && r.skip.includes('AGENTS.md'), '名册列了 AGENTS.md ⇒ specs 跳过它（路径 key 一致）', `src=${src.join(',')} skip=${r.skip.join(',')}`);
  ck(src.includes('规范/a.md'), '其它文件不受影响');
}

// ---- 4) 名册缺失 ⇒ 拒跑（不许按空名单继续，那等于悄悄恢复双车道） ----
{
  const root = path.join(TMP, 'no-roster');
  fs.mkdirSync(path.join(root, '规范'), { recursive: true });
  fs.writeFileSync(path.join(root, '规范', 'a.md'), '# a');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# agents');
  const r = run(root);
  ck(r.code === 1, `名册缺失 ⇒ 退 1（实到 ${r.code}）`);
  ck(/REFUSED/.test(r.out) && /roster missing/.test(r.out), '名册缺失 ⇒ 打印 REFUSED + roster missing');
  ck(!/REACHED-END/.test(r.out), '名册缺失 ⇒ 不再往下走（不发布半套 specs）');
}

// ---- 5) 名册 0 条 ⇒ 同样拒跑（空名单是故障，不是「今天没规则」） ----
{
  const root = path.join(TMP, 'empty-roster');
  fs.mkdirSync(path.join(root, '规范'), { recursive: true });
  fs.mkdirSync(path.join(root, 'publish-pipeline'), { recursive: true });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# agents');
  fs.writeFileSync(path.join(root, 'publish-pipeline', 'rules-bundle.json'),
    JSON.stringify({ channel: 'rules', files: [] }));
  const r = run(root);
  ck(r.code === 1, `空名册 ⇒ 退 1（实到 ${r.code}）`);
  ck(/REFUSED/.test(r.out) && /0 files/.test(r.out), '空名册 ⇒ 打印 REFUSED + 0 files');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-specs-one-lane：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
