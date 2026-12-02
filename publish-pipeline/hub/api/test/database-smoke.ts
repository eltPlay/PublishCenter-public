import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { PgDatabase } from '../src/database.js';
import { importReadModel } from '../src/database-import.js';
import { createDatabaseUser } from '../src/database-user.js';
import { migrateDatabase } from '../src/migrate.js';
import { fixtureModel } from './helpers.js';

const url = process.env.HUB_DATABASE_URL;
if (!url) throw new Error('必须设置 HUB_DATABASE_URL');
if (process.env.HUB_DATABASE_SMOKE !== '1') throw new Error('必须显式设置 HUB_DATABASE_SMOKE=1；本脚本会写入专用测试库');
const database = new PgDatabase(url);
let app: Awaited<ReturnType<typeof buildApp>> | null = null;
try {
  const identity = await database.query<{ database: string; version: string }>('SELECT current_database() AS database, version() AS version');
  assert.equal(identity.rows[0]?.database, 'publishcenter_hub_smoke', '真实数据库联调只能使用 publishcenter_hub_smoke');
  await migrateDatabase(database);
  const model = fixtureModel();
  const imported = await importReadModel(database, model);
  const suffix = randomBytes(5).toString('hex');
  const password = randomBytes(18).toString('base64url');
  const adminLogin = `smoke-admin-${suffix}`;
  const viewerLogin = `smoke-viewer-${suffix}`;
  await createDatabaseUser(database, { login: adminLogin, displayName: '联调管理员', role: 'ADMIN', tenantIds: ['*'], password });
  await createDatabaseUser(database, { login: viewerLogin, displayName: '联调查看者', role: 'VIEWER', tenantIds: ['tenant-a'], password });
  const webDist = path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
  const options = { database, webDist, allowedOrigins: [] as string[] };
  app = await buildApp(options);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const login = async (user: string): Promise<string> => {
    const response = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: user, password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0]!;
  };
  const [adminCookie, viewerCookie] = await Promise.all([login(adminLogin), login(viewerLogin)]);
  const [adminJobs, viewerJobs, crossTenant, home] = await Promise.all([
    fetch(`${base}/api/v1/jobs`, { headers: { cookie: adminCookie } }),
    fetch(`${base}/api/v1/jobs`, { headers: { cookie: viewerCookie } }),
    fetch(`${base}/api/v1/jobs?tenant_id=tenant-b`, { headers: { cookie: viewerCookie } }),
    fetch(base),
  ]);
  assert.equal(adminJobs.status, 200);
  assert.equal((await adminJobs.json() as { total: number }).total, 2);
  assert.equal(viewerJobs.status, 200);
  assert.equal((await viewerJobs.json() as { total: number }).total, 1);
  assert.equal(crossTenant.status, 403);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /发布中心/);
  await app.close();
  app = await buildApp(options);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const restartedAddress = app.server.address() as AddressInfo;
  const restartedBase = `http://127.0.0.1:${restartedAddress.port}`;
  const me = await fetch(`${restartedBase}/api/v1/auth/me`, { headers: { cookie: viewerCookie } });
  assert.equal(me.status, 200);
  const audit = await fetch(`${restartedBase}/api/v1/audit-logs?limit=100`, { headers: { cookie: adminCookie } });
  assert.equal(audit.status, 200);
  assert.ok((await audit.json() as { total: number }).total >= 3);
  const health = await fetch(`${restartedBase}/api/v1/health`);
  assert.equal(health.status, 200);
  console.log(JSON.stringify({
    ok: true,
    database: identity.rows[0]!.database,
    server_version: identity.rows[0]!.version,
    migrations: await migrateDatabase(database),
    import_id: imported.importId,
    concurrent_users: 2,
    viewer_jobs: 1,
    cross_tenant_status: 403,
    session_survived_restart: true,
    home_status: 200,
    persistent_service: false,
  }, null, 2));
} finally {
  if (app) await app.close();
  await database.close();
}
