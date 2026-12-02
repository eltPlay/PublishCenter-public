import { createHash, randomUUID } from 'node:crypto';
import type { HubDatabase, SqlValue } from './database.js';
import type { ReadModel } from './types.js';

type Row = Record<string, SqlValue>;

async function bulkInsert(
  database: HubDatabase,
  table: string,
  columns: string[],
  rows: Row[],
  updateColumns: string[],
): Promise<void> {
  const uniqueRows = [...new Map(rows.map((row) => [String(row.id), row])).values()];
  for (let start = 0; start < uniqueRows.length; start += 100) {
    const chunk = uniqueRows.slice(start, start + 100);
    if (chunk.length === 0) continue;
    const params: SqlValue[] = [];
    const values = chunk.map((row) => {
      const placeholders = columns.map((column) => {
        params.push(row[column] ?? null);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    const update = updateColumns.length > 0
      ? `DO UPDATE SET ${updateColumns.map((column) => `${column} = EXCLUDED.${column}`).join(', ')}`
      : 'DO NOTHING';
    await database.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${values.join(', ')} ON CONFLICT (id) ${update}`,
      params,
    );
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function legacyContentHash(id: string): string {
  return createHash('sha256').update(`legacy-pointer:${id}`).digest('hex');
}

export async function importReadModel(database: HubDatabase, model: ReadModel): Promise<{ importId: string; report: ReadModel['import_report'] }> {
  const importId = `import_${createHash('sha256').update([
    model.source.progress_sha256,
    model.source.feed_sha256,
    model.source.registry_sha256,
  ].join('|')).digest('hex').slice(0, 20)}`;

  await database.transaction(async (transaction) => {
    await transaction.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['publishcenter_hub_legacy_import']);
    const phase = await transaction.query<{ version: string }>("SELECT version FROM schema_migrations WHERE version = '002_persistence'");
    if (phase.rowCount !== 1) throw new Error('DATABASE_MIGRATION_REQUIRED: 请先执行 002_persistence');

    await bulkInsert(transaction, 'workers', ['id', 'label', 'state', 'capabilities', 'max_concurrency', 'last_heartbeat_at'], model.workers.map((worker) => ({
      id: worker.id,
      label: worker.label,
      state: worker.state,
      capabilities: json(worker.capabilities),
      max_concurrency: worker.max_concurrency,
      last_heartbeat_at: null,
    })), ['label', 'capabilities']);

    await bulkInsert(transaction, 'tenants', ['id', 'source_label', 'display_name', 'environment', 'review_status', 'home_worker_id'], model.tenants.map((tenant) => ({
      id: tenant.id,
      source_label: tenant.source_label,
      display_name: tenant.display_name,
      environment: tenant.environment,
      review_status: tenant.review_status,
      home_worker_id: null,
    })), ['source_label', 'display_name']);

    await bulkInsert(transaction, 'content_revisions', ['id', 'tenant_id', 'content_sha256', 'gate_result'], model.intents.map((intent) => ({
      id: intent.content_revision_id,
      tenant_id: intent.tenant_id,
      content_sha256: legacyContentHash(intent.content_revision_id),
      gate_result: json({ legacy_pointer: true, content_present: false }),
    })), ['gate_result']);

    await bulkInsert(transaction, 'publish_intents', ['id', 'tenant_id', 'content_revision_id', 'platform', 'title', 'legacy_status'], model.intents.map((intent) => ({
      id: intent.id,
      tenant_id: intent.tenant_id,
      content_revision_id: intent.content_revision_id,
      platform: intent.platform,
      title: intent.title,
      legacy_status: intent.legacy_status,
    })), ['content_revision_id', 'platform', 'title', 'legacy_status']);

    await bulkInsert(transaction, 'publish_attempts', ['id', 'intent_id', 'tenant_id', 'platform', 'state', 'submission_stage', 'legacy_status', 'started_at', 'ended_at', 'error'], model.attempts.map((attempt) => ({
      id: attempt.id,
      intent_id: attempt.intent_id,
      tenant_id: attempt.tenant_id,
      platform: attempt.platform,
      state: attempt.state,
      submission_stage: attempt.submission_stage,
      legacy_status: attempt.legacy_status,
      started_at: attempt.started_at,
      ended_at: attempt.ended_at,
      error: null,
    })), ['state', 'submission_stage', 'legacy_status', 'ended_at', 'error']);

    await bulkInsert(transaction, 'jobs', ['id', 'tenant_id', 'intent_id', 'platform', 'title', 'job_type', 'state', 'legacy_status', 'idempotency_key', 'scheduled_at', 'last_event_at'], model.jobs.map((job) => ({
      id: job.id,
      tenant_id: job.tenant_id,
      intent_id: job.intent_id,
      platform: job.platform,
      title: job.title,
      job_type: 'legacy.social.publish',
      state: job.state,
      legacy_status: job.legacy_status,
      idempotency_key: `legacy:${job.intent_id}`,
      scheduled_at: job.scheduled_at,
      last_event_at: job.last_event_at,
    })), ['platform', 'title', 'state', 'legacy_status', 'scheduled_at', 'last_event_at']);

    await bulkInsert(transaction, 'job_events', ['id', 'job_id', 'tenant_id', 'platform', 'phase', 'status', 'occurred_at', 'payload'], model.events.map((event) => ({
      id: event.id,
      job_id: event.job_id,
      tenant_id: event.tenant_id,
      platform: event.platform,
      phase: event.phase,
      status: event.status,
      occurred_at: event.occurred_at,
      payload: json(event.payload),
    })), ['job_id', 'platform', 'phase', 'status', 'occurred_at', 'payload']);

    await bulkInsert(transaction, 'delivery_items', ['id', 'intent_id', 'tenant_id', 'platform', 'url', 'visitor_visible', 'verified_at', 'evidence'], model.deliveries.map((delivery) => ({
      id: delivery.id,
      intent_id: delivery.intent_id,
      tenant_id: delivery.tenant_id,
      platform: delivery.platform,
      url: delivery.url,
      visitor_visible: null,
      verified_at: null,
      evidence: json({ legacy_status: delivery.legacy_status }),
    })), ['url', 'evidence']);

    await bulkInsert(transaction, 'import_runs', ['id', 'generated_at', 'progress_sha256', 'feed_sha256', 'registry_sha256', 'report'], [{
      id: importId,
      generated_at: model.generated_at,
      progress_sha256: model.source.progress_sha256,
      feed_sha256: model.source.feed_sha256,
      registry_sha256: model.source.registry_sha256,
      report: json(model.import_report),
    }], ['generated_at', 'progress_sha256', 'feed_sha256', 'registry_sha256', 'report']);

    await transaction.query(
      `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
       VALUES ($1, NULL, NULL, 'legacy.import.completed', 'import_run', $2, $3::jsonb)`,
      [randomUUID(), importId, json({ import_id: importId, report: model.import_report })],
    );
  });
  return { importId, report: model.import_report };
}
