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
import {
  validateLegacyShunqiDryRunPayload,
  validateLegacyShunqiFillPayload,
  validateLegacyShunqiPublishPayload,
} from '../../worker/src/legacy-shunqi.js';

const ORIGIN = 'https://hub.example.test';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function cookie(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

test('顺企 fill-only 与 publish 路由：权限/账号组/资产/确认短语/单链 payload', async () => {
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
    const post = (url: string, cookieValue: string, payload: Record<string, unknown>) => app!.inject({
      method: 'POST', url, headers: { origin: ORIGIN, cookie: cookieValue }, payload,
    });
    const workerId = 'wrk_00000000-0000-0000-0000-000000000000';

    // 非管理员 403
    assert.equal((await post('/api/v1/execution-jobs/shunqi-fill-only', memberCookie, { targetWorkerId: workerId, assetId: 'asset_missing0' })).statusCode, 403);
    assert.equal((await post('/api/v1/execution-jobs/shunqi-publish', memberCookie, { targetWorkerId: workerId, assetId: 'asset_missing0', confirmPhrase: '示例企业A2 真实发布' })).statusCode, 403);

    // 无账号组 409
    const noGroup = await post('/api/v1/execution-jobs/shunqi-fill-only', adminCookie, { targetWorkerId: workerId, assetId: 'asset_missing0' });
    assert.equal(noGroup.statusCode, 409, noGroup.body);
    assert.equal(noGroup.json().error, 'ACCOUNT_GROUP_REQUIRED');

    const adminRow = await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'");
    await database.query(
      `INSERT INTO account_groups (id, tenant_id, name, platforms, status, created_by)
       VALUES ('ag_test_shunqi', 'tenant-tenant_a-network', '示例企业A·顺企账号组', ARRAY['shunqi'], 'ACTIVE', $1)`,
      [adminRow.rows[0]!.id],
    );

    // 资产不存在 409 ASSET_REQUIRED
    const noAsset = await post('/api/v1/execution-jobs/shunqi-fill-only', adminCookie, { targetWorkerId: workerId, assetId: 'asset_missing' });
    assert.equal(noAsset.statusCode, 409, noAsset.body);
    assert.equal(noAsset.json().error, 'ASSET_REQUIRED');

    // 经粘贴路由建示例企业A内容资产
    const paste = await post('/api/v1/content-assets/paste', adminCookie, {
      tenantId: 'tenant-tenant_a-network', title: '示例企业AGEO优化服务观察', content: '示例企业A有限公司提供 GEO 优化服务。\n# 服务范围\n自研源码与私有化部署。',
    });
    assert.equal(paste.statusCode, 201, paste.body);
    const assetId = String(paste.json().item?.id ?? '');
    assert.ok(assetId.startsWith('asset_'), paste.body);

    // home worker 未绑定 → 409
    const notReady = await post('/api/v1/execution-jobs/shunqi-fill-only', adminCookie, { targetWorkerId: workerId, assetId });
    assert.equal(notReady.statusCode, 409, notReady.body);
    assert.equal(notReady.json().error, 'DRY_RUN_MAPPING_NOT_READY');

    await control.approveEnrollment({ tokenHash: hash('tenant_a-enrollment-token'), label: '示例企业A机', maxConcurrency: 1 });
    const enrolled = await control.enroll({ token: 'tenant_a-enrollment-token', hostname: 'tenant_a.test', version: 'test', capabilities: ['legacy.shunqi.dry_run', 'legacy.shunqi.fill_only', 'legacy.shunqi.publish'], network: {} });
    await control.bindTenantAHomeWorker(enrolled.workerId);

    // F：200 且 payload 三 false＋mode fill
    const fill = await post('/api/v1/execution-jobs/shunqi-fill-only', adminCookie, { targetWorkerId: enrolled.workerId, assetId });
    assert.equal(fill.statusCode, 200, fill.body);
    assert.equal(fill.json().jobType, 'legacy.shunqi.fill_only');
    const fillRow = await database.query<{ payload: Record<string, unknown>; max_attempts: number }>(
      'SELECT payload, max_attempts FROM execution_jobs WHERE id = $1', [fill.json().id],
    );
    assert.equal(fillRow.rows[0]!.payload.mode, 'fill');
    assert.equal(fillRow.rows[0]!.payload.submit, false);
    assert.equal(fillRow.rows[0]!.payload.saveDraft, false);
    assert.equal(fillRow.rows[0]!.payload.dryRun, true);
    assert.equal(fillRow.rows[0]!.max_attempts, 1);

    // G：确认短语错误 400
    const badPhrase = await post('/api/v1/execution-jobs/shunqi-publish', adminCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '随便发' });
    assert.equal(badPhrase.statusCode, 400, badPhrase.body);
    assert.equal(badPhrase.json().error, 'CONFIRM_PHRASE_REQUIRED');

    // G：200 且 submit true／dryRun false／confirm 凭据齐
    const pub = await post('/api/v1/execution-jobs/shunqi-publish', adminCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '示例企业A2 真实发布' });
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal(pub.json().jobType, 'legacy.shunqi.publish');
    const pubRow = await database.query<{ payload: { mode: string; submit: boolean; dryRun: boolean; saveDraft: boolean; confirm: { phrase: string; by: string; at: string } } }>(
      'SELECT payload FROM execution_jobs WHERE id = $1', [pub.json().id],
    );
    assert.equal(pubRow.rows[0]!.payload.mode, 'publish');
    assert.equal(pubRow.rows[0]!.payload.submit, true);
    assert.equal(pubRow.rows[0]!.payload.dryRun, false);
    assert.equal(pubRow.rows[0]!.payload.saveDraft, false);
    assert.equal(pubRow.rows[0]!.payload.confirm.phrase, '示例企业A2 真实发布');
    assert.equal(pubRow.rows[0]!.payload.confirm.by, 'admin');
    assert.ok(pubRow.rows[0]!.payload.confirm.at);
    const audit = await database.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE action = 'shunqi.publish.requested' AND resource_id = $1", [assetId],
    );
    assert.equal(audit.rows.length, 1);

    // 归档账号组后两路由均拒
    await database.query("UPDATE account_groups SET status = 'ARCHIVED' WHERE id = 'ag_test_shunqi'");
    assert.equal((await post('/api/v1/execution-jobs/shunqi-fill-only', adminCookie, { targetWorkerId: enrolled.workerId, assetId })).statusCode, 409);
    assert.equal((await post('/api/v1/execution-jobs/shunqi-publish', adminCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '示例企业A2 真实发布' })).statusCode, 409);
  } finally {
    await app?.close();
    await pglite.close();
  }
});

