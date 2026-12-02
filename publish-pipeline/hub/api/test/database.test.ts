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
const VIEWER_PASSWORD = 'REDACTED';

async function request(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  origin?: string,
  payload?: Record<string, unknown>,
  cookie?: string,
) {
  return app.inject({
    method,
    url,
    headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}) },
    ...(payload ? { payload } : {}),
  });
}

test('Phase 2 PostgreSQL 导入、RBAC、持久会话、共享限流与审计', async (t) => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    const model = fixtureModel();
    assert.ok(model.tenants.length >= 2);
    await migrateDatabase(database);
    const firstImport = await importReadModel(database, model);
    assert.equal(firstImport.report.intents, model.intents.length);
    await createDatabaseUser(database, {
      login: 'db-admin', displayName: '数据库管理员', role: 'ADMIN', tenantIds: ['*'], password: ADMIN_PASSWORD,
    });
    await createDatabaseUser(database, {
      login: 'db-viewer', displayName: '租户查看者', role: 'VIEWER', tenantIds: [model.tenants[0]!.id], password: VIEWER_PASSWORD,
    });
    await createDatabaseUser(database, {
      login: 'db-limited', displayName: '限流测试', role: 'VIEWER', tenantIds: [model.tenants[0]!.id], password: VIEWER_PASSWORD,
    });

    await t.test('重复导入不复制记录，也不覆盖人工评审、Worker 或交付复核状态', async () => {
      const tenant = model.tenants[0]!;
      const worker = model.workers[0]!;
      await database.query(
        "UPDATE tenants SET environment = 'PRODUCTION', review_status = 'REVIEWED', home_worker_id = $1 WHERE id = $2",
        [worker.id, tenant.id],
      );
      await database.query("UPDATE workers SET state = 'ONLINE', max_concurrency = 2, last_heartbeat_at = now() WHERE id = $1", [worker.id]);
      await database.query('UPDATE delivery_items SET visitor_visible = true, verified_at = now() WHERE id = $1', [model.deliveries[0]!.id]);
      await importReadModel(database, model);
      const intents = await database.query<{ count: string }>('SELECT COUNT(*) AS count FROM publish_intents');
      assert.equal(Number(intents.rows[0]!.count), model.intents.length);
      const imports = await database.query<{ count: string }>('SELECT COUNT(*) AS count FROM import_runs');
      assert.equal(Number(imports.rows[0]!.count), 1);
      const preserved = await database.query<{ environment: string; review_status: string; home_worker_id: string }>(
        'SELECT environment, review_status, home_worker_id FROM tenants WHERE id = $1', [tenant.id],
      );
      assert.deepEqual(preserved.rows[0], { environment: 'PRODUCTION', review_status: 'REVIEWED', home_worker_id: worker.id });
      const preservedWorker = await database.query<{ state: string; max_concurrency: number }>('SELECT state, max_concurrency FROM workers WHERE id = $1', [worker.id]);
      assert.deepEqual(preservedWorker.rows[0], { state: 'ONLINE', max_concurrency: 2 });
      const delivery = await database.query<{ visitor_visible: boolean; verified_at: unknown }>(
        'SELECT visitor_visible, verified_at FROM delivery_items WHERE id = $1', [model.deliveries[0]!.id],
      );
      assert.equal(delivery.rows[0]!.visitor_visible, true);
      assert.ok(delivery.rows[0]!.verified_at);
    });

    const login = async (target: FastifyInstance, user: string, password: string): Promise<string> => {
      const response = await request(target, 'POST', '/api/v1/auth/login', ORIGIN, { login: user, password });
      assert.equal(response.statusCode, 200);
      const cookie = response.headers['set-cookie'];
      return (Array.isArray(cookie) ? cookie[0] : cookie)!.split(';')[0]!;
    };

    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    let adminCookie = '';
    let viewerCookie = '';
    await t.test('两个用户同时登录和查询，SQL 租户过滤与管理员接口隔离有效', async () => {
      [adminCookie, viewerCookie] = await Promise.all([
        login(app!, 'db-admin', ADMIN_PASSWORD),
        login(app!, 'db-viewer', VIEWER_PASSWORD),
      ]);
      const [adminJobs, viewerJobs, forbidden] = await Promise.all([
        request(app!, 'GET', '/api/v1/jobs?limit=100', ORIGIN, undefined, adminCookie),
        request(app!, 'GET', '/api/v1/jobs?limit=100', ORIGIN, undefined, viewerCookie),
        request(app!, 'GET', `/api/v1/jobs?tenant_id=${model.tenants[1]!.id}`, ORIGIN, undefined, viewerCookie),
      ]);
      assert.equal(adminJobs.statusCode, 200);
      assert.equal(viewerJobs.statusCode, 200);
      assert.ok(viewerJobs.json().items.length > 0);
      assert.ok(viewerJobs.json().items.every((item: { tenant_id: string }) => item.tenant_id === model.tenants[0]!.id));
      assert.equal(forbidden.statusCode, 403);
      assert.equal((await request(app!, 'GET', '/api/v1/workers', ORIGIN, undefined, viewerCookie)).statusCode, 403);
      assert.equal((await request(app!, 'GET', '/api/v1/reconciliation', ORIGIN, undefined, adminCookie)).statusCode, 200);
      const health = await request(app!, 'GET', '/api/v1/health');
      assert.equal(health.json().storage, 'postgresql');
      assert.equal(health.json().phase, 'phase3-worker-synthetic-isolated');
      assert.equal(health.json().read_only, false);
      assert.equal(health.json().business_read_only, true);
      assert.equal(health.json().production_publishing, false);
      const overview = await request(app!, 'GET', '/api/v1/overview', ORIGIN, undefined, adminCookie);
      assert.equal(overview.statusCode, 200);
      assert.equal(overview.json().deliveries.total, 2);
      assert.equal(overview.json().deliveries.visitor_recheck_pending, 1);
      assert.equal(overview.json().workers.total, 1);
      assert.equal(overview.json().workers.state, 'ONLINE');
    });

    await t.test('API 重启后会话继续有效，退出后立即撤销且数据库只保存令牌哈希', async () => {
      await app!.close();
      app = await buildApp({ database, allowedOrigins: [ORIGIN] });
      const me = await request(app, 'GET', '/api/v1/auth/me', ORIGIN, undefined, viewerCookie);
      assert.equal(me.statusCode, 200);
      assert.equal(me.json().user.login, 'db-viewer');
      const rawToken = viewerCookie.slice('pc_hub_session='.length);
      const sessions = await database.query<{ session_hash: string }>('SELECT session_hash FROM hub_sessions');
      assert.ok(sessions.rows.length >= 2);
      assert.ok(sessions.rows.every((session) => /^[0-9a-f]{64}$/.test(session.session_hash)));
      assert.ok(sessions.rows.every((session) => session.session_hash !== rawToken));
      assert.equal((await request(app, 'POST', '/api/v1/auth/logout', ORIGIN, {}, viewerCookie)).statusCode, 200);
      assert.equal((await request(app, 'GET', '/api/v1/auth/me', ORIGIN, undefined, viewerCookie)).statusCode, 401);
      viewerCookie = await login(app, 'db-viewer', VIEWER_PASSWORD);
    });

    await t.test('登录失败窗口跨 API 实例共享', async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const failed = await request(app!, 'POST', '/api/v1/auth/login', ORIGIN, { login: 'db-limited', password: 'REDACTED' });
        assert.equal(failed.statusCode, 401);
      }
      await app!.close();
      app = await buildApp({ database, allowedOrigins: [ORIGIN] });
      const limited = await request(app, 'POST', '/api/v1/auth/login', ORIGIN, { login: 'db-limited', password: VIEWER_PASSWORD });
      assert.equal(limited.statusCode, 429);
    });

    await t.test('审计只读接口记录登录、退出和导入，普通查看者不可见', async () => {
      const denied = await request(app!, 'GET', '/api/v1/audit-logs', ORIGIN, undefined, viewerCookie);
      assert.equal(denied.statusCode, 403);
      const audit = await request(app!, 'GET', '/api/v1/audit-logs?limit=100', ORIGIN, undefined, adminCookie);
      assert.equal(audit.statusCode, 200);
      const actions = new Set(audit.json().items.map((item: { action: string }) => item.action));
      assert.ok(actions.has('auth.login.succeeded'));
      assert.ok(actions.has('auth.login.failed'));
      assert.ok(actions.has('auth.logout'));
      assert.ok(actions.has('legacy.import.completed'));
      assert.equal((await request(app!, 'GET', '/api/v1/workers', ORIGIN, undefined, adminCookie)).statusCode, 200);
    });
  } finally {
    if (app) await app.close();
    await database.close();
  }
});

