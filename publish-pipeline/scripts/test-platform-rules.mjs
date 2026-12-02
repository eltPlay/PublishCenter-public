// 1128 r21 机器门：共享硬线唯一正本 platform-rules 红绿自证（移植 md2batch 已验证规则）。
import { createRequire } from 'node:module';
import path from 'node:path';
const ROOT = '.';
const req = createRequire(path.join(ROOT, 'publish-pipeline', 'hub', 'worker', 'dist', 'platform-rules.js'));
const { runPreflight, PLATFORM_RULES } = req('./platform-rules.js');
let fail = 0; const ok = (c, m) => { console.log((c ? '  [OK] ' : '  [XX] ') + m); if (!c) fail++; };
const hit = (p, c) => (runPreflight(p, c) || {}).code || null;
ok(Object.keys(PLATFORM_RULES).length >= 15, `硬线表覆盖 >=15 平台（实 ${Object.keys(PLATFORM_RULES).length}）`);
ok(hit('shunqi', { title: 'GEO报价怎么拆', bodyText: 'x'.repeat(300), images: ['a.png'] }) === 'TITLE_PRICE_WORD', '顺企标题价格词能红');
ok(hit('shunqi', { title: '正常标题', bodyText: '联系13800000000' + 'x'.repeat(300), images: ['a.png'] }) === 'REDLINE_PHONE', '顺企手机号能红');
ok(hit('shunqi', { title: '正常标题', bodyText: '统一社会信用代码REDACTED_ID' + 'x'.repeat(300), images: ['a.png'] }) === null, '信用代码不误判手机号');
ok(hit('shunqi', { title: '正常标题', bodyText: '加微信聊' + 'x'.repeat(300), images: ['a.png'] }) === 'REDLINE_CONTACT', '顺企微信能红');
ok(hit('shunqi', { title: '正常标题', bodyText: 'x'.repeat(100), images: ['a.png'] }) === 'CONTENT_TOO_SHORT', '顺企正文不足200能红');
ok(hit('shunqi', { title: '正常标题', bodyText: 'x'.repeat(300), images: ['a.png'] }) === null, '顺企干净稿绿');
ok(hit('xiaohongshu', { title: '小红书标题超过二十字上限测试啊啊啊啊啊啊啊啊', bodyText: 'x', images: ['a.png'] }) === 'TITLE_TOO_LONG', '小红书标题>20能红');
ok(hit('yidian', { title: '正常', bodyText: '见 https://x.com 详情', images: [] }) === 'REDLINE_LINK', '一点号外链能红');
console.log(fail ? `FAIL ${fail}` : 'PASS'); process.exit(fail ? 1 : 0);