import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HubDatabase } from './database.js';
import { WorkerControl, WorkerControlError, type WorkerIdentity } from './worker-control.js';

// 1128 r29 M1：远程接管（浏览器级，零原生）。同事在发布中心页内接管「自己负责客户绑定的执行电脑浏览器页面」，
// 人工过滑块/扫码。帧/输入经 Hub 内存中继（HTTP 长轮询，与 jobs/wait 同款，零新依赖）：
//   worker 推帧 → 存最新帧（丢旧帧防积压）→ 唤醒浏览器长轮询；浏览器输入 → 入队 → 唤醒 worker 长轮询。
// 画面与输入只在 Hub 进程内存中转，不落库、不打日志；会话停止即焚。审计只记会话元数据。

interface RemoteFrame { seq: number; jpeg: string; width: number; height: number; }
interface SessionBuffer { frame: RemoteFrame | null; seq: number; input: Record<string, unknown>[]; data: Record<string, unknown>[]; dataSeq: number; stopped: boolean; lastActive: number; }

const FRAME_MAX_BYTES = 400_000;
const INPUT_QUEUE_MAX = 256;
const DATA_QUEUE_MAX = 1024;
const DATA_EVENT_MAX_BYTES = 400_000;
const BUFFER_TTL_MS = 5 * 60 * 1000;

export interface RemoteSessionRow {
  id: string; tenant_id: string; worker_id: string; platform: string; enterprise: string | null;
  account_code: string | null; group_key: string | null; kind: string; status: string; job_id: string | null;
  created_by: string | null; created_at: string; started_at: string | null; stopped_at: string | null;
}

export class RemoteControl {
  private readonly buffers = new Map<string, SessionBuffer>();
  private readonly events = new EventEmitter();
  private closed = false;

  constructor(private readonly database: HubDatabase, private readonly control: WorkerControl) {
    this.events.setMaxListeners(0);
  }

  close() {
    this.closed = true;
    for (const id of this.buffers.keys()) this.events.emit(`stop:${id}`);
    this.buffers.clear();
  }

  private buffer(id: string): SessionBuffer {
    let buf = this.buffers.get(id);
    if (!buf) { buf = { frame: null, seq: 0, input: [], data: [], dataSeq: 0, stopped: false, lastActive: Date.now() }; this.buffers.set(id, buf); }
    return buf;
  }

  private async session(id: string): Promise<RemoteSessionRow> {
    const found = await this.database.query<RemoteSessionRow>('SELECT * FROM remote_sessions WHERE id = $1', [id]);
    const row = found.rows[0];
    if (!row) throw new WorkerControlError('REMOTE_SESSION_NOT_FOUND', '远程会话不存在', 404);
    return row;
  }

