import { readFile } from 'node:fs/promises';
import type {
  JobEvent,
  ListQuery,
  PublicUser,
  ReadModel,
} from './types.js';

export class ForbiddenError extends Error {
  constructor(message = '没有访问该租户或资源的权限') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

function page<T>(items: T[], query: ListQuery): Page<T> {
  return {
    items: items.slice(query.offset, query.offset + query.limit),
    total: items.length,
    limit: query.limit,
    offset: query.offset,
  };
}

export class ReadRepository {
  private constructor(private readonly model: ReadModel) {}

  static async load(filePath: string): Promise<ReadRepository> {
    const model = JSON.parse(await readFile(filePath, 'utf8')) as ReadModel;
    if (model.schema_version !== 1 || model.classification !== 'confidential-read-model') {
      throw new Error('不支持的只读数据模型');
    }
    for (const key of ['tenants', 'workers', 'intents', 'attempts', 'jobs', 'events', 'deliveries'] as const) {
      if (!Array.isArray(model[key])) throw new Error(`只读数据模型缺少 ${key} 数组`);
    }
    return new ReadRepository(model);
  }

  async generatedAt(): Promise<string> {
    return this.model.generated_at;
  }

  private tenantIds(user: PublicUser): Set<string> | null {
    return user.role === 'ADMIN' ? null : new Set(user.tenant_ids);
  }

  private scoped<T extends { tenant_id: string }>(items: T[], user: PublicUser, query?: ListQuery): T[] {
    const allowed = this.tenantIds(user);
    if (query?.tenant_id && allowed && !allowed.has(query.tenant_id)) throw new ForbiddenError();
    return items.filter((item) => {
      if (allowed && !allowed.has(item.tenant_id)) return false;
      if (query?.tenant_id && item.tenant_id !== query.tenant_id) return false;
      if (query?.platform && !('platform' in item && item.platform === query.platform)) return false;
      if (query?.status) {
        const status = 'legacy_status' in item ? item.legacy_status : 'status' in item ? item.status : '';
        if (status !== query.status) return false;
      }
      return true;
    });
  }

  tenants(user: PublicUser) {
    const allowed = this.tenantIds(user);
    return this.model.tenants.filter((tenant) => !allowed || allowed.has(tenant.id));
  }

  intents(user: PublicUser, query: ListQuery) {
    const items = this.scoped(this.model.intents, user, query).map((intent) => {
      const { legacy_key: _legacyKey, ...safe } = intent;
      return safe;
    });
    return page(items, query);
  }

  attempts(user: PublicUser, query: ListQuery) {
    return page(this.scoped(this.model.attempts, user, query), query);
  }

  jobs(user: PublicUser, query: ListQuery) {
    const items = this.scoped(this.model.jobs, user, query).sort((a, b) =>
      (b.scheduled_at ?? '').localeCompare(a.scheduled_at ?? ''),
    );
    return page(items, query);
  }

  events(user: PublicUser, query: ListQuery) {
    const items = this.scoped(this.model.events, user, query).sort((a, b) =>
      (b.occurred_at ?? '').localeCompare(a.occurred_at ?? ''),
    );
    return page(items, query);
  }

  deliveries(user: PublicUser, query: ListQuery) {
    const items = this.scoped(this.model.deliveries, user, query);
    return page(items, query);
  }

  workers(user: PublicUser) {
    if (user.role !== 'ADMIN') throw new ForbiddenError('仅管理员可查看 Worker 信息');
    return this.model.workers;
  }

  reconciliation(user: PublicUser) {
    if (user.role !== 'ADMIN') throw new ForbiddenError('仅管理员可查看全局导入报告');
    return {
      generated_at: this.model.generated_at,
      source_hashes: {
        progress_sha256: this.model.source.progress_sha256,
        feed_sha256: this.model.source.feed_sha256,
        registry_sha256: this.model.source.registry_sha256,
      },
      report: this.model.import_report,
    };
  }

  overview(user: PublicUser) {
    const jobs = this.scoped(this.model.jobs, user);
    const deliveries = this.scoped(this.model.deliveries, user);
    const tenants = this.tenants(user);
    const byState = jobs.reduce<Record<string, number>>((counts, job) => {
      counts[job.state] = (counts[job.state] ?? 0) + 1;
      return counts;
    }, {});
    const recentEvents: JobEvent[] = this.scoped(this.model.events, user)
      .sort((a, b) => (b.occurred_at ?? '').localeCompare(a.occurred_at ?? ''))
      .slice(0, 10);
    return {
      generated_at: this.model.generated_at,
      read_only: true,
      tenants: { total: tenants.length, unreviewed: tenants.length },
      jobs: { total: jobs.length, by_state: byState },
      deliveries: { total: deliveries.length, visitor_recheck_pending: deliveries.length },
      workers: user.role === 'ADMIN'
        ? { total: this.model.workers.length, state: 'UNKNOWN' as const }
        : { total: null, state: 'UNKNOWN' as const },
      recent_events: recentEvents,
    };
  }
}
