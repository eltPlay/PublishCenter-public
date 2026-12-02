// 1128 r16/r21 机器门：发布预检硬线必须代码化且消费共享唯一正本 platform-rules；edit lane 与适配器换封面函数必须在场。
import { readFileSync } from 'node:fs';
const R = '.\\';
let fail = 0; const ok = (c, m) => { console.log((c ? '  [OK] ' : '  [XX] ') + m); if (!c) fail++; };
const runner = readFileSync(R + 'publish-pipeline/hub/worker/src/legacy-shunqi-runner.ts', 'utf8');
const rules = readFileSync(R + 'publish-pipeline/hub/worker/src/platform-rules.ts', 'utf8');
for (const code of ['TITLE_MISSING', 'TITLE_TOO_LONG', 'CONTENT_TOO_SHORT', 'COVER_MISSING', 'TITLE_PRICE_WORD', 'REDLINE_PHONE', 'REDLINE_CONTACT'])
  ok(rules.includes(code), '共享硬线源 ' + code);
ok(runner.includes('runPreflight'), 'runner 预检消费共享源 runPreflight');
ok(runner.includes('COVER_NOT_ROTATED'), 'runner 封面轮转硬线');
ok(runner.includes("mode === 'edit'"), 'runner edit lane 在场');
const adp = readFileSync(R + 'publish-pipeline/platforms/shunqi.v4.js', 'utf8');
ok(/async function editNewsCover/.test(adp), '适配器 editNewsCover 在场');
ok(/editNewsCover,\n/.test(adp), '适配器导出 editNewsCover');
const wc = readFileSync(R + 'publish-pipeline/hub/api/src/worker-control.ts', 'utf8');
ok(wc.includes("'edit'") && wc.includes('EDIT_ARGS_MISSING'), 'enqueue 支持 edit 且校验 newsId/coverFile');
console.log(fail ? `FAIL ${fail}` : 'PASS'); process.exit(fail ? 1 : 0);