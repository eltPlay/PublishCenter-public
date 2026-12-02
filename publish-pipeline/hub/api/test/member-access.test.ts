import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { importReadModel } from '../src/database-import.js';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { fixtureModel } from './helpers.js';
import { PGliteDatabase } from './pglite-database.js';

const ORIGIN = 'https://hub.example.test';
const ADMIN_PASSWORD = 'REDACTED';
const TEMP_A = 'member-a-temporary-password';
const TEMP_B = 'member-b-temporary-password';
const PASSWORD_A = 'member-a-private-password';
const PASSWORD_B = 'member-b-private-password';
const RESET_B = 'member-b-reset-password';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

async function request(
  app: FastifyInstance,
  method: Method,
  url: string,
  options: { cookie?: string; payload?: Record<string, unknown>; origin?: string } = {},
) {
  return app.inject({
    method,
    url,
    headers: {
      ...(options.origin === null ? {} : { origin: options.origin ?? ORIGIN }),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.payload ? { payload: options.payload } : {}),
  });
}

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

async function login(app: FastifyInstance, loginName: string, password: string) {
  const response = await request(app, 'POST', '/api/v1/auth/login', {
    payload: { login: loginName, password },
  });
  assert.equal(response.statusCode, 200, response.body);
  return { cookie: sessionCookie(response), user: response.json().user as { id: string; must_change_password: boolean; role: string } };
}

