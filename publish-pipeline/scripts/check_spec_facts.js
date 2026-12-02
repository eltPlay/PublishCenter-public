#!/usr/bin/env node
// check_spec_facts.js —— 写法册「六、各平台硬性规格与机器校验一览」表 vs md2batch.py 的 PLATFORM_LIMITS
//
// 为什么要有这道门（1126）：
//   同一个规格（小红书标题 20 / 正文 1000 等）在 2.2 表一、2.2 表二、3.x 小节、六节表、
//   md2batch.py 的 PLATFORM_LIMITS、check_draft_spec.py 的 CHARS 里各存一份，全靠人同步。
//   值目前一致，但只靠 check_doc_refs 的 3 个探针，改一处忘一处不会响。
//   本脚本钉住最直接的一对：**六节表自称「机器校验的阈值」，就必须等于机器实现的值**。
//
// 判据方向（关键）：阈值**不写在脚本里**，全部从 PLATFORM_LIMITS 读出来，再去六节表找
//   「标题 ≤20 字」这类片段；找不到＝文档与代码不一致（或文档句式漂到无法解析）。
//   MAP 只写「文档平台名 ↔ 代码 key」的映射，NO_LIMITS 只登记明确不设阈值的行。
//   新增阈值平台：加 MAP 一行 + 在 fragments() 加该平台的句式模板（数字仍从代码取）。
//
// --selftest：6 个变体，证明每个判据都能红（不跑的检查不是检查）。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MASTER = path.join(ROOT, '规范', '各平台写法规范.md');
const LIMITS = path.join(ROOT, 'publish-pipeline', 'scripts', 'md2batch.py');

const SECTION = '## 六、各平台硬性规格与机器校验一览';

// 六节表里明确「不设阈值 / 非字数」的行：不参与「文档有、代码无」的反向判负。
// 知乎有 1800 下限，但走 zhihu_ai_trace_check（不在 PLATFORM_LIMITS），由 1z 单独钉。
const NO_LIMITS = new Set(['知乎', '一点号', '今日头条', '全平台']);

// 文档平台名 ↔ PLATFORM_LIMITS key（只写映射，不写数字）
const MAP = [
  { doc: '百家号', key: 'baijiahao' },
  { doc: '网易号', key: 'netease' },
  { doc: '小红书', key: 'xiaohongshu' },
  { doc: '抖音图文', key: 'douyin' },
  { doc: '快手图文', key: 'kuaishou' },
  { doc: '视频号图文', key: 'channels' },
  { doc: '微博', key: 'weibo' },
];

function parseLimits(src) {
  const start = src.indexOf('PLATFORM_LIMITS = {');
  if (start < 0) throw new Error('md2batch.py 找不到 PLATFORM_LIMITS');
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error('PLATFORM_LIMITS 块没有闭合');
  const body = src.slice(start, end);
  const out = {};
  for (const m of body.matchAll(/"([a-z0-9_]+)":\s*\{([^}]*)\}/g)) {
    const key = m[1];
    const inner = m[2];
    const num = (name) => {
      const r = new RegExp('"?' + name + '"?\\s*:\\s*(\\d+)').exec(inner);
      return r ? Number(r[1]) : null;
    };
    out[key] = {
      title_min: num('title_min'),
      title_max: num('title_max'),
      body_max: num('body_max'),
      body_safe: num('body_safe'),
    };
  }
  return out;
}

function sectionBlock(md) {
  const i = md.indexOf(SECTION);
  if (i < 0) throw new Error('写法册找不到六节标题「' + SECTION + '」');
  const rest = md.slice(i + SECTION.length);
  const j = rest.indexOf('\n## ');
  return j < 0 ? rest : rest.slice(0, j);
}

function parseTable(block) {
  const rows = [];
  for (const line of block.split(/\r?\n/)) {
    if (!/^\|/.test(line)) continue;
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 4) continue;
    const name = cells[1];
    if (!name || name === '平台' || /^:?-+:?$/.test(name)) continue;
    rows.push({ name, rule: cells[2] });
  }
  return rows;
}

// 每个平台在文档里必须出现的片段；数字全部来自 PLATFORM_LIMITS
function fragments(doc, lim) {
  switch (doc) {
    case '百家号':
      return ['标题 ' + lim.title_min + '–' + lim.title_max + ' 字'];
    case '网易号':
      return ['标题 ≥' + lim.title_min + ' 字', '不以句号结尾', '无 emoji'];
    case '小红书':
      return ['标题 ≤' + lim.title_max + ' 字', '正文 ≤' + lim.body_max + ' 字'];
    case '抖音图文':
      return ['标题 ≤' + lim.title_max + ' 字', '正文 ≤' + lim.body_max + ' 字'];
    case '快手图文':
      return ['标题×2+正文 ≤' + lim.body_max, '超 ' + lim.body_safe + ' 报 warn'];
    case '视频号图文':
      return ['标题 ≤' + lim.title_max + ' 字', '描述 ≤' + lim.body_max + ' 字符'];
    case '微博':
      return ['正文 ≤' + lim.body_max + ' 字'];
    default:
      return [];
  }
}

