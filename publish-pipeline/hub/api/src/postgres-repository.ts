import type { HubDatabase, SqlValue } from './database.js';
import { ForbiddenError } from './repository.js';
import type {
  DeliveryItem,
  Job,
  JobEvent,
  ListQuery,
  PublicUser,
  PublishAttempt,
  PublishIntent,
  Tenant,
  Worker,
} from './types.js';

interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

interface Scope {
  where: string[];
  params: SqlValue[];
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function count(value: unknown): number {
  return Number(value ?? 0);
}

function allTenants(user: PublicUser): boolean {
  return user.role === 'ADMIN';
}

function scoped(user: PublicUser, query: ListQuery, alias: string, statusColumn = 'legacy_status'): Scope {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (!allTenants(user)) {
    const allowed = new Set(user.tenant_ids);
    if (query.tenant_id && !allowed.has(query.tenant_id)) throw new ForbiddenError();
    params.push([...allowed]);
    where.push(`${alias}.tenant_id = ANY($${params.length}::text[])`);
  }
  if (query.tenant_id) {
    params.push(query.tenant_id);
    where.push(`${alias}.tenant_id = $${params.length}`);
  }
  if (query.platform) {
    params.push(query.platform);
    where.push(`${alias}.platform = $${params.length}`);
  }
  if (query.status) {
    params.push(query.status);
    where.push(`${alias}.${statusColumn} = $${params.length}`);
  }
  return { where, params };
}

function clause(scope: Scope): string {
  return scope.where.length > 0 ? `WHERE ${scope.where.join(' AND ')}` : '';
}

export class PostgresReadRepository {
  private constructor(private readonly database: HubDatabase) {}

  static async load(database: HubDatabase): Promise<PostgresReadRepository> {
    const migrated = await database.query<{ version: string }>("SELECT version FROM schema_migrations WHERE version = '002_persistence'");
    if (migrated.rowCount !== 1) throw new Error('DATABASE_MIGRATION_REQUIRED: 请先执行 db:migrate');
    return new PostgresReadRepository(database);
  }

  async generatedAt(): Promise<string> {
    const result = await this.database.query<{ generated_at: unknown }>('SELECT generated_at FROM import_runs ORDER BY generated_at DESC LIMIT 1');
    const value = iso(result.rows[0]?.generated_at);
    if (!value) throw new Error('DATABASE_IMPORT_REQUIRED: 请先执行 db:import');
    return value;
  }

  async tenants(user: PublicUser): Promise<Tenant[]> {
    const params: SqlValue[] = [];
    let where = '';
    if (!allTenants(user)) {
      params.push([...user.tenant_ids]);
      where = `WHERE t.id = ANY($1::text[])`;
    }
    const result = await this.database.query<Tenant>(
      `SELECT t.id, t.source_label, t.display_name, t.environment, t.review_status, t.home_worker_id,
              t.owner_user_id, u.display_name AS owner_display_name, t.customer_source, t.customer_status
       FROM tenants t LEFT JOIN hub_users u ON u.id = t.owner_user_id
       ${where} ORDER BY t.display_name`,
      params,
    );
    return result.rows;
  }

  private async list<T>(
    table: string,
    select: string,
    user: PublicUser,
    query: ListQuery,
    orderBy: string,
    statusColumn = 'legacy_status',
  ): Promise<Page<T>> {
    const scope = scoped(user, query, table, statusColumn);
    const where = clause(scope);
    const totalResult = await this.database.query<{ count: unknown }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`, scope.params);
    const params = [...scope.params, query.limit, query.offset];
    const result = await this.database.query<T>(
      `SELECT ${select} FROM ${table} ${where} ORDER BY ${orderBy} LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { items: result.rows, total: count(totalResult.rows[0]?.count), limit: query.limit, offset: query.offset };
  }

  async intents(user: PublicUser, query: ListQuery): Promise<Page<Omit<PublishIntent, 'legacy_key'>>> {
    return this.list('publish_intents', 'id, tenant_id, platform, title, legacy_status, content_revision_id', user, query, 'id');
  }

