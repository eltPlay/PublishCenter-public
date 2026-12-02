#!/usr/bin/env node
// scripts/zhihu-answer.js —— 知乎「回答」发布（1120 实测打通，UI 自动化）
//
// 为什么要单独一条：知乎的「文章」和「回答」是两种内容，文章没有"问题 id"参数；
//   回答必须挂在问题下。现有 platforms/zhihu.v4.js 只管专栏文章，本脚本补的是：
//   挑一个问题 → 写一条独立成篇的回答 → 末尾可挂已发文章（站内链接）→ 带 AI 声明发布。
//
// 实测判据（1120，示例企业A号）：
//   · 回答编辑器底部有「无声明」选择器，选项含「包含 AI 辅助创作 作者对内容负责」→ 必须选它再发；
//   · 回答里贴 zhuanlan.zhihu.com/p/<id> 会渲染成可点的 <a> 链接（不是卡片）；
//   · 落盘 URL 形如 https://www.zhihu.com/question/<qid>/answer/<aid>，页脚显示声明；
//   · 匿名访问会被知乎安全验证（请登录）挡住 ⇒ 公开可见性只能在登录态实例里核。
//
// 用法（公司机/客户机都能跑；企业要有 zhihu 登录态）：
//   runtime\node\node.exe publish-pipeline\scripts\zhihu-answer.js <企业> --question <id|url> --text <回答.md> [--link <文章url>] [--dry-run] [--json]
//   … --selftest        纯函数自测（不碰浏览器）
//
// 文本文件约定：按空行分段；自动去掉 Markdown 标题井号、加粗星号、图片占位 <!--IMGn-->。
// 发布前请人工审稿：回答必须真的回答该问题，不要复制文章全文（重复内容易降权）。
const path = require('path');
const fs = require('fs');
const { chromium } = require('../lib/wsroot').requirePlaywright();
const ports = require('../auth-manager/ports');
const store = require('../auth-manager/store');
const driver = require('../lib/driver');
const publock = require('../lib/publock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (e) => String((e && e.message) || e || '').split('\n')[0].slice(0, 160);
const norm = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');

/** 问题 id：接受纯数字或 https://www.zhihu.com/question/<id> */
function questionId(v) {
  const s = String(v || '');
  const m = s.match(/question\/(\d+)/) || s.match(/^(\d{4,})$/);
  return m ? m[1] : '';
}

/** Markdown 文本 → 段落数组（去标题井号/加粗/图片占位；按空行分段） */
function toParagraphs(md) {
  return String(md || '')
    .replace(/<!--\s*IMG\d*\s*-->/gi, '')
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/^\s*[-*]\s+/, '').trim())
      .filter(Boolean)
      .join('\n'))
    .filter(Boolean);
}

function busyReason(ent) {
  const dir = store.profileDir(ent, 'zhihu');
  if (driver.isPublishing(dir)) {
    const hb = driver.readPublishing(dir) || {};
    if (!/^watch/.test(String(hb.src || 'publish'))) return '该企业知乎有发布心跳（正在发布），等结束后再发回答';
  }
  const lock = publock.list().find((l) => l.ent === ent && l.platform === 'zhihu');
  if (lock) return '该企业知乎发布锁被占用（来源 ' + (lock.source || '?') + '）';
  return null;
}

async function connectOrLaunch(ent) {
  const port = ports.portFor(ent, 'zhihu');
  try { return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), port, launched: false }; }
  catch (e1) {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
    const pf = (cfg.platforms && cfg.platforms.zhihu) || {};
    const pcfg = Object.assign({ name: 'zhihu' }, pf, {
      chromePath: cfg.chromePath, browser: pf.browser || cfg.browser,
      enterprise: ent, profileDir: store.profileDir(ent, 'zhihu'), port
    });
    driver.ensureChrome(pcfg, { headless: pf.headless !== undefined ? !!pf.headless : !!(cfg.headless), startMinimized: true });
    for (let i = 0; i < 20; i++) { if (driver.probe(port)) break; await sleep(1500); }
    return { browser: await chromium.connectOverCDP('http://127.0.0.1:' + port), port, launched: true };
  }
}

