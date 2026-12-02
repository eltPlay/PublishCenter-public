// 1128 r21：全平台统一 lane 入口（新系统侧）。复用单一参数化 runner（legacy-shunqi-runner.js），
// 校验参数化（platform/enterprise/account），硬线预检在 runner 内消费 platform-rules 唯一正本。
// 旧适配器不动；安全绑定（别名/scope/暂停/端口/profile/锁）由 runner 统一执行。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORM_RULES } from './platform-rules.js';

const RESULT_PREFIX = 'HUB_SHUNQI_DRY_RUN_RESULT=';

function req(payload: Record<string, unknown>, key: string, expected: unknown): void {
  if (payload[key] !== expected) throw new Error(`DRY_RUN_PAYLOAD_INVALID:${key}`);
}

export function validateLegacyPlatformPayload(payload: Record<string, unknown>): void {
  const platform = String(payload.platform || '');
  if (!PLATFORM_RULES[platform]) throw new Error('DRY_RUN_PAYLOAD_INVALID:platform');
  const mode = String(payload.mode || 'probe');
  const enterprise = String(payload.enterprise || '');
  const accountCode = String(payload.accountCode || '');
  if (!enterprise || !accountCode) throw new Error('DRY_RUN_PAYLOAD_INVALID:enterprise');
  if (mode === 'publish') {
    req(payload, 'dryRun', false); req(payload, 'submit', true); req(payload, 'saveDraft', false);
    const content = payload.content as Record<string, unknown> | undefined;
    if (!content || typeof content.title !== 'string' || !content.title.trim()) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.title');
    if (typeof content.bodyText !== 'string' || !content.bodyText.trim()) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.bodyText');
    const confirm = payload.confirm as Record<string, unknown> | undefined;
    if (!confirm || confirm.phrase !== enterprise + ' 真实发布' || typeof confirm.by !== 'string' || !confirm.by || typeof confirm.at !== 'string' || !confirm.at) throw new Error('DRY_RUN_PAYLOAD_INVALID:confirm');
  } else {
    req(payload, 'dryRun', true); req(payload, 'submit', false); req(payload, 'saveDraft', false);
  }
}

export async function executeLegacyPlatformLane(
  workspace: string | undefined,
  payload: Record<string, unknown>,
  reauthInput?: { kind: 'password' | 'sms'; credentials: Record<string, string> } | null,
): Promise<Record<string, unknown>> {
  validateLegacyPlatformPayload(payload);
  if (!workspace || !path.isAbsolute(workspace)) throw new Error('DRY_RUN_WORKSPACE_REQUIRED');
  const root = path.resolve(workspace);
  if (!existsSync(path.join(root, 'publish-pipeline', 'config.json'))) throw new Error('DRY_RUN_WORKSPACE_INVALID');
  const mode = String(payload.mode || 'probe');
  const runner = fileURLToPath(new URL('./legacy-shunqi-runner.js', import.meta.url));
  let payloadDir: string | null = null; let payloadFile: string | null = null;
  if (mode !== 'probe') {
    payloadDir = mkdtempSync(path.join(tmpdir(), 'hub-platform-'));
    payloadFile = path.join(payloadDir, 'payload.json');
    writeFileSync(payloadFile, JSON.stringify(payload), 'utf8');
  }
  const timeoutMs = mode === 'publish' ? 300_000 : mode === 'reauth' ? 180_000 : 120_000;
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const args = [runner, '--workspace', root, '--mode', mode];
      if (payloadFile) args.push('--payload-file', payloadFile);
      const child = spawn(process.execPath, args, { env: { ...process.env, WS_ROOT: root }, windowsHide: true, stdio: [mode === 'reauth' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      if (mode === 'reauth') child.stdin!.end(JSON.stringify({ reauthInput: reauthInput ?? null }));
      let stdout = ''; let stderr = ''; let settled = false;
      const fail = (e: Error) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
      const timer = setTimeout(() => { child.kill(); fail(new Error('DRY_RUN_TIMEOUT')); }, timeoutMs);
      child.stdout!.on('data', (c: Buffer) => { stdout += c.toString('utf8'); if (stdout.length > 128_000) { child.kill(); fail(new Error('DRY_RUN_OUTPUT_TOO_LARGE')); } });
      child.stderr!.on('data', (c: Buffer) => { stderr = `${stderr}${c.toString('utf8')}`.slice(-16_384); });
      child.on('error', () => fail(new Error('DRY_RUN_PROCESS_ERROR')));
      child.on('close', (code) => {
        if (settled) return;
        const line = stdout.split(/\r?\n/).find((i) => i.startsWith(RESULT_PREFIX));
        if (!line) return fail(new Error(`DRY_RUN_RESULT_MISSING:${stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) ?? ''}`));
        try {
          const parsed = JSON.parse(line.slice(RESULT_PREFIX.length)) as Record<string, unknown>;
          settled = true; clearTimeout(timer);
          if (code !== 0 || parsed.ok !== true) return reject(new Error(`${String(parsed.code ?? 'DRY_RUN_FAILED')}:${String(parsed.message ?? `exit=${code}`)}`.slice(0, 500)));
          resolve(parsed);
        } catch { fail(new Error('DRY_RUN_RESULT_INVALID')); }
      });
    });
  } finally {
    if (payloadDir) rmSync(payloadDir, { recursive: true, force: true });
  }
}