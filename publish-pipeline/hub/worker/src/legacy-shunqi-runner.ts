import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { legacyChromePort, legacyProbeAuthorized } from './legacy-driver-contract.js';
import { runPreflight, PLATFORM_RULES } from './platform-rules.js';
import { passwordReauth } from './reauth-password.js';

const PREFIX = 'HUB_SHUNQI_DRY_RUN_RESULT=';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function hashFile(file: string): string | null {
  if (!existsSync(file)) return null;
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function sameHashes(before: Record<string, string | null>, after: Record<string, string | null>): boolean {
  return Object.keys(before).every((key) => before[key] === after[key]);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 正文纯文本 → 顺企网编辑器 HTML（# 开头作 h3，其余段落 p；与 fillEditor 的 UEditor 官方 API 同源保排版）。
function buildBodyHtml(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (line.startsWith('# ') ? `<h3>${escapeHtml(line.slice(2))}</h3>` : `<p>${escapeHtml(line)}</p>`))
    .join('');
}

function normText(html: string): string {
  // 1127 r12e：UEditor getContent 把空格输出成 &nbsp; 等实体；只剥标签不解码实体，
  // 回读串残留 "&nbsp;" 字面量导致与源文本比对假阴性（F body=false 根因）。先解码常见实体再剥标签/空白。
  return String(html)
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/<[^>]+>/g, '')
    .replace(/\s/g, '');
}

// 1128 r26：远程授权视图同款紧凑截图（jpeg q45 clip 900x700@190,130，base64<110000 防超 stdout 上限）。
async function attachAuthShot(page: any, result: Record<string, unknown>, trace: (m: string) => void): Promise<void> {
  try {
    const shot = await page.screenshot({ type: 'jpeg', quality: 45, clip: { x: 190, y: 130, width: 900, height: 700 } });
    const b64 = shot.toString('base64');
    if (b64.length < 110000) result.authScreenshot = 'data:image/jpeg;base64,' + b64;
  } catch (e: any) { trace('auth screenshot failed ' + String(e?.message ?? e)); }
}

// 1128 r29 M1：远程接管 lane——连同一登录浏览器，CDP screencast 流式推帧（stdout）＋读 stdin 输入 dispatch，
// 会话停止即退出（保活登录浏览器，不关闭）。画面/输入经父进程转发 Hub 内存中继，不落盘。
async function runRemoteLane(opts: { cfg: any; driver: any; publock: any; store: any; ports: any; helpers: any; enterprise: string; platform: string; payload: any; trace: (m: string) => void }): Promise<Record<string, unknown>> {
  const { cfg, driver, publock, store, ports, helpers, enterprise, platform, trace } = opts;
  const result: Record<string, unknown> = { ok: false, remote: true, remoteStopped: false, browserClosed: false, lockReleased: false };
  let lock: { release(): void } | null = null;
  let browser: { close(): Promise<void>; contexts(): any[]; newPage(): Promise<any> } | null = null;
  let cdp: any = null;
  let stopped = false;
  const MAX_MS = 10 * 60 * 1000;
  try {
    lock = await publock.acquire(enterprise, platform, { source: `hub-remote-${platform}` }, { waitMs: 0, log: () => {} });
    if (!lock) throw Object.assign(new Error('浏览器锁被占用，无法远程接管'), { code: 'LANE_LOCKED' });
    const requestedPort = ports.portFor(enterprise, platform);
    const instance = await driver.ensureChrome({ ...cfg, port: requestedPort, profileDir: store.profileDir(enterprise, platform), headless: false }, { headless: false, startMinimized: true });
    const activeBrowser = await driver.connect(legacyChromePort(instance, requestedPort)) as { close(): Promise<void>; contexts(): any[]; newPage(): Promise<any> };
    browser = activeBrowser;
    const existingPages = activeBrowser.contexts().flatMap((ctx: any) => (typeof ctx.pages === 'function' ? ctx.pages() : []));
    const page = existingPages.find((p: any) => { try { return !/^(devtools|chrome|edge|chrome-extension):/i.test(String(p.url())); } catch { return false; } }) ?? existingPages[0] ?? await activeBrowser.newPage();
    try { await helpers.restoreWindowOnScreen(page); } catch { /* 置前失败不阻断 */ }
    const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => ({ w: 1280, h: 960 }));
    cdp = await page.context().newCDPSession(page);
    activeCdp = cdp;
    let lastEmit = 0;
    cdp.on('Page.screencastFrame', (evt: any) => {
      try {
        cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
        const now = Date.now();
        if (now - lastEmit < 80) return;
        lastEmit = now;
        process.stdout.write('HUB_REMOTE_FRAME=' + JSON.stringify({ jpeg: evt.data, width: vp.w, height: vp.h }) + '\n');
      } catch { /* 推帧失败不阻断 */ }
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 960, everyNthFrame: 1 });
    trace('remote screencast started vp=' + JSON.stringify(vp));
    emitData({ kind: 'hello', caps: ['clipboard-watch', 'file-push', 'files-v2', 'clipboard-scope'], scope: clipScope });
    const rl = createInterface({ input: process.stdin });
    let inputChain: Promise<void> = Promise.resolve();
    rl.on('line', (line: string) => {
      let msg: any; try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'stop') { stopped = true; rl.close(); return; }
      if (msg.type === 'input' && Array.isArray(msg.events)) {
        const events = msg.events;
        // 1202 r31：串行 await（原 fire-and-forget 会竞态）——保证「先送剪贴板再粘贴键」与上传分块顺序。
        inputChain = inputChain.then(async () => {
          for (const ev of events) {
            if (ev && ['clipboard-read', 'clipboard-write', 'clipboard-sync', 'clipboard-scope', 'files-list', 'file-pull', 'file-push-chunk', 'file-push-end'].includes(ev.kind)) await dispatchRemoteData(ev).catch(() => {});
            else await dispatchRemoteInput(cdp, ev).catch(() => {});
          }
        });
      }
    });
    rl.on('close', () => { stopped = true; });
    const startedAt = Date.now();
    while (!stopped && Date.now() - startedAt < MAX_MS) {
      await new Promise((r) => setTimeout(r, 200));
    }
    rl.close();
    try { await cdp.send('Page.stopScreencast'); } catch { /* ignore */ }
    result.ok = true;
    result.remoteStopped = true;
    result.frameWidth = vp.w;
    result.frameHeight = vp.h;
    trace('remote session ended stopped=' + stopped);
  } catch (error: any) {
    result.code = String(error?.code ?? 'REMOTE_FAILED').slice(0, 100);
    result.message = String(error?.message ?? error).slice(0, 300);
    trace('remote error ' + result.code + ' ' + result.message);
  } finally {
    stopClipWatcher();
    activeCdp = null; copyListenerInstalled = false;
    if (cdp) { try { await cdp.detach(); } catch { /* ignore */ } }
    // 保活登录浏览器：不 close browser（detached 独立进程），仅释放锁。
    if (lock) { lock.release(); result.lockReleased = true; }
  }
  return result;
}

