import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { HubHttpClient } from './http.js';

// 1128 r29 M1：远程接管父进程中继——spawn runner remote 模式，stdout 帧 → Hub 推帧，Hub 长轮询输入 → runner stdin。
// 画面/输入只经 Hub 内存中转（TLS 内），不落盘。会话停止（Hub stopped）即通知 runner 退出并回报。
const FRAME_PREFIX = 'HUB_REMOTE_FRAME=';
const DATA_PREFIX = 'HUB_REMOTE_DATA=';
const RESULT_PREFIX = 'HUB_SHUNQI_DRY_RUN_RESULT=';

export async function executeRemoteBrowserSession(
  workspace: string | undefined,
  payload: Record<string, unknown>,
  client: HubHttpClient,
  sessionToken: string,
): Promise<Record<string, unknown>> {
  const sessionId = String(payload.sessionId ?? '');
  if (!sessionId) throw new Error('REMOTE_SESSION_ID_MISSING');
  if (!workspace || !path.isAbsolute(workspace)) throw new Error('DRY_RUN_WORKSPACE_REQUIRED');
  const root = path.resolve(workspace);
  if (!existsSync(path.join(root, 'publish-pipeline', 'config.json'))) throw new Error('DRY_RUN_WORKSPACE_INVALID');
  const runner = fileURLToPath(new URL('./legacy-shunqi-runner.js', import.meta.url));
  const payloadDir = mkdtempSync(path.join(tmpdir(), 'hub-remote-'));
  const payloadFile = path.join(payloadDir, 'payload.json');
  writeFileSync(payloadFile, JSON.stringify({ ...payload, mode: 'remote' }), 'utf8');
  const child = spawn(process.execPath, [runner, '--workspace', root, '--mode', 'remote', '--payload-file', payloadFile], {
    env: { ...process.env, WS_ROOT: root }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stopped = false;
  let resultLine: string | null = null;
  let stderr = '';
  const pushFrame = async (jpeg: string, width: number, height: number) => {
    try {
      const resp = await client.post<{ stopped?: boolean }>(`/api/v1/worker/remote/${sessionId}/frame`, { jpeg, width, height }, sessionToken, 15_000);
      if (resp?.stopped) stopped = true;
    } catch { /* 推帧失败忽略，下一帧重试 */ }
  };
  const pushData = async (event: Record<string, unknown>) => {
    try { await client.post(`/api/v1/worker/remote/${sessionId}/data`, { event }, sessionToken, 15_000); } catch { /* 回传失败忽略 */ }
  };
  const frameRl = createInterface({ input: child.stdout! });
  frameRl.on('line', (line: string) => {
    if (line.startsWith(FRAME_PREFIX)) {
      try { const f = JSON.parse(line.slice(FRAME_PREFIX.length)) as { jpeg?: string; width?: number; height?: number }; pushFrame(String(f.jpeg ?? ''), Number(f.width ?? 0), Number(f.height ?? 0)); } catch { /* ignore */ }
    } else if (line.startsWith(DATA_PREFIX)) {
      try { pushData(JSON.parse(line.slice(DATA_PREFIX.length)) as Record<string, unknown>); } catch { /* ignore */ }
    } else if (line.startsWith(RESULT_PREFIX)) {
      resultLine = line.slice(RESULT_PREFIX.length);
    }
  });
  child.stderr!.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-8192); });
  const inputLoop = (async () => {
    while (!stopped) {
      let resp: { events?: Record<string, unknown>[]; stopped?: boolean };
      try { resp = await client.post<{ events?: Record<string, unknown>[]; stopped?: boolean }>(`/api/v1/worker/remote/${sessionId}/input`, { waitSeconds: 2 }, sessionToken, 15_000); }
      catch { await new Promise((r) => setTimeout(r, 1000)); continue; }
      if (resp?.stopped) { stopped = true; break; }
      if (resp?.events?.length) { try { child.stdin!.write(JSON.stringify({ type: 'input', events: resp.events }) + '\n'); } catch { /* ignore */ } }
    }
    try { child.stdin!.write(JSON.stringify({ type: 'stop' }) + '\n'); child.stdin!.end(); } catch { /* ignore */ }
  })();
  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(-1); }, 11 * 60 * 1000);
    child.on('close', (code) => { clearTimeout(timer); resolve(code ?? 0); });
    child.on('error', () => { clearTimeout(timer); resolve(-1); });
  });
  stopped = true;
  await inputLoop.catch(() => undefined);
  frameRl.close();
  rmSync(payloadDir, { recursive: true, force: true });
  let parsed: Record<string, unknown> = {};
  if (resultLine) { try { parsed = JSON.parse(resultLine) as Record<string, unknown>; } catch { /* ignore */ } }
  if (exitCode !== 0 || parsed.ok !== true) {
    const detail = stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 200);
    throw new Error(`${String(parsed.code ?? 'REMOTE_FAILED')}:${String(parsed.message ?? detail ?? `exit=${exitCode}`)}`.slice(0, 300));
  }
  return { ...parsed, dryRun: true, submissionStarted: false, publishCalled: false, draftSaved: false };
}