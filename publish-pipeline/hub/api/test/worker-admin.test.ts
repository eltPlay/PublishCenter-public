import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { PGliteDatabase } from './pglite-database.js';

const ORIGIN = 'https://hub.example.test';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function cookie(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

test('管理员只能向在线且能力匹配的 Worker 分配非提交合成任务', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'viewer', displayName: '查看者', role: 'VIEWER', tenantIds: ['tenant-phase3-synthetic'], password: 'REDACTED' });
    const enroll = async (label: string, token: string) => {
      await control.approveEnrollment({ tokenHash: hash(token), label, maxConcurrency: 1 });
      return control.enroll({ token, hostname: `${label}.test`, version: 'test', capabilities: ['synthetic.echo'], network: {} });
    };
    const eligible = await enroll('eligible-worker', 'eligible-enrollment-token');
    const wrongCapability = await enroll('wrong-capability', 'wrong-capability-token');
    await database.query("UPDATE workers SET capabilities = '[]'::jsonb WHERE id = $1", [wrongCapability.workerId]);
    const offline = await enroll('offline-worker', 'offline-enrollment-token');
    await database.query("UPDATE workers SET state = 'OFFLINE' WHERE id = $1", [offline.workerId]);

    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    const login = async (loginName: string, password: string) => {
      const response = await app!.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: loginName, password } });
      assert.equal(response.statusCode, 200, response.body);
      return cookie(response);
    };
    const adminCookie = await login('admin', 'admin-password');
    const viewerCookie = await login('viewer', 'viewer-password');
    const enqueue = async (targetWorkerId: string, cookieValue = adminCookie, origin = ORIGIN) => app!.inject({
      method: 'POST',
      url: '/api/v1/execution-jobs/synthetic',
      headers: { origin, cookie: cookieValue },
      payload: { targetWorkerId, message: 'controlled-assignment-only', title: '受控 Worker 合成验收' },
    });

    const created = await enqueue(eligible.workerId);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().targetWorkerId, eligible.workerId);
    assert.equal(created.json().jobType, 'synthetic.echo');
    assert.match(created.json().groupKey, /^synthetic:manual:/);
    const stored = await control.jobById(created.json().id);
    assert.equal(stored.target_worker_id, eligible.workerId);
    assert.equal(stored.max_attempts, 1);
    assert.equal(stored.submission_started_at, null);

    const identity = await control.authenticate(eligible.sessionToken);
    const claimed = await control.claim(identity);
    assert.equal(claimed.job?.id, created.json().id);
    await control.complete(identity, created.json().id, claimed.job!.leaseToken, 'SUCCEEDED', { synthetic: true, echo: 'controlled-ok' });

    for (const target of [wrongCapability.workerId, offline.workerId, 'wrk_00000000-0000-0000-0000-000000000000']) {
      const rejected = await enqueue(target);
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().error, 'WORKER_NOT_ELIGIBLE');
    }
    const viewer = await enqueue(eligible.workerId, viewerCookie);
    assert.equal(viewer.statusCode, 403);
    const badOrigin = await enqueue(eligible.workerId, adminCookie, 'https://attacker.invalid');
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.json().error, 'ORIGIN_REJECTED');

    const jobs = await app.inject({ method: 'GET', url: '/api/v1/execution-jobs', headers: { cookie: adminCookie } });
    assert.equal(jobs.statusCode, 200);
    assert.equal(jobs.json().items.length, 1);
    assert.equal(jobs.json().items[0].status, 'SUCCEEDED');
    assert.equal(jobs.json().items[0].worker_label, 'eligible-worker');
    assert.equal(jobs.json().items[0].submission_started_at, null);
    const viewerJobs = await app.inject({ method: 'GET', url: '/api/v1/execution-jobs', headers: { cookie: viewerCookie } });
    assert.equal(viewerJobs.statusCode, 403);
  } finally {
    if (app) await app.close();
    await database.close();
  }
});
