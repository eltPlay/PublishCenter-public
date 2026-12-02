import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';

const workspaceRoot = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const temporary = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-hub-smoke-'));
const password = randomBytes(18).toString('base64url');
const usersFile = path.join(temporary, 'users.json');
await writeFile(usersFile, JSON.stringify({ users: [{
  id: 'smoke-admin', login: 'smoke-admin', display_name: '联调管理员', role: 'ADMIN',
  tenant_ids: ['*'], password_hash: await hashPassword(password), disabled: false,
}] }), 'utf8');
const app = await buildApp({
  readModelPath: path.join(workspaceRoot, '临时文件', 'phase1-hub', 'read-model.json'),
  usersFile,
  webDist: path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url))),
  allowedOrigins: [],
});
try {
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  const health = await fetch(`${base}/api/v1/health`);
  assert.equal(health.status, 200);
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /发布中心/);
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'smoke-admin', password }),
  });
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(session);
  const overviewResponse = await fetch(`${base}/api/v1/overview`, { headers: { cookie: session! } });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json() as { jobs: { total: number }; tenants: { total: number } };
  assert.ok(overview.jobs.total > 0);
  console.log(JSON.stringify({ ok: true, health: health.status, home: home.status, jobs: overview.jobs.total, tenants: overview.tenants.total, persistent_service: false }, null, 2));
} finally {
  await app.close();
  await rm(temporary, { recursive: true, force: true });
}
