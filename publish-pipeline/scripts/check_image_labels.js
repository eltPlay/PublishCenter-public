#!/usr/bin/env node
'use strict';
/**
 * 配图标签覆盖率门禁（1106）
 * 目的：候选目录里的每一张图都必须在 配图标签.json 的 images 里有登记；
 *       未登记＝标签匹配看不见它、显式引用时也没有品类判据（静默放行），
 *       混图审计就是靠这一条才漏掉了示例企业C 06/07。
 * 1106 追加：`-专属-`/`-AI-` 图若 tags 里带业态词，note 必须含「画面」二字（写清画面里
 *       真实存在的空间）——治「按标题挂业态词」：为某篇标题生成的图，标题词≠画面词
 *       （酒店会所标题配出会议室画面、医美手术室挂上厂房桶的"洁净区"）。黄灯点名。
 * 口径：候选面＝企业配图/<企业>/ 下所有图片，减去「忽略目录」里的存档/副本；
 *       敏感件（证照/资质/Logo）应当登记为 banned:true，而不是不登记。
 * 用法：node publish-pipeline/scripts/check_image_labels.js [--strict] [--json]
 *       默认只报黄（exit 0）；--strict 有未登记即 exit 1（拟挂 selfcheck 用）。
 */
const fs = require('fs');
const path = require('path');
const { SECTOR_BUCKETS } = require('../lib/image-match');
const SECTOR_WORDS = new Set([].concat(...SECTOR_BUCKETS));

const WS_ROOT = path.resolve(__dirname, '..', '..');
const IMG_ROOT = path.join(WS_ROOT, '企业配图');
const ENT_REGISTRY = path.join(WS_ROOT, 'publish-pipeline', 'auth-manager', 'enterprises.json');
const EXTS = /\.(jpe?g|png|webp)$/i;

/**
 * 扫描面＝企业注册表的 list（1101 修）。
 * 改前扫 `企业配图/` 下所有目录，于是测试夹具（测试banned门/测试审核企业/测试子目录图，
 * 由 test-image-match.js 与 test-image-policy.js 每次运行创建）被当成真实企业审计，
 * 而夹具清理又被宿主的 safe-delete shim 按「单轮删除量」拦下 ⇒ 门禁常年判红、
 * 红在没人该修的地方（1130 实测两个夹具 16 条「坏记录」全是夹具自己）。
 * 注册表读不到时退回全目录扫描（fail-safe：宁可多扫，不能因注册表损坏而放行）。
 */
function scanTargets() {
  let registered = null;
  try {
    const reg = JSON.parse(fs.readFileSync(ENT_REGISTRY, 'utf8'));
    if (Array.isArray(reg.list) && reg.list.length) registered = reg.list;
  } catch (e) { /* 退回全扫 */ }
  const dirs = fs.readdirSync(IMG_ROOT).filter((d) => {
    try { return fs.statSync(path.join(IMG_ROOT, d)).isDirectory(); } catch (e) { return false; }
  });
  if (!registered) return { ents: dirs, unregistered: [], fallback: true };
  return {
    ents: dirs.filter((d) => registered.includes(d)),
    unregistered: dirs.filter((d) => !registered.includes(d)),
    fallback: false,
  };
}

function walk(dir, base, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (EXTS.test(e.name)) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
}

function underAny(rel, prefixes) {
  return prefixes.some((p) => rel === p || rel.startsWith(p.replace(/\/$/, '') + '/'));
}

