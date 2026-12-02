#!/usr/bin/env node
/**
 * scripts/check_hub_test_roster.js —— hub 测试名册门（1130 立）
 *
 * 为什么：hub/api 的测试靠 package.json 的 "test" 脚本逐个列举；新增 test/*.test.ts 若忘登记，
 * 它就成「孤儿测试」——文件在仓里、npm test 永远不跑，绿灯是假的。本门断言双向覆盖：
 *   ① test/ 下每个 *.test.ts 都在 test 脚本里；② test 脚本里每个 test/xxx.test.ts 都真实存在。
 * 用法：node publish-pipeline/scripts/check_hub_test_roster.js [--root <ws>] [--selftest]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const WS = path.resolve(argOf('--root') || path.join(__dirname, '..', '..'));

function roster(root) {
  const apiDir = path.join(root, 'publish-pipeline', 'hub', 'api');
  const pkgPath = path.join(apiDir, 'package.json');
  const problems = [];
  if (!fs.existsSync(pkgPath)) return { problems: ['读不到 hub/api/package.json'], listed: 0, files: 0 };
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const script = String((pkg.scripts && pkg.scripts.test) || '');
  const listed = new Set((script.match(/test\/[A-Za-z0-9._-]+\.test\.ts/g) || []));
  const testDir = path.join(apiDir, 'test');
  const files = fs.existsSync(testDir)
    ? fs.readdirSync(testDir).filter((f) => f.endsWith('.test.ts')).map((f) => 'test/' + f)
    : [];
  for (const f of files) if (!listed.has(f)) problems.push('孤儿测试（在 test/ 但未登记进 npm test）：' + f);
  for (const l of listed) if (!files.includes(l)) problems.push('test 脚本登记了不存在的文件：' + l);
  return { problems, listed: listed.size, files: files.length };
}

if (argv.includes('--selftest')) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-roster-'));
  const mk = (root, script, files) => {
    const api = path.join(root, 'publish-pipeline', 'hub', 'api');
    fs.mkdirSync(path.join(api, 'test'), { recursive: true });
    fs.writeFileSync(path.join(api, 'package.json'), JSON.stringify({ scripts: { test: script } }));
    for (const f of files) fs.writeFileSync(path.join(api, 'test', f), '');
  };
  const good = path.join(tmp, 'good'); const bad = path.join(tmp, 'bad');
  mk(good, 'tsx --test test/a.test.ts test/b.test.ts', ['a.test.ts', 'b.test.ts']);
  mk(bad, 'tsx --test test/a.test.ts', ['a.test.ts', 'orphan.test.ts']);
  const g = roster(good); const b = roster(bad);
  const pass = g.problems.length === 0 && b.problems.length === 1;
  console.log('结果：' + (pass ? 'PASS' : 'FAIL') + '（正例绿=' + (g.problems.length === 0) + '，反例红=' + (b.problems.length === 1) + '）');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(pass ? 0 : 1);
}

const r = roster(WS);
if (r.problems.length) {
  for (const p of r.problems) console.log('⚠ ' + p);
  console.log('hub 测试名册不齐：登记 ' + r.listed + ' / 实际 ' + r.files);
  process.exit(1);
}
console.log('hub 测试名册齐全：登记 ' + r.listed + ' = 实际 ' + r.files);
process.exit(0);