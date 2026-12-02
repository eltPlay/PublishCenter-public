import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { buildApp } from '../src/app.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { WorkerAgent } from '../../worker/src/agent.js';
import { PGliteDatabase } from './pglite-database.js';

test('独立 Worker Agent 经出站 HTTP 完成注册、心跳、合成任务与重启恢复', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-worker-agent-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    app = await buildApp({ database, allowedOrigins: [] });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address() as AddressInfo;
    const stateFile = path.join(directory, 'worker-state.json');
    const initialized = await WorkerAgent.init({
      stateFile,
      hubUrl: `http://127.0.0.1:${address.port}`,
      label: 'agent-integration-test',
    });
    assert.equal(initialized.secretPrinted, false);
    await control.approveEnrollment({ tokenHash: initialized.enrollmentHash, label: initialized.label });
    const enqueued = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'agent-integration', message: 'synthetic-only',
    });
    const context = { hostname: 'agent.test', capabilities: ['synthetic.echo'], network: { trial: true } };
    const agent = await WorkerAgent.load(stateFile, context);
    const completed = await agent.once();
    assert.equal(completed.job?.id, enqueued.id);
    assert.equal(completed.job?.status, 'SUCCEEDED');
    assert.equal((await control.jobById(enqueued.id)).status, 'SUCCEEDED');

    const restarted = await WorkerAgent.load(stateFile, context);
    const heartbeatOnly = await restarted.once();
    assert.equal(heartbeatOnly.heartbeat, true);
    assert.equal(heartbeatOnly.job, null);
    const saved = JSON.parse(await readFile(stateFile, 'utf8')) as {
      sessionToken: string; workerId: string; enrollmentToken: string;
    };
    const sessions = await database.query<{ session_hash: string }>('SELECT session_hash FROM worker_sessions WHERE worker_id = $1', [saved.workerId]);
    assert.equal(sessions.rows.length, 1);
    assert.notEqual(sessions.rows[0]!.session_hash, saved.sessionToken);

    await database.query("UPDATE worker_sessions SET expires_at = now() - interval '1 second' WHERE worker_id = $1", [saved.workerId]);
    const wrongWorker = await app.inject({
      method: 'POST', url: '/api/v1/worker/resume',
      payload: { token: saved.enrollmentToken, workerId: 'wrk_not-the-original', hostname: 'agent.test', version: 'test', capabilities: ['synthetic.echo'], network: {} },
    });
    assert.equal(wrongWorker.statusCode, 401);
    const afterExpiry = await WorkerAgent.load(stateFile, context);
    const resumed = await afterExpiry.once();
    assert.equal(resumed.workerId, saved.workerId);
    assert.equal(resumed.heartbeat, true);
    const resumedState = JSON.parse(await readFile(stateFile, 'utf8')) as { sessionToken: string; workerId: string };
    assert.equal(resumedState.workerId, saved.workerId);
    assert.notEqual(resumedState.sessionToken, saved.sessionToken);
    const sessionStates = await database.query<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM worker_sessions WHERE worker_id = $1 ORDER BY created_at', [saved.workerId],
    );
    assert.equal(sessionStates.rows.length, 2);
    assert.ok(sessionStates.rows[0]!.revoked_at);
    assert.equal(sessionStates.rows[1]!.revoked_at, null);
  } finally {
    if (app) await app.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
