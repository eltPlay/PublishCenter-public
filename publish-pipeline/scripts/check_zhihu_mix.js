#!/usr/bin/env node
'use strict';
// check_zhihu_mix.js —— 1126 用户定「后续各企业发布知乎平台规则＝1 篇专栏 + 1 篇回答」的机器门。
//
// 为什么单独一个门：专栏走 index.js / platforms/zhihu.v4.js（落 progress.json，url=zhuanlan.zhihu.com/p/…），
// 回答走 zhihu-answer.js（落 out/zhihu-answer-feed.jsonl，url=…/question/<qid>/answer/<aid>）。
// 两条通道、两个台账，任何一个只发了一半就必须被发现——纯文本规则在批量里会被漏掉（元规则）。
//
// 用法：
//   node check_zhihu_mix.js <企业> [YYYY-MM-DD] [--json]
//   node check_zhihu_mix.js --selftest          # 纯函数正反例，不碰文件
// 退出码：0＝配比合规（1专栏+1回答）；1＝不合规（打印改法）；2＝数据读不到（fail-closed）。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const ANSWER_FEED = path.join(ROOT, 'publish-pipeline', 'out', 'zhihu-answer-feed.jsonl');

function localDay() { return new Date().toLocaleDateString('sv-SE'); }
function isColumn(url) { return /zhuanlan\.zhihu\.com\/p\/\d+/.test(String(url || '')); }
function isAnswer(url) { return /zhihu\.com\/question\/\d+\/answer\/\d+/.test(String(url || '')); }
function dayOfTs(ts) { return new Date(Number(ts)).toLocaleDateString('sv-SE'); }

// 纯函数：从 progress + feed 抽某企业某日的专栏/回答条数。
// progress key 形如「企业:<id>:zhihu」；只数 done 且 url 是专栏形态的。
function countFor(progress, feedLines, ent, date) {
  let columns = [], answers = [];
  for (const [key, rec] of Object.entries(progress || {})) {
    if (!key.endsWith(':zhihu') || !key.startsWith(ent + ':')) continue;
    if (!rec || rec.status !== 'done' || !isColumn(rec.url)) continue;
    const d = rec.ts ? dayOfTs(rec.ts) : '';
    if (d === date) columns.push(rec.url);
  }
  for (const line of String(feedLines || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch (e) { continue; }
    if (r.ent !== ent || r.platform !== 'zhihu' || r.kind !== 'answer') continue;
    if ((r.date || dayOfTs(r.ts)) !== date || !isAnswer(r.url)) continue;
    answers.push(r.url);
  }
  return { columns, answers };
}

// 判定：1 专栏 + 1 回答；多了少了都报（用户明确「一篇专栏，一篇回答」）。
function verdict(counts, ent, date) {
  const bad = [];
  if (counts.columns.length !== 1) bad.push(ent + ' ' + date + ' 知乎专栏 ' + counts.columns.length + ' 篇（应 1 篇）');
  if (counts.answers.length !== 1) bad.push(ent + ' ' + date + ' 知乎回答 ' + counts.answers.length + ' 条（应 1 条）');
  return bad;
}

function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => { n++; if (JSON.stringify(got) === JSON.stringify(want)) return; fail++; console.log('  ✗ ' + name + ' 期望 ' + JSON.stringify(want) + ' 实得 ' + JSON.stringify(got)); };
  const TS = Date.parse('2026-11-27T10:00:00Z');
  const col = '示例企业A:x-1:zhihu', other = '示例企业B:x-2:zhihu';
  const prog = {
    [col]: { status: 'done', url: 'https://zhuanlan.zhihu.com/p/123', ts: TS },
    [other]: { status: 'done', url: 'https://zhuanlan.zhihu.com/p/456', ts: TS }
  };
  const feed = JSON.stringify({ ent: '示例企业A', platform: 'zhihu', kind: 'answer', date: '2026-11-27', url: 'https://www.zhihu.com/question/633933836/answer/999', ts: TS }) + '\n'
    + JSON.stringify({ ent: '示例企业B', platform: 'zhihu', kind: 'answer', date: '2026-11-27', url: 'https://www.zhihu.com/question/111/answer/222', ts: TS }) + '\n';
  ok('1专栏+1回答 绿', verdict(countFor(prog, feed, '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27'), []);
  ok('只专栏无回答 红', verdict(countFor(prog, '', '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27').length, 1);
  ok('只回答无专栏 红', verdict(countFor({}, feed, '示例企业A', '2026-11-27'), '示例企业A', '2026-11-27').length, 1);
  ok('跨企业不串号', countFor(prog, feed, '示例企业A', '2026-11-27').columns.length, 1);
  ok('专栏形态识别', isColumn('https://zhuanlan.zhihu.com/p/123'), true);
  ok('回答形态识别', isAnswer('https://www.zhihu.com/question/1/answer/2'), true);
  ok('非当日不算', countFor(prog, feed, '示例企业A', '2026-11-26').columns.length, 0);
  console.log(fail ? 'FAIL ' + fail + '/' + n : 'PASS ' + n + '/' + n);
  process.exit(fail ? 1 : 0);
}

function main() {
  const a = process.argv.slice(2);
  if (a.includes('--selftest')) return selftest();
  const ent = a[0];
  const date = (a[1] && !a[1].startsWith('--')) ? a[1] : localDay();
  const asJson = a.includes('--json');
  if (!ent) { console.error('用法：node check_zhihu_mix.js <企业> [YYYY-MM-DD] [--json] | --selftest'); process.exit(2); }
  let progress;
  try { progress = JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); }
  catch (e) { console.error('progress.json 读不到（fail-closed）：' + e.message); process.exit(2); }
  let feed = '';
  try { feed = fs.readFileSync(ANSWER_FEED, 'utf8'); }
  catch (e) { /* feed 不存在＝当日无回答，按 0 条判红，不当数据错误 */ }
  const counts = countFor(progress, feed, ent, date);
  const bad = verdict(counts, ent, date);
  if (asJson) { console.log(JSON.stringify({ ent, date, columns: counts.columns, answers: counts.answers, bad }, null, 1)); }
  else {
    console.log(ent + ' ' + date + ' 知乎配比：专栏 ' + counts.columns.length + ' / 回答 ' + counts.answers.length + '（应 1/1）');
    if (bad.length) { bad.forEach(b => console.log('  ❌ ' + b)); console.log('  改法：专栏走 index.js 批次；回答走 zhihu-answer.js 并落 out/zhihu-answer-feed.jsonl'); }
    else console.log('  ✅ 配比合规');
  }
  process.exit(bad.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { countFor, verdict, isColumn, isAnswer };
