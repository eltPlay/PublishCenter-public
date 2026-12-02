import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type {
  DeliveryItem,
  ImportReport,
  Job,
  JobEvent,
  PublishAttempt,
  PublishIntent,
  ReadModel,
  Tenant,
  Worker,
} from './types.js';

const require = createRequire(import.meta.url);
const UNASSIGNED_TENANT_ID = 'tenant_unassigned';

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function id(prefix: string, value: string): string {
  return `${prefix}_${hash(value).slice(0, 20)}`;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function httpUrl(value: unknown): string | null {
  const raw = optionalString(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function jobState(status: string, hasDeliveryEvidence: boolean): Job['state'] {
  if (status === 'done' && hasDeliveryEvidence) return 'SUCCEEDED';
  if (status === 'retry') return 'RETRYABLE_FAILED';
  return 'NEEDS_HUMAN';
}

function safeEventPayload(event: Record<string, unknown>): JobEvent['payload'] {
  const allowed = ['runId', 'batch', 'mode', 'total', 'seq', 'api', 'attempt'] as const;
  const payload: JobEvent['payload'] = {};
  for (const key of allowed) {
    const value = event[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) payload[key] = value as string | number | boolean;
  }
  return payload;
}

interface ScopeRow {
  machine: string;
  enterprise: string;
  platforms: string[];
}

interface ScopeModule {
  load(options: { role: 'company'; scopeFile: string }): { rows: ScopeRow[]; err: string | null };
}

export interface LegacyImportOptions {
  scopeLoader?: (scopeFile: string) => { rows: ScopeRow[]; err: string | null };
}

export async function buildReadModel(workspaceRoot: string, options: LegacyImportOptions = {}): Promise<ReadModel> {
  const root = path.resolve(workspaceRoot);
  const pipeline = path.join(root, 'publish-pipeline');
  const progressPath = path.join(pipeline, 'progress.json');
  const feedPath = path.join(pipeline, 'auth-state', 'publish-feed.jsonl');
  const registryPath = path.join(pipeline, 'auth-manager', 'enterprises.json');
  const scopePath = path.join(pipeline, 'auth-manager', 'client-scope.json');

  const [progressBuffer, feedBuffer, registryBuffer] = await Promise.all([
    readFile(progressPath),
    readFile(feedPath),
    readFile(registryPath),
  ]);
  const progress = JSON.parse(progressBuffer.toString('utf8')) as Record<string, Record<string, unknown>>;
  const registry = JSON.parse(registryBuffer.toString('utf8')) as { list: Array<string | { name: string }> };
  const registryLabels = registry.list.map((item) => (typeof item === 'string' ? item : item.name));

  const tenants: Tenant[] = registryLabels.map((label) => ({
    id: id('tenant', label),
    source_label: label,
    display_name: label,
    environment: 'UNREVIEWED',
    review_status: 'PENDING',
    home_worker_id: null,
  }));
  const tenantByLabel = new Map(tenants.map((tenant) => [tenant.source_label, tenant]));
  const ensureTenant = (label: string): Tenant => {
    const normalized = label.trim() || '未分配';
    let tenant = tenantByLabel.get(normalized);
    if (!tenant) {
      tenant = {
        id: normalized === '未分配' ? UNASSIGNED_TENANT_ID : id('tenant', normalized),
        source_label: normalized,
        display_name: normalized,
        environment: 'UNREVIEWED',
        review_status: 'NEEDS_MAPPING',
        home_worker_id: null,
      };
      tenantByLabel.set(normalized, tenant);
      tenants.push(tenant);
    }
    return tenant;
  };

  const intents: PublishIntent[] = [];
  const attempts: PublishAttempt[] = [];
  const jobs: Job[] = [];
  const deliveries: DeliveryItem[] = [];
  const intentByLegacyKey = new Map<string, PublishIntent>();
  const byLegacyStatus: Record<string, number> = {};
  let unassignedRecords = 0;

  for (const [legacyKey, record] of Object.entries(progress)) {
    const parts = legacyKey.split(':');
    const sourceLabel = parts.length >= 3 ? parts[0]! : '';
    const platform = parts.length >= 2 ? parts.at(-1)! : 'unknown';
    const title = parts.length >= 3 ? parts.slice(1, -1).join(':') : legacyKey;
    if (!sourceLabel) unassignedRecords += 1;
    const tenant = ensureTenant(sourceLabel || '未分配');
    const legacyStatus = optionalString(record.status) ?? 'unknown';
    const timestamp = optionalString(record.ts);
    const url = httpUrl(record.url);
    const hasDeliveryEvidence = legacyStatus === 'done' && Boolean(url);
    const intent: PublishIntent = {
      id: id('intent', legacyKey),
      tenant_id: tenant.id,
      platform,
      title,
      legacy_key: legacyKey,
      legacy_status: legacyStatus,
      content_revision_id: id('legacy_revision', `${legacyKey}|${timestamp ?? ''}`),
    };
    intents.push(intent);
    intentByLegacyKey.set(legacyKey, intent);
    attempts.push({
      id: id('attempt', `${intent.id}|latest`),
      intent_id: intent.id,
      tenant_id: tenant.id,
      platform,
      state: hasDeliveryEvidence ? 'SUCCEEDED' : 'NEEDS_HUMAN',
      submission_stage: hasDeliveryEvidence ? 'RECONCILED' : 'LEGACY_UNKNOWN',
      legacy_status: legacyStatus,
      started_at: null,
      ended_at: timestamp,
    });
    jobs.push({
      id: id('job', intent.id),
      tenant_id: tenant.id,
      intent_id: intent.id,
      platform,
      title,
      state: jobState(legacyStatus, hasDeliveryEvidence),
      legacy_status: legacyStatus,
      scheduled_at: timestamp,
      last_event_at: timestamp,
    });
    if (hasDeliveryEvidence && url) {
      deliveries.push({
        id: id('delivery', intent.id),
        intent_id: intent.id,
        tenant_id: tenant.id,
        platform,
        title,
        url,
        legacy_status: legacyStatus,
        visitor_visible: null,
        verified_at: null,
      });
    }
    byLegacyStatus[legacyStatus] = (byLegacyStatus[legacyStatus] ?? 0) + 1;
  }

  const events: JobEvent[] = [];
  let malformedFeedLines = 0;
  const feedLines = feedBuffer.toString('utf8').split(/\r?\n/);
  const eventOccurrences = new Map<string, number>();
  for (const line of feedLines) {
    if (!line.trim()) continue;
    const occurrence = (eventOccurrences.get(line) ?? 0) + 1;
    eventOccurrences.set(line, occurrence);
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const sourceLabel = optionalString(event.ent) ?? '未分配';
      const tenant = ensureTenant(sourceLabel);
      const title = optionalString(event.title);
      const platform = optionalString(event.platform);
      const legacyKey = title && platform ? `${sourceLabel}:${title}:${platform}` : null;
      const phase = optionalString(event.phase) ?? optionalString(event.step) ?? 'legacy';
      events.push({
        id: id('event', `${line}|${occurrence}`),
        job_id: legacyKey
          ? (() => {
              const intent = intentByLegacyKey.get(legacyKey);
              return intent ? id('job', intent.id) : null;
            })()
          : null,
        tenant_id: tenant.id,
        platform,
        phase,
        status: optionalString(event.status) ?? phase,
        occurred_at: optionalString(event.ts),
        payload: safeEventPayload(event),
      });
    } catch {
      malformedFeedLines += 1;
    }
  }

  const scopeResult = options.scopeLoader
    ? options.scopeLoader(scopePath)
    : (require(path.join(pipeline, 'lib', 'client-scope.js')) as ScopeModule).load({ role: 'company', scopeFile: scopePath });
  if (scopeResult.err) throw new Error(`客户机范围读取失败：${scopeResult.err}`);
  const workerMap = new Map<string, Worker>();
  for (const row of scopeResult.rows) {
    const workerId = id('worker', row.machine);
    const worker = workerMap.get(workerId) ?? {
      id: workerId,
      label: row.machine,
      state: 'UNKNOWN' as const,
      capabilities: [],
      max_concurrency: 0 as const,
      last_heartbeat_at: null,
    };
    worker.capabilities = [...new Set([...worker.capabilities, ...row.platforms])].sort();
    workerMap.set(workerId, worker);
  }

  const report: ImportReport = {
    tenants: tenants.length,
    unreviewed_tenants: tenants.length,
    intents: intents.length,
    attempts: attempts.length,
    jobs: jobs.length,
    events: events.length,
    deliveries: deliveries.length,
    workers: workerMap.size,
    malformed_feed_lines: malformedFeedLines,
    unassigned_records: unassignedRecords,
    by_legacy_status: byLegacyStatus,
  };

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    classification: 'confidential-read-model',
    source: {
      root,
      progress_sha256: hash(progressBuffer),
      feed_sha256: hash(feedBuffer),
      registry_sha256: hash(registryBuffer),
    },
    tenants: tenants.sort((a, b) => a.display_name.localeCompare(b.display_name, 'zh-CN')),
    workers: [...workerMap.values()].sort((a, b) => a.label.localeCompare(b.label)),
    intents,
    attempts,
    jobs,
    events,
    deliveries,
    import_report: report,
  };
}