async function changePassword(app: FastifyInstance, cookie: string, currentPassword: string, newPassword: string) {
  const response = await request(app, 'POST', '/api/v1/auth/change-password', {
    cookie,
    payload: { currentPassword, newPassword },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().user.must_change_password, false);
}

test('ADMIN／MEMBER 双角色、首登改密、客户归属授权和服务端负向隔离', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    await createDatabaseUser(database, {
      login: 'access-admin', displayName: '权限管理员', role: 'ADMIN', tenantIds: ['*'], password: ADMIN_PASSWORD,
    });
    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    const admin = await login(app, 'access-admin', ADMIN_PASSWORD);
    assert.equal(admin.user.role, 'ADMIN');

    let memberA = await login(app, 'member-a', TEMP_A).catch(() => null);
    assert.equal(memberA, null);

    const createdA = await request(app, 'POST', '/api/v1/users', {
      cookie: admin.cookie,
      payload: { login: 'member-a', displayName: '业务员甲', role: 'MEMBER', password: TEMP_A },
    });
    const createdB = await request(app, 'POST', '/api/v1/users', {
      cookie: admin.cookie,
      payload: { login: 'member-b', displayName: '业务员乙', role: 'MEMBER', password: TEMP_B },
    });
    assert.equal(createdA.statusCode, 201, createdA.body);
    assert.equal(createdB.statusCode, 201, createdB.body);
    assert.equal(createdA.json().item.must_change_password, true);
    assert.equal('password_hash' in createdA.json().item, false);
    assert.equal(JSON.stringify(createdA.json()).includes(TEMP_A), false);
    const memberAId = createdA.json().item.id as string;
    const memberBId = createdB.json().item.id as string;

    await t.test('首次登录只允许读取身份和改密，改密撤销该用户其他会话', async () => {
      memberA = await login(app!, 'member-a', TEMP_A);
      const secondSession = await login(app!, 'member-a', TEMP_A);
      assert.equal(memberA.user.must_change_password, true);
      assert.equal((await request(app!, 'GET', '/api/v1/auth/me', { cookie: memberA.cookie })).statusCode, 200);
      const gated = await request(app!, 'GET', '/api/v1/tenants', { cookie: memberA.cookie });
      assert.equal(gated.statusCode, 403);
      assert.equal(gated.json().error, 'PASSWORD_CHANGE_REQUIRED');
      assert.equal((await request(app!, 'POST', '/api/v1/auth/change-password', {
        cookie: memberA.cookie, payload: { currentPassword: 'REDACTED', newPassword: PASSWORD_A },
      })).statusCode, 400);
      await changePassword(app!, memberA.cookie, TEMP_A, PASSWORD_A);
      assert.equal((await request(app!, 'GET', '/api/v1/auth/me', { cookie: secondSession.cookie })).statusCode, 401);
      assert.equal((await request(app!, 'POST', '/api/v1/auth/login', {
        payload: { login: 'member-a', password: TEMP_A },
      })).statusCode, 401);
      const memberB = await login(app!, 'member-b', TEMP_B);
      await changePassword(app!, memberB.cookie, TEMP_B, PASSWORD_B);
    });

    const memberB = await login(app, 'member-b', PASSWORD_B);
    let customerId = '';

    await t.test('普通用户自助新增客户，创建者和管理员可见，其他用户不可探测', async () => {
      const deniedByOrigin = await request(app!, 'POST', '/api/v1/tenants', {
        cookie: memberA!.cookie, payload: { displayName: '不应创建' }, origin: 'https://attacker.invalid',
      });
      assert.equal(deniedByOrigin.statusCode, 403);
      const created = await request(app!, 'POST', '/api/v1/tenants', {
        cookie: memberA!.cookie, payload: { displayName: '示例企业客户' },
      });
      assert.equal(created.statusCode, 201, created.body);
      const customer = created.json().item;
      customerId = customer.id;
      assert.equal(customer.customer_source, 'NEW');
      assert.equal(customer.customer_status, 'ACTIVE');
      assert.equal(customer.owner_user_id, memberAId);
      assert.equal(customer.owner_display_name, '业务员甲');

      const ownList = await request(app!, 'GET', '/api/v1/tenants', { cookie: memberA!.cookie });
      assert.deepEqual(ownList.json().items.map((item: { id: string }) => item.id), [customerId]);
      const otherList = await request(app!, 'GET', '/api/v1/tenants', { cookie: memberB.cookie });
      assert.deepEqual(otherList.json().items, []);
      const adminList = await request(app!, 'GET', '/api/v1/tenants', { cookie: admin.cookie });
      assert.equal(adminList.json().items.length, 3);

      const hidden = await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: memberB.cookie });
      const missing = await request(app!, 'GET', '/api/v1/tenants/customer-does-not-exist', { cookie: memberB.cookie });
      assert.equal(hidden.statusCode, 404);
      assert.deepEqual(hidden.json(), missing.json());
      const crossJobs = await request(app!, 'GET', `/api/v1/jobs?tenant_id=${customerId}`, { cookie: memberB.cookie });
      assert.equal(crossJobs.statusCode, 403);
      const ownJobs = await request(app!, 'GET', `/api/v1/jobs?tenant_id=${customerId}`, { cookie: memberA!.cookie });
      assert.equal(ownJobs.statusCode, 200);
      assert.equal(ownJobs.json().total, 0);
      assert.equal((await request(app!, 'POST', '/api/v1/jobs', {
        cookie: memberA!.cookie, payload: { tenant_id: customerId },
      })).statusCode, 404);
    });

    await t.test('普通用户直接调用管理接口全部被拒，管理员授权后既有会话立即生效', async () => {
      const managementAttempts = await Promise.all([
        request(app!, 'GET', '/api/v1/users', { cookie: memberA!.cookie }),
        request(app!, 'POST', '/api/v1/users', {
          cookie: memberA!.cookie,
          payload: { login: 'self-admin', displayName: '越权', role: 'ADMIN', password: 'REDACTED' },
        }),
        request(app!, 'GET', '/api/v1/workers', { cookie: memberA!.cookie }),
        request(app!, 'GET', '/api/v1/reconciliation', { cookie: memberA!.cookie }),
        request(app!, 'GET', '/api/v1/audit-logs', { cookie: memberA!.cookie }),
        request(app!, 'GET', `/api/v1/tenants/${customerId}/memberships`, { cookie: memberA!.cookie }),
        request(app!, 'PUT', `/api/v1/tenants/${customerId}/memberships`, {
          cookie: memberA!.cookie, payload: { userId: memberAId },
        }),
        request(app!, 'PUT', '/api/v1/worker-bindings', {
          cookie: memberA!.cookie,
          payload: { tenantId: customerId, groupKey: '*', workerId: 'worker-not-real', capabilities: ['synthetic.echo'] },
        }),
        request(app!, 'POST', '/api/v1/execution-jobs/synthetic', {
          cookie: memberA!.cookie, payload: { targetWorkerId: 'worker-not-real', message: 'must-not-run' },
        }),
      ]);
      assert.ok(managementAttempts.every((response) => response.statusCode === 403));
      // 执行记录对成员开放但仅本人发起的任务（此处成员尚无任务）
      const memberExec = await request(app!, 'GET', '/api/v1/execution-jobs', { cookie: memberA!.cookie });
      assert.equal(memberExec.statusCode, 200);
      assert.deepEqual(memberExec.json().items, []);

      const granted = await request(app!, 'PUT', `/api/v1/tenants/${customerId}/memberships`, {
        cookie: admin.cookie, payload: { userId: memberBId },
      });
      assert.equal(granted.statusCode, 200, granted.body);
      const visible = await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: memberB.cookie });
      assert.equal(visible.statusCode, 200);
      const renamed = await request(app!, 'PATCH', `/api/v1/tenants/${customerId}`, {
        cookie: memberB.cookie, payload: { displayName: '示例企业客户（已授权协作）' },
      });
      assert.equal(renamed.statusCode, 200);
      assert.equal(renamed.json().item.display_name, '示例企业客户（已授权协作）');
      const memberships = await request(app!, 'GET', `/api/v1/tenants/${customerId}/memberships`, { cookie: admin.cookie });
      assert.deepEqual(memberships.json().items.map((item: { user_id: string }) => item.user_id), [memberBId]);
    });

    await t.test('管理员重置密码和撤销授权即时生效，归档保留记录但停止成员访问', async () => {
      const reset = await request(app!, 'POST', `/api/v1/users/${memberBId}/reset-password`, {
        cookie: admin.cookie, payload: { newPassword: RESET_B },
      });
      assert.equal(reset.statusCode, 200);
      assert.equal((await request(app!, 'GET', '/api/v1/auth/me', { cookie: memberB.cookie })).statusCode, 401);
      assert.equal((await request(app!, 'POST', '/api/v1/auth/login', {
        payload: { login: 'member-b', password: PASSWORD_B },
      })).statusCode, 401);
      const resetSession = await login(app!, 'member-b', RESET_B);
      assert.equal(resetSession.user.must_change_password, true);
      await changePassword(app!, resetSession.cookie, RESET_B, PASSWORD_B);
      assert.equal((await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: resetSession.cookie })).statusCode, 200);

      const revoked = await request(app!, 'DELETE', `/api/v1/tenants/${customerId}/memberships/${memberBId}`, {
        cookie: admin.cookie,
      });
      assert.equal(revoked.statusCode, 200);
      assert.equal((await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: resetSession.cookie })).statusCode, 404);
      const archiveByMember = await request(app!, 'POST', `/api/v1/tenants/${customerId}/archive`, { cookie: memberA!.cookie });
      assert.equal(archiveByMember.statusCode, 403);
      assert.equal((await request(app!, 'POST', `/api/v1/tenants/${customerId}/archive`, { cookie: admin.cookie })).statusCode, 200);
      assert.equal((await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: memberA!.cookie })).statusCode, 404);
      const adminArchived = await request(app!, 'GET', `/api/v1/tenants/${customerId}`, { cookie: admin.cookie });
      assert.equal(adminArchived.statusCode, 200);
      assert.equal(adminArchived.json().item.customer_status, 'ARCHIVED');
    });

    await t.test('停用用户撤销会话，敏感操作完整留痕且真实发布仍关闭', async () => {
      assert.equal((await request(app!, 'POST', `/api/v1/users/${memberAId}/disable`, { cookie: admin.cookie })).statusCode, 200);
      assert.equal((await request(app!, 'GET', '/api/v1/auth/me', { cookie: memberA!.cookie })).statusCode, 401);
      assert.equal((await request(app!, 'POST', '/api/v1/auth/login', {
        payload: { login: 'member-a', password: PASSWORD_A },
      })).statusCode, 401);
      const audit = await request(app!, 'GET', '/api/v1/audit-logs?limit=100', { cookie: admin.cookie });
      const actions = new Set(audit.json().items.map((item: { action: string }) => item.action));
      for (const action of [
        'user.created', 'user.disabled', 'user.password.reset', 'auth.password.changed',
        'customer.created', 'customer.renamed', 'customer.archived',
        'customer.membership.granted', 'customer.membership.revoked',
      ]) assert.ok(actions.has(action), action);
      const health = await request(app!, 'GET', '/api/v1/health');
      assert.equal(health.json().production_publishing, false);
      assert.equal(health.json().business_read_only, true);
      assert.equal(JSON.stringify(audit.json()).includes(PASSWORD_A), false);
      assert.equal(JSON.stringify(audit.json()).includes(PASSWORD_B), false);
    });
  } finally {
    if (app) await app.close();
    await database.close();
  }
});