function check(limitsSrc, md) {
  const problems = [];
  const lim = parseLimits(limitsSrc);
  const rows = parseTable(sectionBlock(md));
  const byName = new Map(rows.map((r) => [r.name, r]));

  for (const { doc, key } of MAP) {
    const l = lim[key];
    if (!l) {
      problems.push('PLATFORM_LIMITS 缺 ' + key + '（六节表「' + doc + '」行要求有阈值）');
      continue;
    }
    const row = byName.get(doc);
    if (!row) {
      problems.push('六节表缺「' + doc + '」行');
      continue;
    }
    for (const frag of fragments(doc, l)) {
      if (!row.rule.includes(frag)) {
        problems.push('「' + doc + '」行缺「' + frag + '」（PLATFORM_LIMITS 现值 ' + JSON.stringify(l) + '）');
      }
    }
  }

  for (const key of Object.keys(lim)) {
    if (!MAP.some((m) => m.key === key)) {
      problems.push('PLATFORM_LIMITS 新增 ' + key + '，六节表与 MAP 都未登记');
    }
  }
  for (const row of rows) {
    if (NO_LIMITS.has(row.name)) continue;
    if (!MAP.some((m) => m.doc === row.name)) {
      problems.push('六节表新增「' + row.name + '」行：是阈值平台就加 MAP 一行 + fragments 模板；不校就加 NO_LIMITS 白名单');
    }
  }
  return { problems, lim, rows };
}

function readReal() {
  return {
    limits: fs.readFileSync(LIMITS, 'utf8'),
    md: fs.readFileSync(MASTER, 'utf8'),
  };
}

function patchLimits(src, key, fn) {
  const startKey = '"' + key + '": {';
  const i = src.indexOf(startKey);
  if (i < 0) throw new Error('selftest: 找不到 ' + key);
  const end = src.indexOf('}', i);
  const block = src.slice(i, end + 1);
  const next = fn(block);
  if (next === block) throw new Error('selftest: ' + key + ' 变体没有改动');
  return src.slice(0, i) + next + src.slice(end + 1);
}

function addTopLevelKey(src, line) {
  const start = src.indexOf('PLATFORM_LIMITS = {');
  const end = src.indexOf('\n}', start);
  if (start < 0 || end < 0) throw new Error('selftest: PLATFORM_LIMITS 块定位失败');
  return src.slice(0, end) + '\n    ' + line + ',' + src.slice(end);
}

function patchSection(md, fn) {
  const i = md.indexOf(SECTION);
  const rest = md.slice(i + SECTION.length);
  const j = rest.indexOf('\n## ');
  const block = j < 0 ? rest : rest.slice(0, j);
  const next = fn(block);
  if (next === block) throw new Error('selftest: 六节变体没有改动');
  return md.slice(0, i + SECTION.length) + next + (j < 0 ? '' : rest.slice(j));
}

function runSelftest() {
  const base = readReal();
  const results = [];
  const t = (name, limitsSrc, md, wantRed) => {
    const { problems } = check(limitsSrc, md);
    const red = problems.length > 0;
    results.push({ name, ok: red === wantRed, detail: problems[0] || '' });
  };

  // 1) 干净副本必须绿
  t('干净副本必须绿', base.limits, base.md, false);

  // 2) 代码改值、文档没改 → 红
  t('小红书 body_max 1000→1200 必须红', patchLimits(base.limits, 'xiaohongshu', (b) => b.replace('"body_max": 1000', '"body_max": 1200')), base.md, true);

  // 3) 文档改值、代码没改 → 红
  t('微博文档 2000→2200 必须红', base.limits, patchSection(base.md, (b) => b.replace('正文 ≤2000 字', '正文 ≤2200 字')), true);

  // 4) 文档删掉一行 → 红
  t('六节表删抖音行必须红', base.limits, patchSection(base.md, (b) => b.replace(/^\| 抖音图文 \|.*(?:\r?\n)/m, '')), true);

  // 5) 代码新增 key、文档没登记 → 红（插在 PLATFORM_LIMITS 顶层，不能塞进已有条目）
  t('PLATFORM_LIMITS 新增 fake 必须红', addTopLevelKey(base.limits, '"fake": { "body_max": 999, "src": "selftest" }'), base.md, true);

  // 6) 文档新增平台、代码没登记 → 红
  t('六节表新增假平台必须红', base.limits, patchSection(base.md, (b) => b + '\n| 假平台 | 正文 ≤100 字 | 测试 |\n'), true);

  let pass = 0;
  console.log('===== check_spec_facts 正反双向自测 =====');
  for (const r of results) {
    console.log('  ' + (r.ok ? '✅' : '❌') + ' ' + r.name + (r.ok ? '' : ' → 实际' + (r.detail ? '：' + r.detail : '未报红')));
    if (r.ok) pass++;
  }
  console.log('自测：' + pass + '/' + results.length);
  process.exit(pass === results.length ? 0 : 1);
}

function main() {
  if (process.argv.includes('--selftest')) return runSelftest();

  const { limits, md } = readReal();
  const { problems, lim, rows } = check(limits, md);
  console.log('===== 写法册阈值 vs 机器实现（check_spec_facts）=====');
  console.log('六节表 ' + rows.length + ' 行（其中阈值平台 ' + MAP.length + ' 个）；PLATFORM_LIMITS ' + Object.keys(lim).length + ' 条');
  if (problems.length) {
    for (const p of problems) console.log('❌ ' + p);
    console.log('\n判负：文档阈值与机器实现不一致。改法＝先定哪个是真值（一般以 md2batch.py 为准），再同步另一侧；' +
      '新增阈值平台＝MAP 加一行 + fragments 加句式模板；不校的平台加 NO_LIMITS 白名单。');
    process.exit(1);
  }
  for (const { doc, key } of MAP) console.log('✅ ' + doc + '（' + key + '）：' + JSON.stringify(lim[key]));
  console.log('OK：' + MAP.length + '/' + MAP.length + ' 一致');
}

main();