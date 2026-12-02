import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESULT_PREFIX = 'HUB_SHUNQI_DRY_RUN_RESULT=';

function requiredExact(payload: Record<string, unknown>, key: string, expected: unknown): void {
  if (payload[key] !== expected) throw new Error(`DRY_RUN_PAYLOAD_INVALID:${key}`);
}

function requiredAccount(payload: Record<string, unknown>): void {
  if (typeof payload.enterprise !== 'string' || !payload.enterprise.trim()) throw new Error('DRY_RUN_PAYLOAD_INVALID:enterprise');
  if (typeof payload.accountCode !== 'string' || !/^[a-z0-9]+$/.test(payload.accountCode)) throw new Error('DRY_RUN_PAYLOAD_INVALID:accountCode');
}

function requiredContent(payload: Record<string, unknown>): void {
  const content = payload.content as Record<string, unknown> | undefined;
  if (!content || typeof content !== 'object') throw new Error('DRY_RUN_PAYLOAD_INVALID:content');
  if (typeof content.title !== 'string' || !content.title.trim() || content.title.length > 120) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.title');
  if (typeof content.bodyText !== 'string' || !content.bodyText.trim() || content.bodyText.length > 20000) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.bodyText');
  if (content.keywords !== undefined && (!Array.isArray(content.keywords) || content.keywords.length > 5)) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.keywords');
  if (content.images !== undefined && (!Array.isArray(content.images) || content.images.length > 4 || (content.images as unknown[]).some((x) => typeof x !== 'string' || !(x as string).trim()))) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.images');
  if (content.category !== undefined && (typeof content.category !== 'string' || content.category.length > 120)) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.category');
}

export function validateLegacyShunqiDryRunPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'dryRun', true);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', false);
  requiredExact(payload, 'saveDraft', false);
}

export function validateLegacyShunqiFillPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'mode', 'fill');
  requiredExact(payload, 'dryRun', true);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', false);
  requiredExact(payload, 'saveDraft', false);
  requiredContent(payload);
}

export function validateLegacyShunqiPublishPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'mode', 'publish');
  requiredExact(payload, 'dryRun', false);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', true);
  requiredExact(payload, 'saveDraft', false);
  requiredContent(payload);
  const confirm = payload.confirm as Record<string, unknown> | undefined;
  if (!confirm || confirm.phrase !== (payload.enterprise as string) + ' 真实发布' || typeof confirm.by !== 'string' || !confirm.by || typeof confirm.at !== 'string' || !confirm.at) {
    throw new Error('DRY_RUN_PAYLOAD_INVALID:confirm');
  }
}

export function validateLegacyShunqiVerifyPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'mode', 'verify');
  requiredExact(payload, 'dryRun', true);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', false);
  requiredExact(payload, 'saveDraft', false);
  const content = payload.content as Record<string, unknown> | undefined;
  if (!content || typeof content.title !== 'string' || !content.title.trim() || content.title.length > 120) throw new Error('DRY_RUN_PAYLOAD_INVALID:content.title');
}

export function validateLegacyShunqiEditPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'mode', 'edit');
  requiredExact(payload, 'dryRun', false);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', true);
  requiredExact(payload, 'saveDraft', false);
  requiredContent(payload);
  if (typeof payload.newsId !== 'string' || !payload.newsId.trim()) throw new Error('DRY_RUN_PAYLOAD_INVALID:newsId');
  if (typeof payload.coverFile !== 'string' || !payload.coverFile.trim()) throw new Error('DRY_RUN_PAYLOAD_INVALID:coverFile');
  const confirm = payload.confirm as Record<string, unknown> | undefined;
  if (!confirm || confirm.phrase !== (payload.enterprise as string) + ' 真实发布' || typeof confirm.by !== 'string' || !confirm.by || typeof confirm.at !== 'string' || !confirm.at) {
    throw new Error('DRY_RUN_PAYLOAD_INVALID:confirm');
  }
}

export interface ReauthInput {
  kind: 'password' | 'sms';
  credentials: Record<string, string>;
}

export function validateLegacyShunqiReauthPayload(payload: Record<string, unknown>): void {
  requiredExact(payload, 'mode', 'reauth');
  requiredExact(payload, 'dryRun', true);
  requiredExact(payload, 'platform', 'shunqi');
  requiredAccount(payload);
  requiredExact(payload, 'submit', false);
  requiredExact(payload, 'saveDraft', false);
  if (payload.authKind !== 'password' && payload.authKind !== 'sms') throw new Error('DRY_RUN_PAYLOAD_INVALID:authKind');
  if (typeof payload.reauthInputId !== 'string' || !payload.reauthInputId) throw new Error('DRY_RUN_PAYLOAD_INVALID:reauthInputId');
}

