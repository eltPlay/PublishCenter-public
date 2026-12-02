import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl, type WorkerIdentity } from '../src/worker-control.js';
import { PGliteDatabase } from './pglite-database.js';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

test('Worker 长轮询在入队后立即唤醒，等待与互斥领取保持分离', async () => {
  const database = new PGliteDatabase(new PGlite());
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureSyntheticTenant();
    app = await buildApp({ database, workerControl: control, allowedOrigins: [] });
    const makeWorker = async (label: string) => {
      const token = randomBytes(32).toString('base64url');
      await control.approveEnrollment({ tokenHash: hash(token), label, maxConcurrency: 1 });
      const enrolled = await control.enroll({ token, hostname: `${label}.test`, version: 'test', capabilities: ['synthetic.echo'], network: {} });
      return { label, sessionToken: enrolled.sessionToken, workerId: enrolled.workerId };
    };
    const workerA = await makeWorker('long-poll-a');
    const workerB = await makeWorker('long-poll-b');
    const identityA: WorkerIdentity = await control.authenticate(workerA.sessionToken);
    const identityB: WorkerIdentity = await control.authenticate(workerB.sessionToken);
    const wait = (worker: { sessionToken: string }, waitSeconds: number) => app!.inject({
      method: 'POST', url: '/api/v1/worker/jobs/wait',
      headers: { authorization: `Bearer ${worker.sessionToken}` }, payload: { waitSeconds },
    });

    const startedAt = Date.now();
    const pending = wait(workerA, 5);
    await delay(50);
    const enqueued = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'long-poll-immediate', targetWorkerId: workerA.workerId,
      title: '长轮询即时唤醒', message: 'synthetic-only', maxAttempts: 1,
    });
    const response = await pending;
    const elapsedMs = Date.now() - startedAt;
    assert.equal(response.statusCode, 200);
    const body = response.json() as { job: { id: string; leaseToken: string } | null; longPolling: boolean; waitedMs: number };
    assert.equal(body.job?.id, enqueued.id);
    assert.equal(body.longPolling, true);
    assert.ok(elapsedMs < 1000, `long poll wake took ${elapsedMs}ms`);
    await control.complete(identityA, body.job!.id, body.job!.leaseToken, 'SUCCEEDED', { synthetic: true });

    const bothPending = [wait(workerA, 1), wait(workerB, 1)];
    await delay(50);
    const exclusive = await control.enqueueSynthetic({
      tenantId: 'tenant-phase3-synthetic', groupKey: 'long-poll-exclusive', title: '互斥领取', message: 'synthetic-only', maxAttempts: 1,
    });
    const responses = await Promise.all(bothPending);
    const bodies = responses.map((item) => item.json() as { job: { id: string; leaseToken: string } | null; waitedMs: number });
    const winners = bodies.filter((item) => item.job !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]!.job!.id, exclusive.id);
    const winnerIndex = bodies.findIndex((item) => item.job !== null);
    await control.complete(winnerIndex === 0 ? identityA : identityB, exclusive.id, winners[0]!.job!.leaseToken, 'SUCCEEDED', { synthetic: true });
    assert.equal(bodies.find((item) => item.job === null)!.waitedMs >= 900, true);

    const short = await app.inject({ method: 'POST', url: '/api/v1/worker/jobs/claim', headers: { authorization: `Bearer ${workerB.sessionToken}` }, payload: {} });
    assert.equal(short.statusCode, 200);
    assert.equal(short.json().job, null);
    console.log(JSON.stringify({ longPollWakeMs: elapsedMs, exclusiveWinners: winners.length, shortPollCompatible: true, realPublishing: false }));
  } finally {
    if (app) await app.close();
    await database.close();
  }
});
