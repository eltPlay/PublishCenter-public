import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl, type WorkerIdentity } from '../src/worker-control.js';
import { WorkerAgent } from '../../worker/src/agent.js';
import { PGliteDatabase } from './pglite-database.js';

interface SavedWorkerState {
  workerId: string;
  sessionToken: string;
}

interface StoredJob {
  id: string;
  status: string;
  attempts: number;
  tenant_id: string;
  worker_id: string;
  worker_label: string;
  worker_hostname: string;
  result: {
    synthetic: boolean;
    tenantId: string;
    groupKey: string;
    title: string;
    echo: string;
  };
}

test('Phase 3 隔离 staging：两个独立 Worker 经出站 HTTP 跑定时合成文档并安全处理断线', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-phase3-staging-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    app = await buildApp({ database, allowedOrigins: [] });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    const hubUrl = `http://127.0.0.1:${address.port}`;

    const makeAgent = async (label: string) => {
      const stateFile = path.join(directory, `${label}.json`);
      const initialized = await WorkerAgent.init({ stateFile, hubUrl, label });
      await control.approveEnrollment({ tokenHash: initialized.enrollmentHash, label, maxConcurrency: 1 });
      const agent = await WorkerAgent.load(stateFile, {
        hostname: `${label}.test`, capabilities: ['synthetic.echo'], network: { staging: true },
      });
      return { agent, stateFile, label };
    };

    const workerA = await makeAgent('staging-worker-a');
    const workerB = await makeAgent('staging-worker-b');
    const initial = await Promise.all([workerA.agent.once(), workerB.agent.once()]);
    assert.ok(initial.every((result) => result.heartbeat && result.job === null));
    const [stateA, stateB] = await Promise.all([
      readFile(workerA.stateFile, 'utf8').then((value) => JSON.parse(value) as SavedWorkerState),
      readFile(workerB.stateFile, 'utf8').then((value) => JSON.parse(value) as SavedWorkerState),
    ]);
    assert.notEqual(stateA.workerId, stateB.workerId);
    const identityA: WorkerIdentity = await control.authenticate(stateA.sessionToken);
    const identityB: WorkerIdentity = await control.authenticate(stateB.sessionToken);

    const immediate = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic',
      groupKey: 'staging-shared-account',
      title: '合成文档：立即任务',
      message: '只用于隔离试验，不对应真实企业或平台。',
    });
    const scheduledAt = new Date(Date.now() + 1500).toISOString();
    const scheduled = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic',
      groupKey: 'staging-shared-account',
      title: '合成文档：定时任务',
      message: '到点后才允许 Worker 领取。',
      availableAt: scheduledAt,
    });

    const firstRound = await Promise.all([workerA.agent.once(), workerB.agent.once()]);
    const firstWinners = firstRound.filter((result) => result.job !== null);
    assert.equal(firstWinners.length, 1);
    assert.equal(firstWinners[0]!.job!.id, immediate.id);
    assert.equal((await control.jobById(immediate.id)).status, 'SUCCEEDED');
    assert.equal((await control.jobById(scheduled.id)).status, 'PENDING');
    assert.equal((await control.jobById(scheduled.id)).attempts, 0);

    const beforeSchedule = await Promise.all([workerA.agent.once(), workerB.agent.once()]);
    assert.ok(beforeSchedule.every((result) => result.job === null));
    await delay(1600);
    const scheduledRound = await Promise.all([workerA.agent.once(), workerB.agent.once()]);
    const scheduledWinners = scheduledRound.filter((result) => result.job !== null);
    assert.equal(scheduledWinners.length, 1);
    assert.equal(scheduledWinners[0]!.job!.id, scheduled.id);
    assert.equal((await control.jobById(scheduled.id)).attempts, 1);

    const winnerByJob = new Map<string, { workerId: string; title: string }>();
    for (const result of [...firstRound, ...scheduledRound]) {
      if (result.job) winnerByJob.set(result.job.id, { workerId: result.workerId, title: result.job.title });
    }
    const storedJobs = await control.listJobs() as StoredJob[];
    for (const expected of [immediate, scheduled]) {
      const stored = storedJobs.find((item) => item.id === expected.id)!;
      const winner = winnerByJob.get(expected.id)!;
      assert.equal(stored.status, 'SUCCEEDED');
      assert.equal(stored.attempts, 1);
      assert.equal(stored.tenant_id, 'tenant-phase3-synthetic');
      assert.equal(stored.worker_id, winner.workerId);
      assert.equal(stored.worker_label, winner.workerId === stateA.workerId ? workerA.label : workerB.label);
      assert.equal(stored.worker_hostname, winner.workerId === stateA.workerId ? `${workerA.label}.test` : `${workerB.label}.test`);
      assert.equal(stored.result.synthetic, true);
      assert.equal(stored.result.tenantId, stored.tenant_id);
      assert.equal(stored.result.groupKey, 'staging-shared-account');
      assert.equal(stored.result.title, winner.title);
      assert.match(stored.result.echo, /^[0-9a-f]{64}$/);
    }

    const beforeCrash = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'staging-crash-before', message: '提交前崩溃可安全重派', maxAttempts: 2,
    });
    const crashedBefore = await control.claim(identityA);
    assert.equal(crashedBefore.job?.id, beforeCrash.id);
    await database.query('UPDATE execution_leases SET expires_at = now() - interval \'1 second\' WHERE job_id = $1', [beforeCrash.id]);
    assert.deepEqual(await control.reapExpiredLeases(), { recovered: 1 });
    assert.equal((await control.jobById(beforeCrash.id)).status, 'PENDING');
    const recovered = await control.claim(identityB);
    assert.equal(recovered.job?.id, beforeCrash.id);
    await control.complete(identityB, beforeCrash.id, recovered.job!.leaseToken, 'SUCCEEDED', { synthetic: true });
    await assert.rejects(
      control.complete(identityA, beforeCrash.id, crashedBefore.job!.leaseToken, 'SUCCEEDED'),
      /租约已释放/,
    );

    const unknown = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'staging-crash-after', message: '提交后断线必须 UNKNOWN', maxAttempts: 2,
    });
    const frozenFollowup = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'staging-crash-after', message: '同账号后续任务必须冻结', maxAttempts: 2,
    });
    const crashedAfter = await control.claim(identityA);
    assert.equal(crashedAfter.job?.id, unknown.id);
    await control.markSubmissionStarted(identityA, unknown.id, crashedAfter.job!.leaseToken);
    await database.query('UPDATE execution_leases SET expires_at = now() - interval \'1 second\' WHERE job_id = $1', [unknown.id]);
    await control.reapExpiredLeases();
    assert.equal((await control.jobById(unknown.id)).status, 'UNKNOWN');
    assert.equal((await control.jobById(unknown.id)).attempts, 1);
    const [claimAfterA, claimAfterB] = await Promise.all([control.claim(identityA), control.claim(identityB)]);
    assert.equal(claimAfterA.job, null);
    assert.equal(claimAfterB.job, null);
    assert.equal((await control.jobById(frozenFollowup.id)).status, 'PENDING');
    assert.equal((await control.jobById(frozenFollowup.id)).attempts, 0);

    const sessionRows = await database.query<{ session_hash: string }>('SELECT session_hash FROM worker_sessions');
    assert.equal(sessionRows.rows.length, 2);
    assert.ok(sessionRows.rows.every((row) => /^[0-9a-f]{64}$/.test(row.session_hash)));
    assert.ok(sessionRows.rows.every((row) => ![stateA.sessionToken, stateB.sessionToken].includes(row.session_hash)));
    const jobTypes = await database.query<{ job_type: string }>('SELECT DISTINCT job_type FROM execution_jobs');
    assert.deepEqual(jobTypes.rows.map((row) => row.job_type), ['synthetic.echo']);

    console.log(`Phase3 staging summary: ${JSON.stringify({
      ok: true,
      workersRegistered: 2,
      scheduledSyntheticJobs: 2,
      sameGroupConcurrentWinnersPerRound: 1,
      crashBeforeSubmission: 'RECOVERED_ONCE',
      crashAfterSubmission: 'UNKNOWN_NO_REPLAY',
      unknownGroupFollowup: 'FROZEN',
      ownershipVerified: true,
      realPublishing: false,
    })}`);
  } finally {
    if (app) await app.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('调度公平：最久未服务客户优先，防大客户饿死小客户（1201）', async () => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-fair-'));
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    await database.query(`INSERT INTO tenants (id, source_label, display_name, environment, review_status) VALUES ('tenant-fair-b','FairB','公平B','TEST','REVIEWED')`);
    app = await buildApp({ database, allowedOrigins: [] });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const hubUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const stateFile = path.join(directory, 'fair-worker.json');
    const initialized = await WorkerAgent.init({ stateFile, hubUrl, label: 'fair-worker' });
    await control.approveEnrollment({ tokenHash: initialized.enrollmentHash, label: 'fair-worker', maxConcurrency: 1 });
    const agent = await WorkerAgent.load(stateFile, { hostname: 'fair.test', capabilities: ['synthetic.echo'], network: { staging: true } });
    await agent.once();
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as SavedWorkerState;
    const identity = await control.authenticate(state.sessionToken);

    const insertJob = (id: string, tenantId: string, groupKey: string) => database.query(
      `INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, target_worker_id, payload, status, max_attempts, available_at)
       VALUES ($1,$2,'synthetic.echo',$3,NULL,'{"synthetic":true}'::jsonb,'PENDING',2,now())`,
      [id, tenantId, groupKey],
    );
    await insertJob('job_fair_a1', 'tenant-phase3-synthetic', 'fair-a1');
    await delay(5);
    await insertJob('job_fair_b1', 'tenant-fair-b', 'fair-b1');
    await delay(5);
    await insertJob('job_fair_a2', 'tenant-phase3-synthetic', 'fair-a2');

    // 首轮两家都未服务过 → 回退 created_at FIFO → A1
    const c1 = await control.claim(identity);
    assert.equal(c1.job?.id, 'job_fair_a1');
    await database.query(`UPDATE execution_leases SET released_at = now() WHERE job_id = 'job_fair_a1'`);
    await database.query(`UPDATE execution_jobs SET status = 'SUCCEEDED' WHERE id = 'job_fair_a1'`);
    // A 刚服务过、B 从未服务 → 公平优先 B1（而非更老的 A2）
    const c2 = await control.claim(identity);
    assert.equal(c2.job?.id, 'job_fair_b1');
    console.log('fairness summary: ' + JSON.stringify({ first: 'FIFO_tie', second: 'least_recently_served_tenant', ok: true }));
  } finally {
    if (app) await app.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('迁移阶段1：顺企 lane 账号参数化（默认示例企业A2，别名/确认短语随账号）', async () => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await database.query(`INSERT INTO tenants (id, source_label, display_name, environment, review_status) VALUES ('tenant-tenant_a-network','示例企业A','示例企业A','TEST','REVIEWED')`);
    const content = '正文内容';
    const sha = createHash('sha256').update(content).digest('hex');
    const base = { targetWorkerId: 'wrk_test', assetId: 'asset_test', revisionId: 'rev_test', title: '标题', content, contentSha256: sha, actorUserId: 'u1', actorLogin: 'admin' };
    // 未登记别名的账号 → 拒绝（ALIAS_REQUIRED）
    await assert.rejects(control.enqueueLegacyShunqiLane({ ...base, mode: 'fill', accountLabel: '示例企业A9' }), /未登记别名/);
    // 确认短语随账号：示例企业A1 须「示例企业A1 真实发布」，拿示例企业A2 的短语应拒
    await assert.rejects(control.enqueueLegacyShunqiLane({ ...base, mode: 'publish', accountLabel: '示例企业A1', confirmPhrase: '示例企业A2 真实发布' }), /示例企业A1 真实发布/);
    console.log('migration-1 summary: ' + JSON.stringify({ aliasGate: 'ALIAS_REQUIRED', confirmPerAccount: true, ok: true }));
  } finally {
    await database.close();
  }
});
