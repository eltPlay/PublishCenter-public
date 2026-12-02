import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { PGliteDatabase } from './pglite-database.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const SHOT = 'data:image/jpeg;base64,RISKTESTSHOT';

test('1128 r29 M0 风控待办：命中人工验证自动建单/去重/按归属分派/我已处理复核闭环', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureTenantANetworkTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'colleague', displayName: '同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'outsider', displayName: '无关同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    const adminId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'")).rows[0]!.id;
    const colleagueId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'colleague'")).rows[0]!.id;
    const outsiderId = (await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'outsider'")).rows[0]!.id;
    await control.approveEnrollment({ tokenHash: hash('risk-REDACTED'), label: '示例企业A机', maxConcurrency: 2, ttlMinutes: 30 });
    const enrolled = await control.enroll({ token: 'risk-REDACTED', hostname: 'tenant_a.test', version: '1.2.28-test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    const identity = await control.authenticate(enrolled.sessionToken);
    await control.bindTenantAHomeWorker(enrolled.workerId);
    await control.upsertWorkerBinding({ tenantId: 'tenant-tenant_a-network', groupKey: 'tenant_a:a2:shunqi', workerId: enrolled.workerId, capabilities: ['legacy.shunqi.dry_run'], actor: 'admin' });

    async function failProbeWithRisk(code: string) {
      const created = await control.enqueuePlatformProbe({ targetWorkerId: enrolled.workerId, platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2', actorUserId: adminId });
      const claimed = await control.claim(identity);
      assert.equal(claimed.job?.id, created.id);
      await control.complete(identity, created.id, claimed.job!.leaseToken, 'RETRYABLE_FAILED', { code, keepForHuman: true, authScreenshot: SHOT, dryRun: true, submissionStarted: false, publishCalled: false, draftSaved: false });
      return created.id;
    }

    await t.test('命中 NEEDS_HUMAN_AUTH 自动建 OPEN 单（带截图/备注/归属）', async () => {
      await failProbeWithRisk('NEEDS_HUMAN_AUTH');
      const tickets = await control.listRiskTickets({ id: adminId, role: 'ADMIN' });
      assert.equal(tickets.items.length, 1);
      const tk = tickets.items[0] as Record<string, unknown>;
      assert.equal(tk.tenant_id, 'tenant-tenant_a-network');
      assert.equal(tk.platform, 'shunqi');
      assert.equal(tk.worker_id, enrolled.workerId);
      assert.equal(tk.screenshot, SHOT);
      assert.equal(tk.status, 'OPEN');
      assert.match(String(tk.note), /滑块|安全验证/);
    });

    await t.test('同客户+平台+执行电脑的 OPEN 单去重刷新，不重复建单', async () => {
      await failProbeWithRisk('AUTH_REQUIRED');
      const tickets = await control.listRiskTickets({ id: adminId, role: 'ADMIN' });
      assert.equal(tickets.items.length, 1);
    });

    await t.test('按客户归属分派：无关同事看不到，授权同事可见', async () => {
      assert.equal((await control.listRiskTickets({ id: outsiderId, role: 'MEMBER' })).items.length, 0);
      assert.equal((await control.listRiskTickets({ id: colleagueId, role: 'MEMBER' })).items.length, 0);
      await database.query("INSERT INTO customer_memberships (tenant_id, user_id, granted_by, status) VALUES ('tenant-tenant_a-network', $1, $2, 'ACTIVE')", [colleagueId, adminId]);
      assert.equal((await control.listRiskTickets({ id: colleagueId, role: 'MEMBER' })).items.length, 1);
    });

    await t.test('我已处理：标记 RESOLVED＋触发只读复核 probe；越权与重复处理被拒', async () => {
      const ticketId = (await control.listRiskTickets({ id: adminId, role: 'ADMIN' })).items[0]!.id as string;
      await assert.rejects(control.resolveRiskTicket(ticketId, { id: outsiderId, role: 'MEMBER' }), /无权处理/);
      const resolved = await control.resolveRiskTicket(ticketId, { id: colleagueId, role: 'MEMBER' });
      assert.equal(resolved.ok, true);
      assert.ok(resolved.probeJobId, '应触发复核 probe 任务');
      const probeJob = await database.query<{ job_type: string; payload: Record<string, unknown> }>('SELECT job_type, payload FROM execution_jobs WHERE id = $1', [resolved.probeJobId]);
      assert.equal(probeJob.rows[0]!.job_type, 'legacy.shunqi.dry_run');
      assert.equal(probeJob.rows[0]!.payload.mode, 'probe');
      assert.equal((await control.listRiskTickets({ id: adminId, role: 'ADMIN' })).items.length, 0);
      await assert.rejects(control.resolveRiskTicket(ticketId, { id: adminId, role: 'ADMIN' }), /已处理/);
      const audit = await database.query("SELECT 1 FROM audit_logs WHERE action = 'risk_ticket.resolved' AND resource_id = $1", [ticketId]);
      assert.equal(audit.rows.length, 1);
      // 收尾：把复核 probe 任务完成，避免悬挂租约
      const claimed = await control.claim(identity);
      if (claimed.job) await control.complete(identity, claimed.job.id, claimed.job.leaseToken, 'SUCCEEDED', { authorized: true, dryRun: true, submissionStarted: false, publishCalled: false, draftSaved: false });
    });

    control.close();
  } finally {
    await pglite.close();
  }
});