test('PostgreSQL 空库启动后创建用户无需重启，重启保留会话，删空用户立即收紧', async () => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    app = await buildApp({ database, allowedOrigins: [ORIGIN] });

    const initialHealth = await request(app, 'GET', '/api/v1/health');
    assert.equal(initialHealth.statusCode, 200);
    assert.equal(initialHealth.json().auth_configured, false);
    const beforeUser = await request(app, 'POST', '/api/v1/auth/login', ORIGIN, { login: 'late-admin', password: ADMIN_PASSWORD });
    assert.equal(beforeUser.statusCode, 503);
    assert.equal(beforeUser.json().error, 'AUTH_NOT_CONFIGURED');

    await createDatabaseUser(database, {
      login: 'late-admin', displayName: '后建管理员', role: 'ADMIN', tenantIds: ['*'], password: ADMIN_PASSWORD,
    });
    const configuredHealth = await request(app, 'GET', '/api/v1/health');
    assert.equal(configuredHealth.json().auth_configured, true);
    const login = await request(app, 'POST', '/api/v1/auth/login', ORIGIN, { login: 'late-admin', password: ADMIN_PASSWORD });
    assert.equal(login.statusCode, 200);
    const cookieHeader = login.headers['set-cookie'];
    const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)!.split(';')[0]!;

    await app.close();
    app = await buildApp({ database, allowedOrigins: [ORIGIN] });
    const restartedHealth = await request(app, 'GET', '/api/v1/health');
    assert.equal(restartedHealth.json().auth_configured, true);
    const me = await request(app, 'GET', '/api/v1/auth/me', ORIGIN, undefined, cookie);
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.login, 'late-admin');

    await database.query('DELETE FROM audit_logs');
    await database.query('DELETE FROM hub_users');
    const emptiedHealth = await request(app, 'GET', '/api/v1/health');
    assert.equal(emptiedHealth.json().auth_configured, false);
    const afterRemoval = await request(app, 'POST', '/api/v1/auth/login', ORIGIN, { login: 'late-admin', password: ADMIN_PASSWORD });
    assert.equal(afterRemoval.statusCode, 503);
    assert.equal(afterRemoval.json().error, 'AUTH_NOT_CONFIGURED');
    assert.equal((await request(app, 'GET', '/api/v1/auth/me', ORIGIN, undefined, cookie)).statusCode, 401);
  } finally {
    if (app) await app.close();
    await database.close();
  }
});
