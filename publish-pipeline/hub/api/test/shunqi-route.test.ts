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

function cookie(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

test('顺企 dry-run 路由：权限/账号组前置/单链闸门/非提交 payload', async () => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    const control = new WorkerControl(database);
    await control.ensureTenantANetworkTenant();
    await createDatabaseUser(database, { login: 'admin', displayName: '管理员', role: 'ADMIN', tenantIds: ['*'], password: 'REDACTED' });
    await createDatabaseUser(database, { login: 'member', displayName: '同事', role: 'MEMBER', tenantIds: [], password: 'REDACTED' });
    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    const login = async (loginName: string, password: string) => {
      const response = await app!.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: loginName, password } });
      assert.equal(response.statusCode, 200, response.body);
      return cookie(response);
    };
    const adminCookie = await login('admin', 'admin-password');
    const memberCookie = await login('member', 'member-password');
    const post = (cookieValue: string, targetWorkerId = 'wrk_00000000-0000-0000-0000-000000000000') => app!.inject({
      method: 'POST',
      url: '/api/v1/execution-jobs/shunqi-dry-run',
      headers: { origin: ORIGIN, cookie: cookieValue },
      payload: { targetWorkerId },
    });

    // overview 未导入 → 结构化 409，而非 500
    const overview = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: { cookie: adminCookie } });
    assert.equal(overview.statusCode, 409, overview.body);
    assert.equal(overview.json().error, 'DATABASE_IMPORT_REQUIRED');

    // 非管理员 403
    const forbidden = await post(memberCookie);
    assert.equal(forbidden.statusCode, 403, forbidden.body);

    // 无含顺企网的 ACTIVE 账号组 → 409 ACCOUNT_GROUP_REQUIRED
    const noGroup = await post(adminCookie);
    assert.equal(noGroup.statusCode, 409, noGroup.body);
    assert.equal(noGroup.json().error, 'ACCOUNT_GROUP_REQUIRED');

    const adminRow = await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'");
    await database.query(
      `INSERT INTO account_groups (id, tenant_id, name, platforms, status, created_by)
       VALUES ('ag_test_shunqi', 'tenant-tenant_a-network', '示例企业A·顺企账号组', ARRAY['shunqi'], 'ACTIVE', $1)`,
      [adminRow.rows[0]!.id],
    );

    // 账号组就绪但 home worker 未绑定 → 单链闸门 409
    const notReady = await post(adminCookie);
    assert.equal(notReady.statusCode, 409, notReady.body);
    assert.equal(notReady.json().error, 'DRY_RUN_MAPPING_NOT_READY');

    // 注册具备 legacy.shunqi.dry_run 能力的示例企业A机并绑定 home worker
    await control.approveEnrollment({ tokenHash: hash('tenant_a-enrollment-token'), label: '示例企业A机', maxConcurrency: 1 });
    const enrolled = await control.enroll({ token: 'tenant_a-enrollment-token', hostname: 'tenant_a.test', version: 'test', capabilities: ['legacy.shunqi.dry_run'], network: {} });
    await control.bindTenantAHomeWorker(enrolled.workerId);

    const created = await post(adminCookie, enrolled.workerId);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().groupKey, 'tenant_a:a2:shunqi');
    assert.equal(created.json().status, 'PENDING');
    const stored = await database.query<{ payload: { submit: boolean; saveDraft: boolean; dryRun: boolean }; max_attempts: number }>(
      'SELECT payload, max_attempts FROM execution_jobs WHERE id = $1', [created.json().id],
    );
    assert.equal(stored.rows[0]!.payload.submit, false);
    assert.equal(stored.rows[0]!.payload.saveDraft, false);
    assert.equal(stored.rows[0]!.payload.dryRun, true);
    assert.equal(stored.rows[0]!.max_attempts, 1);

    // 归档账号组后再次拒绝（前置实时校验）
    await database.query("UPDATE account_groups SET status = 'ARCHIVED' WHERE id = 'ag_test_shunqi'");
    const archived = await post(adminCookie, enrolled.workerId);
    assert.equal(archived.statusCode, 409, archived.body);
    assert.equal(archived.json().error, 'ACCOUNT_GROUP_REQUIRED');
  } finally {
    await app?.close();
    await pglite.close();
  }
});