async function dispatchRemoteInput(cdp: any, ev: any): Promise<void> {
  if (!ev || typeof ev !== 'object') return;
  if (ev.kind === 'mouse') {
    const params: any = { type: String(ev.action ?? 'mouseMoved'), x: Number(ev.x ?? 0), y: Number(ev.y ?? 0), button: ev.button ?? 'none', clickCount: Number(ev.clickCount ?? 0) };
    if (ev.action === 'mouseWheel') { params.deltaX = Number(ev.deltaX ?? 0); params.deltaY = Number(ev.deltaY ?? 0); }
    await cdp.send('Input.dispatchMouseEvent', params);
  } else if (ev.kind === 'text') {
    if (typeof ev.text === 'string' && ev.text) await cdp.send('Input.insertText', { text: ev.text });
  } else if (ev.kind === 'key') {
    const base = { key: String(ev.key ?? ''), code: String(ev.code ?? ''), windowsVirtualKeyCode: Number(ev.keyCode ?? 0), nativeVirtualKeyCode: Number(ev.keyCode ?? 0) };
    await cdp.send('Input.dispatchKeyEvent', { type: ev.text ? 'keyDown' : 'rawKeyDown', ...base, text: typeof ev.text === 'string' ? ev.text : undefined });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
}

// 1128 r30 F1/F2：远程数据命令（剪贴板/文件列表/文件拉取）。白名单根＝WS_ROOT/产物库＋WS_ROOT/临时文件/remote-exchange，
// 路径规范化防穿越；单文件 50MB 上限；分块 base64＋sha256 端到端。回传 HUB_REMOTE_DATA 经父进程→Hub 内存中继。
const REMOTE_DATA_PREFIX = 'HUB_REMOTE_DATA=';
const FILE_PULL_MAX_BYTES = 50 * 1024 * 1024;
const FILE_CHUNK_BYTES = 256 * 1024;
function remoteDataRoots(): string[] {
  const ws = process.env.WS_ROOT ?? '';
  if (!ws) return [];
  return [path.join(ws, '产物库'), path.join(ws, '临时文件', 'remote-exchange')];
}
function resolveWhitelisted(p: string): string | null {
  const abs = path.resolve(String(p ?? ''));
  for (const r of remoteDataRoots()) {
    const root = path.resolve(r);
    if (abs === root || abs.startsWith(root + path.sep)) return abs;
  }
  return null;
}
function emitData(obj: Record<string, unknown>): void {
  try { process.stdout.write(REMOTE_DATA_PREFIX + JSON.stringify(obj) + '\n'); } catch { /* ignore */ }
}
function runPowerShell(command: string, stdinText?: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(''); }, 8000);
    child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    child.on('close', () => { clearTimeout(timer); resolve(out); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    if (stdinText !== undefined) { try { child.stdin.write(stdinText); child.stdin.end(); } catch { /* ignore */ } }
  });
}
// 1202 r31：无缝剪贴板——resident PowerShell 盯 OS 剪贴板序列号（GetClipboardSequenceNumber，变化才推，base64 单行），
// runner 解码后经 HUB_REMOTE_DATA 转发。OS 级＝远端记事本/浏览器复制都能收到。防回环：跳过 web 刚写入/刚推过的值。
let clipWatcher: ReturnType<typeof spawn> | null = null;
let lastWebWritten = '';
let lastClipEmitted = '';
function stopClipWatcher(): void {
  if (clipWatcher) { try { clipWatcher.kill(); } catch { /* ignore */ } clipWatcher = null; }
}
function startClipWatcher(): void {
  if (clipWatcher) return;
  const script = 'Add-Type -Name Clip -Namespace Hub -MemberDefinition \'[DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();\'; $last = [Hub.Clip]::GetClipboardSequenceNumber(); while ($true) { Start-Sleep -Milliseconds 600; $s = [Hub.Clip]::GetClipboardSequenceNumber(); if ($s -ne $last) { $last = $s; $t = Get-Clipboard -Raw; if ($t) { $t = $t.TrimEnd([char]13, [char]10); [Console]::Out.WriteLine(\'CLIPB64=\' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))) } } }';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  clipWatcher = child;
  const rl = createInterface({ input: child.stdout! });
  rl.on('line', (line: string) => {
    if (!line.startsWith('CLIPB64=')) return;
    try {
      const text = Buffer.from(line.slice('CLIPB64='.length), 'base64').toString('utf8');
      if (!text || text === lastClipEmitted || text === lastWebWritten) return;
      lastClipEmitted = text;
      emitData({ kind: 'clipboard', text: text.slice(0, 65536), auto: true });
    } catch { /* ignore */ }
  });
  child.on('exit', () => { if (clipWatcher === child) clipWatcher = null; });
}
function rootList(): { label: string; path: string }[] {
  const r = remoteDataRoots();
  return [{ label: '交换目录', path: r[1] ?? '' }, { label: '产物库', path: r[0] ?? '' }].filter((x) => x.path);
}
const pushBuffers = new Map<string, { chunks: string[]; total: number; name: string; size: number; received: number }>();
// 1202 r33：剪贴板 scope。os=OS 序列号监听（单客户/独立会话）；browser=CDP 页内 copy 监听+insertText（同OS多客户防串）；off=手动。
let activeCdp: any = null;
let clipScope: 'os' | 'browser' | 'off' = 'os';
let copyListenerInstalled = false;
const COPY_LISTENER_SRC = "document.addEventListener('copy', function(){ try{ var t=(window.getSelection()||'').toString(); if(t) window.__hubCopy(t); }catch(e){} }, true);";
function installCopyListener(cdp: any): void {
  if (copyListenerInstalled || !cdp) return;
  copyListenerInstalled = true;
  cdp.send('Runtime.addBinding', { name: '__hubCopy' }).catch(() => {});
  cdp.on('Runtime.bindingCalled', (evt: any) => {
    if (evt?.name !== '__hubCopy') return;
    const t = String(evt.payload ?? '');
    if (!t || t === lastClipEmitted) return;
    lastClipEmitted = t;
    emitData({ kind: 'clipboard', text: t.slice(0, 65536), auto: true });
  });
  cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: COPY_LISTENER_SRC }).catch(() => {});
  cdp.send('Runtime.evaluate', { expression: COPY_LISTENER_SRC }).catch(() => {});
}

