import { ref, computed } from 'vue';
import { api } from '../api';

// 远程接管查看器：canvas 渲染 jpeg 帧＋输入中继＋剪贴板双向自动同步＋文件双向传输。
// 1202 r31：剪贴板像 RustDesk 一样无缝——远端 OS 剪贴板变化自动写到本机、本机复制自动送到远端（防回环）；
// 文件面板重做：双根目录/面包屑/拖拽上传/双向进度＋sha256。旧 worker 无 hello 能力时自动降级手动模式。
export function useRemoteViewer() {
// 1128 r29 M1：远程接管查看器——canvas 渲染 jpeg 帧＋鼠标键盘→输入中继（画面/按键只内存中转，不保存）。
interface RemoteTarget { workerId: string; tenantId: string; platform: string; enterprise?: string; accountCode?: string; tenantName?: string; workerLabel?: string; clipboardScope?: 'os' | 'browser' | 'off'; }
const remoteSession = ref<(RemoteTarget & { id: string }) | null>(null);
const remoteFrame = ref<{ seq: number; jpeg: string; width: number; height: number } | null>(null);
const remoteStatus = ref('PENDING');
const remoteNote = ref('');
const remoteCanvasRef = ref<HTMLCanvasElement | null>(null);
let remoteLastSeq = 0;
let remoteInputQueue: Record<string, unknown>[] = [];
let remoteFlushTimer: ReturnType<typeof setTimeout> | null = null;
let remoteRunning = false;
let remoteMoveLast = 0;

async function openRemote(target: RemoteTarget) {
  remoteNote.value = ''; remoteFrame.value = null; remoteLastSeq = 0; remoteDataSeq = 0; remoteStatus.value = 'PENDING'; remoteFiles.value = []; remoteFilesPath.value = ''; remoteFilesOpen.value = false; remoteTransfers.value = {};
  remoteCaps.value = []; remoteScope.value = 'os'; pendingScope = target.clipboardScope ?? 'os'; remoteSyncOn.value = false; remoteClipboardPending.value = ''; remoteTextOpen.value = false; remoteTextDraft.value = ''; remoteRoots.value = []; remoteFilesError.value = ''; remoteFilesLoading.value = false;
  // 点击手势内先读一次本机剪贴板：触发浏览器授权弹窗（授权后本地→远端自动同步才可用）。
  localReadOk = false;
  if (navigator.clipboard?.readText) {
    navigator.clipboard.readText().then((t) => { localReadOk = true; lastLocalText = t ?? ''; }).catch(() => { localReadOk = false; });
  }
  try {
    const created = await api<{ id: string }>('/remote/sessions', { method: 'POST', body: JSON.stringify({ workerId: target.workerId, tenantId: target.tenantId, platform: target.platform, enterprise: target.enterprise, accountCode: target.accountCode }) });
    remoteSession.value = { ...target, id: created.id };
    remoteRunning = true;
    remoteFrameLoop();
    remoteInputFlush();
    remoteDataLoop();
  } catch (e) { remoteNote.value = String((e as Error).message).slice(0, 100); }
}
async function remoteFrameLoop() {
  while (remoteRunning && remoteSession.value) {
    const id = remoteSession.value.id;
    try {
      const f = await api<{ seq?: number; jpeg?: string; width?: number; height?: number; stopped?: boolean; timeout?: boolean }>(`/remote/sessions/${id}/frame?after=${remoteLastSeq}&wait=25`);
      if (!remoteRunning || remoteSession.value?.id !== id) break;
      if (f.stopped) { remoteStatus.value = 'STOPPED'; remoteNote.value = '会话已结束'; break; }
      if (f.jpeg && f.seq) { remoteLastSeq = f.seq; remoteFrame.value = { seq: f.seq, jpeg: f.jpeg, width: f.width ?? 1280, height: f.height ?? 960 }; remoteStatus.value = 'ACTIVE'; drawRemoteFrame(); }
    } catch { if (!remoteRunning) break; await new Promise((r) => setTimeout(r, 1500)); }
  }
}
function drawRemoteFrame() {
  const canvas = remoteCanvasRef.value; const f = remoteFrame.value;
  if (!canvas || !f) return;
  const img = new Image();
  img.onload = () => { canvas.width = f.width; canvas.height = f.height; const ctx = canvas.getContext('2d'); if (ctx) ctx.drawImage(img, 0, 0, canvas.width, canvas.height); };
  img.src = 'data:image/jpeg;base64,' + f.jpeg;
}
function remoteFlush() {
  if (!remoteSession.value || !remoteInputQueue.length) return;
  const events = remoteInputQueue.splice(0, remoteInputQueue.length);
  api(`/remote/sessions/${remoteSession.value.id}/input`, { method: 'POST', body: JSON.stringify({ events }) }).catch(() => undefined);
}
function remoteInputFlush() {
  if (!remoteRunning) return;
  remoteFlush();
  remoteFlushTimer = setTimeout(remoteInputFlush, 100);
}
function queueRemote(ev: Record<string, unknown>) { remoteInputQueue.push(ev); }
function remoteCoords(e: MouseEvent) {
  const canvas = remoteCanvasRef.value; const f = remoteFrame.value;
  if (!canvas || !f) return { x: 0, y: 0 };
  const rect = canvas.getBoundingClientRect();
  return { x: Math.round((e.clientX - rect.left) / rect.width * f.width), y: Math.round((e.clientY - rect.top) / rect.height * f.height) };
}
function focusRemoteCanvas() { remoteCanvasRef.value?.focus(); }
function remoteMouse(e: MouseEvent, action: string) {
  focusRemoteCanvas();
  const { x, y } = remoteCoords(e);
  queueRemote({ kind: 'mouse', action, x, y, button: 'left', clickCount: 1 });
}
function remoteMove(e: MouseEvent) {
  const now = Date.now(); if (now - remoteMoveLast < 60) return; remoteMoveLast = now;
  const { x, y } = remoteCoords(e);
  queueRemote({ kind: 'mouse', action: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
}
function remoteWheel(e: WheelEvent) {
  const { x, y } = remoteCoords(e);
  queueRemote({ kind: 'mouse', action: 'mouseWheel', x, y, button: 'none', deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
}
function remoteKey(e: KeyboardEvent) {
  e.preventDefault();
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { queueRemote({ kind: 'text', text: e.key }); return; }
  // 粘贴键：先即时读本机剪贴板送远端（worker 顺序处理：先 Set-Clipboard 再按键），避免 1.5s 轮询间隙粘到旧值。
  if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V') && remoteSyncOn.value && localReadOk && navigator.clipboard?.readText) {
    const keyEv = { kind: 'key', key: e.key, code: e.code, keyCode: e.keyCode };
    const browser = remoteScope.value === 'browser';
    navigator.clipboard.readText().then((t) => {
      if (t) { lastLocalText = t; queueRemote({ kind: 'clipboard-write', text: t }); }
      if (!browser) queueRemote(keyEv); // browser 级 insertText 即粘贴，补 Ctrl+V 会双贴
    }).catch(() => { if (!browser) queueRemote(keyEv); });
    return;
  }
  queueRemote({ kind: 'key', key: e.key, code: e.code, keyCode: e.keyCode });
}
async function stopRemote() {
  remoteRunning = false;
  if (remoteFlushTimer) { clearTimeout(remoteFlushTimer); remoteFlushTimer = null; }
  if (localClipTimer) { clearInterval(localClipTimer); localClipTimer = null; }
  const id = remoteSession.value?.id;
  remoteSession.value = null; remoteFrame.value = null; remoteInputQueue = []; remoteFiles.value = []; remoteFilesOpen.value = false; remoteTransfers.value = {};
  if (id) { try { await api(`/remote/sessions/${id}/stop`, { method: 'POST', body: '{}' }); } catch { /* ignore */ } }
}

// 1128 r30 F1/F2＋1202 r31：远程数据回路——剪贴板双向同步＋文件双向传输（白名单目录浏览→分块→sha256 校验）。
interface RemoteFileEntry { name: string; isDir: boolean; size: number; mtime?: number }
const remoteFiles = ref<RemoteFileEntry[]>([]);
const remoteFilesPath = ref('');
const remoteFilesOpen = ref(false);
const remoteFilesLoading = ref(false);
const remoteFilesError = ref('');
const remoteRoots = ref<{ label: string; path: string }[]>([]);
const remoteTransfers = ref<Record<string, { name: string; size: number; total: number; received: number; chunks: string[]; direction: 'up' | 'down'; error?: string }>>({});
const remoteCaps = ref<string[]>([]);
const remoteScope = ref<'os' | 'browser' | 'off'>('os');
let pendingScope: 'os' | 'browser' | 'off' = 'os';
const remoteSyncOn = ref(false);
const remoteClipboardPending = ref('');
const remoteTextOpen = ref(false);
const remoteTextDraft = ref('');
let remoteDataSeq = 0;
// 防回环：记住「本机最后写入/发送」与「远端最后收到」，两边 watcher 见到自己刚写的值就跳过。
let lastLocalText = '';
let lastRemoteText = '';
let localReadOk = false;
let localClipTimer: ReturnType<typeof setInterval> | null = null;

function startLocalWatcher() {
  if (localClipTimer) return;
  localClipTimer = setInterval(async () => {
    if (!remoteRunning || !remoteSyncOn.value || !localReadOk || !navigator.clipboard?.readText) return;
    try {
      const t = await navigator.clipboard.readText();
      if (t && t !== lastLocalText && t !== lastRemoteText) { lastLocalText = t; queueRemote({ kind: 'clipboard-write', text: t }); }
    } catch { localReadOk = false; }
  }, 1500);
}
function remoteToggleSync() {
  if (!remoteCaps.value.includes('clipboard-watch')) { remoteNote.value = '执行电脑组件较旧，自动同步需更新 worker'; return; }
  remoteSyncOn.value = !remoteSyncOn.value;
  queueRemote({ kind: 'clipboard-sync', enabled: remoteSyncOn.value });
  if (remoteSyncOn.value) { queueRemote({ kind: 'clipboard-read' }); startLocalWatcher(); }
  remoteNote.value = remoteSyncOn.value ? '剪贴板双向同步已开：两边复制，另一边直接粘贴' : '剪贴板自动同步已关（手动按钮仍可用）';
}
function remoteCopyFromRemote() { queueRemote({ kind: 'clipboard-read' }); remoteNote.value = '已请求远端剪贴板…'; }
function remoteSendText() { remoteTextOpen.value = true; }
function remoteSendDraft() {
  const t = remoteTextDraft.value.trim();
  if (!t) return;
  lastLocalText = t;
  queueRemote({ kind: 'clipboard-write', text: t });
  remoteTextOpen.value = false; remoteTextDraft.value = '';
}
function remoteCopyPending() {
  const t = remoteClipboardPending.value;
  if (!t || !navigator.clipboard?.writeText) return;
  navigator.clipboard.writeText(t).then(() => { remoteClipboardPending.value = ''; lastLocalText = t; remoteNote.value = '已复制到本机剪贴板'; }).catch(() => { remoteNote.value = '本机剪贴板写入被拒'; });
}
function remoteOpenFiles() {
  remoteFilesOpen.value = !remoteFilesOpen.value;
  if (remoteFilesOpen.value) { remoteFilesLoading.value = true; remoteFilesError.value = ''; queueRemote({ kind: 'files-list', path: remoteFilesPath.value || undefined }); }
}
function remoteListDir(p: string) { remoteFilesPath.value = p; remoteFilesLoading.value = true; remoteFilesError.value = ''; queueRemote({ kind: 'files-list', path: p }); }
function remoteSelectRoot(p: string) { remoteListDir(p); }
function remoteRetryFiles() { remoteFilesLoading.value = true; remoteFilesError.value = ''; queueRemote({ kind: 'files-list', path: remoteFilesPath.value || undefined }); }
const remoteActiveRoot = computed(() => remoteRoots.value.find((r) => remoteFilesPath.value === r.path || remoteFilesPath.value.startsWith(r.path + '\\')) ?? null);
const remoteFilesRel = computed(() => {
  const root = remoteActiveRoot.value;
  if (!root) return remoteFilesPath.value;
  const rel = remoteFilesPath.value.slice(root.path.length).replace(/^[\\/]+/, '');
  return root.label + (rel ? ' / ' + rel.split(/[\\/]+/).join(' / ') : '');
});
const remoteFilesUp = computed(() => !!remoteActiveRoot.value && remoteFilesPath.value !== remoteActiveRoot.value.path);
const remoteFilesParent = computed(() => remoteFilesPath.value.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, ''));
function joinRemote(name: string) { return remoteFilesPath.value.replace(/[\\/]+$/, '') + '\\' + name; }
function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function fmtTime(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function remotePullFile(entry: { name: string }) {
  const tid = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  const p = joinRemote(entry.name);
  remoteTransfers.value[tid] = { name: entry.name, size: 0, total: 1, received: 0, chunks: [], direction: 'down' };
  queueRemote({ kind: 'file-pull', path: p, transferId: tid });
}
async function remoteUploadFiles(list: FileList | null | undefined) {
  if (!list || !list.length || !remoteSession.value) return;
  if (!remoteCaps.value.includes('file-push')) { remoteNote.value = '执行电脑组件较旧，暂不支持上传'; return; }
  const id = remoteSession.value.id;
  for (const f of Array.from(list)) {
    if (f.size > 50 * 1024 * 1024) { remoteNote.value = f.name + ' 超过 50MB 上限，未上传'; continue; }
    const tid = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
    const buf = new Uint8Array(await f.arrayBuffer());
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const sha = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
    const chunkBytes = 256 * 1024;
    const total = Math.max(1, Math.ceil(buf.length / chunkBytes));
    remoteTransfers.value[tid] = { name: f.name, size: f.size, total, received: 0, chunks: [], direction: 'up' };
    const t = remoteTransfers.value[tid];
    try {
      for (let i = 0; i < total; i++) {
        if (!remoteRunning || remoteSession.value?.id !== id) { t.error = '会话已结束'; break; }
        const slice = buf.subarray(i * chunkBytes, (i + 1) * chunkBytes);
        let bin = ''; for (let j = 0; j < slice.length; j++) bin += String.fromCharCode(slice[j]);
        await api(`/remote/sessions/${id}/input`, { method: 'POST', body: JSON.stringify({ events: [{ kind: 'file-push-chunk', transferId: tid, index: i, total, name: f.name, size: f.size, chunk: btoa(bin) }] }) });
        t.received = i + 1;
      }
      if (!t.error) await api(`/remote/sessions/${id}/input`, { method: 'POST', body: JSON.stringify({ events: [{ kind: 'file-push-end', transferId: tid, sha256: sha }] }) });
    } catch { t.error = '上传中断'; }
  }
}
function b64ToBytes(b64: string): Uint8Array { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
async function remoteAssemble(tid: string, sha256: string) {
  const t = remoteTransfers.value[tid]; if (!t) return;
  const parts = t.chunks.map(b64ToBytes); const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total); let off = 0; for (const p of parts) { buf.set(p, off); off += p.length; }
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (sha256 && hex !== sha256) { t.error = 'sha256 不一致，已拒收'; remoteNote.value = '文件校验失败：' + t.name; return; }
  const url = URL.createObjectURL(new Blob([buf])); const a = document.createElement('a'); a.href = url; a.download = t.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  t.received = t.total;
  remoteNote.value = '已下载：' + t.name;
}
function handleRemoteData(ev: Record<string, any>) {
  const kind = String(ev.kind ?? '');
  if (kind === 'hello') {
    remoteCaps.value = Array.isArray(ev.caps) ? ev.caps.map(String) : [];
    if (remoteCaps.value.includes('clipboard-scope')) { queueRemote({ kind: 'clipboard-scope', scope: pendingScope }); remoteScope.value = pendingScope; }
    if (remoteCaps.value.includes('clipboard-watch')) {
      remoteSyncOn.value = true;
      queueRemote({ kind: 'clipboard-sync', enabled: true });
      queueRemote({ kind: 'clipboard-read' });
      startLocalWatcher();
      if (!localReadOk) remoteNote.value = '本机剪贴板读取被拒：远端→本机自动同步仍可用；本机→远端请用「送文本到远端」';
    }
  }
  else if (kind === 'clipboard') {
    const text = String(ev.text ?? '');
    if (ev.auto && !remoteSyncOn.value) return;
    if (!text || text === lastRemoteText) return;
    lastRemoteText = text; lastLocalText = text;
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => { remoteNote.value = '远端剪贴板已同步到本机，可直接粘贴'; }).catch(() => { remoteClipboardPending.value = text; remoteNote.value = '本机剪贴板写入被拒，点「远端剪贴板待复制」手动复制'; });
    else { remoteClipboardPending.value = text; }
  }
  else if (kind === 'clipboard-scope-ack') { remoteScope.value = ev.scope === 'browser' || ev.scope === 'off' ? ev.scope : 'os'; }
  else if (kind === 'clipboard-ack') { remoteNote.value = ev.scope === 'browser' ? '文本已插入远端页面光标处' : '文本已送到执行电脑剪贴板，远端可直接粘贴'; }
  else if (kind === 'files') {
    remoteFilesLoading.value = false;
    remoteFiles.value = Array.isArray(ev.entries) ? ev.entries : [];
    if (ev.path) remoteFilesPath.value = String(ev.path);
    if (Array.isArray(ev.roots) && ev.roots.length) remoteRoots.value = ev.roots;
    else if (!remoteRoots.value.length && ev.path) remoteRoots.value = [{ label: '当前目录', path: String(ev.path) }];
    remoteFilesError.value = ev.error ? String(ev.error) : '';
    if (ev.error) remoteNote.value = '目录不可读：' + ev.error;
  }
  else if (kind === 'file-chunk') { const t = remoteTransfers.value[String(ev.transferId)]; if (t) { t.chunks[Number(ev.index)] = String(ev.chunk); t.received += 1; t.total = Number(ev.total) || t.total; t.size = Number(ev.size) || t.size; t.name = String(ev.name ?? t.name); } }
  else if (kind === 'file-end') { const tid = String(ev.transferId); if (ev.error) { const t = remoteTransfers.value[tid]; if (t) t.error = String(ev.error); remoteNote.value = '拉取失败：' + ev.error; } else { remoteAssemble(tid, String(ev.sha256 ?? '')); } }
  else if (kind === 'file-push-ack') {
    const t = remoteTransfers.value[String(ev.transferId)];
    if (ev.ok) { if (t) t.received = t.total; remoteNote.value = '已上传到示例企业A机交换目录：' + String(ev.name ?? ''); remoteRetryFiles(); }
    else { if (t) t.error = String(ev.error ?? '上传失败'); remoteNote.value = '上传失败：' + String(ev.error ?? ''); }
  }
}
async function remoteDataLoop() {
  while (remoteRunning && remoteSession.value) {
    const id = remoteSession.value.id;
    try {
      const d = await api<{ events?: Record<string, any>[]; stopped?: boolean }>(`/remote/sessions/${id}/data?after=${remoteDataSeq}&wait=25`);
      if (!remoteRunning || remoteSession.value?.id !== id) break;
      for (const ev of d.events ?? []) { remoteDataSeq = Math.max(remoteDataSeq, Number(ev.seq) || 0); handleRemoteData(ev); }
      if (d.stopped) break;
    } catch { if (!remoteRunning) break; await new Promise((r) => setTimeout(r, 1500)); }
  }
}
  return { remoteSession, remoteFrame, remoteStatus, remoteNote, remoteCanvasRef, openRemote, stopRemote, remoteMouse, remoteMove, remoteWheel, remoteKey, focusRemoteCanvas, remoteFiles, remoteFilesPath, remoteFilesOpen, remoteTransfers, remoteCopyFromRemote, remoteSendText, remoteOpenFiles, remoteListDir, remotePullFile, remoteCaps, remoteScope, remoteSyncOn, remoteToggleSync, remoteClipboardPending, remoteCopyPending, remoteTextOpen, remoteTextDraft, remoteSendDraft, remoteRoots, remoteFilesLoading, remoteFilesError, remoteRetryFiles, remoteSelectRoot, remoteActiveRoot, remoteFilesRel, remoteFilesUp, remoteFilesParent, joinRemote, fmtSize, fmtTime, remoteUploadFiles };
}