  async attempts(user: PublicUser, query: ListQuery): Promise<Page<PublishAttempt>> {
    const result = await this.list<PublishAttempt>(
      'publish_attempts',
      'id, intent_id, tenant_id, platform, state, submission_stage, legacy_status, started_at, ended_at',
      user,
      query,
      'id',
    );
    result.items = result.items.map((item) => ({ ...item, started_at: iso(item.started_at), ended_at: iso(item.ended_at) }));
    return result;
  }

  async jobs(user: PublicUser, query: ListQuery): Promise<Page<Job>> {
    const result = await this.list<Job>(
      'jobs',
      'id, tenant_id, intent_id, platform, title, state, legacy_status, scheduled_at, last_event_at',
      user,
      query,
      'scheduled_at DESC NULLS LAST, id',
    );
    result.items = result.items.map((item) => ({ ...item, scheduled_at: iso(item.scheduled_at), last_event_at: iso(item.last_event_at) }));
    return result;
  }

  async events(user: PublicUser, query: ListQuery): Promise<Page<JobEvent>> {
    const result = await this.list<JobEvent>(
      'job_events',
      'id, job_id, tenant_id, platform, phase, status, occurred_at, payload',
      user,
      query,
      'occurred_at DESC NULLS LAST, id',
      'status',
    );
    result.items = result.items.map((item) => ({ ...item, occurred_at: iso(item.occurred_at) }));
    return result;
  }