async function dispatchRemoteData(ev: any): Promise<void> {
  const kind = String(ev.kind ?? '');
  if (kind === 'clipboard-scope') {
    clipScope = ev.scope === 'browser' || ev.scope === 'off' ? ev.scope : 'os';
    stopClipWatcher();
    if (clipScope === 'browser') installCopyListener(activeCdp);
    emitData({ kind: 'clipboard-scope-ack', scope: clipScope });
  } else if (kind === 'clipboard-read') {
    if (clipScope === 'browser') { emitData({ kind: 'clipboard', text: lastClipEmitted.slice(0, 65536) }); return; }
    const text = await runPowerShell('Get-Clipboard -Raw');
    emitData({ kind: 'clipboard', text: String(text ?? '').slice(0, 65536) });
  } else if (kind === 'clipboard-write') {
    const text = String(ev.text ?? '').slice(0, 65536);
    if (clipScope === 'browser' && activeCdp) { await activeCdp.send('Input.insertText', { text }).catch(() => {}); emitData({ kind: 'clipboard-ack', ok: true, scope: 'browser' }); return; }
    lastWebWritten = text;
    await runPowerShell('$input | Out-String | Set-Clipboard', text);
    emitData({ kind: 'clipboard-ack', ok: true });
  } else if (kind === 'files-list') {
    const roots = remoteDataRoots();
    try { if (roots[1]) mkdirSync(roots[1], { recursive: true }); } catch { /* ignore */ }
    const abs = resolveWhitelisted(ev.path ?? roots[1] ?? roots[0] ?? '');
    if (!abs) { emitData({ kind: 'files', error: 'PATH_NOT_ALLOWED', entries: [], roots: rootList() }); return; }
    try {
      const entries = readdirSync(abs, { withFileTypes: true }).slice(0, 200).map((d) => {
        let size = 0; let mtime = 0; try { const st = statSync(path.join(abs, d.name)); size = d.isFile() ? st.size : 0; mtime = st.mtimeMs; } catch { /* ignore */ }
        return { name: d.name, isDir: d.isDirectory(), size, mtime };
      });
      emitData({ kind: 'files', path: abs, entries, roots: rootList() });
    } catch { emitData({ kind: 'files', error: 'READ_DIR_FAILED', entries: [], roots: rootList() }); }
  } else if (kind === 'file-pull') {
    const transferId = String(ev.transferId ?? randomUUID());
    const abs = resolveWhitelisted(ev.path ?? '');
    if (!abs) { emitData({ kind: 'file-end', transferId, error: 'PATH_NOT_ALLOWED' }); return; }
    let st; try { st = statSync(abs); } catch { emitData({ kind: 'file-end', transferId, error: 'NOT_FOUND' }); return; }
    if (!st.isFile() || st.size > FILE_PULL_MAX_BYTES) { emitData({ kind: 'file-end', transferId, error: 'TOO_LARGE_OR_NOT_FILE', size: st.size }); return; }
    const name = path.basename(abs);
    const hash = createHash('sha256');
    const stream = createReadStream(abs, { highWaterMark: FILE_CHUNK_BYTES });
    let index = 0;
    const total = Math.max(1, Math.ceil(st.size / FILE_CHUNK_BYTES));
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      emitData({ kind: 'file-chunk', transferId, index, total, name, size: st.size, chunk: buf.toString('base64') });
      index += 1;
    }
    emitData({ kind: 'file-end', transferId, name, size: st.size, sha256: hash.digest('hex') });
  } else if (kind === 'clipboard-sync') {
    if (ev.enabled && clipScope === 'os') startClipWatcher();
    else if (ev.enabled && clipScope === 'browser') installCopyListener(activeCdp);
    else stopClipWatcher();
  } else if (kind === 'file-push-chunk') {
    const tid = String(ev.transferId ?? '');
    const total = Number(ev.total ?? 0); const size = Number(ev.size ?? 0);
    if (!tid || total < 1 || total > 4096 || size > FILE_PULL_MAX_BYTES) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'BAD_TRANSFER' }); return; }
    let b = pushBuffers.get(tid);
    if (!b) { b = { chunks: [], total, name: String(ev.name ?? 'upload.bin'), size, received: 0 }; pushBuffers.set(tid, b); }
    const idx = Number(ev.index ?? 0);
    if (typeof ev.chunk === 'string' && idx >= 0 && idx < total && !b.chunks[idx]) { b.chunks[idx] = ev.chunk; b.received += 1; }
  } else if (kind === 'file-push-end') {
    const tid = String(ev.transferId ?? '');
    const b = pushBuffers.get(tid); pushBuffers.delete(tid);
    if (!b) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'NO_TRANSFER' }); return; }
    if (b.received < b.total) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'INCOMPLETE' }); return; }
    // 上传只落交换目录（不碰产物库客户稿件），文件名去路径防穿越。
    const roots = remoteDataRoots();
    const dirAbs = roots[1] ? path.resolve(roots[1]) : null;
    if (!dirAbs) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'NO_EXCHANGE_ROOT' }); return; }
    const name = path.basename(String(b.name).replace(/[\\/]/g, '_')) || 'upload.bin';
    try {
      mkdirSync(dirAbs, { recursive: true });
      const buf = Buffer.concat(b.chunks.map((c) => Buffer.from(c, 'base64')));
      if (buf.length > FILE_PULL_MAX_BYTES) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'TOO_LARGE' }); return; }
      const hex = createHash('sha256').update(buf).digest('hex');
      if (ev.sha256 && hex !== String(ev.sha256)) { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'SHA_MISMATCH' }); return; }
      writeFileSync(path.join(dirAbs, name), buf);
      emitData({ kind: 'file-push-ack', transferId: tid, ok: true, path: path.join(dirAbs, name), name, size: buf.length });
    } catch { emitData({ kind: 'file-push-ack', transferId: tid, ok: false, error: 'WRITE_FAILED' }); }
  }
}

