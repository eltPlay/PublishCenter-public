import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HubDatabase } from './database.js';
import { EXECUTION_PACKAGE, EXECUTION_PACKAGE_SHA256, RULE_PACK_SHA256 } from './execution-package.js';

type DatabaseExecutor = HubDatabase;

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const LEASE_TTL_SECONDS = 30;
const WORKER_OFFLINE_SECONDS = 90;

// 1128 r26：凭据中转（远程登录协助，试点顺企）。凭据只存 Hub 进程内存：不落库/不打日志/不进 result/不写盘，
// 用完即焚。任务 payload 只带 reauthInputId 引用；claim 时一次性附挂给目标 worker 的响应体（TLS 内）。
const REAUTH_INPUT_TTL_MS = 5 * 60 * 1000;
const REAUTH_CODE_TTL_MS = 2 * 60 * 1000;
const REAUTH_AWAIT_TTL_MS = 3 * 60 * 1000;
export const REAUTH_PILOT_PLATFORMS: ReadonlySet<string> = new Set(['shunqi']);

export interface WorkerIdentity {
  workerId: string;
  label: string;
  sessionHash: string;
  maxConcurrency: number;
  capabilities: string[];
}

export interface EnrollInput {
  token: string;
  hostname: string;
  version: string;
  capabilities: string[];
  network: Record<string, unknown>;
}

export interface ResumeInput extends EnrollInput {
  workerId: string;
}

export interface SyntheticJobInput {
  tenantId: string;
  groupKey: string;
  targetWorkerId?: string | null;
  message: string;
  title?: string;
  availableAt?: string;
  maxAttempts?: number;
}

export type ExecutionJobType = 'synthetic.echo' | 'legacy.shunqi.dry_run' | 'legacy.shunqi.fill_only' | 'legacy.shunqi.publish' | 'content.validate' | `legacy.${string}.dry_run` | `legacy.${string}.publish`;

export interface LegacyShunqiDryRunInput {
  targetWorkerId: string;
  availableAt?: string;
  maxAttempts?: number;
  actorUserId?: string;
}

export interface ContentValidationJobInput {
  tenantId: string;
  assetId: string;
  revisionId: string;
  title: string;
  content: string;
  contentSha256: string;
  targetWorkerId?: string | null;
  actorUserId: string;
}

export interface ReauthInputJobInput {
  targetWorkerId: string;
  platform: string;
  enterprise: string;
  accountCode: string;
  authKind: 'password' | 'sms';
  account?: string;
  password?: string;
  phone?: string;
  tenantId?: string;
  actorUserId: string;
  actorLogin: string;
}

interface ReauthRelayEntry {
  jobId: string;
  targetWorkerId: string;
  kind: 'password' | 'sms';
  credentials: Record<string, string>;
  expiresAt: number;
}

export interface TenantWorkerBindingInput {
  tenantId: string;
  groupKey: string;
  workerId: string;
  capabilities: string[];
  actor: string;
}

export class WorkerControlError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'WorkerControlError';
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function cleanText(value: unknown, field: string, maxLength = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new WorkerControlError('INVALID_INPUT', `${field} 格式不正确`);
  }
  return value.trim();
}

function cleanCapabilities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 80))];
}

function cleanNetwork(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const json = JSON.stringify(value);
  if (json.length > 16_384) throw new WorkerControlError('INVALID_INPUT', 'network 过大');
  return value as Record<string, unknown>;
}

function assertContentGateResult(job: {
  payload: Record<string, unknown>;
  submission_started_at: Date | string | null;
}, result: Record<string, unknown>) {
  const fail = () => { throw new WorkerControlError('CONTENT_GATE_RESULT_INVALID', '内容检查回报不符合只读协议', 400); };
  if (job.submission_started_at || result.contentValidation !== true || result.readOnly !== true ||
      result.submissionStarted !== false || result.externalSideEffects !== false || 'content' in result) fail();
  const report = result.gateReport;
  if (!report || typeof report !== 'object' || Array.isArray(report)) fail();
  const gate = report as Record<string, unknown>;
  if (gate.schema_version !== 1 || !['PASS', 'FAIL'].includes(String(gate.status)) ||
      gate.publish_eligibility !== 'NOT_EVALUATED' || gate.read_only !== true || gate.external_side_effects !== false ||
      gate.content_sha256 !== job.payload.contentSha256 || !Array.isArray(gate.checks) || gate.checks.length > 64) fail();
  const executionPackage = gate.execution_package as Record<string, unknown> | undefined;
  const rulePack = gate.rule_pack as Record<string, unknown> | undefined;
  if (!executionPackage || executionPackage.sha256 !== job.payload.executionPackageSha256 ||
      !rulePack || rulePack.sha256 !== job.payload.rulePackSha256) fail();
  for (const check of gate.checks as unknown[]) {
    if (!check || typeof check !== 'object' || Array.isArray(check)) fail();
    const item = check as Record<string, unknown>;
    if (typeof item.rule_id !== 'string' || !['PASS', 'FAIL'].includes(String(item.status)) ||
        !['BLOCKER', 'WARNING'].includes(String(item.severity)) || typeof item.message !== 'string' || item.message.length > 500) fail();
  }
  if (JSON.stringify(result).length > 262_144) fail();
}

export class WorkerControl {
  private readonly jobEvents = new EventEmitter();
  private readonly notificationTimers = new Set<NodeJS.Timeout>();
  private closed = false;
  private readonly reauthRelay = new Map<string, ReauthRelayEntry>();
  private readonly reauthAwaiting = new Map<string, { expiresAt: number }>();
  private readonly reauthCode = new Map<string, { code: string; expiresAt: number }>();
  private readonly reauthPurgeTimer: NodeJS.Timeout;

  constructor(private readonly database: HubDatabase) {
    this.jobEvents.setMaxListeners(0);
    this.reauthPurgeTimer = setInterval(() => this.purgeExpiredReauth(), 30_000);
    this.reauthPurgeTimer.unref();
  }

  notifyJobAvailable(availableAt?: string) {
    if (this.closed) return;
    const parsed = availableAt ? Date.parse(availableAt) : 0;
    const delay = Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : 0;
    if (delay > 0) {
      const timer = setTimeout(() => {
        this.notificationTimers.delete(timer);
        if (!this.closed) this.jobEvents.emit('available');
      }, Math.min(delay, 2_147_000_000));
      this.notificationTimers.add(timer);
      return;
    }
    this.jobEvents.emit('available');
  }

  private async publishJobAvailable(jobId: string, targetWorkerId: string | null, availableAt: string) {
    this.notifyJobAvailable(availableAt);
    if (this.database.notifyJobAvailable) {
      try {
        await this.database.notifyJobAvailable(JSON.stringify({ jobId, targetWorkerId, availableAt }));
      } catch {
        // Long-poll timeout remains the fallback when a notification cannot be delivered.
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.notificationTimers) clearTimeout(timer);
    this.notificationTimers.clear();
    clearInterval(this.reauthPurgeTimer);
    this.reauthRelay.clear();
    this.reauthAwaiting.clear();
    this.reauthCode.clear();
    this.jobEvents.emit('available');
    this.jobEvents.removeAllListeners();
  }


  async approveEnrollment(input: { tokenHash: string; label: string; maxConcurrency?: number; ttlMinutes?: number }) {
    const tokenHash = input.tokenHash.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) throw new WorkerControlError('INVALID_INPUT', 'tokenHash 必须是 SHA-256');
    const label = cleanText(input.label, 'label');
    const id = `enr_${randomUUID()}`;
    const ttlMinutes = Math.min(Math.max(input.ttlMinutes ?? 60, 1), 24 * 60);
    const maxConcurrency = Math.min(Math.max(input.maxConcurrency ?? 1, 1), 16);
    await this.database.query(
      `INSERT INTO worker_enrollments (id, token_hash, label, max_concurrency, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5::text || ' minutes')::interval)`,
      [id, tokenHash, label, maxConcurrency, String(ttlMinutes)],
    );
    return { id, label, maxConcurrency, tokenHash };
  }

  async ensureSyntheticTenant() {
    await this.database.query(
      `INSERT INTO tenants (id, source_label, display_name, environment, review_status)
       VALUES ('tenant-phase3-synthetic', 'Phase3合成试验', 'Phase 3 合成试验', 'UNREVIEWED', 'PENDING')
       ON CONFLICT (id) DO NOTHING`,
    );
    return { tenantId: 'tenant-phase3-synthetic' };
  }