  // 客户归属可见性（与风控待办/授权同事同一口径）：ADMIN 全看；同事仅自己创建/被授权/范围内的客户。
  private async assertTenantAccess(user: { id: string; role: string }, tenantId: string): Promise<void> {
    if (user.role === 'ADMIN') return;
    const access = await this.database.query(
      `SELECT 1 FROM tenants WHERE id = $1 AND owner_user_id = $2
       UNION SELECT 1 FROM customer_memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'
       UNION SELECT 1 FROM user_tenant_scopes WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, user.id],
    );
    if (!access.rows.length) throw new WorkerControlError('FORBIDDEN', '无权访问该客户的执行电脑', 403);
  }

  private assertWorker(session: RemoteSessionRow, identity: WorkerIdentity) {
    if (session.worker_id !== identity.workerId) throw new WorkerControlError('FORBIDDEN', '该远程会话不属于当前执行电脑', 403);
  }

  async createSession(user: { id: string; role: string }, input: { workerId: string; tenantId: string; platform: string; enterprise?: string; accountCode?: string }) {
    const platform = String(input.platform ?? '');
    if (!/^[a-z]+$/.test(platform)) throw new WorkerControlError('INVALID_INPUT', 'platform 非法', 400);
    const tenantId = String(input.tenantId ?? '');
    const workerId = String(input.workerId ?? '');
    if (!tenantId || !workerId) throw new WorkerControlError('INVALID_INPUT', '缺少客户或执行电脑', 400);
    await this.assertTenantAccess(user, tenantId);
    const worker = await this.database.query<{ state: string }>('SELECT state FROM workers WHERE id = $1', [workerId]);
    if (worker.rows[0]?.state !== 'ONLINE') throw new WorkerControlError('WORKER_OFFLINE', '执行电脑离线，无法远程接管', 409);
    const accountCode = String(input.accountCode ?? 'a2');
    const enterprise = String(input.enterprise ?? accountCode);
    const groupKey = `tenant_a:${accountCode}:${platform}`;
    const id = `rem_${randomUUID()}`;
    const job = await this.control.enqueueRemoteBrowserJob({ targetWorkerId: workerId, tenantId, platform, enterprise, accountCode, sessionId: id, actorUserId: user.id });
    await this.database.query(
      `INSERT INTO remote_sessions (id, tenant_id, worker_id, platform, enterprise, account_code, group_key, kind, status, job_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'browser', 'PENDING', $8, $9)`,
      [id, tenantId, job.workerId, platform, enterprise, accountCode, groupKey, job.id, user.id],
    );
    await this.database.query(
      `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
       VALUES ($1, $2, $3, 'remote.session.created', 'remote_session', $4, $5::jsonb)`,
      [randomUUID(), user.id, tenantId, id, JSON.stringify({ platform, worker_id: job.workerId, job_id: job.id })],
    );
    this.buffer(id);
    return { id, jobId: job.id, workerId: job.workerId, status: 'PENDING' as const };
  }

  async getSession(user: { id: string; role: string }, id: string) {
    const row = await this.session(id);
    await this.assertTenantAccess(user, row.tenant_id);
    const buf = this.buffers.get(id);
    return { ...row, frameSeq: buf?.seq ?? 0, stopped: buf?.stopped ?? row.status === 'STOPPED' };
  }

  async stopSession(user: { id: string; role: string }, id: string) {
    const row = await this.session(id);
    await this.assertTenantAccess(user, row.tenant_id);
    if (row.status !== 'STOPPED') {
      await this.database.query("UPDATE remote_sessions SET status = 'STOPPED', stopped_at = now() WHERE id = $1", [id]);
      await this.database.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'remote.session.stopped', 'remote_session', $4, '{}'::jsonb)`,
        [randomUUID(), user.id, row.tenant_id, id],
      );
    }
    const buf = this.buffer(id);
    buf.stopped = true;
    this.events.emit(`stop:${id}`);
    return { ok: true as const };
  }

  // worker 推帧：存最新帧（丢旧帧），唤醒浏览器长轮询。返回 stopped 让 worker 退出循环。
  async workerPushFrame(identity: WorkerIdentity, id: string, frame: { jpeg: string; width: number; height: number }) {
    const row = await this.session(id);
    this.assertWorker(row, identity);
    const buf = this.buffer(id);
    if (buf.stopped || row.status === 'STOPPED') return { stopped: true };
    if (typeof frame.jpeg !== 'string' || frame.jpeg.length > FRAME_MAX_BYTES) return { stopped: false, dropped: true };
    buf.seq += 1;
    buf.frame = { seq: buf.seq, jpeg: frame.jpeg, width: Number(frame.width) || 0, height: Number(frame.height) || 0 };
    buf.lastActive = Date.now();
    if (row.status === 'PENDING') {
      await this.database.query("UPDATE remote_sessions SET status = 'ACTIVE', started_at = now() WHERE id = $1 AND status = 'PENDING'", [id]);
    }
    this.events.emit(`frame:${id}`);
    return { stopped: false };
  }

  // worker 长轮询取输入：有队列即取走，否则等到新输入/停止/超时。
  async workerPollInput(identity: WorkerIdentity, id: string, waitSeconds = 2, signal?: AbortSignal) {
    const row = await this.session(id);
    this.assertWorker(row, identity);
    const buf = this.buffer(id);
    const wait = Math.min(10, Math.max(0, Math.floor(Number.isFinite(waitSeconds) ? waitSeconds : 0)));
    const deadline = Date.now() + wait * 1000;
    while (!this.closed && !signal?.aborted) {
      if (buf.stopped || row.status === 'STOPPED') return { events: [] as Record<string, unknown>[], stopped: true };
      if (buf.input.length) { const events = buf.input.splice(0, buf.input.length); buf.lastActive = Date.now(); return { events, stopped: false }; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.waitAny([`input:${id}`, `stop:${id}`], remaining, signal);
    }
    return { events: [] as Record<string, unknown>[], stopped: buf.stopped || row.status === 'STOPPED' };
  }

  // 浏览器长轮询取最新帧（seq > after）：有新帧即返回，否则等到新帧/停止/超时。
  async browserPollFrame(user: { id: string; role: string }, id: string, afterSeq = 0, waitSeconds = 25, signal?: AbortSignal) {
    const row = await this.session(id);
    await this.assertTenantAccess(user, row.tenant_id);
    const buf = this.buffer(id);
    const wait = Math.min(30, Math.max(0, Math.floor(Number.isFinite(waitSeconds) ? waitSeconds : 0)));
    const deadline = Date.now() + wait * 1000;
    while (!this.closed && !signal?.aborted) {
      if (buf.frame && buf.frame.seq > afterSeq) return { ...buf.frame, stopped: buf.stopped };
      if (buf.stopped || row.status === 'STOPPED') return { stopped: true, seq: buf.seq };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.waitAny([`frame:${id}`, `stop:${id}`], remaining, signal);
    }
    return { timeout: true, stopped: buf.stopped || row.status === 'STOPPED', seq: buf.seq };
  }

  // 浏览器输入入队：唤醒 worker 长轮询。
  async browserPushInput(user: { id: string; role: string }, id: string, events: Record<string, unknown>[]) {
    const row = await this.session(id);
    await this.assertTenantAccess(user, row.tenant_id);
    const buf = this.buffer(id);
    if (buf.stopped || row.status === 'STOPPED') throw new WorkerControlError('REMOTE_SESSION_STOPPED', '远程会话已结束', 409);
    if (!Array.isArray(events) || !events.length) return { ok: true as const, queued: 0 };
    const room = INPUT_QUEUE_MAX - buf.input.length;
    const accepted = events.slice(0, Math.max(0, room));
    buf.input.push(...accepted);
    buf.lastActive = Date.now();
    this.events.emit(`input:${id}`);
    return { ok: true as const, queued: accepted.length };
  }

  // 1128 r30 F1/F2：worker 回传数据（剪贴板/文件列表/文件分块），存队列唤醒浏览器长轮询。只内存中转、不落库。
  async workerPushData(identity: WorkerIdentity, id: string, event: Record<string, unknown>) {
    const row = await this.session(id);
    this.assertWorker(row, identity);
    const buf = this.buffer(id);
    if (buf.stopped || row.status === 'STOPPED') return { stopped: true };
    if (!event || typeof event !== 'object' || JSON.stringify(event).length > DATA_EVENT_MAX_BYTES) return { stopped: false, dropped: true };
    buf.dataSeq += 1;
    buf.data.push({ ...event, seq: buf.dataSeq });
    if (buf.data.length > DATA_QUEUE_MAX) buf.data.splice(0, buf.data.length - DATA_QUEUE_MAX);
    buf.lastActive = Date.now();
    this.events.emit(`data:${id}`);
    return { stopped: false };
  }

  // 浏览器长轮询取数据（seq > after）：批量返回并裁剪已消费部分。
  async browserPollData(user: { id: string; role: string }, id: string, afterSeq = 0, waitSeconds = 25, signal?: AbortSignal) {
    const row = await this.session(id);
    await this.assertTenantAccess(user, row.tenant_id);
    const buf = this.buffer(id);
    const wait = Math.min(30, Math.max(0, Math.floor(Number.isFinite(waitSeconds) ? waitSeconds : 0)));
    const deadline = Date.now() + wait * 1000;
    while (!this.closed && !signal?.aborted) {
      const batch = buf.data.filter((e) => Number(e.seq) > afterSeq);
      if (batch.length) {
        const maxSeq = Number(batch[batch.length - 1]?.seq ?? 0);
        buf.data = buf.data.filter((e) => Number(e.seq) > maxSeq);
        return { events: batch, stopped: buf.stopped };
      }
      if (buf.stopped || row.status === 'STOPPED') return { events: [], stopped: true, seq: buf.dataSeq };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.waitAny([`data:${id}`, `stop:${id}`], remaining, signal);
    }
    return { events: [], timeout: true, stopped: buf.stopped || row.status === 'STOPPED', seq: buf.dataSeq };
  }

  private waitAny(eventNames: string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (this.closed || signal?.aborted) { resolve(); return; }
      const finish = () => {
        clearTimeout(timer);
        for (const name of eventNames) this.events.off(name, finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      for (const name of eventNames) this.events.once(name, finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  purgeStale() {
    const now = Date.now();
    for (const [id, buf] of this.buffers) if (buf.stopped && now - buf.lastActive > BUFFER_TTL_MS) this.buffers.delete(id);
  }
}