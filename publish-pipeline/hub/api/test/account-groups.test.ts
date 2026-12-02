import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { importReadModel } from '../src/database-import.js';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { WorkerControl } from '../src/worker-control.js';
import { PLATFORM_CATALOG } from '../src/platforms.js';
import { fixtureModel } from './helpers.js';
import { PGliteDatabase } from './pglite-database.js';

const ORIGIN = 'https://hub.example.test';
const PASSWORD = 'REDACTED';

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

async function request(
  app: FastifyInstance | null,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  cookie?: string,
  payload?: Record<string, unknown>,
) {
  assert.ok(app);
  return app.inject({
    method,
    url,
    headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    ...(payload ? { payload } : {}),
  });
}

async function login(app: FastifyInstance, loginName: string): Promise<string> {
  const response = await request(app, 'POST', '/api/v1/auth/login', undefined, { login: loginName, password: PASSWORD });
  assert.equal(response.statusCode, 200, response.body);
  return cookieOf(response);
}

test('账号组与平台配置：客户隔离、平台目录校验、归档与审计', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-account-groups-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    await createDatabaseUser(database, { login: 'ag-admin', displayName: '账号组管理员', role: 'ADMIN', tenantIds: ['*'], password: PASSWORD });
    await createDatabaseUser(database, { login: 'ag-member', displayName: '账号组同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    await createDatabaseUser(database, { login: 'ag-other', displayName: '另一同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    const control = new WorkerControl(database);
    app = await buildApp({ database, workerControl: control, allowedOrigins: [ORIGIN], workspaceRoot: directory });
    const admin = await login(app, 'ag-admin');
    const member = await login(app, 'ag-member');
    const other = await login(app, 'ag-other');
    const customer = await request(app, 'POST', '/api/v1/tenants', member, { displayName: '账号组测试客户' });
    assert.equal(customer.statusCode, 201, customer.body);
    const tenantId = customer.json().item.id as string;
    let groupId = '';

    await t.test('平台目录与旧适配器一一对应且登录后可读', async () => {
      const catalog = await request(app, 'GET', '/api/v1/platform-catalog', member);
      assert.equal(catalog.statusCode, 200);
      const items = catalog.json().items as { key: string; label: string }[];
      assert.equal(items.length, 15);
      assert.deepEqual(items.map((item) => item.key).sort(), PLATFORM_CATALOG.map((item) => item.key).sort());
      const anonymous = await request(app, 'GET', '/api/v1/platform-catalog');
      assert.equal(anonymous.statusCode, 401);
    });

    await t.test('同事为自己客户创建账号组并写入审计', async () => {
      const created = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, {
        name: '主账号组', platforms: ['sohu', 'csdn', 'sohu'],
      });
      assert.equal(created.statusCode, 201, created.body);
      const item = created.json().item;
      groupId = item.id;
      assert.deepEqual(item.platforms, ['sohu', 'csdn'], '重复平台应去重');
      assert.equal(item.status, 'ACTIVE');
      const list = await request(app, 'GET', `/api/v1/tenants/${tenantId}/account-groups`, member);
      assert.equal(list.statusCode, 200);
      assert.equal(list.json().items.length, 1);
      const audits = await database.query<{ action: string; resource_type: string }>(
        "SELECT action, resource_type FROM audit_logs WHERE resource_id = $1", [groupId],
      );
      assert.deepEqual(audits.rows.map((row) => row.action), ['account_group.created']);
      assert.equal(audits.rows[0]?.resource_type, 'account_group');
    });

    await t.test('非法名称、空平台与目录外平台全部拒绝', async () => {
      const emptyName = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, { name: '  ', platforms: ['sohu'] });
      assert.equal(emptyName.statusCode, 400);
      assert.equal(emptyName.json().error, 'INVALID_GROUP_NAME');
      const noPlatforms = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, { name: '无平台', platforms: [] });
      assert.equal(noPlatforms.statusCode, 400);
      assert.equal(noPlatforms.json().error, 'INVALID_PLATFORMS');
      const unknown = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, { name: '未知平台', platforms: ['not-a-platform'] });
      assert.equal(unknown.statusCode, 400);
      assert.equal(unknown.json().error, 'INVALID_PLATFORMS');
    });

    await t.test('同客户同名（不区分大小写）账号组冲突', async () => {
      const duplicate = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, { name: '主账号组', platforms: ['zhihu'] });
      assert.equal(duplicate.statusCode, 409);
      assert.equal(duplicate.json().error, 'GROUP_NAME_EXISTS');
    });

    await t.test('未授权同事看不到也不能管理该客户账号组', async () => {
      const list = await request(app, 'GET', `/api/v1/tenants/${tenantId}/account-groups`, other);
      assert.equal(list.statusCode, 404);
      const create = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, other, { name: '越权组', platforms: ['sohu'] });
      assert.equal(create.statusCode, 404);
      const archive = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups/${groupId}/archive`, other);
      assert.equal(archive.statusCode, 404);
    });

    await t.test('管理员可管理同事客户的账号组', async () => {
      const list = await request(app, 'GET', `/api/v1/tenants/${tenantId}/account-groups`, admin);
      assert.equal(list.statusCode, 200);
      assert.equal(list.json().items.length, 1);
      const created = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, admin, { name: '管理员备用组', platforms: ['zhihu', 'netease'] });
      assert.equal(created.statusCode, 201, created.body);
    });

    await t.test('修改名称与平台、空补丁拒绝', async () => {
      const updated = await request(app, 'PATCH', `/api/v1/tenants/${tenantId}/account-groups/${groupId}`, member, {
        name: '主账号组A', platforms: ['sohu', 'csdn', 'zhihu'],
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(updated.json().item.name, '主账号组A');
      assert.deepEqual(updated.json().item.platforms, ['sohu', 'csdn', 'zhihu']);
      const empty = await request(app, 'PATCH', `/api/v1/tenants/${tenantId}/account-groups/${groupId}`, member, {});
      assert.equal(empty.statusCode, 400);
      assert.equal(empty.json().error, 'EMPTY_PATCH');
    });

    await t.test('归档后不可修改、同名可重建、审计齐全', async () => {
      const archived = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups/${groupId}/archive`, member);
      assert.equal(archived.statusCode, 200, archived.body);
      const update = await request(app, 'PATCH', `/api/v1/tenants/${tenantId}/account-groups/${groupId}`, member, { name: '改归档' });
      assert.equal(update.statusCode, 409);
      assert.equal(update.json().error, 'GROUP_ARCHIVED');
      const again = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups/${groupId}/archive`, member);
      assert.equal(again.statusCode, 409);
      const recreated = await request(app, 'POST', `/api/v1/tenants/${tenantId}/account-groups`, member, { name: '主账号组A', platforms: ['weibo'] });
      assert.equal(recreated.statusCode, 201, recreated.body);
      const list = await request(app, 'GET', `/api/v1/tenants/${tenantId}/account-groups`, member);
      const statuses = list.json().items.map((item: { status: string }) => item.status).sort();
      assert.deepEqual(statuses, ['ACTIVE', 'ACTIVE', 'ARCHIVED']);
      const audits = await database.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE resource_id = $1 ORDER BY occurred_at", [groupId],
      );
      assert.deepEqual(audits.rows.map((row) => row.action), ['account_group.created', 'account_group.updated', 'account_group.archived']);
    });
  } finally {
    if (app) await app.close();
    await pglite.close();
    await rm(directory, { recursive: true, force: true });
  }
});