export async function executeLegacyShunqiLane(
  workspace: string | undefined,
  payload: Record<string, unknown>,
  reauthInput?: ReauthInput | null,
): Promise<Record<string, unknown>> {
  const mode = typeof payload.mode === 'string' ? payload.mode : 'probe';
  if (mode === 'fill') validateLegacyShunqiFillPayload(payload);
  else if (mode === 'publish') validateLegacyShunqiPublishPayload(payload);
  else if (mode === 'verify') validateLegacyShunqiVerifyPayload(payload);
  else if (mode === 'edit') validateLegacyShunqiEditPayload(payload);
  else if (mode === 'reauth') validateLegacyShunqiReauthPayload(payload);
  else validateLegacyShunqiDryRunPayload(payload);
  if (!workspace || !path.isAbsolute(workspace)) throw new Error('DRY_RUN_WORKSPACE_REQUIRED');
  const root = path.resolve(workspace);
  if (!existsSync(path.join(root, 'publish-pipeline', 'config.json'))) throw new Error('DRY_RUN_WORKSPACE_INVALID');
  const runner = fileURLToPath(new URL('./legacy-shunqi-runner.js', import.meta.url));
  let payloadDir: string | null = null;
  let payloadFile: string | null = null;
  if (mode !== 'probe') {
    payloadDir = mkdtempSync(path.join(tmpdir(), 'hub-shunqi-'));
    payloadFile = path.join(payloadDir, 'payload.json');
    writeFileSync(payloadFile, JSON.stringify(payload), 'utf8');
  }
  // reauth payload 不含凭据（凭据走 stdin），写临时 payload.json 安全。
  const timeoutMs = (mode === 'publish' || mode === 'edit') ? 300_000 : (mode === 'fill' || mode === 'reauth') ? 180_000 : 120_000;
  try {
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const args = [runner, '--workspace', root, '--mode', mode];
      if (payloadFile) args.push('--payload-file', payloadFile);
      const child = spawn(process.execPath, args, {
        env: { ...process.env, WS_ROOT: root },
        windowsHide: true,
        stdio: [mode === 'reauth' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (mode === 'reauth') {
        // 凭据只经 stdin 管道进子进程内存：不写盘、不进 argv/env（进程列表可见）。
        child.stdin!.end(JSON.stringify({ reauthInput: reauthInput ?? null }));
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error('DRY_RUN_TIMEOUT'));
      }, timeoutMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 128_000) {
          child.kill();
          fail(new Error('DRY_RUN_OUTPUT_TOO_LARGE'));
        }
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_384);
      });
      child.on('error', () => fail(new Error('DRY_RUN_PROCESS_ERROR')));
      child.on('close', (code) => {
        if (settled) return;
        const line = stdout.split(/\r?\n/).find((item) => item.startsWith(RESULT_PREFIX));
        if (!line) {
          const detail = stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300);
          return fail(new Error(`DRY_RUN_RESULT_MISSING${detail ? `:${detail}` : ''}`));
        }
        try {
          const parsed = JSON.parse(line.slice(RESULT_PREFIX.length)) as Record<string, unknown>;
          settled = true;
          clearTimeout(timer);
          if (code !== 0 || parsed.ok !== true) {
            // 1128 r29 M0：失败也把 runner 结构化结果（code/authScreenshot/keepForHuman）附挂到错误，
            // 供 agent 合并进 complete.result——风控待办建单与授权视图截图都依赖它，原先被丢弃。
            const laneError = new Error(`${String(parsed.code ?? 'DRY_RUN_FAILED')}:${String(parsed.message ?? `exit=${code}`)}`.slice(0, 500));
            (laneError as Error & { laneResult?: Record<string, unknown> }).laneResult = parsed;
            return reject(laneError);
          }
          resolve(parsed);
        } catch {
          fail(new Error('DRY_RUN_RESULT_INVALID'));
        }
      });
    });
    if (mode === 'publish') {
      if (result.publishCalled !== true || result.submissionStarted !== true || result.draftSaved !== false) {
        throw new Error('DRY_RUN_SAFETY_RESULT_INVALID');
      }
      if (typeof result.publicUrl !== 'string' || !/^https?:\/\//.test(result.publicUrl)) {
        throw new Error('DRY_RUN_SAFETY_RESULT_INVALID:publicUrl');
      }
    } else if (result.submissionStarted !== false || result.publishCalled !== false || result.draftSaved !== false) {
      throw new Error('DRY_RUN_SAFETY_RESULT_INVALID');
    }
    return result;
  } finally {
    if (payloadDir) rmSync(payloadDir, { recursive: true, force: true });
  }
}

export async function executeLegacyShunqiDryRun(
  workspace: string | undefined,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (payload.mode === 'verify') return executeLegacyShunqiLane(workspace, { ...payload, mode: 'verify' });
  return executeLegacyShunqiLane(workspace, { ...payload, mode: 'probe' });
}