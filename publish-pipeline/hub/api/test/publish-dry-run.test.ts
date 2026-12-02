import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { WorkerAgent } from '../../worker/src/agent.js';
import { validateLegacyShunqiDryRunPayload } from '../../worker/src/legacy-shunqi.js';
import { legacyChromePort, legacyProbeAuthorized } from '../../worker/src/legacy-driver-contract.js';
import { PGliteDatabase } from './pglite-database.js';

test('示例企业A五标签映射与示例企业A2顺企单次非提交 dry-run', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-tenant_a-dry-run-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    const setup = await control.ensureTenantANetworkTenant();
    assert.equal(setup.tenantId, 'tenant-tenant_a-network');
    assert.equal(setup.environment, 'TEST');
    assert.equal(setup.aliases.length, 5);
    assert.equal(setup.aliases.find((item) => item.source_label === '示例企业A2')?.account_code, 'a2');
    assert.deepEqual(await control.ensureTenantANetworkTenant(), setup);

    app = await buildApp({ database, allowedOrigins: [] });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    const stateFile = path.join(directory, 'tenant_a-worker.json');
    const initialized = await WorkerAgent.init({ stateFile, hubUrl: `http://127.0.0.1:${address.port}`, label: '示例企业A机' });
    await control.approveEnrollment({ tokenHash: initialized.enrollmentHash, label: '示例企业A机', maxConcurrency: 1 });
    let failNext = false;
    const seenPayloads: Record<string, unknown>[] = [];
    const agent = await WorkerAgent.load(stateFile, {
      hostname: 'tenant_a.test',
      capabilities: ['legacy.shunqi.dry_run'],
      network: { staging: true },
      legacyShunqiDryRunExecutor: async (payload) => {
        seenPayloads.push(payload);
        if (failNext) throw new Error('AUTH_REQUIRED:测试登录失效');
        return {
          dryRun: true,
          probeOnly: true,
          authorized: true,
          realPublishing: false,
          publishCalled: false,
          submissionStarted: false,
          draftSaved: false,
          legacyFilesUnchanged: true,
        };
      },
    });
    assert.equal((await agent.once()).job, null);
    const saved = JSON.parse(await readFile(stateFile, 'utf8')) as { workerId: string };
    await control.bindTenantAHomeWorker(saved.workerId);
    await assert.rejects(control.enqueueLegacyShunqiDryRun({ targetWorkerId: saved.workerId, maxAttempts: 2 }), /maxAttempts=1/);

    const enqueued = await control.enqueueLegacyShunqiDryRun({ targetWorkerId: saved.workerId });
    assert.equal(enqueued.groupKey, 'tenant_a:a2:shunqi');
    const completed = await agent.once();
    assert.equal(completed.job?.id, enqueued.id);
    assert.equal(completed.job?.status, 'SUCCEEDED');
    assert.equal(seenPayloads.length, 1);
    assert.deepEqual(seenPayloads[0], {
      dryRun: true, platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2', submit: false, saveDraft: false,
    });
    assert.doesNotThrow(() => validateLegacyShunqiDryRunPayload(seenPayloads[0]!));
    assert.throws(() => validateLegacyShunqiDryRunPayload({ ...seenPayloads[0], submit: true }), /DRY_RUN_PAYLOAD_INVALID:submit/);
    assert.doesNotThrow(() => validateLegacyShunqiDryRunPayload({ ...seenPayloads[0], enterprise: '示例企业A1', accountCode: 'a1' }));
    assert.throws(() => validateLegacyShunqiDryRunPayload({ ...seenPayloads[0], enterprise: 123 }), /DRY_RUN_PAYLOAD_INVALID:enterprise/);
    assert.equal(legacyChromePort({ wsUrl: 'http://127.0.0.1:9649' }, 9649), 9649);
    assert.throws(() => legacyChromePort({ port: 9649 }, 9649), /LEGACY_CHROME_INSTANCE_MISMATCH/);
    assert.throws(() => legacyChromePort({ wsUrl: 'http://127.0.0.1:9999' }, 9649), /LEGACY_CHROME_INSTANCE_MISMATCH/);
    assert.equal(legacyProbeAuthorized({ authorized: true, url: 'https://cp.11467.com/personal/' }), true);
    assert.equal(legacyProbeAuthorized({ authorized: false, url: 'https://cp.11467.com/login' }), false);
    assert.throws(() => legacyProbeAuthorized(true), /LEGACY_PROBE_RESULT_INVALID/);
    assert.throws(() => legacyProbeAuthorized({ url: 'https://cp.11467.com/personal/' }), /LEGACY_PROBE_RESULT_INVALID/);
    assert.throws(() => legacyProbeAuthorized({ authorized: 'true' }), /LEGACY_PROBE_RESULT_INVALID/);

    const stored = (await control.listJobs() as Array<{
      id: string; job_type: string; worker_id: string; worker_label: string; status: string;
      submission_started_at: string | null; result: { authorized: boolean; realPublishing: boolean; draftSaved: boolean };
    }>).find((item) => item.id === enqueued.id)!;
    assert.equal(stored.job_type, 'legacy.shunqi.dry_run');
    assert.equal(stored.worker_id, saved.workerId);
    assert.equal(stored.worker_label, '示例企业A机');
    assert.equal(stored.status, 'SUCCEEDED');
    assert.equal(stored.submission_started_at, null);
    assert.equal(stored.result.authorized, true);
    assert.equal(stored.result.realPublishing, false);
    assert.equal(stored.result.draftSaved, false);
    const submissions = await database.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM execution_events WHERE job_id = $1 AND event_type = 'job.submission.started'", [enqueued.id],
    );
    assert.equal(Number(submissions.rows[0]?.count ?? 0), 0);

    failNext = true;
    const failed = await control.enqueueLegacyShunqiDryRun({ targetWorkerId: saved.workerId });
    await assert.rejects(agent.once(), /AUTH_REQUIRED/);
    assert.equal((await control.jobById(failed.id)).status, 'DEAD');
    assert.equal((await control.jobById(failed.id)).submission_started_at, null);

    const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(health.json().production_publishing, false);
    assert.equal(health.json().synthetic_only, false);
    assert.equal(health.json().dry_run_only, true);
    console.log(`TenantA dry-run protocol summary: ${JSON.stringify({ ok: true, aliases: 5, lane: '示例企业A2/a2/shunqi', targetedWorker: true, loginFailureFailsClosed: true, submissionStarted: false, realPublishing: false })}`);
  } finally {
    if (app) await app.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