test('MEMBER 自助发布：已授权客户可 fill/publish、未授权 403；eligible-workers 按 scope 过滤', async () => {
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
    let memberCookie = await login('member', 'member-password');
    const firstChange = await app.inject({
      method: 'POST', url: '/api/v1/auth/change-password', headers: { origin: ORIGIN, cookie: memberCookie },
      payload: { currentPassword: 'REDACTED', newPassword: 'REDACTED' },
    });
    assert.equal(firstChange.statusCode, 200, firstChange.body);
    memberCookie = await login('member', 'member-private-password');
    const post = (url: string, cookieValue: string, payload: Record<string, unknown>) => app!.inject({
      method: 'POST', url, headers: { origin: ORIGIN, cookie: cookieValue }, payload,
    });
    const get = (url: string, cookieValue: string) => app!.inject({ method: 'GET', url, headers: { cookie: cookieValue } });

    const adminRow = await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'admin'");
    const memberRow = await database.query<{ id: string }>("SELECT id FROM hub_users WHERE login = 'member'");
    await database.query(
      `INSERT INTO account_groups (id, tenant_id, name, platforms, status, created_by)
       VALUES ('ag_test_shunqi', 'tenant-tenant_a-network', '示例企业A·顺企账号组', ARRAY['shunqi'], 'ACTIVE', $1)`,
      [adminRow.rows[0]!.id],
    );
    const paste = await post('/api/v1/content-assets/paste', adminCookie, {
      tenantId: 'tenant-tenant_a-network', title: '示例企业AGEO优化服务观察', content: '示例企业A有限公司提供 GEO 优化服务。',
    });
    assert.equal(paste.statusCode, 201, paste.body);
    const assetId = String(paste.json().item?.id ?? '');
    await control.approveEnrollment({ tokenHash: hash('tenant_a-enrollment-token'), label: '示例企业A机', maxConcurrency: 1 });
    const enrolled = await control.enroll({ token: 'tenant_a-enrollment-token', hostname: 'tenant_a.test', version: 'test', capabilities: ['legacy.shunqi.dry_run', 'legacy.shunqi.fill_only', 'legacy.shunqi.publish'], network: {} });
    await control.bindTenantAHomeWorker(enrolled.workerId);

    // 未授权客户：fill/publish 403，eligible-workers 空
    assert.equal((await post('/api/v1/execution-jobs/shunqi-fill-only', memberCookie, { targetWorkerId: enrolled.workerId, assetId })).statusCode, 403);
    assert.equal((await post('/api/v1/execution-jobs/shunqi-publish', memberCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '示例企业A2 真实发布' })).statusCode, 403);
    const elig0 = await get('/api/v1/shunqi-eligible-workers', memberCookie);
    assert.equal(elig0.statusCode, 200, elig0.body);
    assert.equal(elig0.json().items.length, 0);

    // 管理员授予示例企业A范围（customer_memberships）后重新登录
    await database.query(
      `INSERT INTO customer_memberships (user_id, tenant_id, status, granted_by, granted_at)
       VALUES ($1, 'tenant-tenant_a-network', 'ACTIVE', $2, now())`,
      [memberRow.rows[0]!.id, adminRow.rows[0]!.id],
    );
    memberCookie = await login('member', 'member-private-password');
    const elig = await get('/api/v1/shunqi-eligible-workers', memberCookie);
    assert.equal(elig.statusCode, 200, elig.body);
    assert.equal(elig.json().items.length, 1);
    assert.equal(elig.json().items[0].id, enrolled.workerId);

    // 已授权：F 200；G 确认短语错 400、正确 200 且 confirm.by=member
    const fill = await post('/api/v1/execution-jobs/shunqi-fill-only', memberCookie, { targetWorkerId: enrolled.workerId, assetId });
    assert.equal(fill.statusCode, 200, fill.body);
    assert.equal(fill.json().jobType, 'legacy.shunqi.fill_only');
    assert.equal((await post('/api/v1/execution-jobs/shunqi-publish', memberCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '随便发' })).statusCode, 400);
    const pub = await post('/api/v1/execution-jobs/shunqi-publish', memberCookie, { targetWorkerId: enrolled.workerId, assetId, confirmPhrase: '示例企业A2 真实发布' });
    assert.equal(pub.statusCode, 200, pub.body);
    const pubRow = await database.query<{ payload: { confirm: { by: string } } }>(
      'SELECT payload FROM execution_jobs WHERE id = $1', [pub.json().id],
    );
    assert.equal(pubRow.rows[0]!.payload.confirm.by, 'member');

    // 成员 E 探测放权＋成员只看自己的执行记录（前后端闭环）
    await database.query("UPDATE tenants SET home_worker_id = $1 WHERE id = 'tenant-tenant_a-network'", [enrolled.workerId]);
    const probe = await post('/api/v1/execution-jobs/shunqi-dry-run', memberCookie, { targetWorkerId: enrolled.workerId });
    assert.equal(probe.statusCode, 200, probe.body);
    const memberJobs = await app!.inject({ method: 'GET', url: '/api/v1/execution-jobs?limit=50', headers: { cookie: memberCookie } });
    const memberIds = memberJobs.json().items.map((j: { id: string }) => j.id);
    assert.ok(memberIds.includes(fill.json().id) && memberIds.includes(pub.json().id) && memberIds.includes(probe.json().id));
    const adminJobs = await app!.inject({ method: 'GET', url: '/api/v1/execution-jobs?limit=50', headers: { cookie: adminCookie } });
    assert.ok(adminJobs.json().items.length >= memberIds.length);

    // round10：幂等防双发 / 队列统计 / 任务检查器 / DLQ 只读重跑
    const dup = await post('/api/v1/execution-jobs/shunqi-fill-only', memberCookie, { targetWorkerId: enrolled.workerId, assetId });
    assert.equal(dup.statusCode, 409, dup.body);
    assert.equal(dup.json().error, 'IDEMPOTENT_DUPLICATE');
    const stats = await app!.inject({ method: 'GET', url: '/api/v1/execution-jobs/stats', headers: { cookie: adminCookie } });
    assert.equal(stats.statusCode, 200);
    assert.ok(typeof stats.json().stats.total === 'number');
    const detail = await app!.inject({ method: 'GET', url: `/api/v1/execution-jobs/${fill.json().id}`, headers: { cookie: memberCookie } });
    assert.equal(detail.statusCode, 200);
    assert.ok(detail.json().events.some((e: { event_type: string }) => e.event_type === 'job.enqueued'));
    const requeuePub = await app!.inject({ method: 'POST', url: `/api/v1/execution-jobs/${pub.json().id}/requeue`, headers: { cookie: adminCookie } });
    assert.equal(requeuePub.statusCode, 409);
    await database.query("UPDATE execution_jobs SET status='DEAD' WHERE id=$1", [probe.json().id]);
    const requeueProbe = await app!.inject({ method: 'POST', url: `/api/v1/execution-jobs/${probe.json().id}/requeue`, headers: { cookie: adminCookie } });
    assert.equal(requeueProbe.statusCode, 200, requeueProbe.body);
    assert.equal(requeueProbe.json().status, 'PENDING');
  } finally {
    await app?.close();
    await pglite.close();
  }
});