  async deliveries(user: PublicUser, query: ListQuery): Promise<Page<DeliveryItem>> {
    const scope = scoped(user, query, 'd');
    const where = clause(scope);
    const from = 'delivery_items d JOIN publish_intents i ON i.id = d.intent_id';
    const totalResult = await this.database.query<{ count: unknown }>(`SELECT COUNT(*) AS count FROM ${from} ${where}`, scope.params);
    const params = [...scope.params, query.limit, query.offset];
    const result = await this.database.query<DeliveryItem>(
      `SELECT d.id, d.intent_id, d.tenant_id, d.platform, i.title, d.url,
              d.evidence->>'legacy_status' AS legacy_status, d.visitor_visible, d.verified_at
       FROM ${from} ${where} ORDER BY d.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      items: result.rows.map((item) => ({ ...item, verified_at: iso(item.verified_at) })),
      total: count(totalResult.rows[0]?.count),
      limit: query.limit,
      offset: query.offset,
    };
  }

  async workers(user: PublicUser): Promise<Worker[]> {
    if (user.role !== 'ADMIN') throw new ForbiddenError('仅管理员可查看 Worker 信息');
    const result = await this.database.query<Worker>(
      'SELECT id, label, state, capabilities, max_concurrency, last_heartbeat_at FROM workers ORDER BY label',
    );
    return result.rows.map((worker) => ({ ...worker, last_heartbeat_at: iso(worker.last_heartbeat_at) }));
  }

  async reconciliation(user: PublicUser) {
    if (user.role !== 'ADMIN') throw new ForbiddenError('仅管理员可查看全局导入报告');
    const result = await this.database.query<{
      generated_at: unknown;
      progress_sha256: string;
      feed_sha256: string;
      registry_sha256: string;
      report: Record<string, unknown>;
    }>('SELECT generated_at, progress_sha256, feed_sha256, registry_sha256, report FROM import_runs ORDER BY generated_at DESC LIMIT 1');
    const row = result.rows[0];
    if (!row) throw new Error('DATABASE_IMPORT_REQUIRED: 请先执行 db:import');
    return {
      generated_at: iso(row.generated_at),
      source_hashes: {
        progress_sha256: row.progress_sha256,
        feed_sha256: row.feed_sha256,
        registry_sha256: row.registry_sha256,
      },
      report: row.report,
    };
  }

  async overview(user: PublicUser) {
    const tenants = await this.tenants(user);
    const jobScope = scoped(user, { limit: 10, offset: 0 }, 'jobs');
    const jobWhere = clause(jobScope);
    const jobCount = await this.database.query<{ count: unknown }>(`SELECT COUNT(*) AS count FROM jobs ${jobWhere}`, jobScope.params);
    const stateCounts = await this.database.query<{ state: string; count: unknown }>(
      `SELECT state, COUNT(*) AS count FROM jobs ${jobWhere} GROUP BY state`,
      jobScope.params,
    );
    const deliveryScope = scoped(user, { limit: 10, offset: 0 }, 'd');
    const deliveryCount = await this.database.query<{ count: unknown }>(
      `SELECT COUNT(*) AS count FROM delivery_items d ${clause(deliveryScope)}`,
      deliveryScope.params,
    );
    const pendingDeliveries = await this.database.query<{ count: unknown }>(
      `SELECT COUNT(*) AS count FROM delivery_items d ${clause(deliveryScope)}${deliveryScope.where.length > 0 ? ' AND' : 'WHERE'} d.visitor_visible IS NULL`,
      deliveryScope.params,
    );
    const recentEvents = await this.events(user, { limit: 10, offset: 0 });
    let workerTotal: number | null = null;
    let workerState: 'UNKNOWN' | 'ONLINE' | 'DEGRADED' | 'OFFLINE' = 'UNKNOWN';
    if (user.role === 'ADMIN') {
      const workers = await this.database.query<{ state: string; count: unknown }>('SELECT state, COUNT(*) AS count FROM workers GROUP BY state');
      workerTotal = workers.rows.reduce((sum, worker) => sum + count(worker.count), 0);
      const states = new Set(workers.rows.map((worker) => worker.state));
      if (states.has('DEGRADED')) workerState = 'DEGRADED';
      else if (states.has('ONLINE')) workerState = 'ONLINE';
      else if (workerTotal > 0 && !(states.size === 1 && states.has('UNKNOWN'))) workerState = 'OFFLINE';
    }
    return {
      generated_at: await this.generatedAt(),
      read_only: true,
      tenants: {
        total: tenants.length,
        unreviewed: tenants.filter((tenant) => tenant.environment === 'UNREVIEWED' || tenant.review_status !== 'REVIEWED').length,
      },
      jobs: {
        total: count(jobCount.rows[0]?.count),
        by_state: Object.fromEntries(stateCounts.rows.map((row) => [row.state, count(row.count)])),
      },
      deliveries: {
        total: count(deliveryCount.rows[0]?.count),
        visitor_recheck_pending: count(pendingDeliveries.rows[0]?.count),
      },
      workers: { total: workerTotal, state: workerState },
      recent_events: recentEvents.items,
    };
  }

  async auditLogs(user: PublicUser, query: ListQuery) {
    if (user.role !== 'ADMIN') throw new ForbiddenError('仅管理员可查看审计日志');
    const total = await this.database.query<{ count: unknown }>('SELECT COUNT(*) AS count FROM audit_logs');
    const result = await this.database.query<{
      id: string;
      occurred_at: unknown;
      actor_user_id: string | null;
      actor_login: string | null;
      tenant_id: string | null;
      action: string;
      resource_type: string | null;
      resource_id: string | null;
      detail: Record<string, unknown>;
    }>(
      `SELECT a.id, a.occurred_at, a.actor_user_id, u.login AS actor_login, a.tenant_id,
              a.action, a.resource_type, a.resource_id, a.detail
       FROM audit_logs a LEFT JOIN hub_users u ON u.id = a.actor_user_id
       ORDER BY a.occurred_at DESC, a.id LIMIT $1 OFFSET $2`,
      [query.limit, query.offset],
    );
    return {
      items: result.rows.map((row) => ({ ...row, occurred_at: iso(row.occurred_at) })),
      total: count(total.rows[0]?.count),
      limit: query.limit,
      offset: query.offset,
    };
  }
}
