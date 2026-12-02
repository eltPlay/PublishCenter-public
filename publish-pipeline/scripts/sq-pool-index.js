#!/usr/bin/env node
// sq-pool-index.js —— 顺企存量稿池索引（1104 B 形态：存量轻改写的选稿面）。
//
// 扫 产物库/文档 里首发日期在 [今天-days-back, 今天-min-age-days] 的顺企稿（隔两天复用 + 别拿太老的），
// 校验图引用在现图库（企业配图/示例企业A/，.png→.jpg 兜底——11-02 瘦身改过扩展名），
// 输出 临时文件/sq-pool-index.json：agent 改写补缺口时从这里选题。
//
// 识别顺企稿的两种命名法（1105）：文件名含「顺企网」（示例企业A）或 frontmatter `platform: 顺企网`（示例企业D）。
// 排除：链接汇总/运行记录、文件名含「试发」的（早期测试稿）、frontmatter 缺 enterprise/images 的。
// 用法：node publish-pipeline/scripts/sq-pool-index.js [--days-back 14] [--min-age-days 2]
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC = path.join(ROOT, '产物库', '文档');
const SHARED_IMG = path.join(ROOT, '企业配图', '示例企业A');   // imageLibOf 共享库（示例企业A系）
const OUT = path.join(ROOT, '临时文件', 'sq-pool-index.json');

// 图存在判据：共享库（imageLibOf）与企业自有库 任一有即算在库——示例企业A系的稿引共享库图，
// 但 企业配图/<账号>/ 目录也可能存在（放子集），单根校验会大面积误判。
function imgRootsFor(ent) {
  const roots = [SHARED_IMG];
  const own = path.join(ROOT, '企业配图', ent);
  if (own !== SHARED_IMG && fs.existsSync(own)) roots.push(own);
  return roots;
}

function argN(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : def;
}
const DAYS_BACK = argN('--days-back', 14);
const MIN_AGE = argN('--min-age-days', 2);

function dayStr(d) {
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
const today = new Date();
const oldest = dayStr(new Date(today.getTime() - DAYS_BACK * 86400000));
const newest = dayStr(new Date(today.getTime() - MIN_AGE * 86400000));

function parseFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return fm;
}

function imgsOk(field, imgRoots) {
  if (!field) return 0;
  const list = String(field).split(',').map(s => s.trim()).filter(Boolean);
  if (list.length < 3) return 0;
  const has = (rel) => imgRoots.some(r => fs.existsSync(path.join(r, rel)))
    || (/\.png$/i.test(rel) && imgRoots.some(r => fs.existsSync(path.join(r, rel.replace(/\.png$/i, '.jpg')))));
  for (const rel of list) {
    if (!has(rel)) return 0;
  }
  return list.length;
}

// 同标题只留首发（最早日期）
const byTitle = new Map();
let scanned = 0, usable = 0;
for (const f of fs.readdirSync(DOC)) {
  if (!/\.md$/.test(f)) continue;
  if (/链接汇总|试发|运行记录/.test(f)) continue;
  const dayM = f.match(/(2026\d{4})\.md$/);
  if (!dayM) continue;
  const day = dayM[1];
  if (day < oldest || day > newest) continue;
  // 顺企稿的两种命名法：示例企业A把「顺企网」写进文件名；示例企业D文件名只有标题，
  // 平台落在 frontmatter 的 platform —— 只看文件名会把示例企业D整池漏掉（1105 实测 scanned=3）。
  const fm = parseFrontmatter(fs.readFileSync(path.join(DOC, f), 'utf8'));
  if (!fm) continue;
  const isShunqi = /顺企/.test(f) || /顺企/.test(String(fm.platform || ''));
  if (!isShunqi) continue;
  scanned++;
  if (!fm.enterprise || !fm.title) continue;
  const n = imgsOk(fm.images, imgRootsFor(String(fm.enterprise)));
  if (!n) continue;
  const title = String(fm.title);
  const prev = byTitle.get(title);
  if (!prev || day < prev.day) byTitle.set(title, { day, file: f, ent: fm.enterprise, type: fm.shunqiType || 'news', imgs: n });
  usable++;
}

const items = [...byTitle.values()].sort((a, b) => a.day < b.day ? -1 : 1);
const byEnt = {};
for (const it of items) byEnt[it.ent] = (byEnt[it.ent] || 0) + 1;
fs.writeFileSync(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), window: [oldest, newest], total: items.length, byEnt, items }, null, 1), 'utf8');
console.log('POOL scanned=' + scanned + ' usable=' + usable + ' unique=' + items.length);
console.log('BY_ENT=' + JSON.stringify(byEnt));
console.log('OUT=' + OUT);