function auditEnterprise(ent) {
  const dir = path.join(IMG_ROOT, ent);
  const labelPath = path.join(dir, '配图标签.json');
  if (!fs.existsSync(labelPath)) return { ent, skip: '无配图标签.json' };
  let j;
  try { j = JSON.parse(fs.readFileSync(labelPath, 'utf8')); }
  catch (e) { return { ent, error: '标签表不是合法 JSON: ' + e.message }; }
  const images = j.images || null;
  if (!images) return { ent, skip: '标签表无 images 段' };
  const cat = (j['配图品类'] && typeof j['配图品类'] === 'object') ? j['配图品类'] : {};
  const dirCat = (cat['目录品类'] && typeof cat['目录品类'] === 'object') ? cat['目录品类'] : {};
  const fileCat = (cat['文件品类'] && typeof cat['文件品类'] === 'object') ? cat['文件品类'] : {};
  const files = [];
  walk(dir, dir, files);
  // 目录级模型（示例企业C）：images 为空、品类按子目录登记；未登记＝目录与文件都不在表里
  if (!Object.keys(images).length) {
    if (!Object.keys(dirCat).length) return { ent, skip: 'images 为空且无目录品类' };
    const ignore = [].concat(Array.isArray(cat['忽略目录']) ? cat['忽略目录'] : [],
      Array.isArray(j['忽略目录']) ? j['忽略目录'] : []);
    const auto = (j['自动选图'] && typeof j['自动选图'] === 'object') ? j['自动选图'] : {};
    const stopped = Array.isArray(auto['停用文件']) ? auto['停用文件'].map(String) : [];
    const dirKeys = Object.keys(dirCat);
    const fileKeys = Object.keys(fileCat);
    // 忽略/文件键可能相对企业根，也可能相对「自动选图.图库根」，两种都认
    const isIgnored = (rel) => ignore.some((p) => {
      const q = String(p).replace(/\/$/, '');
      return rel === q || rel.startsWith(q + '/') || rel.split('/').slice(0, -1).includes(q);
    });
    const isStopped = (rel) => stopped.some((s) => rel === s || rel.endsWith('/' + s));
    const hasFileKey = (rel) => fileKeys.some((k) => rel === k || rel.endsWith('/' + k));
    const candidate = files.filter((r) => !isIgnored(r));
    const unregistered = candidate.filter((rel) => {
      if (hasFileKey(rel) || isStopped(rel)) return false;
      return !rel.split('/').slice(0, -1).some((s) => dirKeys.includes(s));
    });
    const missing = [];
    for (const d of dirKeys) {
      if (!files.some((rel) => rel.split('/').slice(0, -1).includes(d))) missing.push('目录:' + d);
    }
    for (const f of fileKeys) {
      if (!files.some((rel) => rel === f || rel.endsWith('/' + f))) missing.push(f);
    }
    const badRec = dirKeys.filter((d) => !dirCat[d] || typeof dirCat[d] !== 'string').map((d) => '目录:' + d);
    return { ent, mode: '目录级', candidate: candidate.length, registered: dirKeys.length + fileKeys.length,
      unregistered, missing, badRec, ignore };
  }
  const ignore = Array.isArray(j['忽略目录']) ? j['忽略目录'] : [];
  const keys = new Set(Object.keys(images));
  const missing = [];
  const unregistered = [];
  const badRec = [];
  // 1106 画面业态纪律：专属/AI 图的 note 必须含「画面」二字（写清画面里真实存在的空间），
  //   否则「按标题挂业态词」的错标无从暴露（同日三起事故同源）。黄灯点名，不拦批次。
  const noScene = [];
  for (const rel of files) {
    if (underAny(rel, ignore)) continue;
    if (!keys.has(path.basename(rel))) unregistered.push(rel);
  }
  for (const [name, rec] of Object.entries(images)) {
    if (!files.includes(name) && !files.some((r) => path.basename(r) === name)) missing.push(name);
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.tags) || typeof rec.banned !== 'boolean') {
      badRec.push(name);
      continue;
    }
    const bn = path.basename(String(name));
    const isSpecial = bn.includes('-专属-') || bn.includes('-AI-');
    const hasSectorTag = Array.isArray(rec.tags) && rec.tags.some((t) => SECTOR_WORDS.has(String(t)));
    if (isSpecial && hasSectorTag && !String(rec.note || '').includes('画面')) noScene.push(bn);
  }
  return { ent, candidate: files.filter((r) => !underAny(r, ignore)).length,
    registered: keys.size, unregistered, missing, badRec, noScene, ignore };
}

