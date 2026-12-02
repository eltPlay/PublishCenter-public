import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HubHttpClient, HubHttpError } from './http.js';
import { executeLegacyShunqiDryRun, executeLegacyShunqiLane } from './legacy-shunqi.js';
import { executeLegacyPlatformLane } from './legacy-platform.js';
import { executeRemoteBrowserSession } from './remote-browser.js';
import { executeContentValidation } from './content-gates.js';
import { EXECUTION_PACKAGE, EXECUTION_PACKAGE_SHA256 } from './execution-package.js';

const STATE_SCHEMA = 1;
export const WORKER_VERSION = '0.4.0';

interface WorkerState {
  schemaVersion: number;
  hubUrl: string;
  label: string;
  caFile?: string;
  enrollmentToken: string;
  workerId?: string;
  sessionToken?: string;
  sessionExpiresAt?: string;
}

interface ClaimedJob {
  id: string;
  type: 'synthetic.echo' | 'legacy.shunqi.dry_run' | 'legacy.shunqi.fill_only' | 'legacy.shunqi.publish' | 'content.validate' | `legacy.${string}.dry_run` | `legacy.${string}.publish`;
  tenantId: string;
  groupKey: string;
  payload: Record<string, unknown>;
  leaseToken: string;
  leaseId: string;
  leaseSeconds: number;
  attempt: number;
  reauthInput?: { kind: 'password' | 'sms'; credentials: Record<string, string> };
}

export interface AgentContext {
  hostname: string;
  capabilities: string[];
  network: Record<string, unknown>;
  legacyWorkspace?: string;
  legacyShunqiDryRunExecutor?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  claimWaitSeconds?: number;
}

async function saveState(stateFile: string, state: WorkerState) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  const temporary = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, stateFile);
}

// 1202 r33：ops 命令本地执行（powershell），截断输出+超时杀；与 InboxPoll 同信任域（公司 ADMIN 投递）。
function runOpsCommand(script: string, timeoutSec: number): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, Math.min(600, Math.max(5, timeoutSec)) * 1000);
    child.stdout.on('data', (c: Buffer) => { stdout = (stdout + c.toString('utf8')).slice(-200000); });
    child.stderr.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-20000); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exit: code, stdout, stderr }); });
    child.on('error', () => { clearTimeout(timer); resolve({ exit: null, stdout, stderr: 'spawn failed' }); });
  });
}

export class WorkerAgent {
  private constructor(private readonly stateFile: string, private state: WorkerState, private readonly client: HubHttpClient, private readonly context: AgentContext) {}

  static async init(options: { stateFile: string; hubUrl: string; label: string; caFile?: string }) {
    await HubHttpClient.create(options.hubUrl, options.caFile);
    const state: WorkerState = {
      schemaVersion: STATE_SCHEMA,
      hubUrl: options.hubUrl,
      label: options.label,
      ...(options.caFile ? { caFile: options.caFile } : {}),
      enrollmentToken: randomBytes(32).toString('base64url'),
    };
    await saveState(options.stateFile, state);
    return {
      ok: true as const,
      label: options.label,
      enrollmentHash: createHash('sha256').update(state.enrollmentToken).digest('hex'),
      stateFile: options.stateFile,
      secretPrinted: false,
    };
  }

  static async load(stateFile: string, context: AgentContext): Promise<WorkerAgent> {
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as WorkerState;
    if (state.schemaVersion !== STATE_SCHEMA || !state.hubUrl || !state.label || !state.enrollmentToken) {
      throw new Error('Worker 状态文件格式不受支持');
    }
    const client = await HubHttpClient.create(state.hubUrl, state.caFile);
    return new WorkerAgent(stateFile, state, client, context);
  }

  private networkInput() {
    return {
      ...this.context.network,
      executionPackage: {
        id: EXECUTION_PACKAGE.package_id,
        version: EXECUTION_PACKAGE.package_version,
        sha256: EXECUTION_PACKAGE_SHA256,
        capabilities: EXECUTION_PACKAGE.capabilities,
        externalSideEffects: EXECUTION_PACKAGE.external_side_effects,
      },
    };
  }

  private sessionInput() {
    return {
      token: this.state.enrollmentToken,
      hostname: this.context.hostname,
      version: WORKER_VERSION,
      capabilities: this.context.capabilities,
      network: this.networkInput(),
    };
  }

  private async saveSession(response: { workerId: string; sessionToken: string; expiresAt: string }) {
    this.state.workerId = response.workerId;
    this.state.sessionToken = response.sessionToken;
    this.state.sessionExpiresAt = response.expiresAt;
    await saveState(this.stateFile, this.state);
  }

