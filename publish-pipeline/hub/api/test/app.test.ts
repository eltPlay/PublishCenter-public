import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.js';
import { ADMIN_PASSWORD, apiFixture, VIEWER_PASSWORD } from './helpers.js';

function cookie(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

test('Phase 1 API 登录、RBAC 与只读边界', async (t) => {
  const fixture = await apiFixture();
  const app = await buildApp({
    readModelPath: fixture.readModelPath,
    usersFile: fixture.usersFile,
    allowedOrigins: ['http://127.0.0.1:5173'],
  });
  t.after(async () => {
    await app.close();
    await fixture.cleanup();
  });

  const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().read_only, true);

  const anonymous = await app.inject({ method: 'GET', url: '/api/v1/tenants' });
  assert.equal(anonymous.statusCode, 401);

  const wrong = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'admin', password: 'REDACTED' } });
  assert.equal(wrong.statusCode, 401);

  const rejectedOrigin = await app.inject({
    method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'https://attacker.invalid' }, payload: { login: 'admin', password: ADMIN_PASSWORD },
  });
  assert.equal(rejectedOrigin.statusCode, 403);

  const adminLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'admin', password: ADMIN_PASSWORD } });
  assert.equal(adminLogin.statusCode, 200);
  assert.equal('password_hash' in adminLogin.json().user, false);
  const adminCookie = cookie(adminLogin);

  const adminTenants = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { cookie: adminCookie } });
  assert.equal(adminTenants.statusCode, 200);
  assert.equal(adminTenants.json().items.length, 2);

  const adminWorkers = await app.inject({ method: 'GET', url: '/api/v1/workers', headers: { cookie: adminCookie } });
  assert.equal(adminWorkers.statusCode, 200);
  assert.equal(adminWorkers.json().items[0].state, 'UNKNOWN');

  const reconciliation = await app.inject({ method: 'GET', url: '/api/v1/reconciliation', headers: { cookie: adminCookie } });
  assert.equal(reconciliation.statusCode, 200);
  assert.equal(reconciliation.json().source, undefined);
  assert.equal(typeof reconciliation.json().source_hashes.progress_sha256, 'string');

  const viewerLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'viewer', password: VIEWER_PASSWORD } });
  assert.equal(viewerLogin.statusCode, 200);
  const viewerCookie = cookie(viewerLogin);

  const viewerTenants = await app.inject({ method: 'GET', url: '/api/v1/tenants', headers: { cookie: viewerCookie } });
  assert.deepEqual(viewerTenants.json().items.map((item: { id: string }) => item.id), ['tenant-a']);

  const viewerJobs = await app.inject({ method: 'GET', url: '/api/v1/jobs', headers: { cookie: viewerCookie } });
  assert.equal(viewerJobs.json().total, 1);
  assert.equal(viewerJobs.json().items[0].title, '企业A标题');

  const crossTenant = await app.inject({ method: 'GET', url: '/api/v1/jobs?tenant_id=tenant-b', headers: { cookie: viewerCookie } });
  assert.equal(crossTenant.statusCode, 403);

  const viewerDeliveries = await app.inject({ method: 'GET', url: '/api/v1/delivery-items', headers: { cookie: viewerCookie } });
  assert.equal(viewerDeliveries.json().total, 1);
  assert.equal(viewerDeliveries.json().items[0].url, 'https://example.test/a');

  const viewerWorkers = await app.inject({ method: 'GET', url: '/api/v1/workers', headers: { cookie: viewerCookie } });
  assert.equal(viewerWorkers.statusCode, 403);

  const viewerOverview = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: { cookie: viewerCookie } });
  assert.equal(viewerOverview.json().jobs.total, 1);
  assert.equal(viewerOverview.json().workers.total, null);
  assert.equal(viewerOverview.json().recent_events.length, 1);

  const writeAttempt = await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: { cookie: adminCookie }, payload: {} });
  assert.equal(writeAttempt.statusCode, 404);

  const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie: viewerCookie } });
  assert.equal(logout.statusCode, 200);
  const afterLogout = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: viewerCookie } });
  assert.equal(afterLogout.statusCode, 401);
});
