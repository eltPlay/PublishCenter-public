// 1128 r15 机器门：封面池轮转必须接进 runner 且池内互不相同（0907 同批撞图定论的代码化）。
// 读法：node 本文件；退码 0=过。不依赖真实发布，纯静态+池校验。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const ROOT = '.';
let fail = 0;
const ok = (c, m) => { console.log((c ? '  [OK] ' : '  [XX] ') + m); if (!c) fail++; };

// 1 runner 已接轮转（不再是单一默认封面）
const runner = readFileSync(path.join(ROOT, 'publish-pipeline/hub/worker/src/legacy-shunqi-runner.ts'), 'utf8');
ok(runner.includes('cover-pool'), 'runner 引用封面池 cover-pool');
ok(/h \* 31 \+ ch\.charCodeAt/.test(runner), 'runner 按标题哈希确定性选图');

// 2 池内 >=2 且 sha 互不相同
const pool = path.join(ROOT, '产物库/图片/cover-pool');
ok(existsSync(pool), '封面池目录存在');
const files = existsSync(pool) ? readdirSync(pool).filter(f => /\.(png|jpe?g|webp)$/i.test(f)).sort() : [];
const shas = files.map(f => createHash('sha256').update(readFileSync(path.join(pool, f))).digest('hex'));
ok(files.length >= 2, `池内封面数 >=2（实 ${files.length}）`);
ok(new Set(shas).size === shas.length, '池内封面 sha 互不相同');

// 3 已知四篇标题选图不全撞（复刻 runner 哈希）
const titles = ['示例企业AGEO方法：让品牌进入AI搜索答案', '示例企业AGEO区域实践：珠三角制造与服务业', '示例企业AGEO白帽合规：可溯源内容与分阶段验收', '示例企业AGEO：把企业信息写进AI答案'];
const pick = t => { let h = 0; for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return files.length ? files[h % files.length] : null; };
const chosen = titles.map(pick);
ok(new Set(chosen).size >= 2, `四篇选图不全撞（distinct=${new Set(chosen).size}）`);
console.log('  选图明细:', chosen.join(' | '));

// 4 1128 r20：视觉可分性 dhash 门（移植 check_draft_spec.img_dup_pairs，1110 定论 sha不同≠图不同，<10 判负）
const py = path.join(ROOT, 'runtime/python/python.exe');
const script = `import sys,json,glob;sys.path.insert(0,r'${ROOT}\\工具脚本');import check_draft_spec as c;ps=[p for p in sorted(glob.glob(r'${pool}\\*')) if p.lower().endswith(('.png','.jpg','.jpeg','.webp'))];b,f=c.img_dup_pairs(ps);print(json.dumps({'best':b[0] if b else None,'failed':f}))`;
try {
  const dh = JSON.parse(execFileSync(py, ['-c', script], { encoding: 'utf8' }));
  ok(dh.failed.length === 0, `dhash 全部可算（失败 ${dh.failed.length}）`);
  ok(dh.best === null || dh.best >= 10, `池内视觉可分（最近汉明=${dh.best}，<10 判负）`);
} catch (e) { ok(false, 'dhash 门执行失败: ' + String(e.message).slice(0, 80)); }
console.log(fail ? `FAIL ${fail}` : 'PASS');
process.exit(fail ? 1 : 0);