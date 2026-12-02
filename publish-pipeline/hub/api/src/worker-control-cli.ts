import { PgDatabase } from './database.js';
import { WorkerControl } from './worker-control.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

function required(name: string): string {
  const value = argument(name);
  if (!value) throw new Error(`必须提供 ${name}`);
  return value;
}

const url = process.env.HUB_DATABASE_URL;
if (!url) throw new Error('必须设置 HUB_DATABASE_URL；不会使用默认数据库或默认口令');
const command = process.argv[2];
const database = new PgDatabase(url);
const control = new WorkerControl(database);
try {
  if (command === 'approve') {
    const result = await control.approveEnrollment({
      tokenHash: required('--hash'),
      label: required('--label'),
      maxConcurrency: Number(argument('--max-concurrency') ?? 1),
      ttlMinutes: Number(argument('--ttl-minutes') ?? 60),
    });
    console.log(JSON.stringify({ ok: true, enrollment: result, secret_printed: false }, null, 2));
  } else if (command === 'synthetic-setup') {
    console.log(JSON.stringify({ ok: true, ...(await control.ensureSyntheticTenant()) }, null, 2));
  } else if (command === 'tenant_a-setup') {
    console.log(JSON.stringify({ ok: true, ...(await control.ensureTenantANetworkTenant()), real_publishing: false }, null, 2));
  } else if (command === 'tenant_a-bind') {
    console.log(JSON.stringify({ ok: true, ...(await control.bindTenantAHomeWorker(required('--worker'))) }, null, 2));
  } else if (command === 'enqueue-tenant_a-shunqi-dry-run') {
    if (argument('--confirm-no-submit') !== 'PROBE_ONLY') throw new Error('必须显式提供 --confirm-no-submit PROBE_ONLY');
    const result = await control.enqueueLegacyShunqiDryRun({
      targetWorkerId: required('--target'),
      ...(argument('--available-at') ? { availableAt: argument('--available-at')! } : {}),
      maxAttempts: Number(argument('--max-attempts') ?? 1),
    });
    console.log(JSON.stringify({ ok: true, job: result, real_publishing: false, save_draft: false }, null, 2));
  } else if (command === 'enqueue') {
    const result = await control.enqueueSynthetic({
      tenantId: argument('--tenant') ?? 'tenant-phase3-synthetic',
      groupKey: required('--group'),
      targetWorkerId: argument('--target'),
      title: argument('--title') ?? 'Phase 3 合成文档',
      message: required('--message'),
      ...(argument('--available-at') ? { availableAt: argument('--available-at')! } : {}),
      maxAttempts: Number(argument('--max-attempts') ?? 2),
    });
    console.log(JSON.stringify({ ok: true, job: result }, null, 2));
  } else if (command === 'reap') {
    console.log(JSON.stringify({ ok: true, ...(await control.reapExpiredLeases()) }, null, 2));
  } else if (command === 'list') {
    console.log(JSON.stringify({ ok: true, items: await control.listJobs(Number(argument('--limit') ?? 100)) }, null, 2));
  } else if (command === 'revoke') {
    console.log(JSON.stringify(await control.revokeWorker(required('--worker')), null, 2));
  } else {
    throw new Error('命令：approve | synthetic-setup | tenant_a-setup | tenant_a-bind | enqueue-tenant_a-shunqi-dry-run | enqueue | reap | list | revoke');
  }
} finally {
  control.close();
  await database.close();
}