  private async resume() {
    if (!this.state.workerId) throw new Error('Worker 尚未注册，不能恢复会话');
    const response = await this.client.post<{
      workerId: string; sessionToken: string; expiresAt: string;
    }>('/api/v1/worker/resume', { ...this.sessionInput(), workerId: this.state.workerId });
    if (response.workerId !== this.state.workerId) throw new Error('Hub 返回了不同的 Worker 身份');
    await this.saveSession(response);
  }

  private async ensureSession() {
    const expiresAt = this.state.sessionExpiresAt ? Date.parse(this.state.sessionExpiresAt) : 0;
    if (this.state.sessionToken && this.state.workerId && expiresAt > Date.now() + 30_000) return;
    if (this.state.workerId) {
      await this.resume();
      return;
    }
    const response = await this.client.post<{
      workerId: string; sessionToken: string; expiresAt: string;
    }>('/api/v1/worker/enroll', this.sessionInput());
    await this.saveSession(response);
  }

  private async heartbeat() {
    await this.ensureSession();
    const send = () => this.client.post<{ expiresAt: string }>('/api/v1/worker/heartbeat', {
      version: WORKER_VERSION,
      capabilities: this.context.capabilities,
      network: this.networkInput(),
    }, this.state.sessionToken!);
    let response: { expiresAt: string };
    try {
      response = await send();
    } catch (error) {
      if (!(error instanceof HubHttpError) || error.code !== 'WORKER_UNAUTHORIZED') throw error;
      await this.resume();
      response = await send();
    }
    this.state.sessionExpiresAt = response.expiresAt;
  }

  private async execute(job: ClaimedJob): Promise<{ title: string; result: Record<string, unknown> }> {
    // 1128 r29 M1：远程接管（mode=remote）——长会话，租约由 once() 续租保活；画面/输入经 Hub 内存中继。
    if (job.payload.mode === 'remote' && job.payload.sessionId) {
      const result = await executeRemoteBrowserSession(this.context.legacyWorkspace, job.payload, this.client, this.state.sessionToken!);
      return { title: '远程接管浏览器（人工验证）', result };
    }
    if (job.type === 'content.validate') {
      return { title: '基础内容检查（不发布）', result: await executeContentValidation(job.payload) };
    }
    if (job.type === 'legacy.shunqi.dry_run') {
      if (job.payload.mode === 'reauth') {
        const result = await executeLegacyShunqiLane(this.context.legacyWorkspace, job.payload, job.reauthInput ?? null);
        return { title: '示例企业A2顺企远程登录协助（不发布）', result };
      }
      const result = this.context.legacyShunqiDryRunExecutor
        ? await this.context.legacyShunqiDryRunExecutor(job.payload)
        : await executeLegacyShunqiDryRun(this.context.legacyWorkspace, job.payload);
      return { title: '示例企业A2顺企非提交探测', result };
    }
    if (job.type === 'legacy.shunqi.fill_only' || job.type === 'legacy.shunqi.publish') {
      const result = await executeLegacyShunqiLane(this.context.legacyWorkspace, job.payload);
      return { title: job.type === 'legacy.shunqi.fill_only' ? '示例企业A2顺企填表验收（不提交）' : '示例企业A2顺企真实发布试切', result };
    }
    // 1128 r21：全平台统一 lane（其余平台复用单一参数化 runner＋共享硬线源）。
    const generic = /^legacy\.([a-z]+)\.(dry_run|publish)$/.exec(job.type);
    if (generic && generic[1] !== 'shunqi') {
      const laneMode = job.payload.mode === 'reauth' ? 'reauth' : generic[2] === 'publish' ? 'publish' : 'probe';
      const result = await executeLegacyPlatformLane(this.context.legacyWorkspace, { ...job.payload, mode: laneMode }, job.reauthInput ?? null);
      return { title: `${generic[1]} ${laneMode === 'publish' ? '真实发布' : laneMode === 'reauth' ? '远程登录协助' : '非提交探测'}`, result };
    }
    const title = typeof job.payload.title === 'string' ? job.payload.title : 'Phase 3 合成文档';
    const echo = createHash('sha256').update(JSON.stringify(job.payload)).digest('hex');
    return { title, result: { synthetic: true, tenantId: job.tenantId, groupKey: job.groupKey, title, echo } };
  }

