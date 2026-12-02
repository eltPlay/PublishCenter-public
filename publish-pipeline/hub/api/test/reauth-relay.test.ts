import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { PGliteDatabase } from './pglite-database.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const SECRET_PASSWORD = 'REDACTED';
const SECRET_ACCOUNT = 'tenant_a-shunqi-account';

test('1128 r26 凭据中转：不落库/一次性附挂/用完即焚/绑定与试点门', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureTenantANetworkTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    const adminRow = await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'");
    const adminId = adminRow.rows[0]!.id;
    await control.approveEnrollment({ tokenHash: hash('reauth-enroll-token'), label: '示例企业A机', maxConcurrency: 2, ttlMinutes: 30 });
    const enrolled = await control.enroll({
      token: 'reauth-enroll-token', hostname: 'tenant_a.test', version: '1.2.26-test',
      capabilities: ['legacy.shunqi.dry_run'], network: {},
    });
    const identity = await control.authenticate(enrolled.sessionToken);
    await control.bindTenantAHomeWorker(enrolled.workerId);
    await control.upsertWorkerBinding({
      tenantId: 'tenant-tenant_a-network', groupKey: 'tenant_a:a2:shunqi', workerId: enrolled.workerId,
      capabilities: ['legacy.shunqi.dry_run'], actor: 'admin',
    });
    const base = {
      targetWorkerId: enrolled.workerId, platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2',
      actorUserId: adminId, actorLogin: 'admin',
    };

    await t.test('试点门与凭据格式门', async () => {
      await assert.rejects(control.enqueueReauthInput({ ...base, platform: 'sohu', authKind: 'password', account: SECRET_ACCOUNT, password: SECRET_PASSWORD }), /试点当前仅开放顺企网/);
      await assert.rejects(control.enqueueReauthInput({ ...base, authKind: 'password', account: '', password: SECRET_PASSWORD }), /账号或密码格式不正确/);
      await assert.rejects(control.enqueueReauthInput({ ...base, authKind: 'sms', phone: 'abc' }), /手机号格式不正确/);
    });

    await t.test('凭据不落库：payload/审计/事件只带引用与元数据', async () => {
      const created = await control.enqueueReauthInput({ ...base, authKind: 'password', account: SECRET_ACCOUNT, password: SECRET_PASSWORD });
      assert.equal(created.jobType, 'legacy.shunqi.dry_run');
      const job = await database.query<{ payload: Record<string, unknown> }>('SELECT payload FROM execution_jobs WHERE id = $1', [created.id]);
      const payload = job.rows[0]!.payload;
      assert.equal(payload.mode, 'reauth');
      assert.equal(payload.authKind, 'password');
      assert.ok(typeof payload.reauthInputId === 'string' && payload.reauthInputId);
      assert.ok(!JSON.stringify(payload).includes(SECRET_PASSWORD));
      assert.ok(!JSON.stringify(payload).includes(SECRET_ACCOUNT));
      const audit = await database.query<{ detail: unknown }>("SELECT detail FROM audit_logs WHERE action = 'auth.reauth.requested'");
      assert.ok(audit.rows.length >= 1);
      assert.ok(!JSON.stringify(audit.rows).includes(SECRET_PASSWORD));
      const events = await database.query<{ payload: unknown }>('SELECT payload FROM execution_events WHERE job_id = $1', [created.id]);
      assert.ok(!JSON.stringify(events.rows).includes(SECRET_PASSWORD));
      const claimed = await control.claim(identity);
      await control.complete(identity, created.id, claimed.job!.leaseToken, 'SUCCEEDED', { authorized: true, reauth: 'logged-in' });
    });

    await t.test('claim 一次性附挂给目标 worker；完成后焚毁且禁止重跑', async () => {
      const created = await control.enqueueReauthInput({ ...base, authKind: 'password', account: SECRET_ACCOUNT, password: SECRET_PASSWORD });
      const claimed = await control.claim(identity);
      assert.equal(claimed.job?.id, created.id);
      const attached = (claimed.job as { reauthInput?: { kind: string; credentials: Record<string, string> } }).reauthInput;
      assert.equal(attached?.kind, 'password');
      assert.equal(attached?.credentials.account, SECRET_ACCOUNT);
      assert.equal(attached?.credentials.password, SECRET_PASSWORD);
      // 回报与落库结果不含凭据
      await control.complete(identity, created.id, claimed.job!.leaseToken, 'SUCCEEDED', { authorized: true, reauth: 'logged-in', dryRun: true, submissionStarted: false, publishCalled: false, draftSaved: false });
      const stored = await database.query<{ result: unknown }>('SELECT result FROM execution_leases WHERE job_id = $1', [created.id]);
      assert.ok(!JSON.stringify(stored.rows).includes(SECRET_PASSWORD));
      await assert.rejects(control.requeueReadOnly(created.id, adminId, 'admin'), /凭据一次性/);
      await assert.rejects(control.submitReauthCode(created.id, '123456', adminId, 'admin'), /任务不在执行中/);
    });

    await t.test('非目标 worker 领不到定向任务', async () => {
      await control.approveEnrollment({ tokenHash: hash('reauth-enroll-token-b'), label: 'worker-b', maxConcurrency: 1, ttlMinutes: 30 });
      const other = await control.enroll({ token: 'reauth-enroll-token-b', hostname: 'b.test', version: '1', capabilities: ['legacy.shunqi.dry_run'], network: {} });
      const otherIdentity = await control.authenticate(other.sessionToken);
      await control.enqueueReauthInput({ ...base, authKind: 'password', account: SECRET_ACCOUNT, password: SECRET_PASSWORD });
      assert.equal((await control.claim(otherIdentity)).job, null);
      const mine = await control.claim(identity);
      assert.ok(mine.job);
      await control.complete(identity, mine.job!.id, mine.job!.leaseToken, 'SUCCEEDED', { authorized: true });
    });

    await t.test('短信码通道：等待声明→用户回传→worker 一次性领取', async () => {
      const created = await control.enqueueReauthInput({ ...base, authKind: 'sms', phone: '13800000000' });
      const claimed = await control.claim(identity);
      assert.equal(claimed.job?.id, created.id);
      const leaseToken = claimed.job!.leaseToken;
      await assert.rejects(control.submitReauthCode(created.id, '123456', adminId, 'admin'), /未在等待验证码/);
      await control.markReauthAwaiting(identity, created.id, leaseToken, 'sms-code');
      const detail = await control.jobDetail(created.id);
      assert.equal(detail.reauthAwaiting, 'sms-code');
      await control.submitReauthCode(created.id, '654321', adminId, 'admin');
      const taken = await control.takeReauthCode(identity, created.id, leaseToken);
      assert.equal(taken.code, '654321');
      const again = await control.takeReauthCode(identity, created.id, leaseToken);
      assert.equal(again.code, null);
      const audit = await database.query<{ detail: unknown }>("SELECT detail FROM audit_logs WHERE action = 'auth.reauth.code_submitted'");
      assert.ok(!JSON.stringify(audit.rows).includes('654321'));
      await control.complete(identity, created.id, leaseToken, 'SUCCEEDED', { authorized: true });
      assert.equal((await control.jobDetail(created.id)).reauthAwaiting, null);
    });

    await t.test('未绑定账号组拒绝发起', async () => {
      await control.disableWorkerBinding((await control.listWorkerBindings()).find((b: { group_key: string }) => b.group_key === 'tenant_a:a2:shunqi')!.id, 'admin');
      await assert.rejects(control.enqueueReauthInput({ ...base, authKind: 'password', account: SECRET_ACCOUNT, password: SECRET_PASSWORD }), /停用|仅对已绑定账号组开放/);
    });

    control.close();
  } finally {
    await pglite.close();
  }
});