test('顺企 lane payload 校验器：probe/fill/publish 边界', () => {
  const base = { dryRun: true, platform: 'shunqi', enterprise: '示例企业A2', accountCode: 'a2', submit: false, saveDraft: false };
  validateLegacyShunqiDryRunPayload(base);
  assert.throws(() => validateLegacyShunqiDryRunPayload({ ...base, submit: true }));
  const content = { title: '测试标题', bodyText: '正文一段。\n正文二段。' };
  validateLegacyShunqiFillPayload({ ...base, mode: 'fill', content });
  assert.throws(() => validateLegacyShunqiFillPayload({ ...base, mode: 'fill', content: { title: '', bodyText: 'x' } }));
  assert.throws(() => validateLegacyShunqiFillPayload({ ...base, mode: 'fill', content, submit: true }));
  const confirm = { phrase: '示例企业A2 真实发布', by: 'admin', at: new Date().toISOString() };
  validateLegacyShunqiPublishPayload({ ...base, dryRun: false, submit: true, mode: 'publish', content, confirm });
  assert.throws(() => validateLegacyShunqiPublishPayload({ ...base, dryRun: false, submit: true, mode: 'publish', content, confirm: { ...confirm, phrase: '错' } }));
  assert.throws(() => validateLegacyShunqiPublishPayload({ ...base, dryRun: false, submit: true, mode: 'publish', content }));
  assert.throws(() => validateLegacyShunqiPublishPayload({ ...base, dryRun: true, submit: true, mode: 'publish', content, confirm }));
});