async function main(): Promise<{ result: Record<string, unknown>; exitCode: number }> {
  const workspace = argument('--workspace');
  if (!workspace || !path.isAbsolute(workspace)) throw new Error('必须提供绝对路径 --workspace');
  const mode = argument('--mode') ?? 'probe';
  if (!['probe', 'fill', 'publish', 'verify', 'edit', 'reauth', 'remote'].includes(mode)) throw new Error('未知 lane 模式');
  const payloadFile = argument('--payload-file');
  const payload = payloadFile ? readJson(payloadFile) : {};
  const content = payload.content ?? {};
  const confirm = payload.confirm ?? {};
  const platform = String(payload.platform || 'shunqi');
  const enterprise = String(payload.enterprise || '示例企业A2');
  const accountCode = String(payload.accountCode || 'a2');
  if ((mode === 'verify' || mode === 'edit' || mode === 'fill' || mode === 'reauth') && platform !== 'shunqi') throw Object.assign(new Error('fill/verify/edit/reauth 仅顺企支持（远程登录协助试点顺企，验证后推广）'), { code: 'LANE_UNSUPPORTED' });
  const root = path.resolve(workspace);
  process.env.WS_ROOT = root;
  const pipeline = path.join(root, 'publish-pipeline');
  const watched = {
    progress: path.join(pipeline, 'progress.json'),
    aliases: path.join(pipeline, 'auth-manager', 'enterprise-aliases.json'),
    scope: path.join(pipeline, 'auth-manager', 'client-scope.json'),
    target: path.join(pipeline, 'cron', 'tenant_a-shunqi-daily-target.json'),
    enterprises: path.join(pipeline, 'auth-manager', 'enterprises.json'),
  };
  const before = Object.fromEntries(Object.entries(watched).map(([key, file]) => [key, hashFile(file)]));
  const result: Record<string, unknown> = {
    ok: false,
    mode,
    dryRun: mode !== 'publish',
    probeOnly: mode === 'probe',
    platform,
    enterprise,
    accountCode,
    realPublishing: false,
    publishCalled: false,
    submissionStarted: false,
    draftSaved: false,
    browserClosed: false,
    lockReleased: false,
  };
  let browser: { close(): Promise<void>; newPage(): Promise<any> } | null = null;
  let lock: { release(): void } | null = null;
  let exitCode = 0;
  let keepForHuman = false;
  // 1127 r12b：运行轨迹落盘，超时/假阴性可事后取证（trace 失败不阻断主流程）。
  const trace = (m: string) => {
    try {
      const dir = path.join(root, '临时文件', 'hub-shunqi-lane');
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, 'runner-trace.log'), `${new Date().toISOString()} ${m}\n`);
    } catch { /* trace 不阻断 */ }
  };
  trace('start mode=' + mode);
  // 1128 r26：reauth 凭据经 stdin 管道读取（父进程一次性写入，用完即焚），不读盘、不进 argv/env。
  let reauthInput: { kind?: string; credentials?: Record<string, string> } | null = null;
  if (mode === 'reauth') {
    reauthInput = await new Promise<{ kind?: string; credentials?: Record<string, string> } | null>((resolve) => {
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => resolve(null), 8000);
      process.stdin.on('data', (c: Buffer) => chunks.push(c));
      process.stdin.on('end', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).reauthInput ?? null); } catch { resolve(null); }
      });
      process.stdin.on('error', () => { clearTimeout(timer); resolve(null); });
      process.stdin.resume();
    });
    trace('reauth input kind=' + String(reauthInput?.kind ?? 'missing'));
  }
  try {
    const aliases = readJson(watched.aliases);
    if (!aliases.accounts?.[enterprise]?.platforms?.includes(platform) || (platform === 'shunqi' && aliases.accounts[enterprise].of !== '示例企业A')) {
      throw Object.assign(new Error(enterprise + '别名或' + platform + '映射不符合已确认边界'), { code: 'ALIAS_MAPPING_MISMATCH' });
    }
    const scope = readJson(watched.scope);
    const lane = Object.values(scope).find((item: any) => item?.enterprise === enterprise) as any;
    if (!lane || !Array.isArray(lane.platforms) || !lane.platforms.includes(platform)) {
      throw Object.assign(new Error(enterprise + platform + '未绑定到当前机器'), { code: 'SCOPE_MAPPING_MISMATCH' });
    }
    if (platform === 'shunqi') {
      const target = readJson(watched.target);
      if (target.accounts?.[enterprise]?.paused !== true) {
        // 旧 Writer 暂停＝新旧不双跑的结构性保证。
        throw Object.assign(new Error(enterprise + '在旧链未暂停，拒绝继续（防新旧双跑）'), { code: 'PAUSED_TEST_ACCOUNT_REQUIRED' });
      }
    }
    const enterprises = readJson(watched.enterprises);
    if (!Array.isArray(enterprises.list) || !enterprises.list.includes(enterprise) || !Object.hasOwn(enterprises.portOffsets ?? {}, enterprise)) {
      throw Object.assign(new Error(enterprise + '企业或既有端口偏移缺失，拒绝自动改写旧配置'), { code: 'ENTERPRISE_OFFSET_REQUIRED' });
    }
    const profile = path.join(pipeline, 'profiles', enterprise, platform);
    if (!existsSync(profile)) throw Object.assign(new Error(enterprise + platform + ' profile 不存在'), { code: 'PROFILE_MISSING' });
    if (mode !== 'probe' && mode !== 'reauth' && mode !== 'remote') {
      if (typeof content.title !== 'string' || !content.title.trim() || content.title.length > 120) {
        throw Object.assign(new Error('填表/发布标题缺失或超长'), { code: 'CONTENT_TITLE_INVALID' });
      }
      if (mode !== 'verify' && (typeof content.bodyText !== 'string' || !content.bodyText.trim() || content.bodyText.length > 20000)) {
        throw Object.assign(new Error('填表/发布正文缺失或超长'), { code: 'CONTENT_BODY_INVALID' });
      }
    }
    if (mode === 'publish') {
      if (confirm.phrase !== enterprise + ' 真实发布' || typeof confirm.by !== 'string' || !confirm.by || typeof confirm.at !== 'string' || !confirm.at) {
        throw Object.assign(new Error('真实发布缺少发布前人工确认凭据'), { code: 'CONFIRM_REQUIRED' });
      }
    }

    const require = createRequire(path.join(pipeline, 'index.js'));
    const machineRole = require('./lib/machine-role.js').resolveMachineRole();
    if (machineRole.role !== 'client') throw Object.assign(new Error('真实 lane 只能在客户 Worker 上执行'), { code: 'CLIENT_WORKER_REQUIRED' });
    const cfg = require('./lib/wsroot.js').loadConfig();
    const driver = require('./lib/driver.js');
    const publock = require('./lib/publock.js');
    const store = require('./auth-manager/store.js');
    const ports = require('./auth-manager/ports.js');
    const adapter = require('./platforms/' + platform + '.v4.js');
    const helpers = require('./lib/helpers.js');

    // 1128 r29 M1：远程接管 lane——独立连浏览器做 screencast 中继，早返回（保活登录浏览器，不关闭）。
    if (mode === 'remote') {
      const remoteResult = await runRemoteLane({ cfg, driver, publock, store, ports, helpers, enterprise, platform, payload, trace });
      Object.assign(result, remoteResult);
      return { result, exitCode: result.ok ? 0 : 2 };
    }

    lock = await publock.acquire(enterprise, platform, { source: `hub-legacy-${platform}-${mode}` }, { waitMs: 0, log: () => {} });
    if (!lock) throw Object.assign(new Error(enterprise + platform + '锁被占用，未抢浏览器'), { code: 'LANE_LOCKED' });
    const requestedPort = ports.portFor(enterprise, platform);
    trace('lock acquired port=' + requestedPort);
    const instance = await driver.ensureChrome(
      // ensureChrome 第一参是 cfg：必须并入 loadConfig() 的 chromePath/browser，否则浏览器探测落空（1126 实测）。
      { ...cfg, port: requestedPort, profileDir: store.profileDir(enterprise, platform), headless: false },
      // 1127：顺企反无头——headless 会被识别跳登录页，造成 AUTH_REQUIRED 假阴性（实测 headed=authorized）。
      { headless: false, startMinimized: true },
    );
    trace('ensureChrome returned ' + JSON.stringify(instance));
    const activeBrowser = await driver.connect(legacyChromePort(instance, requestedPort)) as { close(): Promise<void>; newPage(): Promise<any>; contexts(): any[] };
    browser = activeBrowser;
    trace('cdp connected');
    // 1127 r12d（L4）：复用窗口内既有页面。newPage() 开的临时标签随 CDP 断开被回收，
    // restoreWindowOnScreen 会作用在临时标签所在窗口上——进程退出后登录页随标签消失、原窗口仍最小化。
    // 探测与置前必须作用在同一个真实窗口：有既有页面就复用，没有才 newPage。
    const existingPages = activeBrowser.contexts().flatMap((ctx: any) => (typeof ctx.pages === 'function' ? ctx.pages() : []));
    const reusablePage = existingPages.find((p: any) => {
      try { return !/^(devtools|chrome|edge|chrome-extension):/i.test(String(p.url())); } catch { return false; }
    }) ?? existingPages[0] ?? null;
    const pageReused = !!reusablePage;
    const page = reusablePage ?? await activeBrowser.newPage();
    result.pageReused = pageReused;
    trace(pageReused ? 'reuse existing page url=' + String(page.url()) : 'newPage ok');
    const log = () => {};
    const probeResult = await adapter.probe(page, log);
    trace('probe returned ' + JSON.stringify(probeResult).slice(0, 200));
    // 旧适配器 checkLogin 的正则漏裸 /login（1126 实测假阳性：落地登录页仍报 authorized）。
    // Hub lane 加 URL＋页面文本双重校验，不改旧适配器；登录页一律失败关闭 AUTH_REQUIRED。
    const urlNow = page.url();
    const textNow = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 400) : '')).catch(() => '');
    const loginPage = platform === 'shunqi' ? (/\/login(?:[?#]|$)/i.test(urlNow) || /home\/login|login\.htm/i.test(urlNow) || /欢迎回来|登录您的顺企网账号/.test(String(textNow))) : /\/login(?:[?#]|$)/i.test(urlNow);
    result.authorized = !loginPage && legacyProbeAuthorized(probeResult);
    trace('url=' + urlNow + ' loginPage=' + loginPage + ' authorized=' + result.authorized);
    if (!result.authorized && mode === 'reauth') {
      // 1128 r26 凭据中转：自动填表登录（移植旧 passwordLogin），成功后同源 probe 复核；滑块/风控转人工。
      result.authKind = String(payload.authKind || '');
      if (!reauthInput || !reauthInput.credentials || typeof reauthInput.credentials.account !== 'string' || !reauthInput.credentials.account) {
        throw Object.assign(new Error('凭据中转已失效或过期（一次性），请在授权中心重新发起远程登录协助'), { code: 'REAUTH_INPUT_MISSING' });
      }
      if (reauthInput.kind !== 'password') {
        throw Object.assign(new Error('短信验证码协助尚未接入（试点仅顺企密码类）'), { code: 'REAUTH_KIND_UNSUPPORTED' });
      }
      trace('reauth start kind=password');
      const pf = readJson(path.join(pipeline, 'config.json'))[platform] ?? {};
      const loginCfg = { ...pf, name: platform, enterprise, profileDir: store.profileDir(enterprise, platform), loginTimeoutSec: 60 };
      const loginLib = require('./lib/login.js');
      const outcome = await passwordReauth(
        page, loginCfg,
        { account: reauthInput.credentials.account, password: String(reauthInput.credentials.password ?? '') },
        () => loginLib.checkLogin(page, loginCfg, () => {}),
        trace,
      );
      trace('reauth outcome=' + outcome.status);
      if (outcome.status === 'ok') {
        const reprobe = await adapter.probe(page, log);
        const url2 = page.url();
        const text2 = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 400) : '')).catch(() => '');
        const loginPage2 = /\/login(?:[?#]|$)/i.test(url2) || /home\/login|login\.htm/i.test(url2) || /欢迎回来|登录您的顺企网账号/.test(String(text2));
        result.authorized = !loginPage2 && legacyProbeAuthorized(reprobe);
        result.reauth = 'logged-in';
        result.ok = !!result.authorized;
        if (!result.ok) {
          keepForHuman = true;
          try { await helpers.restoreWindowOnScreen(page); } catch { /* 置前失败不阻断报错 */ }
          try { driver.markPublishing(store.profileDir(enterprise, platform), 'watch'); } catch { /* 保活失败不阻断报错 */ }
          await attachAuthShot(page, result, trace);
          result.keepForHuman = true;
          throw Object.assign(new Error('填表登录已提交但复核仍未登录（可能被风控踢回），请在该电脑完成验证后点「检查登录态」复核'), { code: 'REAUTH_VERIFY_FAILED' });
        }
      } else {
        keepForHuman = true;
        try { await helpers.restoreWindowOnScreen(page); } catch { /* 置前失败不阻断报错 */ }
        try { driver.markPublishing(store.profileDir(enterprise, platform), 'watch'); } catch { /* 保活失败不阻断报错 */ }
        await attachAuthShot(page, result, trace);
        result.keepForHuman = true;
        if (outcome.status === 'captcha') {
          throw Object.assign(new Error('检测到滑块/安全验证，登录窗口已在该执行电脑置前保活；请在该电脑或远程桌面完成验证后点「检查登录态」复核'), { code: 'NEEDS_HUMAN_AUTH' });
        }
        throw Object.assign(new Error(outcome.message || '账号密码登录未成功，请核对凭据后重试或转人工'), { code: 'REAUTH_LOGIN_FAILED' });
      }
    } else if (!result.authorized) {
      // 1127：真掉线时把登录窗口拉回屏内置前＋保活，留给人工登录（治「重登没弹出来」）。
      keepForHuman = true;
      try { await helpers.restoreWindowOnScreen(page); } catch { /* 置前失败不阻断报错 */ }
      // 1127 r12d（L4）：置前后读回 bounds 断言 normal 且在屏内，不满足重设（最多 3 次）。
      // restoreWindowOnScreen 的两步可能作用错窗口或静默未生效——读回才能证明「人真的看得见」。
      try {
        const session = await page.context().newCDPSession(page);
        let visible = false;
        let lastBounds: any = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          const w = await session.send('Browser.getWindowForTarget');
          lastBounds = w.bounds;
          visible = lastBounds.windowState === 'normal' && lastBounds.left >= 0 && lastBounds.top >= 0;
          if (visible || attempt === 3) break;
          if (lastBounds.windowState !== 'normal') {
            await session.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } });
          }
          await session.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 80, top: 80, width: 1280, height: 960 } });
          await new Promise((r) => setTimeout(r, 300));
        }
        await session.detach().catch(() => {});
        result.windowVisible = visible;
        result.windowBounds = lastBounds;
        trace('window assert visible=' + visible + ' bounds=' + JSON.stringify(lastBounds));
      } catch (e: any) {
        trace('window assert failed ' + String(e?.message ?? e));
      }
      try { driver.markPublishing(store.profileDir(enterprise, platform), 'watch'); } catch { /* 保活失败不阻断报错 */ }
      result.keepForHuman = true;
      // 1128 r23：远程授权视图——把登录页画面（含二维码）紧凑截图随结果回传，前端授权中心可直接展示扫码，
      // 解决「授权窗口在 worker 桌面、前端看不到」的缺口。控制体积防超 stdout 上限。
      try {
        const shot = await page.screenshot({ type: 'jpeg', quality: 45, clip: { x: 190, y: 130, width: 900, height: 700 } });
        const b64 = shot.toString('base64');
        if (b64.length < 110000) result.authScreenshot = 'data:image/jpeg;base64,' + b64;
      } catch (e: any) { trace('auth screenshot failed ' + String(e?.message ?? e)); }
      const windowNote = result.windowVisible === false ? '窗口置前未生效，请在该电脑任务栏手动点开顺企窗口' : '登录窗口已在该执行电脑置前保活';
      throw Object.assign(new Error(`顺企登录态无效，需要人工重新授权（${windowNote}）`), { code: 'AUTH_REQUIRED' });
    }
    if (mode === 'verify') {
      // 1128 r12g：只读核验——读新闻列表（含审核中页签），按标题认篇，回收状态/ID/对外链接。不填表不提交。
      const verifyLib = require('./lib/shunqi-verify.js');
      const listUrl = 'https://cp.11467.com/home/personal/news';
      type VRow = { text: string; id: string; ext: string; status: string };
      const scrape = (): Promise<VRow[]> => page.evaluate(() => Array.from(document.querySelectorAll('tr,li'))
        .map((el) => el as HTMLElement)
        .filter((e) => e.innerText && e.innerText.trim().length > 8)
        .map((e) => {
          const t = e.innerText.replace(/\s+/g, ' ').trim();
          const ext = Array.from(e.querySelectorAll('a')).map((a) => a.href).filter((h) => /^https?:\/\//.test(h) && !/cp\.11467\.com/.test(h))[0] || '';
          const status = (t.match(/审核中|待审核|已审核|审核通过|已发布|草稿|审核拒绝/) || [''])[0];
          return { text: t.slice(0, 240), id: ((t.match(/ID:\s*(\d+)/) || [])[1] || ''), ext, status };
        })).catch(() => [] as VRow[]);
      await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await new Promise((r) => setTimeout(r, 1800));
      let rows: VRow[] = await scrape();
      let match: VRow | undefined = rows.find((r) => verifyLib.rowMatchesTitle(r.text, String(content.title)));
      if (!match) {
        try {
          await page.locator('a:has-text("审核中"), a:has-text("待审核"), button:has-text("审核中")').first().click({ timeout: 5000 });
          await new Promise((r) => setTimeout(r, 1500));
          rows = await scrape();
          match = rows.find((r) => verifyLib.rowMatchesTitle(r.text, String(content.title)));
        } catch { /* 无审核页签则维持默认列表结果 */ }
      }
      result.verify = match ? { found: true, status: match.status || '未知', articleId: match.id, publicUrl: match.ext } : { found: false, rowsSeen: rows.length };
      result.ok = true;
      trace('verify ' + JSON.stringify(result.verify));
      if (!pageReused) await page.close().catch(() => {});
    } else if (mode === 'edit') {
      // 1128 r17：移植旧中心已验证发布机器（填表/UEditor同步/提交/回执/核验），仅加编辑入口
      const outDir = path.join(root, '临时文件', 'hub-shunqi-lane');
      mkdirSync(outDir, { recursive: true });
      const ed = await adapter.editNewsCover(page, String(payload.newsId || ''), String(payload.coverFile || ''), log, String(content.bodyText), { probeDom: !!(payload as any).probeDom });
      if ((ed as any).probeDom) { result.editdom = (ed as any).diag; result.ok = true; }
      else {
        result.edit = true; result.newsId = String(payload.newsId || ''); result.coverFile = String(payload.coverFile || '');
        result.publicUrl = ed.url; result.listVerified = !!ed.listVerified; result.ok = !!ed.ok;
        if (!result.ok) { result.code = 'EDIT_SUBMIT_FAILED'; result.message = '编辑重提未取到链接/列表未核验'; exitCode = 2; }
      }
      if (!pageReused) await page.close().catch(() => {});
    } else if (mode === 'probe' || mode === 'reauth') {
      if (!pageReused) await page.close().catch(() => {});
      result.ok = true;
      if (mode === 'reauth') result.reauth = 'already-authorized';
    } else {
      const outDir = path.join(root, '临时文件', 'hub-shunqi-lane');
      mkdirSync(outDir, { recursive: true });
      const item = {
        id: `hub-${mode}-${Date.now()}`,
        title: String(content.title),
        shunqiType: 'news',
        enterprise,
        keywords: Array.isArray(content.keywords) ? content.keywords.slice(0, 5).map(String) : [],
        html: typeof content.bodyHtml === 'string' && content.bodyHtml ? content.bodyHtml : buildBodyHtml(String(content.bodyText)),
        content: String(content.bodyText),
        ...(Array.isArray(content.images) && content.images.length ? { images: content.images.map(String) } : {}),
        ...(typeof content.category === 'string' && content.category ? { category: content.category } : {}),
      };
      if (mode === 'publish' && platform === 'shunqi' && !Array.isArray((item as any).images)) {
        // 1128 r15：封面池轮转——单一默认封面致同批全撞（0907 定论），改按标题哈希从池中确定性选图；池缺失回退单默认。
        const poolDir = path.join(pipeline, '..', '产物库', '图片', 'cover-pool');
        let cover = path.join(pipeline, '..', '产物库', '图片', 'tenant_a-default-cover.png');
        if (existsSync(poolDir)) {
          const files = readdirSync(poolDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort();
          if (files.length) {
            let h = 0; for (const ch of String(content.title)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
            const pick = files[h % files.length]; if (pick) cover = path.join(poolDir, pick);
          }
        }
        (item as any).images = [cover];
      }
      if (mode === 'fill') {
        // F 停点＝旧适配器新闻通道 draft 分支：填表完成后抛「新闻通道不支持草稿」，
        // 全程不提交、不传图、不存草稿（1029 C5 定论）。把该抛错当作预期停点接收。
        try {
          await adapter.publish(page, item, cfg, log, outDir, { draft: true });
          throw Object.assign(new Error('新闻 draft 分支不应返回成功，填表停点失效'), { code: 'FILL_STOP_MISSING' });
        } catch (error: any) {
          if (error?.code === 'FILL_STOP_MISSING') throw error;
          if (!/新闻通道不支持草稿/.test(String(error?.message ?? error))) throw error;
          result.fillStopMessage = String(error.message).slice(0, 200);
        }
        result.fillStopped = true;
        const readback = await page.evaluate(() => {
          const t = document.querySelector('input[name=title]') as HTMLInputElement | null;
          let bodyHtml = '';
          try {
            const ue = (window as any).UE;
            if (ue && ue.instants) {
              for (const ed of Object.values(ue.instants) as any[]) {
                if (ed && typeof ed.getContent === 'function' && ed.container && ed.container.isConnected) { bodyHtml = ed.getContent(); break; }
              }
            }
          } catch { /* 编辑器透视失败走兜底 */ }
          if (!bodyHtml) {
            const ce = document.querySelector('[contenteditable="true"]');
            if (ce) bodyHtml = ce.innerHTML;
          }
          const keywords = [1, 2, 3, 4, 5].map((i) => {
            const e = document.querySelector('#kkk' + i) as HTMLInputElement | null;
            return e ? (e.value || '').trim() : '';
          }).filter(Boolean);
          return { title: t ? (t.value || '') : '', bodyHtml, keywords };
        }) as { title: string; bodyHtml: string; keywords: string[] };
        // 1127 r12f：期望串必须与注入同源——buildBodyHtml 把「# 标题」转 <h3> 去掉 # 标记，
        // 直接归一化原始 bodyText 会残留 # 造成假阴性（F body=false 真因：141 vs 139 差两个 #）。改用注入 HTML 归一化。
        const expectedBody = normText(typeof content.bodyHtml === 'string' && content.bodyHtml ? content.bodyHtml : buildBodyHtml(String(content.bodyText)));
        const readBody = normText(readback.bodyHtml);
        const titleMatch = readback.title === String(content.title);
        const bodyMatch = expectedBody.length > 0 && readBody.includes(expectedBody);
        result.fields = {
          titleExpected: String(content.title),
          titleReadback: readback.title,
          titleMatch,
          bodyCharsExpected: expectedBody.length,
          bodyCharsReadback: readBody.length,
          bodyMatch,
          keywordsReadback: readback.keywords,
        };
        // 1127 r12e：回读 fields 与归一化样本落盘，FIELD_COMPARISON_FAILED 可事后取证（补取证缺口）。
        trace('fill fields ' + JSON.stringify(result.fields));
        trace('fill norm expected=' + expectedBody.slice(0, 120) + ' || read=' + readBody.slice(0, 120));
        result.ok = titleMatch && bodyMatch;
        if (!result.ok) {
          result.code = 'FIELD_COMPARISON_FAILED';
          result.message = `填表回读与源内容不一致（title=${titleMatch}, body=${bodyMatch}）`;
          exitCode = 2;
        }
      } else {
        // 1128 r13t 提交前预检：平台硬门槛（正文≥200字、封面必带且文件在）不满足直接判因，
        // 不消耗真实提交、不跑列表轮询（可预检拒稿的成本从 ~6min 降到秒级）。
        // 1128 r21：预检消费全平台共享硬线唯一正本 platform-rules（旧 md2batch 移植）。
        const hit = runPreflight(platform, { title: content.title, bodyText: content.bodyText, images: (item as any).images });
        if (hit) throw Object.assign(new Error(hit.message), { code: hit.code });
        const coverList = (item as any).images;
        if (PLATFORM_RULES[platform]?.coverRequired && (!Array.isArray(coverList) || !coverList.length || !existsSync(String(coverList[0])))) throw Object.assign(new Error('封面必填且文件缺失,预检拦截未提交'), { code: 'COVER_MISSING' });
        if (platform === 'shunqi') {
          const poolDir2 = path.join(pipeline, '..', '产物库', '图片', 'cover-pool');
          if (existsSync(poolDir2) && !String(coverList[0]).includes('cover-pool')) throw Object.assign(new Error('封面池存在却未走轮转(同批撞图风险),预检拦截未提交'), { code: 'COVER_NOT_ROTATED' });
        }
        const pub = await adapter.publish(page, item, cfg, log, outDir, { draft: false });
        result.realPublishing = true;
        result.publishCalled = true;
        result.submissionStarted = true;
        result.publicUrl = String(pub?.url ?? '');
        result.articleId = String(pub?.articleId ?? '');
        result.listVerified = true;
        result.publicImgs = pub?.publicImgs ?? null;
        result.ok = /^https?:\/\//.test(result.publicUrl as string);
        if (!result.ok) {
          result.code = 'PUBLIC_URL_MISSING';
          result.message = '发布后未取到对外链接，不能记为成功';
          exitCode = 2;
        }
      }
      if (!pageReused) await page.close().catch(() => {});
    }
  } catch (error: any) {
    result.code = String(error?.code ?? 'DRY_RUN_FAILED').slice(0, 100);
    result.message = String(error?.message ?? error).slice(0, 500);
    exitCode = 2;
    trace('error code=' + result.code + ' msg=' + result.message);
  } finally {
    trace('finally keepForHuman=' + keepForHuman);
    if (browser && !keepForHuman) {
      try {
        await browser.close();
        result.browserClosed = true;
      } catch (error: any) {
        result.ok = false;
        result.code = 'BROWSER_CLOSE_FAILED';
        result.message = String(error?.message ?? error).slice(0, 500);
        exitCode = 2;
      }
    }
    if (lock) {
      lock.release();
      result.lockReleased = !existsSync(path.join(pipeline, 'auth-state', 'locks', '示例企业A2__shunqi.lock'));
      if (!result.lockReleased) {
        result.ok = false;
        result.code = 'LOCK_RELEASE_FAILED';
        result.message = '示例企业A2顺企临时锁仍存在，需人工核对';
        exitCode = 2;
      }
    }
  }
  const after = Object.fromEntries(Object.entries(watched).map(([key, file]) => [key, hashFile(file)]));
  result.progressUnchanged = before.progress === after.progress;
  result.mappingFilesUnchanged = ['aliases', 'scope', 'target', 'enterprises'].every((key) => before[key] === after[key]);
  result.legacyFilesUnchanged = sameHashes(before, after);
  if (!result.legacyFilesUnchanged) {
    result.ok = false;
    result.code = 'LEGACY_FILES_CHANGED';
    result.message = '执行前后旧进度或映射配置发生变化，需人工核对';
    exitCode = 2;
  }
  result.finishedAt = new Date().toISOString();
  return { result, exitCode };
}

try {
  const { result, exitCode } = await main();
  const line = `${PREFIX}${JSON.stringify(result)}`;
  // 1127 r12c：保活分支里 CDP 连接让事件循环常驻，worker 只认 child 'close' 才会读到结果行；
  // 不强制退出就会被它的 120s 超时 kills 成 DRY_RUN_TIMEOUT，把 AUTH_REQUIRED 的可操作提示吞掉。
  // 浏览器是 driver 以 detached+unref 拉起的独立进程，本进程退出后登录窗口继续留在桌面。
  process.stdout.write(`${line}\n`, () => {
    setTimeout(() => process.exit(exitCode), 50);
  });
} catch (error: any) {
  console.log(`${PREFIX}${JSON.stringify({ ok: false, code: 'DRY_RUN_SETUP_FAILED', message: String(error?.message ?? error).slice(0, 500), dryRun: true, realPublishing: false, publishCalled: false, submissionStarted: false, draftSaved: false })}`);
  process.exitCode = 2;
}