function main() {
  const strict = process.argv.includes('--strict');
  const asJson = process.argv.includes('--json');
  const { ents, unregistered, fallback } = scanTargets();
  const rows = ents.map(auditEnterprise);
  if (asJson) { console.log(JSON.stringify(rows, null, 2)); }
  else {
    console.log('配图标签覆盖率｜企业配图/' + (strict ? '（strict）' : ''));
    for (const r of rows) {
      if (r.skip) { console.log(`  - ${r.ent}：跳过（${r.skip}）`); continue; }
      if (r.error) { console.log(`  ✗ ${r.ent}：${r.error}`); continue; }
      const flag = (r.unregistered.length || r.missing.length || r.badRec.length || (r.noScene || []).length) ? '✗' : '✓';
      const mode = r.mode ? r.mode + '｜' : '';
      console.log(`  ${flag} ${r.ent}：${mode}候选 ${r.candidate}｜已登记 ${r.registered}｜未登记 ${r.unregistered.length}｜标签指向不存在 ${r.missing.length}｜坏记录 ${r.badRec.length}｜缺画面描述 ${(r.noScene || []).length}`);
      if (r.unregistered.length) console.log('      未登记：' + r.unregistered.slice(0, 8).join(', ') + (r.unregistered.length > 8 ? ' …' : ''));
      if (r.missing.length) console.log('      不存在：' + r.missing.slice(0, 8).join(', ') + (r.missing.length > 8 ? ' …' : ''));
      if (r.badRec.length) console.log('      坏记录：' + r.badRec.slice(0, 8).join(', '));
      if ((r.noScene || []).length) console.log('      缺画面描述（专属/AI 图 note 须写「画面…」）：' + r.noScene.slice(0, 8).join(', ') + (r.noScene.length > 8 ? ' …' : ''));
    }
  }
  const hard = rows.some((r) => !r.skip && (r.missing.length || r.badRec.length));
  // 未注册目录：`测试*` 是单元测试夹具（每次跑测试都重建，清理被宿主 safe-delete 拦），
  // 只作提示不判负；非测试类目录则报黄——新企业建了图库却忘了登记，发稿时取不到图。
  const fixtures = unregistered.filter((d) => d.startsWith('测试'));
  // `_` 开头＝内部/隔离位（如 `_隔离-示例企业C人脸-20261120`），按目录命名约定它不是企业，静默跳过。
  const unknown = unregistered.filter((d) => !d.startsWith('测试') && !d.startsWith('_'));
  const soft = rows.some((r) => !r.skip && (r.unregistered.length || (r.noScene || []).length))
    || unknown.length > 0;
  if (hard) {
    if (!asJson) console.log('❌ 有标签指向不存在的文件或记录结构不合规（硬错，始终退 1）');
    process.exit(1);
  }
  if (soft) {
    if (!asJson) {
      if (unknown.length) console.log('⚠ 企业配图/ 下有未注册目录（不是发布对象，未审计）：' + unknown.join('、') + ' —— 若是新企业，请登记进 publish-pipeline\\auth-manager\\enterprises.json 的 list');
      console.log(strict ? '❌ strict：仍有未登记图或缺画面描述的专属/AI 图' : '⚠ 有未登记图或专属/AI 图缺「画面」描述（黄灯；--strict 会退 1）');
    }
    process.exit(strict ? 1 : 0);
  }
  if (!asJson) {
    if (fixtures.length) console.log('  （另跳过 ' + fixtures.length + ' 个测试夹具目录：' + fixtures.join('、') + '；它们不在企业注册表内）');
    if (fallback) console.log('  ⚠ 企业注册表读不到，本次为全目录扫描（fail-safe）');
    console.log('✅ 全部候选图已登记');
  }
  process.exit(0);
}

main();
