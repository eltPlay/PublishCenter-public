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

test('1128 r30 F1/F2 远程数据通道：剪贴板/文件中继＋归属门＋停止即焚＋超大丢弃', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    const remote = new RemoteControl(database, control);
    await control.ensureTenantANetworkTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'outsider', displayName: '无关同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    const adminId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'")).rows[0]!.id;
    const outsiderId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'outsider'")).rows[0]!.id;
    await control.approveEnrollment({ tokenHash: hash('remote-data-enroll'), label: '示例企业A机', maxConcurrency: 2, ttlMinutes: 30 });
    const enrolled = await control.enroll({ token: 'remote-data-enroll', hostname: 'tenant_a.test', version: '1.2.29-test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    const identity = await control.authenticate(enrolled.sessionToken);
    await control.heartbeat(identity, { version: '1.2.29-test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    await control.bindTenantAHomeWorker(enrolled.workerId);
    await control.upsertWorkerBinding({ tenantId: 'tenant-tenant_a-network', groupKey: 'tenant_a:a2:shunqi', workerId: enrolled.workerId, capabilities: ['legacy.shunqi.dry_run'], actor: 'admin' });
    const admin = { id: adminId, role: 'ADMIN' };
    const base = { workerId: enrolled.workerId, tenantId: 'tenant-tenant_a-network', platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2' };

    await t.test('数据中继：worker 推剪贴板/文件事件→浏览器长轮询批量取走并裁剪', async () => {
      const created = await remote.createSession(admin, base);
      await remote.workerPushData(identity, created.id, { kind: 'clipboard', text: '你好' });
      await remote.workerPushData(identity, created.id, { kind: 'files', path: 'D:\\产物库', entries: [{ name: 'a.md', isDir: false, size: 10 }] });
      const got = await remote.browserPollData(admin, created.id, 0, 0);
      assert.equal(got.events.length, 2);
      assert.equal(got.events[0]!.kind, 'clipboard');
      assert.equal(got.events[0]!.text, '你好');
      assert.equal(got.events[1]!.kind, 'files');
      const lastSeq = Number(got.events[1]!.seq);
      // 已消费部分被裁剪：再取为空
      const empty = await remote.browserPollData(admin, created.id, lastSeq, 0);
      assert.equal(empty.events.length, 0);
      await remote.stopSession(admin, created.id);
    });

    await t.test('归属门：无关同事取数据拒绝；非归属 worker 推数据拒绝', async () => {
      const created = await remote.createSession(admin, base);
      await assert.rejects(remote.browserPollData({ id: outsiderId, role: 'MEMBER' }, created.id, 0, 0), /无权访问/);
      await assert.rejects(remote.workerPushData({ ...identity, workerId: 'wrk_other' }, created.id, { kind: 'clipboard', text: 'x' }), /不属于当前执行电脑/);
      await remote.stopSession(admin, created.id);
    });

    await t.test('超大事件丢弃；停止后推/取返回 stopped', async () => {
      const created = await remote.createSession(admin, base);
      const big = await remote.workerPushData(identity, created.id, { kind: 'file-chunk', chunk: 'A'.repeat(500_000) });
      assert.equal(big.dropped, true);
      await remote.stopSession(admin, created.id);
      assert.equal((await remote.workerPushData(identity, created.id, { kind: 'clipboard', text: 'x' })).stopped, true);
      assert.equal((await remote.browserPollData(admin, created.id, 0, 0)).stopped, true);
    });

    remote.close();
    control.close();
  } finally {
    await pglite.close();
  }
});