  async ensureTenantANetworkTenant() {
    const aliases = [
      ['示例企业A', 'net'],
      ['示例企业A1', 'a1'],
      ['示例企业A2', 'a2'],
      ['示例企业A3', 'a3'],
      ['示例企业A4', 'a4'],
    ] as const;
    return this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO tenants (id, source_label, display_name, environment, review_status)
         VALUES ('tenant-tenant_a-network', '示例企业A', '示例企业A', 'TEST', 'REVIEWED')
         ON CONFLICT (id) DO NOTHING`,
      );
      const tenant = await transaction.query<{ source_label: string; environment: string; review_status: string }>(
        "SELECT source_label, environment, review_status FROM tenants WHERE id = 'tenant-tenant_a-network'",
      );
      const row = tenant.rows[0];
      if (!row || row.source_label !== '示例企业A' || row.environment !== 'TEST' || row.review_status !== 'REVIEWED') {
        throw new WorkerControlError('TENANT_MAPPING_CONFLICT', '示例企业A正式租户与已确认测试映射冲突', 409);
      }
      for (const [sourceLabel, accountCode] of aliases) {
        await transaction.query(
          'INSERT INTO tenant_aliases (source_label, tenant_id, account_code) VALUES ($1, $2, $3) ON CONFLICT (source_label) DO NOTHING',
          [sourceLabel, 'tenant-tenant_a-network', accountCode],
        );
      }
      const stored = await transaction.query<{ source_label: string; tenant_id: string; account_code: string }>(
        'SELECT source_label, tenant_id, account_code FROM tenant_aliases WHERE source_label = ANY($1::text[]) ORDER BY account_code',
        [aliases.map(([label]) => label)],
      );
      const expectedAccounts = new Map<string, string>(aliases.map(([label, code]) => [label, code]));
      if (stored.rows.length !== aliases.length || stored.rows.some((item) => item.tenant_id !== 'tenant-tenant_a-network' || item.account_code !== expectedAccounts.get(item.source_label))) {
        throw new WorkerControlError('TENANT_ALIAS_CONFLICT', '示例企业A来源标签存在冲突，未覆盖旧映射', 409);
      }
      return { tenantId: 'tenant-tenant_a-network', environment: 'TEST', aliases: stored.rows };
    });
  }

  async bindTenantAHomeWorker(workerId: string) {
    const id = cleanText(workerId, 'workerId');
    return this.database.transaction(async (transaction) => {
      const worker = await transaction.query<{ label: string }>('SELECT label FROM workers WHERE id = $1 FOR UPDATE', [id]);
      if (worker.rows[0]?.label !== '示例企业A机') throw new WorkerControlError('HOME_WORKER_MISMATCH', '示例企业A顺企 home worker 必须绑定到已登记的“示例企业A机”', 409);
      const updated = await transaction.query("UPDATE tenants SET home_worker_id = $1 WHERE id = 'tenant-tenant_a-network' RETURNING id", [id]);
      if (!updated.rows.length) throw new WorkerControlError('TENANT_MAPPING_NOT_READY', '请先创建示例企业A测试租户映射', 409);
      return { tenantId: 'tenant-tenant_a-network', homeWorkerId: id };
    });
  }

  async enroll(input: EnrollInput) {
    const token = cleanText(input.token, 'token', 512);
    const hostname = cleanText(input.hostname, 'hostname');
    const version = cleanText(input.version, 'version', 80);
    const capabilities = cleanCapabilities(input.capabilities);
    const network = cleanNetwork(input.network);
    const tokenHash = hashToken(token);
    const sessionToken = randomBytes(32).toString('base64url');
    const sessionHash = hashToken(sessionToken);
    const workerId = `wrk_${randomUUID()}`;
    return this.database.transaction(async (transaction) => {
      const enrollment = await transaction.query<{
        id: string; label: string; max_concurrency: number; expires_at: Date | string;
        used_at: Date | string | null; revoked_at: Date | string | null;
      }>('SELECT * FROM worker_enrollments WHERE token_hash = $1 FOR UPDATE', [tokenHash]);
      const approval = enrollment.rows[0];
      if (!approval || approval.used_at || approval.revoked_at || new Date(approval.expires_at).getTime() <= Date.now()) {
        throw new WorkerControlError('ENROLLMENT_INVALID', '注册凭证无效、已使用或已过期', 401);
      }
      await transaction.query(
        `INSERT INTO workers (id, label, state, capabilities, max_concurrency, last_heartbeat_at)
         VALUES ($1, $2, 'ONLINE', $3::jsonb, $4, now())`,
        [workerId, approval.label, JSON.stringify(capabilities), approval.max_concurrency],
      );
      await transaction.query(
        'INSERT INTO worker_sessions (session_hash, worker_id, hostname, version, network, expires_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [sessionHash, workerId, hostname, version, JSON.stringify(network), new Date(Date.now() + SESSION_TTL_MS)],
      );
      await transaction.query(
        'UPDATE worker_enrollments SET used_at = now(), worker_id = $1 WHERE id = $2',
        [workerId, approval.id],
      );
      await this.event(transaction, null, workerId, 'worker.enrolled', { hostname, version });
      return {
        workerId,
        label: approval.label,
        sessionToken,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
        heartbeatIntervalSeconds: 15,
        leaseSeconds: LEASE_TTL_SECONDS,
      };
    });
  }

  async resume(input: ResumeInput) {
    const token = cleanText(input.token, 'token', 512);
    const workerId = cleanText(input.workerId, 'workerId');
    const hostname = cleanText(input.hostname, 'hostname');
    const version = cleanText(input.version, 'version', 80);
    const capabilities = cleanCapabilities(input.capabilities);
    const network = cleanNetwork(input.network);
    const tokenHash = hashToken(token);
    const sessionToken = randomBytes(32).toString('base64url');
    const sessionHash = hashToken(sessionToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    return this.database.transaction(async (transaction) => {
      const enrollment = await transaction.query<{
        id: string; worker_id: string | null; used_at: Date | string | null; revoked_at: Date | string | null;
      }>('SELECT id, worker_id, used_at, revoked_at FROM worker_enrollments WHERE token_hash = $1 FOR UPDATE', [tokenHash]);
      const approval = enrollment.rows[0];
      if (!approval?.used_at || approval.revoked_at || approval.worker_id !== workerId) {
        throw new WorkerControlError('WORKER_RESUME_REJECTED', '注册凭证只能恢复原先绑定的 Worker', 401);
      }
      const worker = await transaction.query<{ max_concurrency: number }>(
        'SELECT max_concurrency FROM workers WHERE id = $1 FOR UPDATE', [workerId],
      );
      if (!worker.rows[0] || worker.rows[0].max_concurrency < 1) {
        throw new WorkerControlError('WORKER_RESUME_REJECTED', 'Worker 已撤销或不可用', 401);
      }
      await transaction.query(
        'UPDATE worker_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE worker_id = $1',
        [workerId],
      );
      await transaction.query(
        'INSERT INTO worker_sessions (session_hash, worker_id, hostname, version, network, expires_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [sessionHash, workerId, hostname, version, JSON.stringify(network), expiresAt],
      );
      await transaction.query(
        "UPDATE workers SET state = 'ONLINE', capabilities = $2::jsonb, last_heartbeat_at = now() WHERE id = $1",
        [workerId, JSON.stringify(capabilities)],
      );
      await this.event(transaction, null, workerId, 'worker.session_resumed', { hostname, version });
      return {
        workerId,
        sessionToken,
        expiresAt: expiresAt.toISOString(),
        heartbeatIntervalSeconds: 15,
        leaseSeconds: LEASE_TTL_SECONDS,
      };
    });
  }

  async authenticate(token: string): Promise<WorkerIdentity> {
    if (!token) throw new WorkerControlError('WORKER_UNAUTHORIZED', '缺少 Worker 会话', 401);
    const sessionHash = hashToken(token);
    const result = await this.database.query<{
      worker_id: string; label: string; max_concurrency: number; capabilities: unknown; expires_at: Date | string; revoked_at: Date | string | null;
    }>(
      `SELECT s.worker_id, w.label, w.max_concurrency, w.capabilities, s.expires_at, s.revoked_at
       FROM worker_sessions s JOIN workers w ON w.id = s.worker_id WHERE s.session_hash = $1`,
      [sessionHash],
    );
    const row = result.rows[0];
    if (!row || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now() || row.max_concurrency < 1) {
      throw new WorkerControlError('WORKER_UNAUTHORIZED', 'Worker 会话无效或已过期', 401);
    }
    return {
      workerId: row.worker_id,
      label: row.label,
      sessionHash,
      maxConcurrency: row.max_concurrency,
      capabilities: cleanCapabilities(row.capabilities),
    };
  }

  async heartbeat(identity: WorkerIdentity, input: { version: string; capabilities: unknown; network: unknown }) {
    const version = cleanText(input.version, 'version', 80);
    const capabilities = cleanCapabilities(input.capabilities);
    const network = cleanNetwork(input.network);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `UPDATE workers SET state = 'ONLINE', capabilities = $2::jsonb, last_heartbeat_at = now() WHERE id = $1`,
        [identity.workerId, JSON.stringify(capabilities)],
      );
      await transaction.query(
        `UPDATE worker_sessions SET last_seen_at = now(), expires_at = $2, version = $3, network = $4::jsonb
         WHERE session_hash = $1 AND revoked_at IS NULL`,
        [identity.sessionHash, expiresAt, version, JSON.stringify(network)],
      );
    });
    return { ok: true as const, serverTime: new Date().toISOString(), expiresAt: expiresAt.toISOString(), heartbeatIntervalSeconds: 15 };
  }

  async listWorkerBindings() {
    const result = await this.database.query(
      `SELECT b.*, t.display_name AS tenant_name, w.label AS worker_label, w.state AS worker_state
       FROM tenant_worker_bindings b
       JOIN tenants t ON t.id = b.tenant_id
       JOIN workers w ON w.id = b.worker_id
       ORDER BY t.display_name, b.group_key`,
    );
    return result.rows;
  }

  async upsertWorkerBinding(input: TenantWorkerBindingInput) {
    const tenantId = cleanText(input.tenantId, 'tenantId');
    const groupKey = cleanText(input.groupKey, 'groupKey');
    const workerId = cleanText(input.workerId, 'workerId');
    const actor = cleanText(input.actor, 'actor', 64);
    const capabilities = cleanCapabilities(input.capabilities);
    if (!capabilities.length || capabilities.length > 16) {
      throw new WorkerControlError('INVALID_INPUT', '绑定至少需要 1 项、最多 16 项任务能力');
    }
    const tenant = await this.database.query<{ id: string }>('SELECT id FROM tenants WHERE id = $1', [tenantId]);
    if (!tenant.rows.length) throw new WorkerControlError('TENANT_NOT_FOUND', '企业租户不存在', 404);
    if (tenantId === 'tenant-tenant_a-network' && groupKey === 'tenant_a:a2:shunqi') {
      const home = await this.database.query<{ home_worker_id: string | null }>(
        "SELECT home_worker_id FROM tenants WHERE id = 'tenant-tenant_a-network'",
      );
      if (home.rows[0]?.home_worker_id !== workerId || !capabilities.includes('legacy.shunqi.dry_run')) {
        throw new WorkerControlError('DRY_RUN_MAPPING_NOT_READY', '示例企业A2顺企绑定必须与专用 home worker 和非提交能力一致', 409);
      }
    }
    await this.reapExpiredLeases();
    const eligible = await this.database.query<{ id: string }>(
      `SELECT w.id FROM workers w
       WHERE w.id = $1 AND w.state = 'ONLINE' AND w.max_concurrency > 0
         AND w.capabilities @> $2::jsonb
         AND EXISTS (
           SELECT 1 FROM worker_sessions s
           WHERE s.worker_id = w.id AND s.revoked_at IS NULL AND s.expires_at > now()
         )`,
      [workerId, JSON.stringify(capabilities)],
    );
    if (!eligible.rows.length) {
      throw new WorkerControlError('WORKER_NOT_ELIGIBLE', '绑定 Worker 必须在线、会话有效且覆盖全部所选能力', 409);
    }
    return this.database.transaction(async (transaction) => {
      const saved = await transaction.query<{ id: string }>(
        `INSERT INTO tenant_worker_bindings
           (id, tenant_id, group_key, worker_id, capabilities, enabled, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, true, $6, $6)
         ON CONFLICT (tenant_id, group_key) DO UPDATE SET
           worker_id = EXCLUDED.worker_id, capabilities = EXCLUDED.capabilities,
           enabled = true, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING id`,
        [`twb_${randomUUID()}`, tenantId, groupKey, workerId, JSON.stringify(capabilities), actor],
      );
      const id = saved.rows[0]!.id;
      await this.event(transaction, null, workerId, 'worker.binding.upserted', { bindingId: id, tenantId, groupKey, capabilities, actor });
      return { ok: true as const, id, tenantId, groupKey, workerId, capabilities, enabled: true };
    });
  }

  async disableWorkerBinding(id: string, actor: string) {
    const bindingId = cleanText(id, 'bindingId');
    const cleanActor = cleanText(actor, 'actor', 64);
    return this.database.transaction(async (transaction) => {
      const result = await transaction.query<{ worker_id: string; tenant_id: string; group_key: string }>(
        'UPDATE tenant_worker_bindings SET enabled = false, updated_by = $2, updated_at = now() WHERE id = $1 RETURNING worker_id, tenant_id, group_key',
        [bindingId, cleanActor],
      );
      const row = result.rows[0];
      if (!row) throw new WorkerControlError('BINDING_NOT_FOUND', 'Worker 绑定不存在', 404);
      await this.event(transaction, null, row.worker_id, 'worker.binding.disabled', {
        bindingId, tenantId: row.tenant_id, groupKey: row.group_key, actor: cleanActor,
      });
      return { ok: true as const, id: bindingId, enabled: false };
    });
  }

  private async resolveTargetWorker(tenantId: string, groupKey: string, requestedWorkerId: string | null, capability: ExecutionJobType) {
    const result = await this.database.query<{ worker_id: string; capabilities: string[]; enabled: boolean }>(
      `SELECT worker_id, capabilities, enabled FROM tenant_worker_bindings
       WHERE tenant_id = $1 AND group_key IN ($2, '*')
       ORDER BY CASE WHEN group_key = $2 THEN 0 ELSE 1 END LIMIT 1`,
      [tenantId, groupKey],
    );
    const binding = result.rows[0];
    if (!binding) return requestedWorkerId;
    if (!binding.enabled) throw new WorkerControlError('WORKER_BINDING_DISABLED', '该企业／账号组的 Worker 绑定已停用，新任务已失败关闭', 409);
    if (!binding.capabilities.includes(capability)) {
      throw new WorkerControlError('WORKER_BINDING_CAPABILITY_REJECTED', `绑定不允许 ${capability}，新任务已失败关闭`, 409);
    }
    if (requestedWorkerId && requestedWorkerId !== binding.worker_id) {
      throw new WorkerControlError('WORKER_BINDING_CONFLICT', '指定 Worker 与企业／账号组绑定不一致', 409);
    }
    return binding.worker_id;
  }

  async enqueueSynthetic(input: SyntheticJobInput) {
    const tenantId = cleanText(input.tenantId, 'tenantId');
    const groupKey = cleanText(input.groupKey, 'groupKey');
    const message = cleanText(input.message, 'message', 4096);
    const title = cleanText(input.title ?? 'Phase 3 合成文档', 'title', 200);
    const maxAttempts = input.maxAttempts ?? 2;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new WorkerControlError('INVALID_INPUT', 'maxAttempts 必须是 1 到 20 的整数');
    }
    const availableAt = input.availableAt ? new Date(input.availableAt) : new Date();
    if (Number.isNaN(availableAt.getTime())) {
      throw new WorkerControlError('INVALID_INPUT', 'availableAt 必须是有效时间');
    }
    const targetWorkerId = await this.resolveTargetWorker(tenantId, groupKey, input.targetWorkerId ?? null, 'synthetic.echo');
    const id = `job_${randomUUID()}`;
    await this.database.query(
      `INSERT INTO execution_jobs
         (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at)
       VALUES ($1, $2, 'synthetic.echo', $3, $4, $5::jsonb, 'PENDING', $6, $7)`,
      [
        id,
        tenantId,
        groupKey,
        targetWorkerId,
        JSON.stringify({ synthetic: true, title, message }),
        maxAttempts,
        availableAt,
      ],
    );
    await this.event(this.database, id, targetWorkerId, 'job.enqueued', {
      jobType: 'synthetic.echo', groupKey, title, availableAt: availableAt.toISOString(),
    });
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return { id, status: 'PENDING' as const, availableAt: availableAt.toISOString() };
  }

  async enqueueSyntheticForAdmin(input: { targetWorkerId: string; message: string; title?: string }) {
    const targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId');
    await this.reapExpiredLeases();
    const tenant = await this.database.query<{ id: string }>("SELECT id FROM tenants WHERE id = 'tenant-phase3-synthetic'");
    if (!tenant.rows.length) throw new WorkerControlError('SYNTHETIC_TENANT_NOT_READY', '合成租户尚未初始化', 409);
    const eligible = await this.database.query<{ id: string }>(
      `SELECT w.id FROM workers w
       WHERE w.id = $1 AND w.state = 'ONLINE' AND w.max_concurrency > 0
         AND w.capabilities @> $2::jsonb
         AND EXISTS (
           SELECT 1 FROM worker_sessions s
           WHERE s.worker_id = w.id AND s.revoked_at IS NULL AND s.expires_at > now()
         )`,
      [targetWorkerId, JSON.stringify(['synthetic.echo'])],
    );
    if (!eligible.rows.length) {
      throw new WorkerControlError('WORKER_NOT_ELIGIBLE', '目标 Worker 必须在线、会话有效且具备 synthetic.echo 能力', 409);
    }
    const groupKey = `synthetic:manual:${randomUUID()}`;
    const job = await this.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic',
      groupKey,
      targetWorkerId,
      message: input.message,
      title: input.title ?? '手动定向合成验收',
      maxAttempts: 1,
    });
    return { ...job, groupKey, targetWorkerId, jobType: 'synthetic.echo' as const };
  }

  async enqueueLegacyShunqiDryRun(input: LegacyShunqiDryRunInput) {
    const targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId');
    const maxAttempts = input.maxAttempts ?? 1;
    if (!Number.isInteger(maxAttempts) || maxAttempts !== 1) {
      throw new WorkerControlError('INVALID_INPUT', '首个真实 lane dry-run 必须 maxAttempts=1，避免自动重复打开账号');
    }
    const availableAt = input.availableAt ? new Date(input.availableAt) : new Date();
    if (Number.isNaN(availableAt.getTime())) throw new WorkerControlError('INVALID_INPUT', 'availableAt 必须是有效时间');
    const tenant = await this.database.query<{ environment: string; review_status: string; home_worker_id: string | null }>(
      "SELECT environment, review_status, home_worker_id FROM tenants WHERE id = 'tenant-tenant_a-network'",
    );
    const row = tenant.rows[0];
    if (!row || row.environment !== 'TEST' || row.review_status !== 'REVIEWED' || row.home_worker_id !== targetWorkerId) {
      throw new WorkerControlError('DRY_RUN_MAPPING_NOT_READY', '示例企业A测试租户与指定示例企业A机 home worker 尚未绑定', 409);
    }
    const alias = await this.database.query<{ account_code: string }>(
      "SELECT account_code FROM tenant_aliases WHERE tenant_id = 'tenant-tenant_a-network' AND source_label = '示例企业A2'",
    );
    if (alias.rows[0]?.account_code !== 'a2') throw new WorkerControlError('DRY_RUN_ALIAS_MISMATCH', '示例企业A2必须映射到 a2', 409);
    const id = `job_${randomUUID()}`;
    const groupKey = 'tenant_a:a2:shunqi';
    await this.resolveTargetWorker('tenant-tenant_a-network', groupKey, targetWorkerId, 'legacy.shunqi.dry_run');
    await this.database.query(
      `INSERT INTO execution_jobs
         (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id)
       VALUES ($1, 'tenant-tenant_a-network', 'legacy.shunqi.dry_run', $2, $3, $4::jsonb, 'PENDING', 1, $5, $6)`,
      [id, groupKey, targetWorkerId, JSON.stringify({ dryRun: true, platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2', submit: false, saveDraft: false }), availableAt, input.actorUserId ?? null],
    );
    await this.event(this.database, id, targetWorkerId, 'job.enqueued', { jobType: 'legacy.shunqi.dry_run', groupKey, submit: false, saveDraft: false });
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return { id, status: 'PENDING' as const, availableAt: availableAt.toISOString(), groupKey };
  }

  // 1128 r22：授权中心通用登录态探测（只读 probe，不提交）。按 platform/enterprise/account 参数化，
  // 复用单一参数化 runner；绑定/能力缺失时失败关闭（未绑定平台不可探测）。置前重登由 runner AUTH_REQUIRED 分支完成。
  // 1202 r33：ops 命令走 worker TLS（已接 Hub 机器取代共享收件箱）；内存队列+回执，ADMIN 投递、worker 会话取/回。
  private opsQueues = new Map<string, { id: string; script: string; timeoutSec: number }[]>();
  private opsReceipts = new Map<string, { id: string; workerId: string; exit: number | null; stdout: string; stderr: string; doneAt: string }>();
  async opsWait(identity: { workerId: string }, waitSeconds: number, signal: AbortSignal): Promise<{ commands: { id: string; script: string; timeoutSec: number }[] }> {
    const wid = identity.workerId;
    const deadline = Date.now() + Math.min(30, Math.max(0, waitSeconds)) * 1000;
    while (Date.now() < deadline && !signal.aborted) {
      const q = this.opsQueues.get(wid);
      if (q && q.length) return { commands: q.splice(0, q.length) };
      await new Promise((r) => setTimeout(r, 300));
    }
    return { commands: [] };
  }
  async opsReceipt(identity: { workerId: string }, input: Record<string, unknown>): Promise<{ ok: true }> {
    const id = String(input.id ?? '');
    this.opsReceipts.set(id, { id, workerId: identity.workerId, exit: input.exit == null ? null : Number(input.exit), stdout: String(input.stdout ?? '').slice(0, 200000), stderr: String(input.stderr ?? '').slice(0, 20000), doneAt: new Date().toISOString() });
    return { ok: true };
  }
  async opsEnqueue(workerId: string, script: string, timeoutSec: number): Promise<{ id: string }> {
    const id = `ops_${randomUUID()}`;
    const q = this.opsQueues.get(workerId) ?? [];
    q.push({ id, script, timeoutSec: Math.min(600, Math.max(5, timeoutSec)) });
    this.opsQueues.set(workerId, q);
    return { id };
  }
  async opsGet(workerId: string, id: string): Promise<{ state: string; receipt?: { id: string; workerId: string; exit: number | null; stdout: string; stderr: string; doneAt: string } }> {
    const r = this.opsReceipts.get(id);
    if (r && r.workerId === workerId) return { state: 'done', receipt: r };
    const pending = (this.opsQueues.get(workerId) ?? []).some((c) => c.id === id);
    return { state: pending ? 'pending' : 'unknown' };
  }

  async enqueuePlatformProbe(input: { targetWorkerId: string; platform: string; enterprise: string; accountCode: string; tenantId?: string; actorUserId?: string | null }) {
    const targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId');
    const platform = cleanText(input.platform, 'platform', 40);
    const enterprise = cleanText(input.enterprise, 'enterprise', 80);
    const accountCode = cleanText(input.accountCode, 'accountCode', 40);
    if (!/^[a-z]+$/.test(platform)) throw new WorkerControlError('INVALID_INPUT', 'platform 非法', 400);
    const tenantId = input.tenantId || 'tenant-tenant_a-network';
    const jobType = `legacy.${platform}.dry_run` as ExecutionJobType;
    const groupKey = `tenant_a:${accountCode}:${platform}`;
    await this.resolveTargetWorker(tenantId, groupKey, targetWorkerId, jobType);
    const id = `job_${randomUUID()}`;
    const availableAt = new Date();
    await this.database.query(
      `INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', 1, $7, $8)`,
      [id, tenantId, jobType, groupKey, targetWorkerId, JSON.stringify({ dryRun: true, mode: 'probe', platform, enterprise, accountCode, submit: false, saveDraft: false }), availableAt, input.actorUserId ?? null],
    );
    await this.event(this.database, id, targetWorkerId, 'job.enqueued', { jobType, groupKey, submit: false, saveDraft: false });
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return { id, status: 'PENDING' as const, availableAt: availableAt.toISOString(), groupKey, jobType };
  }
  // 1128 r29 M0：风控待办建单——legacy lane 命中人工验证（滑块/掉线保活/复核失败）按客户归属自动分派同事。
  // 同 tenant+platform+worker 的 OPEN 单去重：刷新截图/备注/关联任务并置顶，不重复建单刷屏。
  private async recordRiskTicket(
    transaction: DatabaseExecutor,
    jobId: string,
    job: { tenant_id: string; payload: Record<string, unknown>; group_key: string | null },
    workerId: string,
    result: Record<string, unknown>,
  ) {
    const platform = String(job.payload.platform ?? '');
    if (!platform) return;
    const enterprise = typeof job.payload.enterprise === 'string' ? job.payload.enterprise : null;
    const accountCode = typeof job.payload.accountCode === 'string' ? job.payload.accountCode : null;
    const groupKey = job.group_key ?? (accountCode ? `tenant_a:${accountCode}:${platform}` : null);
    const screenshot = typeof result.authScreenshot === 'string' ? result.authScreenshot.slice(0, 200_000) : null;
    const code = String(result.code ?? '');
    const note = code === 'NEEDS_HUMAN_AUTH' ? '检测到滑块/安全验证，需人工完成'
      : code === 'REAUTH_VERIFY_FAILED' ? '填表登录已提交但复核仍未登录，需人工验证'
      : '登录态失效，需人工重新授权';
    const existing = await transaction.query<{ id: string }>(
      `SELECT id FROM risk_tickets WHERE tenant_id = $1 AND platform = $2 AND worker_id = $3 AND status = 'OPEN' ORDER BY created_at DESC LIMIT 1`,
      [job.tenant_id, platform, workerId],
    );
    if (existing.rows[0]) {
      await transaction.query(
        `UPDATE risk_tickets SET screenshot = COALESCE($2, screenshot), note = $3, job_id = $4,
           group_key = COALESCE($5, group_key), enterprise = COALESCE($6, enterprise), account_code = COALESCE($7, account_code), created_at = now()
         WHERE id = $1`,
        [existing.rows[0].id, screenshot, note, jobId, groupKey, enterprise, accountCode],
      );
      return;
    }
    await transaction.query(
      `INSERT INTO risk_tickets (id, tenant_id, platform, enterprise, account_code, group_key, worker_id, job_id, screenshot, note, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'OPEN')`,
      [`risk_${randomUUID()}`, job.tenant_id, platform, enterprise, accountCode, groupKey, workerId, jobId, screenshot, note],
    );
  }

  // 1128 r29 M0：风控待办列表——按客户归属过滤（ADMIN 全看；同事仅自己负责/被授权的客户），与授权同事同一可见性口径。
  async listRiskTickets(user: { id: string; role: string }) {
    const select = `SELECT t.id, t.tenant_id, t.platform, t.enterprise, t.account_code, t.group_key, t.worker_id, t.job_id,
              t.screenshot, t.note, t.status, t.created_at,
              tn.display_name AS tenant_name, w.label AS worker_label, w.state AS worker_state
       FROM risk_tickets t
       JOIN tenants tn ON tn.id = t.tenant_id
       JOIN workers w ON w.id = t.worker_id`;
    if (user.role === 'ADMIN') {
      const rows = await this.database.query(`${select} WHERE t.status = 'OPEN' ORDER BY t.created_at DESC LIMIT 200`);
      return { items: rows.rows };
    }
    // 同事可见租户＝自己创建的客户＋被授权客户＋租户范围。先非相关查出租户集合再 IN 过滤，
    // 避开相关子查询绑定参数在部分引擎（PGlite 测试库）下的静默空结果。
    const scope = await this.database.query<{ tenant_id: string }>(
      `SELECT id AS tenant_id FROM tenants WHERE owner_user_id = $1
       UNION SELECT tenant_id FROM customer_memberships WHERE user_id = $1 AND status = 'ACTIVE'
       UNION SELECT tenant_id FROM user_tenant_scopes WHERE user_id = $1`,
      [user.id],
    );
    const tenantIds = scope.rows.map((r) => r.tenant_id);
    if (!tenantIds.length) return { items: [] };
    const placeholders = tenantIds.map((_, i) => `$${i + 1}`).join(', ');
    const rows = await this.database.query(`${select} WHERE t.status = 'OPEN' AND t.tenant_id IN (${placeholders}) ORDER BY t.created_at DESC LIMIT 200`, tenantIds);
    return { items: rows.rows };
  }

  // 1128 r29 M0：「我已处理」闭环——标记 RESOLVED 并触发一次只读复核 probe，确认登录态恢复（结果异步回写授权中心）。
  async resolveRiskTicket(ticketId: string, user: { id: string; role: string }) {
    const found = await this.database.query<{
      id: string; tenant_id: string; platform: string; enterprise: string | null; account_code: string | null;
      worker_id: string; status: string; owner_user_id: string | null;
    }>(
      `SELECT t.id, t.tenant_id, t.platform, t.enterprise, t.account_code, t.worker_id, t.status, tn.owner_user_id
       FROM risk_tickets t JOIN tenants tn ON tn.id = t.tenant_id WHERE t.id = $1`,
      [ticketId],
    );
    const row = found.rows[0];
    if (!row) throw new WorkerControlError('TICKET_NOT_FOUND', '风控待办不存在', 404);
    if (user.role !== 'ADMIN' && row.owner_user_id !== user.id) {
      const access = await this.database.query(
        `SELECT 1 FROM customer_memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'
         UNION SELECT 1 FROM user_tenant_scopes WHERE tenant_id = $1 AND user_id = $2`,
        [row.tenant_id, user.id],
      );
      if (!access.rows.length) throw new WorkerControlError('FORBIDDEN', '无权处理该客户的风控待办', 403);
    }
    if (row.status !== 'OPEN') throw new WorkerControlError('TICKET_NOT_OPEN', '该待办已处理', 409);
    await this.database.query(
      `UPDATE risk_tickets SET status = 'RESOLVED', resolved_at = now(), resolved_by = $2 WHERE id = $1`,
      [ticketId, user.id],
    );
    await this.database.query(
      `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
       VALUES ($1, $2, $3, 'risk_ticket.resolved', 'risk_ticket', $4, $5::jsonb)`,
      [randomUUID(), user.id, row.tenant_id, ticketId, JSON.stringify({ platform: row.platform, worker_id: row.worker_id })],
    );
    let probeJobId: string | null = null;
    if (row.enterprise && row.account_code) {
      try {
        const probe = await this.enqueuePlatformProbe({
          targetWorkerId: row.worker_id, platform: row.platform, enterprise: row.enterprise,
          accountCode: row.account_code, tenantId: row.tenant_id, actorUserId: user.id,
        });
        probeJobId = probe.id;
      } catch { /* 复核排队失败不阻断标记已处理；同事可在授权中心手动「检查登录态」 */ }
    }
    return { ok: true, probeJobId };
  }

  // 1128 r29 M1：远程接管任务——复用平台 dry_run 能力与绑定（mode=remote），worker 连同一登录浏览器做 screencast 中继。
  async enqueueRemoteBrowserJob(input: { targetWorkerId: string; tenantId: string; platform: string; enterprise: string; accountCode: string; sessionId: string; actorUserId?: string | null }) {
    const platform = cleanText(input.platform, 'platform', 40);
    if (!/^[a-z]+$/.test(platform)) throw new WorkerControlError('INVALID_INPUT', 'platform 非法', 400);
    const tenantId = cleanText(input.tenantId, 'tenantId');
    const enterprise = cleanText(input.enterprise, 'enterprise', 80);
    const accountCode = cleanText(input.accountCode, 'accountCode', 40);
    const sessionId = cleanText(input.sessionId, 'sessionId', 80);
    const jobType = `legacy.${platform}.dry_run` as ExecutionJobType;
    const groupKey = `tenant_a:${accountCode}:${platform}`;
    const workerId = await this.resolveTargetWorker(tenantId, groupKey, cleanText(input.targetWorkerId, 'targetWorkerId'), jobType);
    const id = `job_${randomUUID()}`;
    const availableAt = new Date();
    await this.database.query(
      `INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', 1, $7, $8)`,
      [id, tenantId, jobType, groupKey, workerId, JSON.stringify({ dryRun: true, mode: 'remote', platform, enterprise, accountCode, sessionId, submit: false, saveDraft: false }), availableAt, input.actorUserId ?? null],
    );
    await this.event(this.database, id, workerId, 'job.enqueued', { jobType, groupKey, mode: 'remote', sessionId });
    await this.publishJobAvailable(id, workerId, availableAt.toISOString());
    return { id, workerId };
  }

  // 1128 r13s 硬线：内容正本/创作归属门禁——任何发布/填表 enqueue 必须绑定 Hub 现行 revision
  // （资产+版本+sha+租户+ACTIVE+非IMAGE）。拒收无绑定/自带内容/哈希漂移，防过渡期创作归属走样。
  async assertContentRevisionBinding(assetId: string, revisionId: string, content: string, contentSha256: string): Promise<void> {
    if (!assetId || !revisionId) throw new WorkerControlError('CONTENT_REVISION_REQUIRED', '发布内容必须绑定 Hub 内容资产与现行版本（创作正本在 Hub，worker 不自带内容）', 400);
    const owned = await this.database.query<{ id: string }>(
      `SELECT r.id FROM content_revisions r
       JOIN content_assets a ON a.id = r.asset_id AND a.current_revision_id = r.id
       WHERE a.id = $1 AND r.id = $2 AND a.tenant_id = 'tenant-tenant_a-network' AND r.tenant_id = 'tenant-tenant_a-network'
         AND a.status = 'ACTIVE' AND a.asset_type <> 'IMAGE' AND r.content_sha256 = $3 AND r.content_text = $4`,
      [assetId, revisionId, contentSha256, content],
    );
    if (!owned.rows.length) throw new WorkerControlError('CONTENT_REVISION_MISMATCH', '内容资产、版本或客户归属已变化', 409);
  }

  async enqueueLegacyShunqiLane(input: {
    targetWorkerId: string;
    mode: 'fill' | 'publish' | 'edit';
    newsId?: string;
    coverFile?: string;
    assetId: string;
    revisionId: string;
    title: string;
    content: string;
    contentSha256: string;
    actorUserId: string;
    actorLogin: string;
    confirmPhrase?: string;
    accountLabel?: string;
    images?: string[];
    category?: string;
  }) {
    const targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId');
    const assetId = cleanText(input.assetId, 'assetId');
    const revisionId = cleanText(input.revisionId, 'revisionId');
    const actorUserId = cleanText(input.actorUserId, 'actorUserId', 80);
    const actorLogin = cleanText(input.actorLogin, 'actorLogin', 80);
    const jobType = input.mode === 'fill' ? 'legacy.shunqi.fill_only' : 'legacy.shunqi.publish';
    const accountLabel = cleanText(input.accountLabel ?? '示例企业A2', 'accountLabel', 40);
    if ((input.mode === 'publish' || input.mode === 'edit') && input.confirmPhrase !== accountLabel + ' 真实发布') {
      throw new WorkerControlError('CONFIRM_PHRASE_REQUIRED', '真实发布试切须输入确认短语「' + accountLabel + ' 真实发布」', 400);
    }
    if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 1024 * 1024) {
      throw new WorkerControlError('INVALID_CONTENT', '正文为空或超过 1 MiB', 400);
    }
    if (!/^[0-9a-f]{64}$/u.test(input.contentSha256) || hashToken(input.content) !== input.contentSha256) {
      throw new WorkerControlError('CONTENT_HASH_MISMATCH', '正文与 SHA-256 不一致', 400);
    }
    const tenant = await this.database.query<{ environment: string; review_status: string; home_worker_id: string | null }>(
      "SELECT environment, review_status, home_worker_id FROM tenants WHERE id = 'tenant-tenant_a-network'",
    );
    const row = tenant.rows[0];
    if (!row || row.environment !== 'TEST' || row.review_status !== 'REVIEWED') {
      throw new WorkerControlError('DRY_RUN_MAPPING_NOT_READY', '示例企业A测试租户尚未评审', 409);
    }
    const alias = await this.database.query<{ account_code: string }>(
      'SELECT account_code FROM tenant_aliases WHERE tenant_id = $1 AND source_label = $2',
      ['tenant-tenant_a-network', accountLabel],
    );
    const accountCode = alias.rows[0]?.account_code;
    if (!accountCode) throw new WorkerControlError('ALIAS_REQUIRED', '账号 ' + accountLabel + ' 未登记别名映射，请先在租户别名登记', 409);
    if (accountCode === 'a2') {
      if (row.home_worker_id !== targetWorkerId) throw new WorkerControlError('DRY_RUN_MAPPING_NOT_READY', '示例企业A2 顺企须绑定专用 home worker', 409);
    } else {
      const b = await this.database.query<{ worker_id: string }>(
        'SELECT worker_id FROM tenant_worker_bindings WHERE tenant_id=$1 AND group_key=$2 AND enabled=true',
        ['tenant-tenant_a-network', 'tenant_a:' + accountCode + ':shunqi'],
      );
      if (!b.rows.length) throw new WorkerControlError('DRY_RUN_MAPPING_NOT_READY', '账号 ' + accountLabel + ' 的顺企绑定尚未建立', 409);
      if (b.rows[0]?.worker_id !== targetWorkerId) throw new WorkerControlError('WORKER_BINDING_CONFLICT', '指定 Worker 与账号绑定不一致', 409);
    }
    await this.assertContentRevisionBinding(assetId, revisionId, input.content, input.contentSha256);
    if (input.mode === 'edit' && (!input.newsId || !input.coverFile)) throw new WorkerControlError('EDIT_ARGS_MISSING', 'edit  lane 需 newsId 与 coverFile', 400);
    const id = `job_${randomUUID()}`;
    const groupKey = 'tenant_a:' + accountCode + ':shunqi';
    await this.resolveTargetWorker('tenant-tenant_a-network', groupKey, targetWorkerId, jobType);
    const content: Record<string, unknown> = { title: cleanText(input.title, 'title', 120), bodyText: input.content, keywords: [] as string[] };
    if (Array.isArray(input.images) && input.images.length) content.images = input.images.slice(0, 4).map((x) => String(x));
    if (typeof input.category === 'string' && input.category.trim()) content.category = input.category.trim();
    const payload: Record<string, unknown> = input.mode === 'fill'
      ? { dryRun: true, mode: 'fill', platform: 'shunqi', enterprise: accountLabel, accountCode, submit: false, saveDraft: false, content, assetId, revisionId, contentSha256: input.contentSha256 }
      : input.mode === 'edit'
      ? { dryRun: false, mode: 'edit', platform: 'shunqi', enterprise: accountLabel, accountCode, submit: true, saveDraft: false, content, assetId, revisionId, contentSha256: input.contentSha256, newsId: String(input.newsId), coverFile: String(input.coverFile), confirm: { phrase: input.confirmPhrase, by: actorLogin, at: new Date().toISOString() } }
      : { dryRun: false, mode: 'publish', platform: 'shunqi', enterprise: accountLabel, accountCode, submit: true, saveDraft: false, content, assetId, revisionId, contentSha256: input.contentSha256, confirm: { phrase: input.confirmPhrase, by: actorLogin, at: new Date().toISOString() } };
    const availableAt = new Date();
    const idempotencyKey = createHash('sha256').update(`tenant-tenant_a-network|${groupKey}|${assetId}|${revisionId}|${input.mode}|${input.newsId || ''}|${actorUserId}`).digest('hex');
    try {
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id, idempotency_key)
         VALUES ($1, 'tenant-tenant_a-network', $2, $3, $4, $5::jsonb, 'PENDING', 1, $6, $7, $8)`,
        [id, jobType, groupKey, targetWorkerId, JSON.stringify(payload), availableAt, actorUserId, idempotencyKey],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, 'tenant-tenant_a-network', $3, 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), actorUserId, input.mode === 'fill' ? 'shunqi.fill.requested' : 'shunqi.publish.requested', assetId, JSON.stringify({ job_id: id, revision_id: revisionId, content_sha256: input.contentSha256, target_worker_id: targetWorkerId, confirm_phrase: input.mode === 'publish' ? input.confirmPhrase : null })],
      );
      await this.event(transaction, id, targetWorkerId, 'job.enqueued', { jobType, groupKey, assetId, revisionId, submit: input.mode === 'publish', saveDraft: false });
    });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new WorkerControlError('IDEMPOTENT_DUPLICATE', '相同内容与模式的填表/发布任务已在队列或执行中，禁止重复入队（防双发）', 409);
      throw error;
    }
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return { id, status: 'PENDING' as const, availableAt: availableAt.toISOString(), groupKey, jobType };
  }

  async enqueueContentValidation(input: ContentValidationJobInput) {
    const tenantId = cleanText(input.tenantId, 'tenantId');
    const assetId = cleanText(input.assetId, 'assetId');
    const revisionId = cleanText(input.revisionId, 'revisionId');
    const title = cleanText(input.title, 'title', 200);
    const actorUserId = cleanText(input.actorUserId, 'actorUserId', 80);
    if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 1024 * 1024) {
      throw new WorkerControlError('INVALID_CONTENT', '内容检查正文为空或超过 1 MiB', 400);
    }
    if (!/^[0-9a-f]{64}$/u.test(input.contentSha256) || hashToken(input.content) !== input.contentSha256) {
      throw new WorkerControlError('CONTENT_HASH_MISMATCH', '内容检查正文与 SHA-256 不一致', 400);
    }
    const owned = await this.database.query<{ id: string }>(
      `SELECT r.id FROM content_revisions r
       JOIN content_assets a ON a.id = r.asset_id AND a.current_revision_id = r.id
       WHERE a.id = $1 AND r.id = $2 AND a.tenant_id = $3 AND r.tenant_id = $3
         AND a.status = 'ACTIVE' AND r.content_sha256 = $4 AND r.content_text = $5`,
      [assetId, revisionId, tenantId, input.contentSha256, input.content],
    );
    if (!owned.rows.length) throw new WorkerControlError('CONTENT_REVISION_MISMATCH', '内容资产、版本或客户归属已变化', 409);
    await this.reapExpiredLeases();
    const groupKey = `content:${revisionId}`;
    const requested = input.targetWorkerId ? cleanText(input.targetWorkerId, 'targetWorkerId') : null;
    const bound = await this.resolveTargetWorker(tenantId, groupKey, requested, 'content.validate');
    const targetWorkerId = bound;
    if (!targetWorkerId) {
      throw new WorkerControlError('CONTENT_VALIDATION_BINDING_REQUIRED', '请管理员先为该客户保存基础内容检查的执行电脑分配规则', 409);
    }
    const eligible = await this.database.query<{ id: string }>(
      `SELECT w.id FROM workers w
       WHERE w.id = $1 AND w.state = 'ONLINE' AND w.max_concurrency > 0
         AND w.capabilities @> $2::jsonb
         AND EXISTS (SELECT 1 FROM worker_sessions s WHERE s.worker_id = w.id AND s.revoked_at IS NULL AND s.expires_at > now())`,
      [targetWorkerId, JSON.stringify(['content.validate'])],
    );
    if (!eligible.rows.length) throw new WorkerControlError('WORKER_NOT_ELIGIBLE', '指定执行电脑不在线或不具备基础内容检查能力', 409);
    const id = `job_${randomUUID()}`;
    const availableAt = new Date();
    const payload = {
      readOnly: true,
      submit: false,
      saveDraft: false,
      assetId,
      revisionId,
      title,
      content: input.content,
      contentSha256: input.contentSha256,
      executionPackage: EXECUTION_PACKAGE,
      executionPackageSha256: EXECUTION_PACKAGE_SHA256,
      rulePackSha256: RULE_PACK_SHA256,
    };
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO execution_jobs
           (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id)
         VALUES ($1, $2, 'content.validate', $3, $4, $5::jsonb, 'PENDING', 1, $6, $7)`,
        [id, tenantId, groupKey, targetWorkerId, JSON.stringify(payload), availableAt, actorUserId],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.validation.requested', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), actorUserId, tenantId, assetId, JSON.stringify({
          job_id: id,
          revision_id: revisionId,
          content_sha256: input.contentSha256,
          execution_package_sha256: EXECUTION_PACKAGE_SHA256,
          rule_pack_sha256: RULE_PACK_SHA256,
          target_worker_id: targetWorkerId,
        })],
      );
      await this.event(transaction, id, targetWorkerId, 'job.enqueued', {
        jobType: 'content.validate', groupKey, assetId, revisionId,
        executionPackageSha256: EXECUTION_PACKAGE_SHA256,
        rulePackSha256: RULE_PACK_SHA256,
        submit: false, saveDraft: false,
      });
    });
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return {
      id,
      status: 'PENDING' as const,
      targetWorkerId,
      groupKey,
      jobType: 'content.validate' as const,
      executionPackage: { id: EXECUTION_PACKAGE.package_id, version: EXECUTION_PACKAGE.package_version, sha256: EXECUTION_PACKAGE_SHA256 },
      rulePack: { id: EXECUTION_PACKAGE.rule_pack.id, version: EXECUTION_PACKAGE.rule_pack.version, sha256: RULE_PACK_SHA256 },
    };
  }

  // ---- 1128 r26 凭据中转：发起 / 附挂 / 短信码通道 / 焚毁 ----

  async enqueueReauthInput(input: ReauthInputJobInput) {
    const targetWorkerId = cleanText(input.targetWorkerId, 'targetWorkerId');
    const platform = cleanText(input.platform, 'platform', 40);
    const enterprise = cleanText(input.enterprise, 'enterprise', 80);
    const accountCode = cleanText(input.accountCode, 'accountCode', 40);
    const actorUserId = cleanText(input.actorUserId, 'actorUserId', 80);
    const actorLogin = cleanText(input.actorLogin, 'actorLogin', 80);
    if (!/^[a-z]+$/.test(platform)) throw new WorkerControlError('INVALID_INPUT', 'platform 非法', 400);
    if (!REAUTH_PILOT_PLATFORMS.has(platform)) {
      throw new WorkerControlError('REAUTH_PLATFORM_UNSUPPORTED', '远程登录协助试点当前仅开放顺企网，其余平台验证后推广', 409);
    }
    if (input.authKind !== 'password' && input.authKind !== 'sms') {
      throw new WorkerControlError('INVALID_INPUT', 'authKind 必须是 password 或 sms', 400);
    }
    const credentials: Record<string, string> = {};
    if (input.authKind === 'password') {
      const account = typeof input.account === 'string' ? input.account.trim() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      if (!account || account.length > 128 || !password || password.length > 256) {
        throw new WorkerControlError('INVALID_INPUT', '账号或密码格式不正确', 400);
      }
      credentials.account = account;
      credentials.password = password;
    } else {
      const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
      if (!/^[0-9+\- ]{5,32}$/.test(phone)) throw new WorkerControlError('INVALID_INPUT', '手机号格式不正确', 400);
      credentials.phone = phone;
    }
    const tenantId = input.tenantId || 'tenant-tenant_a-network';
    const jobType = `legacy.${platform}.dry_run` as ExecutionJobType;
    const groupKey = `tenant_a:${accountCode}:${platform}`;
    await this.resolveTargetWorker(tenantId, groupKey, targetWorkerId, jobType);
    const binding = await this.database.query<{ id: string }>(
      'SELECT id FROM tenant_worker_bindings WHERE tenant_id = $1 AND group_key = $2 AND enabled = true',
      [tenantId, groupKey],
    );
    if (!binding.rows.length) throw new WorkerControlError('REAUTH_BINDING_REQUIRED', '远程登录协助仅对已绑定账号组开放', 409);
    const id = `job_${randomUUID()}`;
    const reauthInputId = `rai_${randomUUID()}`;
    const availableAt = new Date();
    const payload = { dryRun: true, mode: 'reauth', platform, enterprise, accountCode, submit: false, saveDraft: false, authKind: input.authKind, reauthInputId };
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at, requested_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', 1, $7, $8)`,
        [id, tenantId, jobType, groupKey, targetWorkerId, JSON.stringify(payload), availableAt, actorUserId],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'auth.reauth.requested', 'execution_job', $4, $5::jsonb)`,
        [randomUUID(), actorUserId, tenantId, id, JSON.stringify({ job_id: id, platform, enterprise, accountCode, authKind: input.authKind, target_worker_id: targetWorkerId, by: actorLogin })],
      );
      await this.event(transaction, id, targetWorkerId, 'job.enqueued', { jobType, groupKey, mode: 'reauth', authKind: input.authKind, submit: false, saveDraft: false });
    });
    this.reauthRelay.set(reauthInputId, { jobId: id, targetWorkerId, kind: input.authKind, credentials, expiresAt: Date.now() + REAUTH_INPUT_TTL_MS });
    await this.publishJobAvailable(id, targetWorkerId, availableAt.toISOString());
    return { id, status: 'PENDING' as const, groupKey, jobType, authKind: input.authKind };
  }

  // claim 附挂：一次性。无论附挂成功与否都从内存删除（失败关闭：worker 收不到凭据时 runner 报 REAUTH_INPUT_MISSING）。
  private attachReauthInput<T extends { id: string; payload: Record<string, unknown> }>(job: T, identity: WorkerIdentity): T & { reauthInput?: { kind: 'password' | 'sms'; credentials: Record<string, string> } } {
    const reauthInputId = typeof job.payload.reauthInputId === 'string' ? job.payload.reauthInputId : null;
    if (!reauthInputId) return job;
    const entry = this.reauthRelay.get(reauthInputId);
    this.reauthRelay.delete(reauthInputId);
    if (!entry || entry.jobId !== job.id || entry.targetWorkerId !== identity.workerId || entry.expiresAt <= Date.now()) return job;
    const credentials = { ...entry.credentials };
    for (const key of Object.keys(entry.credentials)) entry.credentials[key] = '';
    return { ...job, reauthInput: { kind: entry.kind, credentials } };
  }

  async markReauthAwaiting(identity: WorkerIdentity, jobId: string, leaseToken: string, awaiting: string) {
    if (awaiting !== 'sms-code') throw new WorkerControlError('INVALID_INPUT', '不支持的等待状态', 400);
    return this.database.transaction(async (transaction) => {
      const lease = await this.activeLease(transaction, identity, jobId, leaseToken);
      if (lease.released_at) throw new WorkerControlError('LEASE_RELEASED', '任务租约已释放', 409);
      this.reauthAwaiting.set(jobId, { expiresAt: Date.now() + REAUTH_AWAIT_TTL_MS });
      return { ok: true as const };
    });
  }

  async takeReauthCode(identity: WorkerIdentity, jobId: string, leaseToken: string) {
    return this.database.transaction(async (transaction) => {
      const lease = await this.activeLease(transaction, identity, jobId, leaseToken);
      if (lease.released_at) throw new WorkerControlError('LEASE_RELEASED', '任务租约已释放', 409);
      const entry = this.reauthCode.get(jobId);
      this.reauthCode.delete(jobId);
      if (!entry || entry.expiresAt <= Date.now()) return { code: null };
      return { code: entry.code };
    });
  }

  async submitReauthCode(jobId: string, code: string, actorUserId: string, actorLogin: string) {
    const id = cleanText(jobId, 'jobId');
    const cleanActor = cleanText(actorUserId, 'actorUserId', 80);
    const login = cleanText(actorLogin, 'actorLogin', 80);
    if (typeof code !== 'string' || !/^[0-9]{4,8}$/.test(code.trim())) throw new WorkerControlError('INVALID_INPUT', '验证码必须是 4-8 位数字', 400);
    const job = await this.database.query<{ job_type: string; status: string; tenant_id: string; payload: Record<string, unknown> }>(
      'SELECT job_type, status, tenant_id, payload FROM execution_jobs WHERE id = $1', [id],
    );
    const row = job.rows[0];
    if (!row) throw new WorkerControlError('JOB_NOT_FOUND', '任务不存在', 404);
    if (row.payload?.mode !== 'reauth') throw new WorkerControlError('REAUTH_JOB_REQUIRED', '只有远程登录协助任务可回传验证码', 409);
    if (!['LEASED', 'RUNNING'].includes(row.status)) throw new WorkerControlError('REAUTH_NOT_RUNNING', '任务不在执行中，无法回传验证码', 409);
    const awaiting = this.reauthAwaiting.get(id);
    if (!awaiting || awaiting.expiresAt <= Date.now()) throw new WorkerControlError('REAUTH_NOT_AWAITING', '执行电脑当前未在等待验证码', 409);
    this.reauthCode.set(id, { code: code.trim(), expiresAt: Date.now() + REAUTH_CODE_TTL_MS });
    await this.database.query(
      `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
       VALUES ($1, $2, $3, 'auth.reauth.code_submitted', 'execution_job', $4, $5::jsonb)`,
      [randomUUID(), cleanActor, row.tenant_id, id, JSON.stringify({ job_id: id, by: login })],
    );
    return { ok: true as const };
  }

  private purgeExpiredReauth() {
    const now = Date.now();
    for (const [key, entry] of this.reauthRelay) if (entry.expiresAt <= now) this.reauthRelay.delete(key);
    for (const [key, entry] of this.reauthAwaiting) if (entry.expiresAt <= now) this.reauthAwaiting.delete(key);
    for (const [key, entry] of this.reauthCode) if (entry.expiresAt <= now) this.reauthCode.delete(key);
  }

  private purgeReauthByJob(jobId: string) {
    for (const [key, entry] of this.reauthRelay) if (entry.jobId === jobId) this.reauthRelay.delete(key);
    this.reauthAwaiting.delete(jobId);
    this.reauthCode.delete(jobId);
  }

  async claim(identity: WorkerIdentity) {
    const supportedTypes = identity.capabilities.filter((item): item is ExecutionJobType => item === 'synthetic.echo' || item === 'legacy.shunqi.dry_run' || item === 'legacy.shunqi.fill_only' || item === 'legacy.shunqi.publish' || item === 'content.validate' || /^legacy\.[a-z]+\.(dry_run|publish)$/.test(item));
    if (!supportedTypes.length) return { job: null };
    return this.database.transaction(async (transaction) => {
      await this.reapExpiredWithin(transaction);
      const capacity = await transaction.query<{ count: string }>(
        'SELECT COUNT(*) AS count FROM execution_leases WHERE worker_id = $1 AND released_at IS NULL',
        [identity.workerId],
      );
      if (Number(capacity.rows[0]?.count ?? 0) >= identity.maxConcurrency) return { job: null };
      const candidate = await transaction.query<{
        id: string; tenant_id: string; job_type: ExecutionJobType; group_key: string; payload: Record<string, unknown>; attempts: number;
      }>(
        `SELECT j.id, j.tenant_id, j.job_type, j.group_key, j.payload, j.attempts
         FROM execution_jobs j
         WHERE j.status IN ('PENDING','RETRY_WAIT') AND j.available_at <= now()
           AND j.attempts < j.max_attempts AND j.job_type = ANY($2::text[])
           AND (j.target_worker_id = $1 OR j.target_worker_id IS NULL)
           AND NOT EXISTS (
             SELECT 1 FROM execution_leases l WHERE l.group_key = j.group_key AND l.released_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM execution_jobs blocked
             WHERE blocked.group_key = j.group_key AND blocked.status = 'UNKNOWN'
           )
         ORDER BY COALESCE((SELECT max(l.acquired_at) FROM execution_leases l JOIN execution_jobs j2 ON j2.id = l.job_id WHERE j2.tenant_id = j.tenant_id), timestamptz '1970-01-01') ASC, j.created_at ASC
          FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
        [identity.workerId, supportedTypes],
      );
      const job = candidate.rows[0];
      if (!job) return { job: null };
      const leaseToken = randomBytes(32).toString('base64url');
      const leaseId = `lease_${randomUUID()}`;
      await transaction.query(
        `INSERT INTO execution_leases
           (id, job_id, worker_id, session_hash, token_hash, group_key, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 seconds')`,
        [leaseId, job.id, identity.workerId, identity.sessionHash, hashToken(leaseToken), job.group_key],
      );
      await transaction.query(
        `UPDATE execution_jobs SET status = 'LEASED', attempts = attempts + 1, updated_at = now(), last_error = NULL WHERE id = $1`,
        [job.id],
      );
      await this.event(transaction, job.id, identity.workerId, 'job.leased', { leaseId, attempt: job.attempts + 1 });
      return {
        job: this.attachReauthInput({
          id: job.id,
          type: job.job_type,
          tenantId: job.tenant_id,
          groupKey: job.group_key,
          payload: job.payload,
          leaseToken,
          leaseId,
          leaseSeconds: LEASE_TTL_SECONDS,
          attempt: job.attempts + 1,
        }, identity),
      };
    });
  }

  async waitForJob(identity: WorkerIdentity, waitSeconds = 25, signal?: AbortSignal) {
    const wait = Math.min(30, Math.max(0, Math.floor(Number.isFinite(waitSeconds) ? waitSeconds : 0)));
    const startedAt = Date.now();
    const deadline = startedAt + wait * 1000;
    while (!this.closed && !signal?.aborted) {
      const claimed = await this.claim(identity);
      if (claimed.job) return { ...claimed, longPolling: wait > 0, waitedMs: Date.now() - startedAt };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolve) => {
        if (this.closed || signal?.aborted) {
          resolve();
          return;
        }
        const finish = () => {
          clearTimeout(timer);
          this.jobEvents.off('available', finish);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        this.jobEvents.once('available', finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    return { job: null, longPolling: wait > 0, waitedMs: Date.now() - startedAt };
  }

  private async activeLease(transaction: DatabaseExecutor, identity: WorkerIdentity, jobId: string, leaseToken: string) {
    const result = await transaction.query<{
      id: string; job_id: string; expires_at: Date | string; released_at: Date | string | null; release_reason: string | null;
    }>(
      `SELECT id, job_id, expires_at, released_at, release_reason FROM execution_leases
       WHERE job_id = $1 AND worker_id = $2 AND session_hash = $3 AND token_hash = $4 FOR UPDATE`,
      [jobId, identity.workerId, identity.sessionHash, hashToken(leaseToken)],
    );
    const lease = result.rows[0];
    if (!lease) throw new WorkerControlError('LEASE_INVALID', '任务租约无效', 403);
    if (lease.released_at) return lease;
    if (new Date(lease.expires_at).getTime() <= Date.now()) {
      throw new WorkerControlError('LEASE_EXPIRED', '任务租约已过期，禁止继续提交', 409);
    }
    return lease;
  }

  async heartbeatJob(identity: WorkerIdentity, jobId: string, leaseToken: string) {
    return this.database.transaction(async (transaction) => {
      const lease = await this.activeLease(transaction, identity, jobId, leaseToken);
      if (lease.released_at) throw new WorkerControlError('LEASE_RELEASED', '任务租约已释放', 409);
      await transaction.query(
        `UPDATE execution_leases SET heartbeat_at = now(), expires_at = now() + interval '30 seconds' WHERE id = $1`,
        [lease.id],
      );
      await transaction.query("UPDATE execution_jobs SET status = 'RUNNING', updated_at = now() WHERE id = $1", [jobId]);
      return { ok: true as const, leaseSeconds: LEASE_TTL_SECONDS };
    });
  }

  async markSubmissionStarted(identity: WorkerIdentity, jobId: string, leaseToken: string) {
    return this.database.transaction(async (transaction) => {
      const job = await transaction.query<{ job_type: ExecutionJobType }>('SELECT job_type FROM execution_jobs WHERE id = $1', [jobId]);
      if (job.rows[0]?.job_type === 'content.validate') throw new WorkerControlError('CONTENT_VALIDATION_NO_SUBMISSION', '基础内容检查永远没有外部提交阶段', 409);
      const lease = await this.activeLease(transaction, identity, jobId, leaseToken);
      if (lease.released_at) throw new WorkerControlError('LEASE_RELEASED', '任务租约已释放', 409);
      await transaction.query(
        `UPDATE execution_jobs SET submission_started_at = COALESCE(submission_started_at, now()), status = 'RUNNING', updated_at = now()
         WHERE id = $1`,
        [jobId],
      );
      await this.event(transaction, jobId, identity.workerId, 'job.submission.started', { leaseId: lease.id });
      return { ok: true as const };
    });
  }

  async complete(
    identity: WorkerIdentity,
    jobId: string,
    leaseToken: string,
    outcome: 'SUCCEEDED' | 'RETRYABLE_FAILED' | 'UNKNOWN',
    result: Record<string, unknown> = {},
    error?: string,
  ) {
    if (!['SUCCEEDED', 'RETRYABLE_FAILED', 'UNKNOWN'].includes(outcome)) {
      throw new WorkerControlError('INVALID_INPUT', '不支持的任务结果');
    }
    const completed = await this.database.transaction(async (transaction) => {
      const lease = await this.activeLease(transaction, identity, jobId, leaseToken);
      if (lease.released_at) {
        if (lease.release_reason === 'COMPLETED') return this.jobById(jobId, transaction);
        throw new WorkerControlError('LEASE_RELEASED', '任务租约已释放', 409);
      }
      const current = await transaction.query<{
        attempts: number; max_attempts: number; submission_started_at: Date | string | null;
        job_type: ExecutionJobType; payload: Record<string, unknown>; tenant_id: string; group_key: string | null;
      }>('SELECT attempts, max_attempts, submission_started_at, job_type, payload, tenant_id, group_key FROM execution_jobs WHERE id = $1 FOR UPDATE', [jobId]);
      const job = current.rows[0];
      if (!job) throw new WorkerControlError('JOB_NOT_FOUND', '任务不存在', 404);
      if (job.job_type === 'content.validate' && outcome === 'SUCCEEDED') assertContentGateResult(job, result);
      let status: string;
      if (outcome === 'SUCCEEDED') status = 'SUCCEEDED';
      else if (outcome === 'UNKNOWN' || job.submission_started_at) status = 'UNKNOWN';
      else if (outcome === 'RETRYABLE_FAILED' && job.attempts < job.max_attempts) status = 'RETRY_WAIT';
      else status = 'DEAD';
      const safeError = error?.slice(0, 2048) ?? null;
      await transaction.query(
        `UPDATE execution_jobs SET status = $2, last_error = $3, updated_at = now(),
           available_at = CASE WHEN $2 = 'RETRY_WAIT' THEN now() + interval '2 seconds' ELSE available_at END,
           completed_at = CASE WHEN $2 IN ('SUCCEEDED','UNKNOWN','DEAD') THEN now() ELSE completed_at END
         WHERE id = $1`,
        [jobId, status, safeError],
      );
      await transaction.query(
        `UPDATE execution_leases SET released_at = now(), release_reason = 'COMPLETED', completion_status = $2, result = $3::jsonb
         WHERE id = $1`,
        [lease.id, outcome, JSON.stringify(result)],
      );
      if (job.job_type === 'content.validate' && outcome === 'SUCCEEDED') {
        const updated = await transaction.query(
          `UPDATE content_revisions SET gate_result = $1::jsonb
           WHERE id = $2 AND tenant_id = $3 AND content_sha256 = $4`,
          [JSON.stringify(result.gateReport), String(job.payload.revisionId), job.tenant_id, String(job.payload.contentSha256)],
        );
        if (updated.rowCount !== 1) throw new WorkerControlError('CONTENT_GATE_TARGET_MISMATCH', '内容检查结果与资产版本不匹配', 409);
      }
      // 1128 r29 M0：风控待办——legacy lane 命中人工验证（滑块/掉线保活/复核失败）自动建单，按客户归属分派同事。
      if (job.job_type.startsWith('legacy.') && (result.code === 'NEEDS_HUMAN_AUTH' || result.code === 'AUTH_REQUIRED' || result.code === 'REAUTH_VERIFY_FAILED' || result.keepForHuman === true)) {
        await this.recordRiskTicket(transaction, jobId, job, identity.workerId, result);
      }
      this.purgeReauthByJob(jobId);
      await this.event(transaction, jobId, identity.workerId, 'job.completed', {
        outcome, status,
        ...(job.job_type === 'content.validate' ? { gateStatus: (result.gateReport as { status?: string } | undefined)?.status ?? null } : {}),
      });
      return this.jobById(jobId, transaction);
    });
    if (completed.status === 'RETRY_WAIT') {
      await this.publishJobAvailable(jobId, null, new Date(Date.now() + 2000).toISOString());
    }
    return completed;
  }

  async reapExpiredLeases() {
    return this.database.transaction(async (transaction) => this.reapExpiredWithin(transaction));
  }

  private async reapExpiredWithin(transaction: DatabaseExecutor) {
    const expired = await transaction.query<{
      id: string; job_id: string; worker_id: string; attempts: number; max_attempts: number; submission_started_at: Date | string | null;
    }>(
      `SELECT l.id, l.job_id, l.worker_id, j.attempts, j.max_attempts, j.submission_started_at
       FROM execution_leases l JOIN execution_jobs j ON j.id = l.job_id
       WHERE l.released_at IS NULL AND l.expires_at <= now() FOR UPDATE OF l, j`,
    );
    let recovered = 0;
    for (const lease of expired.rows) {
      const status = lease.submission_started_at ? 'UNKNOWN' : lease.attempts < lease.max_attempts ? 'PENDING' : 'DEAD';
      await transaction.query(
        `UPDATE execution_jobs SET status = $2, updated_at = now(),
           last_error = CASE WHEN $2 = 'UNKNOWN' THEN 'SUBMISSION_OUTCOME_UNKNOWN' ELSE 'LEASE_EXPIRED' END,
           completed_at = CASE WHEN $2 IN ('UNKNOWN','DEAD') THEN now() ELSE completed_at END WHERE id = $1`,
        [lease.job_id, status],
      );
      await transaction.query(
        "UPDATE execution_leases SET released_at = now(), release_reason = 'EXPIRED' WHERE id = $1",
        [lease.id],
      );
      this.purgeReauthByJob(lease.job_id);
      await this.event(transaction, lease.job_id, lease.worker_id, 'job.lease.expired', { status });
      recovered += 1;
    }
    await transaction.query(
      `UPDATE workers SET state = 'OFFLINE'
       WHERE state = 'ONLINE' AND (last_heartbeat_at IS NULL OR last_heartbeat_at < now() - interval '90 seconds')`,
    );
    return { recovered };
  }

  async jobById(id: string, executor: DatabaseExecutor = this.database): Promise<{ status: string; last_error: string | null; [key: string]: unknown }> {
    const result = await executor.query<{ status: string; last_error: string | null; [key: string]: unknown }>('SELECT * FROM execution_jobs WHERE id = $1', [id]);
    const job = result.rows[0];
    if (!job) throw new WorkerControlError('JOB_NOT_FOUND', '任务不存在', 404);
    return job;
  }

  async listJobs(limit = 100, requester?: { id: string; role: string }) {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const scoped = Boolean(requester && requester.role !== 'ADMIN');
    const result = await this.database.query(
      `SELECT j.*, w.label AS worker_label, l.worker_id, l.id AS lease_id, l.result, s.hostname AS worker_hostname
       FROM execution_jobs j
       LEFT JOIN execution_leases l ON l.id = (
         SELECT latest.id FROM execution_leases latest
         WHERE latest.job_id = j.id ORDER BY latest.acquired_at DESC, latest.id DESC LIMIT 1
       )
       LEFT JOIN workers w ON w.id = l.worker_id
       LEFT JOIN worker_sessions s ON s.session_hash = l.session_hash
       ${scoped ? 'WHERE j.requested_by_user_id = $2' : ''}
       ORDER BY j.created_at DESC LIMIT $1`,
      scoped ? [safeLimit, requester!.id] : [safeLimit],
    );
    return result.rows;
  }

  async queueStats(requester?: { id: string; role: string }) {
    const scoped = Boolean(requester && requester.role !== 'ADMIN');
    const result = await this.database.query<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::text AS count FROM execution_jobs ${scoped ? 'WHERE requested_by_user_id = $1' : ''} GROUP BY status`,
      scoped ? [requester!.id] : [],
    );
    const by: Record<string, number> = {};
    for (const r of result.rows) by[r.status] = Number(r.count);
    const pending = (by.PENDING ?? 0) + (by.RETRY_WAIT ?? 0);
    const active = (by.LEASED ?? 0) + (by.RUNNING ?? 0);
    const dead = (by.DEAD ?? 0) + (by.UNKNOWN ?? 0);
    const succeeded = by.SUCCEEDED ?? 0;
    const total = Object.values(by).reduce((a, b) => a + b, 0);
    const finished = succeeded + dead;
    return { pending, active, dead, succeeded, total, successRate: finished ? Math.round((succeeded / finished) * 100) : null };
  }

  async jobDetail(id: string, requester?: { id: string; role: string }) {
    const job = await this.database.query<Record<string, unknown>>('SELECT * FROM execution_jobs WHERE id = $1', [id]);
    const row = job.rows[0];
    if (!row) throw new WorkerControlError('JOB_NOT_FOUND', '任务不存在', 404);
    if (requester && requester.role !== 'ADMIN' && row.requested_by_user_id !== requester.id) throw new WorkerControlError('FORBIDDEN', '只能查看本人发起的任务', 403);
    const events = await this.database.query('SELECT event_type, payload, created_at FROM execution_events WHERE job_id = $1 ORDER BY created_at ASC', [id]);
    const lease = await this.database.query('SELECT result, completion_status, heartbeat_at, expires_at, released_at FROM execution_leases WHERE job_id = $1 ORDER BY acquired_at DESC LIMIT 1', [id]);
    const awaiting = this.reauthAwaiting.get(id);
    return { job: row, events: events.rows, lease: lease.rows[0] ?? null, reauthAwaiting: awaiting && awaiting.expiresAt > Date.now() ? 'sms-code' : null };
  }

  async requeueReadOnly(id: string, actorUserId: string, actorLogin: string) {
    const job = await this.database.query<{ job_type: string; status: string; payload: Record<string, unknown> }>('SELECT job_type, status, payload FROM execution_jobs WHERE id = $1', [id]);
    const row = job.rows[0];
    if (!row) throw new WorkerControlError('JOB_NOT_FOUND', '任务不存在', 404);
    if (!['legacy.shunqi.dry_run', 'content.validate'].includes(row.job_type)) throw new WorkerControlError('REQUEUE_READONLY_ONLY', '仅只读 lane（登录态检查/内容检查）可重跑；填表/发布禁止重跑防双发', 409);
    if (row.payload?.mode === 'reauth') throw new WorkerControlError('REAUTH_REQUEUE_FORBIDDEN', '远程登录协助凭据一次性，禁止重跑旧任务；请重新发起（凭据不复用）', 409);
    if (!['DEAD', 'UNKNOWN', 'CANCELLED'].includes(row.status)) throw new WorkerControlError('REQUEUE_NOT_DEAD', '仅失败/未知/已取消任务可重跑', 409);
    await this.database.transaction(async (t) => {
      await t.query("UPDATE execution_jobs SET status='PENDING', attempts=0, last_error=NULL, available_at=now(), idempotency_key=NULL WHERE id=$1", [id]);
      await t.query('INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)', [randomUUID(), actorUserId, 'tenant-tenant_a-network', 'execution.requeued', 'execution_job', id, JSON.stringify({ by: actorLogin })]);
      await this.event(t, id, null, 'job.requeued', { by: actorLogin });
    });
    return { id, status: 'PENDING' as const };
  }

  async revokeWorker(workerId: string) {
    await this.database.transaction(async (transaction) => {
      await transaction.query('UPDATE worker_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE worker_id = $1', [workerId]);
      await transaction.query("UPDATE workers SET state = 'OFFLINE', max_concurrency = 0 WHERE id = $1", [workerId]);
      await this.event(transaction, null, workerId, 'worker.revoked', {});
    });
    return { ok: true as const };
  }

  private async event(
    executor: DatabaseExecutor,
    jobId: string | null,
    workerId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    await executor.query(
      'INSERT INTO execution_events (id, job_id, worker_id, event_type, payload) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [`evt_${randomUUID()}`, jobId, workerId, eventType, JSON.stringify(payload)],
    );
  }
}