  async once(waitSeconds = 0) {
    await this.heartbeat();
    const session = this.state.sessionToken!;
    const wait = Number.isFinite(waitSeconds) ? Math.min(30, Math.max(0, Math.floor(waitSeconds))) : 0;
    let pollMode: 'long' | 'short' = wait > 0 ? 'long' : 'short';
    let claimed: { job: ClaimedJob | null; waitedMs?: number };
    try {
      claimed = await this.client.post<{ job: ClaimedJob | null; waitedMs?: number }>(
        '/api/v1/worker/jobs/wait', { waitSeconds: wait }, session, (wait + 10) * 1000,
      );
    } catch (error) {
      if (!(error instanceof HubHttpError) || error.statusCode !== 404) throw error;
      pollMode = 'short';
      claimed = await this.client.post<{ job: ClaimedJob | null }>('/api/v1/worker/jobs/claim', {}, session);
    }
    if (!claimed.job) {
      return { ok: true as const, workerId: this.state.workerId!, heartbeat: true, job: null, pollMode, waitedMs: claimed.waitedMs ?? 0 };
    }
    const job = claimed.job;
    await this.client.post(`/api/v1/worker/jobs/${job.id}/heartbeat`, { leaseToken: job.leaseToken }, session);
    // 长任务（F/G/内容检查可达数分钟）期间持续续租＋会话心跳，避免 30s 租约中途过期被判 UNKNOWN／丢回报
    const leaseMs = Math.max(5, Math.floor((job.leaseSeconds ?? 30) / 3)) * 1000;
    const renew = setInterval(() => {
      this.client.post(`/api/v1/worker/jobs/${job.id}/heartbeat`, { leaseToken: job.leaseToken }, session).catch(() => undefined);
      this.heartbeat().catch(() => undefined);
    }, leaseMs);
    let executed: { title: string; result: Record<string, unknown> };
    try {
      executed = await this.execute(job);
    } catch (error) {
      // 1128 r29 M0：合并 runner 失败结构化结果（code/authScreenshot/keepForHuman），供风控建单与授权视图截图。
      const laneResult = (error as Error & { laneResult?: Record<string, unknown> }).laneResult;
      await this.client.post(`/api/v1/worker/jobs/${job.id}/complete`, {
        leaseToken: job.leaseToken,
        outcome: 'RETRYABLE_FAILED',
        error: error instanceof Error ? error.message : String(error),
        result: {
          dryRun: !/\.publish$/.test(job.type),
          ...(laneResult && typeof laneResult === 'object' ? laneResult : {}),
          ...(job.type === 'content.validate' ? { contentValidation: true, readOnly: true, externalSideEffects: false } : {}),
          submissionStarted: false,
        },
      }, session);
      throw error;
    } finally {
      clearInterval(renew);
    }
    const { title, result } = executed;
    await this.client.post(`/api/v1/worker/jobs/${job.id}/complete`, {
      leaseToken: job.leaseToken,
      outcome: 'SUCCEEDED',
      result,
    }, session);
    return {
      ok: true as const,
      workerId: this.state.workerId!,
      heartbeat: true,
      pollMode,
      waitedMs: claimed.waitedMs ?? 0,
      job: { id: job.id, tenantId: job.tenantId, groupKey: job.groupKey, title, status: 'SUCCEEDED', result },
    };
  }

  // 1202 r33：ops 长轮询与作业通道并行；取命令→执行→回报回执。
  private async opsLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.ensureSession();
        const r = await this.client.post<{ commands?: { id: string; script: string; timeoutSec: number }[] }>('/api/v1/worker/ops/wait', { waitSeconds: 25 }, this.state.sessionToken!, 35_000);
        for (const c of r.commands ?? []) {
          if (signal.aborted) break;
          const out = await runOpsCommand(c.script, c.timeoutSec);
          await this.client.post('/api/v1/worker/ops/receipt', { id: c.id, ...out }, this.state.sessionToken!).catch(() => undefined);
        }
      } catch { await new Promise((r) => setTimeout(r, 2000)); }
    }
  }

  async run(signal: AbortSignal) {
    void this.opsLoop(signal);
    let failureDelay = 1000;
    while (!signal.aborted) {
      let pause = 0;
      try {
        const result = await this.once(this.context.claimWaitSeconds ?? 25);
        failureDelay = 1000;
        if (result.job) console.log(JSON.stringify(result));
        pause = !result.job && result.pollMode === 'short' ? 5000 : 0;
      } catch (error) {
        console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), retryDelayMs: failureDelay }));
        pause = failureDelay;
        failureDelay = Math.min(30_000, failureDelay * 2);
      }
      if (pause <= 0) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }
}