async function publishAnswer(ent, opts) {
  const qid = questionId(opts.question);
  if (!qid) return { ok: false, error: '问题 id 解析失败：' + opts.question };
  const paras = toParagraphs(opts.text);
  if (!paras.length) return { ok: false, error: '回答正文为空（--text 文件没读到段落）' };
  if (!store.loadEnterprises().list.includes(ent)) return { ok: false, error: '未知企业：' + ent };
  const st = store.loadState(ent).zhihu;
  if (!st || st.status !== 'authorized') return { ok: false, error: ent + '×zhihu 未授权（登记簿不是 authorized）' };
  const busy = busyReason(ent);
  if (busy) return { ok: false, code: 4, error: busy };

  const { browser, port } = await connectOrLaunch(ent);
  let page = null;
  let ctx = null;
  try {
    ctx = browser.contexts()[0] || (await browser.newContext());
    page = await ctx.newPage();
    // 放弃编辑/离开页面的确认框：只在这条脚本自己的页面上自动接受（不会碰人工正开的窗口）
    page.on('dialog', (d) => { d.accept().catch(() => {}); });
    const qUrl = 'https://www.zhihu.com/question/' + qid;
    await page.goto(qUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(4500);
    const clicked = await page.evaluate(() => {
      const n = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
      const el = Array.from(document.querySelectorAll('button,a,div,span')).find((e) => n(e.innerText) === '写回答');
      if (!el) return false;
      (el.closest('button,a') || el).click();
      return true;
    });
    if (!clicked) {
      const hasEdit = await page.evaluate(() => {
        const n = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
        return Array.from(document.querySelectorAll('button')).some((e) => n(e.innerText) === '编辑回答');
      });
      throw new Error(hasEdit
        ? '该问题下已有这个账号的回答（页面只显示「编辑回答」）；一条回答只能发一次，要改请人工编辑'
        : '找不到「写回答」按钮（登录态可能已掉，或该问题不可回答）');
    }
    await sleep(3000);
    const editor = await page.$('[contenteditable="true"].public-DraftEditor-content, [contenteditable="true"]');
    if (!editor) throw new Error('回答编辑器没有出现');
    await editor.click();
    await sleep(600);
    const all = paras.concat(opts.link ? [opts.link] : []);
    for (let i = 0; i < all.length; i++) {
      await page.keyboard.insertText(all[i]);
      if (i < all.length - 1) { await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); }
      await sleep(120);
    }
    // AI 声明（必须；找不到就不发）
    const declared = await page.evaluate(() => {
      const n = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
      const btn = Array.from(document.querySelectorAll('button')).find((e) => n(e.innerText) === '无声明');
      if (!btn) return 'no-button';
      btn.click();
      return 'opened';
    });
    await sleep(800);
    const picked = await page.evaluate(() => {
      const n = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
      const el = Array.from(document.querySelectorAll('*')).find((e) => e.children.length === 0 && n(e.innerText).startsWith('包含AI辅助创作'));
      if (!el) return false;
      (el.closest('label,li,div,button') || el).click();
      return true;
    });
    if (!picked) throw new Error('AI 辅助创作声明选不上（看到「' + declared + '」）——按规矩不发');
    await sleep(600);
    if (opts.dryRun) {
      return { ok: true, dryRun: true, port, question: qid, paragraphs: all.length, note: '已填入并选好声明，未点发布' };
    }
    const pub = await page.evaluate(() => {
      const n = (s) => String(s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
      const btn = Array.from(document.querySelectorAll('button')).find((e) => n(e.innerText) === '发布回答');
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (!pub) throw new Error('找不到「发布回答」按钮');
    let url = '';
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      url = page.url();
      if (/\/answer\/\d+/.test(url)) break;
    }
    if (!/\/answer\/\d+/.test(url)) throw new Error('点了发布但 30 秒内没有落到 /answer/<id>（可能被拦或还在审核）');
    // ⚠ 1130 修（真事故）：旧实现落到 /answer/<id> 就立刻读页脚，页面正文与声明还没渲染完
    //   ⇒ 明明带了声明也回 MISSING（11-30 示例企业A这条公开页实测显示「包含 AI 辅助创作 作者对内容负责」，
    //   脚本却报 MISSING 并把这个错值写进了 feed）。改为：先等渲染，再轮询页脚；仍读不到就刷新一次重读。
    await sleep(2500);
    const readFooter = () => page.evaluate(() => {
      const t = (document.querySelector('[class*=AnswerItem],[class*=RichContent]') || document.body).innerText || '';
      return /包含\s*AI\s*辅助创作|AI\s*辅助创作/.test(t);
    }).catch(() => false);
    let footer = false;
    for (let i = 0; i < 6 && !footer; i++) { footer = await readFooter(); if (!footer) await sleep(2000); }
    if (!footer) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(3000);
      for (let i = 0; i < 3 && !footer; i++) { footer = await readFooter(); if (!footer) await sleep(2000); }
    }
    if (!footer) console.error('⚠ 页脚仍未读到 AI 辅助创作声明 —— 报告按 MISSING 如实记录，须人工到编辑器补勾；别据本篇写「已合规」');
    const result = {
      ok: true, ent, platform: 'zhihu', question: qid, url,
      answerId: (url.match(/\/answer\/(\d+)/) || [])[1] || '',
      aiDeclaration: footer ? 'ai_creation' : 'MISSING',
      paragraphs: all.length, port
    };
    // 1126（用户定「各企业知乎＝1专栏+1回答」）：回答发布成功落**独立** feed，
    // 不写 progress.json（那是发布管线高频写的共享文件，并发写会互相覆盖）。
    // appendFileSync 用 O_APPEND，单行 JSON 短写不会撕裂；配比门读本文件核当日 1:1。
    try {
      const feed = path.join(__dirname, '..', 'out', 'zhihu-answer-feed.jsonl');
      fs.mkdirSync(path.dirname(feed), { recursive: true });
      fs.appendFileSync(feed, JSON.stringify({
        date: new Date().toLocaleDateString('sv-SE'), ts: Date.now(),
        ent, platform: 'zhihu', kind: 'answer', question: qid,
        answerId: result.answerId, url, aiDeclaration: result.aiDeclaration
      }) + '\n', 'utf8');
    } catch (e) { console.error('⚠ 回答已发布但 feed 落盘失败（配比门将看不到这条）：' + firstLine(e)); }
    return result;
  } finally {
    try { if (page) { if (opts.dryRun) await page.keyboard.press('Escape').catch(() => {}); if (ctx.pages().length > 1) await page.close(); else await page.goto('about:blank').catch(() => {}); } } catch (e) {}
    try { await browser.close(); } catch (e) {}
  }
}

function selftest() {
  let fail = 0, n = 0;
  const ok = (name, got, want) => { n++; if (JSON.stringify(got) === JSON.stringify(want)) return; fail++; console.log('  ✗ ' + name + ' 期望 ' + JSON.stringify(want) + ' 实得 ' + JSON.stringify(got)); };
  ok('问题 id 纯数字', questionId('633933836'), '633933836');
  ok('问题 id URL', questionId('https://www.zhihu.com/question/633933836/answer/1'), '633933836');
  ok('问题 id 非法', questionId('abc'), '');
  ok('段落：空行分段 + 去标题井号', toParagraphs('# 标题\n\n第一段\n\n## 小标题\n内容'), ['标题', '第一段', '小标题\n内容']);
  ok('段落：去加粗与图片占位', toParagraphs('前<!--IMG1-->\n\n**重点**内容'), ['前', '重点内容']);
  console.log(fail ? 'FAIL ' + fail + '/' + n : 'PASS ' + n + '/' + n);
  process.exit(fail ? 1 : 0);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  const pos = argv.filter((a) => !a.startsWith('--'));
  const ent = pos[0];
  const opt = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const question = opt('question', '');
  const textFile = opt('text', '');
  const link = opt('link', '');
  if (link && !/^https:\/\/(zhuanlan\.zhihu\.com\/p\/\d+|www\.zhihu\.com\/question\/\d+\/answer\/\d+)/.test(link)) {
    console.error('--link 只接受知乎站内文章/回答链接（知乎口径不放外链）：' + link);
    process.exit(2);
  }
  if (!ent || !question || !textFile) {
    console.error('用法：node publish-pipeline\\scripts\\zhihu-answer.js <企业> --question <id|url> --text <回答.md> [--link <文章url>] [--dry-run] [--json]');
    process.exit(2);
  }
  let text = '';
  try { text = fs.readFileSync(path.resolve(textFile), 'utf8'); }
  catch (e) { console.error('回答文件读不到：' + firstLine(e)); process.exit(2); }
  const r = await publishAnswer(ent, { question, text, link, dryRun: argv.includes('--dry-run') });
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(r) + '\n');
  else console.log(JSON.stringify(r, null, 1));
  process.exit(r.ok ? 0 : (r.code || 3));
}

if (require.main === module) main().catch((e) => { console.error(firstLine(e)); process.exit(3); });
module.exports = { publishAnswer, questionId, toParagraphs, selftest };