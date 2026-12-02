import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { RemoteControl } from '../src/remote-control.js';
import { PGliteDatabase } from './pglite-database.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('1128 r29 M1 远程接管会话：归属门/推帧取帧/输入中继/停止即焚', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    const remote = new RemoteControl(database, control);
    await control.ensureTenantANetworkTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'colleague', displayName: '同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'outsider', displayName: '无关同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    const adminId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'")).rows[0]!.id;
    const colleagueId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'colleague'")).rows[0]!.id;
    const outsiderId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'outsider'")).rows[0]!.id;
    await control.approveEnrollment({ tokenHash: hash('remote-enroll-token'), label: '示例企业A机', maxConcurrency: 2, ttlMinutes: 30 });
    const enrolled = await control.enroll({ token: 'remote-enroll-token', hostname: 'tenant_a.test', version: '1.2.28-test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    const identity = await control.authenticate(enrolled.sessionToken);
    await control.heartbeat(identity, { version: '1.2.28-test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    await control.bindTenantAHomeWorker(enrolled.workerId);
    await control.upsertWorkerBinding({ tenantId: 'tenant-tenant_a-network', groupKey: 'tenant_a:a2:shunqi', workerId: enrolled.workerId, capabilities: ['legacy.shunqi.dry_run'], actor: 'admin' });
    const admin = { id: adminId, role: 'ADMIN' };
    const base = { workerId: enrolled.workerId, tenantId: 'tenant-tenant_a-network', platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2' };

    await t.test('归属门：无关同事拒绝，授权同事可建会话；离线拒绝', async () => {
      await assert.rejects(remote.createSession({ id: outsiderId, role: 'MEMBER' }, base), /无权访问/);
      await database.query("INSERT INTO customer_memberships (tenant_id, user_id, granted_by, status) VALUES ('tenant-tenant_a-network', $1, $2, 'ACTIVE')", [colleagueId, adminId]);
      const created = await remote.createSession({ id: colleagueId, role: 'MEMBER' }, base);
      assert.ok(created.id.startsWith('rem_'));
      assert.equal(created.status, 'PENDING');
      const job = await database.query<{ payload: Record<string, unknown> }>('SELECT payload FROM execution_jobs WHERE id = $1', [created.jobId]);
      assert.equal(job.rows[0]!.payload.mode, 'remote');
      assert.equal(job.rows[0]!.payload.sessionId, created.id);
      await remote.stopSession(admin, created.id);
    });

    await t.test('推帧→取帧（最新帧）＋会话转 ACTIVE；非归属 worker 拒绝', async () => {
      const created = await remote.createSession(admin, base);
      await assert.rejects(remote.workerPushFrame({ ...identity, workerId: 'wrk_other' }, created.id, { jpeg: 'X', width: 1, height: 1 }), /不属于当前执行电脑/);
      const pushed = await remote.workerPushFrame(identity, created.id, { jpeg: 'FRAMEDATA', width: 1280, height: 960 });
      assert.equal(pushed.stopped, false);
      const frame = await remote.browserPollFrame(admin, created.id, 0, 0);
      assert.equal(frame.jpeg, 'FRAMEDATA');
      assert.equal(frame.width, 1280);
      assert.ok((frame.seq ?? 0) >= 1);
      const sess = await remote.getSession(admin, created.id);
      assert.equal(sess.status, 'ACTIVE');
      // 新帧覆盖旧帧（丢旧帧防积压）
      await remote.workerPushFrame(identity, created.id, { jpeg: 'FRAME2', width: 1280, height: 960 });
      const frame2 = await remote.browserPollFrame(admin, created.id, frame.seq ?? 0, 0);
      assert.equal(frame2.jpeg, 'FRAME2');
      await remote.stopSession(admin, created.id);
    });

    await t.test('输入中继：浏览器送输入→worker 长轮询取走', async () => {
      const created = await remote.createSession(admin, base);
      const ev = [{ kind: 'mouse', action: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }];
      const pushed = await remote.browserPushInput(admin, created.id, ev);
      assert.equal(pushed.queued, 1);
      const taken = await remote.workerPollInput(identity, created.id, 0);
      assert.equal(taken.stopped, false);
      assert.deepEqual(taken.events, ev);
      const empty = await remote.workerPollInput(identity, created.id, 0);
      assert.equal(empty.events.length, 0);
      await remote.stopSession(admin, created.id);
    });

    await t.test('停止即焚：停止后推帧/取帧返回 stopped，输入被拒', async () => {
      const created = await remote.createSession(admin, base);
      await remote.stopSession(admin, created.id);
      assert.equal((await remote.workerPushFrame(identity, created.id, { jpeg: 'X', width: 1, height: 1 })).stopped, true);
      assert.equal((await remote.browserPollFrame(admin, created.id, 0, 0)).stopped, true);
      assert.equal((await remote.workerPollInput(identity, created.id, 0)).stopped, true);
      await assert.rejects(remote.browserPushInput(admin, created.id, [{ kind: 'text', text: 'a' }]), /已结束/);
      const sess = await remote.getSession(admin, created.id);
      assert.equal(sess.status, 'STOPPED');
    });

    remote.close();
    control.close();
  } finally {
    await pglite.close();
  }
});