import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/auth.js';
import type { ReadModel } from '../src/types.js';

export const ADMIN_PASSWORD = 'REDACTED';
export const VIEWER_PASSWORD = 'REDACTED';

export function fixtureModel(): ReadModel {
  const base = {
    content_revision_id: 'revision-a',
    legacy_status: 'done',
  };
  return {
    schema_version: 1,
    generated_at: '2026-11-17T00:00:00.000Z',
    classification: 'confidential-read-model',
    source: { root: '/fixture', progress_sha256: 'a'.repeat(64), feed_sha256: 'b'.repeat(64), registry_sha256: 'c'.repeat(64) },
    tenants: [
      { id: 'tenant-a', source_label: '企业A', display_name: '企业A', environment: 'UNREVIEWED', review_status: 'PENDING', home_worker_id: null, owner_user_id: null, customer_source: 'LEGACY_IMPORT', customer_status: 'ACTIVE' },
      { id: 'tenant-b', source_label: '企业B', display_name: '企业B', environment: 'UNREVIEWED', review_status: 'NEEDS_MAPPING', home_worker_id: null, owner_user_id: null, customer_source: 'LEGACY_IMPORT', customer_status: 'ACTIVE' },
    ],
    workers: [{ id: 'worker-a', label: 'worker-a', state: 'UNKNOWN', capabilities: ['csdn'], max_concurrency: 0, last_heartbeat_at: null }],
    intents: [
      { ...base, id: 'intent-a', tenant_id: 'tenant-a', platform: 'csdn', title: '企业A标题', legacy_key: '企业A:企业A标题:csdn' },
      { ...base, id: 'intent-b', tenant_id: 'tenant-b', platform: 'sohu', title: '企业B标题', legacy_key: '企业B:企业B标题:sohu' },
    ],
    attempts: [
      { id: 'attempt-a', intent_id: 'intent-a', tenant_id: 'tenant-a', platform: 'csdn', state: 'SUCCEEDED', submission_stage: 'RECONCILED', legacy_status: 'done', started_at: null, ended_at: null },
      { id: 'attempt-b', intent_id: 'intent-b', tenant_id: 'tenant-b', platform: 'sohu', state: 'SUCCEEDED', submission_stage: 'RECONCILED', legacy_status: 'done', started_at: null, ended_at: null },
    ],
    jobs: [
      { id: 'job-a', tenant_id: 'tenant-a', intent_id: 'intent-a', platform: 'csdn', title: '企业A标题', state: 'SUCCEEDED', legacy_status: 'done', scheduled_at: null, last_event_at: null },
      { id: 'job-b', tenant_id: 'tenant-b', intent_id: 'intent-b', platform: 'sohu', title: '企业B标题', state: 'SUCCEEDED', legacy_status: 'done', scheduled_at: null, last_event_at: null },
    ],
    events: [
      { id: 'event-a', job_id: 'job-a', tenant_id: 'tenant-a', platform: 'csdn', phase: 'done', status: 'done', occurred_at: null, payload: { seq: 1 } },
      { id: 'event-b', job_id: 'job-b', tenant_id: 'tenant-b', platform: 'sohu', phase: 'done', status: 'done', occurred_at: null, payload: { seq: 2 } },
    ],
    deliveries: [
      { id: 'delivery-a', intent_id: 'intent-a', tenant_id: 'tenant-a', platform: 'csdn', title: '企业A标题', url: 'https://example.test/a', legacy_status: 'done', visitor_visible: null, verified_at: null },
      { id: 'delivery-b', intent_id: 'intent-b', tenant_id: 'tenant-b', platform: 'sohu', title: '企业B标题', url: 'https://example.test/b', legacy_status: 'done', visitor_visible: null, verified_at: null },
    ],
    import_report: { tenants: 2, unreviewed_tenants: 2, intents: 2, attempts: 2, jobs: 2, events: 2, deliveries: 2, workers: 1, malformed_feed_lines: 0, unassigned_records: 0, by_legacy_status: { done: 2 } },
  };
}

export async function apiFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-hub-api-'));
  const readModelPath = path.join(directory, 'read-model.json');
  const usersFile = path.join(directory, 'users.json');
  await writeFile(readModelPath, JSON.stringify(fixtureModel()), 'utf8');
  await writeFile(usersFile, JSON.stringify({
    schema_version: 1,
    users: [
      { id: 'user-admin', login: 'admin', display_name: '管理员', role: 'ADMIN', tenant_ids: ['*'], password_hash: await hashPassword(ADMIN_PASSWORD), disabled: false },
      { id: 'user-viewer', login: 'viewer', display_name: '查看者', role: 'VIEWER', tenant_ids: ['tenant-a'], password_hash: await hashPassword(VIEWER_PASSWORD), disabled: false },
    ],
  }), 'utf8');
  return {
    directory,
    readModelPath,
    usersFile,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
