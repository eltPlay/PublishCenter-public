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

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

test('企业默认与账号组 Worker 绑定仅影响新任务，停用与能力不符失败关闭', async () => {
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
    const a = await enroll('worker-a', 'worker-a-token');
    const b = await enroll('worker-b', 'worker-b-token');
    const noCapability = await enroll('worker-no-capability', 'worker-no-capability-token');
    await database.query("UPDATE workers SET capabilities = '[]'::jsonb WHERE id = $1", [noCapability.workerId]);

    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    const login = async (name: string, password: string) => {
      const response = await app!.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: name, password } });
      assert.equal(response.statusCode, 200, response.body);
      return sessionCookie(response);
    };
    const admin = await login('admin', 'admin-password');
    const viewer = await login('viewer', 'viewer-password');
    const putBinding = async (groupKey: string, workerId: string, cookie = admin, origin = ORIGIN, tenantId = 'tenant-phase3-synthetic') => app!.inject({
      method: 'PUT', url: '/api/v1/worker-bindings', headers: { cookie, origin },
      payload: { tenantId, groupKey, workerId, capabilities: ['synthetic.echo'] },
    });

    const wildcard = await putBinding('*', a.workerId);
    assert.equal(wildcard.statusCode, 200, wildcard.body);
    const defaultJob = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-default', message: 'default-worker' });
    assert.equal((await control.jobById(defaultJob.id)).target_worker_id, a.workerId);

    const specific = await putBinding('account-bound', a.workerId);
    assert.equal(specific.statusCode, 200, specific.body);
    const first = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-bound', message: 'first-binding' });
    const rebound = await putBinding('account-bound', b.workerId);
    assert.equal(rebound.statusCode, 200, rebound.body);
    assert.equal(rebound.json().id, specific.json().id);
    const second = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-bound', message: 'second-binding' });
    assert.equal((await control.jobById(first.id)).target_worker_id, a.workerId);
    assert.equal((await control.jobById(second.id)).target_worker_id, b.workerId);

    const [claimA, claimB] = await Promise.all([
      control.claim(await control.authenticate(a.sessionToken)),
      control.claim(await control.authenticate(b.sessionToken)),
    ]);
    assert.equal(claimA.job?.id, defaultJob.id);
    assert.equal(claimB.job?.id, second.id);
    await control.complete(await control.authenticate(a.sessionToken), defaultJob.id, claimA.job!.leaseToken, 'SUCCEEDED', { synthetic: true });
    await control.complete(await control.authenticate(b.sessionToken), second.id, claimB.job!.leaseToken, 'SUCCEEDED', { synthetic: true });

    const disabled = await app.inject({ method: 'POST', url: `/api/v1/worker-bindings/${specific.json().id}/disable`, headers: { cookie: admin, origin: ORIGIN } });
    assert.equal(disabled.statusCode, 200, disabled.body);
    await assert.rejects(
      control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-bound', message: 'disabled-must-stop' }),
      /绑定已停用/,
    );
    const fallback = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'another-default', message: 'wildcard-still-valid' });
    assert.equal((await control.jobById(fallback.id)).target_worker_id, a.workerId);

    const wrongCapability = await putBinding('wrong-capability', noCapability.workerId);
    assert.equal(wrongCapability.statusCode, 409);
    assert.equal(wrongCapability.json().error, 'WORKER_NOT_ELIGIBLE');
    await database.query("UPDATE workers SET state = 'OFFLINE' WHERE id = $1", [b.workerId]);
    const offline = await putBinding('offline-worker', b.workerId);
    assert.equal(offline.statusCode, 409);
    assert.equal(offline.json().error, 'WORKER_NOT_ELIGIBLE');
    const missingTenant = await putBinding('missing-tenant', a.workerId, admin, ORIGIN, 'tenant-not-found');
    assert.equal(missingTenant.statusCode, 404);
    assert.equal((await putBinding('viewer-attempt', a.workerId, viewer)).statusCode, 403);
    const badOrigin = await putBinding('bad-origin', a.workerId, admin, 'https://attacker.invalid');
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.json().error, 'ORIGIN_REJECTED');
    const viewerList = await app.inject({ method: 'GET', url: '/api/v1/worker-bindings', headers: { cookie: viewer } });
    assert.equal(viewerList.statusCode, 403);

    const list = await app.inject({ method: 'GET', url: '/api/v1/worker-bindings', headers: { cookie: admin } });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().items.length, 2);
    const events = await database.query<{ event_type: string; payload: { actor?: string } }>(
      "SELECT event_type, payload FROM execution_events WHERE event_type LIKE 'worker.binding.%'",
    );
    assert.equal(events.rows.filter((row) => row.event_type === 'worker.binding.upserted').length, 3);
    assert.equal(events.rows.filter((row) => row.event_type === 'worker.binding.disabled').length, 1);
    assert.ok(events.rows.every((row) => row.payload.actor === 'admin'));
  } finally {
    if (app) await app.close();
    await database.close();
  }
});
