import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl, type WorkerIdentity } from '../src/worker-control.js';
import { PGliteDatabase } from './pglite-database.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

async function approvedWorker(control: WorkerControl, label: string, token: string) {
  await control.approveEnrollment({ tokenHash: hash(token), label, maxConcurrency: 1, ttlMinutes: 30 });
  const enrolled = await control.enroll({
    token,
    hostname: `${label}.test`,
    version: '3.0.0-test',
    capabilities: ['synthetic.echo'],
    network: { trial: true },
  });
  const identity = await control.authenticate(enrolled.sessionToken);
  return { enrolled, identity };
}

test('Phase 3 Worker 注册、互斥租约、崩溃恢复与 UNKNOWN 安全边界', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    const a = await approvedWorker(control, 'worker-a', 'test-enrollment-token-a');
    const b = await approvedWorker(control, 'worker-b', 'test-enrollment-token-b');

    await t.test('数据库只保存注册和会话哈希，一次性注册不可重放', async () => {
      assert.equal(a.identity.workerId, a.enrolled.workerId);
      assert.equal(b.identity.label, 'worker-b');
      const sessions = await database.query<{ session_hash: string }>('SELECT session_hash FROM worker_sessions');
      assert.ok(sessions.rows.every((row) => /^[0-9a-f]{64}$/.test(row.session_hash)));
      assert.ok(sessions.rows.every((row) => row.session_hash !== a.enrolled.sessionToken));
      await assert.rejects(control.enroll({
        token: 'test-enrollment-token-a', hostname: 'replay.test', version: '1', capabilities: [], network: {},
      }), /注册凭证无效/);
      await assert.rejects(control.authenticate('invalid-session'), /Worker 会话无效/);
    });

    await t.test('同一账号组在两个 Worker 间只能有一个活动租约', async () => {
      const first = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-shared', message: 'first' });
      const second = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-shared', message: 'second' });
      const claims = await Promise.all([control.claim(a.identity), control.claim(b.identity)]);
      const occupied = claims.filter((claim) => claim.job);
      assert.equal(occupied.length, 1);
      const winner = claims[0]!.job ? a.identity : b.identity;
      const leasedJob = occupied[0]!.job!;
      await control.complete(winner, leasedJob.id, leasedJob.leaseToken, 'SUCCEEDED', { echo: 'ok' });
      const next = await control.claim(winner === a.identity ? b.identity : a.identity);
      assert.ok(next.job);
      assert.equal(new Set([first.id, second.id, next.job!.id]).size, 2);
      await control.complete(winner === a.identity ? b.identity : a.identity, next.job!.id, next.job!.leaseToken, 'SUCCEEDED');
    });

    await t.test('不同账号组可并行，目标 Worker 约束不可越过', async () => {
      await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-a', message: 'A', targetWorkerId: a.identity.workerId });
      await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'account-b', message: 'B', targetWorkerId: b.identity.workerId });
      const [claimA, claimB] = await Promise.all([control.claim(a.identity), control.claim(b.identity)]);
      assert.equal(claimA.job?.groupKey, 'account-a');
      assert.equal(claimB.job?.groupKey, 'account-b');
      await Promise.all([
        control.complete(a.identity, claimA.job!.id, claimA.job!.leaseToken, 'SUCCEEDED'),
        control.complete(b.identity, claimB.job!.id, claimB.job!.leaseToken, 'SUCCEEDED'),
      ]);
    });

    await t.test('定时合成文档到点才可领取，完成后保留租户、Worker 与产物归属', async () => {
      const availableAt = new Date(Date.now() + 1500).toISOString();
      const enqueued = await control.enqueueSynthetic({
        tenantId: 'tenant-phase3-synthetic',
        groupKey: 'scheduled-account',
        title: '定时合成文档',
        message: 'scheduled-synthetic-only',
        availableAt,
      });
      assert.equal(enqueued.availableAt, availableAt);
      assert.equal((await control.claim(a.identity)).job, null);
      await new Promise((resolve) => setTimeout(resolve, 1600));
      const claimed = await control.claim(b.identity);
      assert.equal(claimed.job?.id, enqueued.id);
      assert.equal(claimed.job?.payload.title, '定时合成文档');
      await control.complete(b.identity, enqueued.id, claimed.job!.leaseToken, 'SUCCEEDED', {
        synthetic: true,
        tenantId: 'tenant-phase3-synthetic',
        groupKey: 'scheduled-account',
        title: '定时合成文档',
        echo: 'scheduled-hash',
      });
      const items = await control.listJobs() as Array<{
        id: string; status: string; tenant_id: string; worker_label: string; worker_hostname: string; result: { echo: string };
      }>;
      const stored = items.find((item) => item.id === enqueued.id)!;
      assert.equal(stored.status, 'SUCCEEDED');
      assert.equal(stored.tenant_id, 'tenant-phase3-synthetic');
      assert.equal(stored.worker_label, 'worker-b');
      assert.equal(stored.worker_hostname, 'worker-b.test');
      assert.equal(stored.result.echo, 'scheduled-hash');
      assert.equal((await control.claim(a.identity)).job, null);
    });

    await t.test('无对应能力的 Worker 不得领取任务', async () => {
      const enqueued = await control.enqueueSynthetic({
        tenantId: 'tenant-phase3-synthetic', groupKey: 'capability-check', message: 'capability-required',
      });
      const withoutCapability: WorkerIdentity = { ...a.identity, capabilities: [] };
      assert.equal((await control.claim(withoutCapability)).job, null);
      const claimed = await control.claim(a.identity);
      assert.equal(claimed.job?.id, enqueued.id);
      await control.complete(a.identity, enqueued.id, claimed.job!.leaseToken, 'SUCCEEDED');
    });

    await t.test('非法定时参数在进入队列前被拒绝', async () => {
      await assert.rejects(control.enqueueSynthetic({
        tenantId: 'tenant-phase3-synthetic', groupKey: 'invalid-time', message: 'invalid', availableAt: 'not-a-time',
      }), /availableAt/);
      await assert.rejects(control.enqueueSynthetic({
        tenantId: 'tenant-phase3-synthetic', groupKey: 'invalid-attempts', message: 'invalid', maxAttempts: 0,
      }), /maxAttempts/);
    });

    await t.test('外部提交前崩溃可重新排队并由另一 Worker 接管', async () => {
      const enqueued = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'crash-before', message: 'safe-retry', maxAttempts: 2 });
      const claimed = await control.claim(a.identity);
      assert.equal(claimed.job?.id, enqueued.id);
      await database.query('UPDATE execution_leases SET expires_at = now() - interval \'1 second\' WHERE job_id = $1', [enqueued.id]);
      assert.deepEqual(await control.reapExpiredLeases(), { recovered: 1 });
      assert.equal((await control.jobById(enqueued.id)).status, 'PENDING');
      const recovered = await control.claim(b.identity);
      assert.equal(recovered.job?.id, enqueued.id);
      await control.complete(b.identity, enqueued.id, recovered.job!.leaseToken, 'SUCCEEDED');
      await assert.rejects(
        control.complete(a.identity, enqueued.id, claimed.job!.leaseToken, 'SUCCEEDED'),
        /租约已释放/,
      );
    });

    await t.test('外部提交开始后崩溃只能 UNKNOWN，绝不自动重发', async () => {
      const enqueued = await control.enqueueSynthetic({ tenantId: 'tenant-phase3-synthetic', groupKey: 'crash-after', message: 'unknown-required', maxAttempts: 2 });
      const followup = await control.enqueueSynthetic({
        tenantId: 'tenant-phase3-synthetic', groupKey: 'crash-after', message: 'must-stay-frozen', maxAttempts: 2,
      });
      const claimed = await control.claim(a.identity);
      assert.equal(claimed.job?.id, enqueued.id);
      await control.markSubmissionStarted(a.identity, enqueued.id, claimed.job!.leaseToken);
      await database.query('UPDATE execution_leases SET expires_at = now() - interval \'1 second\' WHERE job_id = $1', [enqueued.id]);
      await control.reapExpiredLeases();
      const job = await control.jobById(enqueued.id);
      assert.equal(job.status, 'UNKNOWN');
      assert.equal(job.last_error, 'SUBMISSION_OUTCOME_UNKNOWN');
      assert.equal((await control.claim(b.identity)).job, null);
      const pendingFollowup = await control.jobById(followup.id);
      assert.equal(pendingFollowup.status, 'PENDING');
      assert.equal(pendingFollowup.attempts, 0);
      const leases = await database.query<{ count: string }>('SELECT COUNT(*) AS count FROM execution_leases WHERE job_id = $1', [enqueued.id]);
      assert.equal(Number(leases.rows[0]!.count), 1);
      const followupLeases = await database.query<{ count: string }>('SELECT COUNT(*) AS count FROM execution_leases WHERE job_id = $1', [followup.id]);
      assert.equal(Number(followupLeases.rows[0]!.count), 0);
    });

    await t.test('API 出站注册、Bearer 心跳和权限失败可实测', async () => {
      app = await buildApp({ database, allowedOrigins: ['https://hub.example.test'] });
      const unauthorized = await app.inject({ method: 'POST', url: '/api/v1/worker/jobs/claim', payload: {} });
      assert.equal(unauthorized.statusCode, 401);
      const token = 'test-enrollment-token-c';
      await control.approveEnrollment({ tokenHash: hash(token), label: 'worker-c' });
      const enrolled = await app.inject({
        method: 'POST', url: '/api/v1/worker/enroll',
        payload: { token, hostname: 'worker-c.test', version: '3.0.0-test', capabilities: ['synthetic.echo'], network: {} },
      });
      assert.equal(enrolled.statusCode, 200, enrolled.body);
      const session = enrolled.json().sessionToken as string;
      const heartbeat = await app.inject({
        method: 'POST', url: '/api/v1/worker/heartbeat', headers: { authorization: `Bearer ${session}` },
        payload: { version: '3.0.0-test', capabilities: ['synthetic.echo'], network: {} },
      });
      assert.equal(heartbeat.statusCode, 200, heartbeat.body);
      const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
      assert.equal(health.statusCode, 200, health.body);
      assert.equal(health.json().worker_control, true);
      assert.equal(health.json().phase, 'phase3-worker-synthetic-isolated');
      assert.equal(health.json().read_only, false);
      assert.equal(health.json().business_read_only, true);
      assert.equal(health.json().production_publishing, false);
      assert.equal(health.json().synthetic_only, false);
      assert.equal(health.json().dry_run_only, true);
    });
  } finally {
    if (app) await (app as FastifyInstance).close();
    await database.close();
  }
});
