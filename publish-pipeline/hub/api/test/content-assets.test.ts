import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
import { EXECUTION_PACKAGE, EXECUTION_PACKAGE_SHA256, RULE_PACK_SHA256 } from '../../worker/src/execution-package.js';
import { executeContentValidation } from '../../worker/src/content-gates.js';
import { WorkerAgent } from '../../worker/src/agent.js';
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

async function request(app: FastifyInstance | null, method: 'GET' | 'POST', url: string, cookie?: string, payload?: Record<string, unknown>) {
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

test('内容资产、版本去重、服务端隔离与 Worker 只读门禁闭环', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-content-assets-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    await createDatabaseUser(database, { login: 'content-admin', displayName: '内容管理员', role: 'ADMIN', tenantIds: ['*'], password: PASSWORD });
    await createDatabaseUser(database, { login: 'content-member', displayName: '内容同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    await createDatabaseUser(database, { login: 'content-other', displayName: '另一同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    const control = new WorkerControl(database);
    app = await buildApp({ database, workerControl: control, allowedOrigins: [ORIGIN] });
    const member = await login(app, 'content-member');
    const other = await login(app, 'content-other');
    const customer = await request(app, 'POST', '/api/v1/tenants', member, { displayName: '内容资产测试客户' });
    assert.equal(customer.statusCode, 201, customer.body);
    const tenantId = customer.json().item.id as string;

    let assetId = '';
    await t.test('粘贴与上传进入同一资产库，重复正文不会重复建档', async () => {
      const content = '# 第一篇测试文章\n\n这是用于只读门禁验收的正文。';
      const pasted = await request(app, 'POST', '/api/v1/content-assets/paste', member, { tenantId, title: '粘贴文章', content });
      assert.equal(pasted.statusCode, 201, pasted.body);
      assert.equal(pasted.json().duplicate, false);
      assert.equal(pasted.json().item.source, 'PASTE');
      assert.equal(pasted.json().item.current_revision.revision_number, 1);
      assetId = pasted.json().item.id;
      const duplicate = await request(app, 'POST', '/api/v1/content-assets/paste', member, { tenantId, title: '另一个标题', content });
      assert.equal(duplicate.statusCode, 200);
      assert.equal(duplicate.json().duplicate, true);
      assert.equal(duplicate.json().item.id, assetId);

      const uploadContent = '# 上传文章\n\n这是另一份 UTF-8 Markdown 正文。';
      const uploaded = await request(app, 'POST', '/api/v1/content-assets/upload', member, {
        tenantId,
        title: '上传文章',
        filename: 'article.md',
        contentBase64: Buffer.from(uploadContent, 'utf8').toString('base64'),
      });
      assert.equal(uploaded.statusCode, 201, uploaded.body);
      assert.equal(uploaded.json().item.source, 'UPLOAD');
      assert.equal(uploaded.json().item.asset_type, 'DOCUMENT');
      assert.equal(uploaded.json().item.current_revision.original_filename, 'article.md');
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      assert.equal(list.json().total, 2);
      assert.equal(JSON.stringify(list.json()).includes(uploadContent), false, '列表不应返回正文');

      const invalidUtf8 = await request(app, 'POST', '/api/v1/content-assets/upload', member, {
        tenantId, title: '坏编码', filename: 'bad.txt', contentBase64: Buffer.from([0xff, 0xfe, 0xfd]).toString('base64'),
      });
      assert.equal(invalidUtf8.statusCode, 400);
      assert.equal(invalidUtf8.json().error, 'UPLOAD_NOT_UTF8');
      const executable = await request(app, 'POST', '/api/v1/content-assets/upload', member, {
        tenantId, title: '不支持', filename: 'payload.exe', contentBase64: Buffer.from('not-an-upload').toString('base64'),
      });
      assert.equal(executable.statusCode, 400);
      const privateKey = await request(app, 'POST', '/api/v1/content-assets/paste', member, {
        tenantId, title: '私钥', content: ['-----BEGIN PRIVATE KEY-----', 'must-not-persist', '-----END PRIVATE KEY-----'].join('\n'),
      });
      assert.equal(privateKey.statusCode, 400);
      assert.equal(privateKey.json().error, 'SENSITIVE_MATERIAL_REJECTED');
      const nul = await request(app, 'POST', '/api/v1/content-assets/paste', member, {
        tenantId, title: 'NUL 字符', content: '不能入库的字符：\u0000。',
      });
      assert.equal(nul.statusCode, 400);
      assert.equal(nul.json().error, 'NUL_CONTENT_REJECTED');
    });

    await t.test('其他同事不能读取、列出或发起检查，客户编号不可探测', async () => {
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${assetId}`, other)).statusCode, 404);
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', other);
      assert.equal(list.json().total, 0);
      const crossCreate = await request(app, 'POST', '/api/v1/content-assets/paste', other, {
        tenantId, title: '越权', content: 'must-not-persist',
      });
      assert.equal(crossCreate.statusCode, 404);
      assert.equal((await request(app, 'POST', `/api/v1/content-assets/${assetId}/validate`, other, {})).statusCode, 404);
    });

    await t.test('没有客户执行电脑分配规则时不创建假待执行任务', async () => {
      const unavailable = await request(app, 'POST', `/api/v1/content-assets/${assetId}/validate`, member, {});
      assert.equal(unavailable.statusCode, 409);
      assert.equal(unavailable.json().error, 'CONTENT_VALIDATION_BINDING_REQUIRED');
      const jobs = await database.query<{ count: string }>("SELECT COUNT(*) AS count FROM execution_jobs WHERE job_type = 'content.validate'");
      assert.equal(Number(jobs.rows[0]!.count), 0);
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    const initialized = await WorkerAgent.init({
      stateFile: path.join(directory, 'worker.json'),
      hubUrl: `http://127.0.0.1:${address.port}`,
      label: 'content-validation-worker',
    });
    await control.approveEnrollment({ tokenHash: initialized.enrollmentHash, label: initialized.label });
    const context = { hostname: 'content-worker.test', capabilities: ['content.validate'], network: { trial: true } };
    const agent = await WorkerAgent.load(initialized.stateFile, context);
    const registered = await agent.once();
    assert.equal(registered.job, null);
    const registeredState = JSON.parse(await readFile(initialized.stateFile, 'utf8')) as { workerId: string };
    await control.upsertWorkerBinding({
      tenantId,
      groupKey: '*',
      workerId: registeredState.workerId,
      capabilities: ['content.validate'],
      actor: 'content-admin',
    });

    await t.test('Worker 执行 PASS 报告，执行成功与发布资格严格分离', async () => {
      const enqueued = await request(app, 'POST', `/api/v1/content-assets/${assetId}/validate`, member, {});
      assert.equal(enqueued.statusCode, 202, enqueued.body);
      assert.equal(enqueued.json().item.jobType, 'content.validate');
      const completed = await agent.once();
      assert.equal(completed.job?.status, 'SUCCEEDED');
      assert.equal(completed.job?.title, '基础内容检查（不发布）');
      const result = completed.job?.result as Record<string, any>;
      assert.equal(result.readOnly, true);
      assert.equal(result.submissionStarted, false);
      assert.equal(result.externalSideEffects, false);
      assert.equal(result.gateReport.status, 'PASS');
      assert.equal(result.gateReport.publish_eligibility, 'NOT_EVALUATED');
      assert.equal(result.gateReport.summary.failed, 0);
      assert.equal(JSON.stringify(result).includes('这是用于只读门禁验收的正文'), false);
      const job = await control.jobById(enqueued.json().item.id);
      assert.equal(job.status, 'SUCCEEDED');
      assert.equal(job.submission_started_at, null);
      const detail = await request(app, 'GET', `/api/v1/content-assets/${assetId}`, member);
      assert.equal(detail.json().item.current_revision.gate_result.status, 'PASS');
      assert.equal(detail.json().item.validations[0].status, 'SUCCEEDED');
      assert.equal(detail.json().item.content.includes('这是用于只读门禁验收的正文'), true);
    });

    await t.test('Hub 拒绝伪造门禁回报，内容检查永远不能进入外部提交阶段', async () => {
      const pasted = await request(app, 'POST', '/api/v1/content-assets/paste', member, {
        tenantId, title: '禁止提交检查', content: '这项检查不得出现任何外部提交状态。',
      });
      assert.equal(pasted.statusCode, 201, pasted.body);
      const id = pasted.json().item.id as string;
      const enqueued = await request(app, 'POST', `/api/v1/content-assets/${id}/validate`, member, {});
      assert.equal(enqueued.statusCode, 202, enqueued.body);
      const state = JSON.parse(await readFile(initialized.stateFile, 'utf8')) as { sessionToken: string };
      const identity = await control.authenticate(state.sessionToken);
      const claimed = await control.claim(identity);
      assert.ok(claimed.job);
      await assert.rejects(
        control.markSubmissionStarted(identity, claimed.job.id, claimed.job.leaseToken),
        /永远没有外部提交阶段/,
      );
      await assert.rejects(
        control.complete(identity, claimed.job.id, claimed.job.leaseToken, 'SUCCEEDED', { contentValidation: true }),
        /只读协议/,
      );
      const valid = await executeContentValidation(claimed.job.payload);
      await control.complete(identity, claimed.job.id, claimed.job.leaseToken, 'SUCCEEDED', valid);
      const job = await control.jobById(claimed.job.id);
      assert.equal(job.status, 'SUCCEEDED');
      assert.equal(job.submission_started_at, null);
    });

    await t.test('非法控制字符得到 FAIL 报告，但队列执行状态仍如实为 SUCCEEDED', async () => {
      const bad = await request(app, 'POST', '/api/v1/content-assets/paste', member, {
        tenantId, title: '控制字符文章', content: '正文包含一个不可见字符：\u0001。',
      });
      assert.equal(bad.statusCode, 201, bad.body);
      const badAssetId = bad.json().item.id as string;
      const enqueued = await request(app, 'POST', `/api/v1/content-assets/${badAssetId}/validate`, member, {});
      assert.equal(enqueued.statusCode, 202, enqueued.body);
      const completed = await agent.once();
      const result = completed.job?.result as Record<string, any>;
      assert.equal(result.gateReport.status, 'FAIL');
      assert.equal(result.gateReport.publish_eligibility, 'NOT_EVALUATED');
      assert.ok(result.gateReport.checks.some((check: { rule_id: string; status: string }) => check.rule_id === 'content.no_control_characters' && check.status === 'FAIL'));
      assert.equal((await control.jobById(enqueued.json().item.id)).status, 'SUCCEEDED');
      const detail = await request(app, 'GET', `/api/v1/content-assets/${badAssetId}`, member);
      assert.equal(detail.json().item.current_revision.gate_result.status, 'FAIL');
    });
    await t.test('新版本追加保留旧版本与报告，不覆盖原文', async () => {
      const revised = await request(app, 'POST', `/api/v1/content-assets/${assetId}/revisions`, member, {
        title: '粘贴文章（修订）',
        content: '# 第一篇测试文章\n\n这是修订后的正文，旧版本必须保留。',
      });
      assert.equal(revised.statusCode, 201, revised.body);
      assert.equal(revised.json().duplicate, false);
      assert.equal(revised.json().item.current_revision.revision_number, 2);
      assert.equal(revised.json().item.title, '粘贴文章（修订）');
      const detail = await request(app, 'GET', `/api/v1/content-assets/${assetId}`, member);
      assert.equal(detail.json().item.current_revision.revision_number, 2);
      assert.equal(detail.json().item.current_revision.gate_result.status, undefined);
      assert.equal(detail.json().item.content.includes('修订后的正文'), true);
      assert.deepEqual(detail.json().item.revisions.map((item: { revision_number: number }) => item.revision_number), [2, 1]);
      const firstVersion = detail.json().item.revisions.find((item: { revision_number: number }) => item.revision_number === 1);
      assert.equal(firstVersion.gate_result.status, 'PASS');

      const same = await request(app, 'POST', `/api/v1/content-assets/${assetId}/revisions`, member, {
        content: '# 第一篇测试文章\n\n这是修订后的正文，旧版本必须保留。',
      });
      assert.equal(same.statusCode, 200);
      assert.equal(same.json().duplicate, true);
      const unchanged = await request(app, 'GET', `/api/v1/content-assets/${assetId}`, member);
      assert.equal(unchanged.json().item.current_revision.revision_number, 2);
      assert.equal((await request(app, 'POST', `/api/v1/content-assets/${assetId}/revisions`, other, {
        content: '越权版本不得写入',
      })).statusCode, 404);
      const nul = await request(app, 'POST', `/api/v1/content-assets/${assetId}/revisions`, member, {
        content: '版本中的非法字符：\u0000',
      });
      assert.equal(nul.statusCode, 400);
      assert.equal(nul.json().error, 'NUL_CONTENT_REJECTED');
      const audits = await database.query<{ action: string }>("SELECT action FROM audit_logs WHERE action = 'content.asset.revised' AND resource_id = $1", [assetId]);
      assert.equal(audits.rows.length, 1);
    });

    await t.test('归档资产只读、默认列表过滤，检查进行中拒绝归档', async () => {
      const archived = await request(app, 'POST', `/api/v1/content-assets/${assetId}/archive`, member, {});
      assert.equal(archived.statusCode, 200, archived.body);
      assert.equal(archived.json().item.status, 'ARCHIVED');
      assert.equal(archived.json().already, false);

      const defaultList = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      assert.equal(defaultList.json().items.some((item: { id: string }) => item.id === assetId), false);
      const allList = await request(app, 'GET', '/api/v1/content-assets?limit=100&status=ALL', member);
      assert.equal(allList.json().items.some((item: { id: string }) => item.id === assetId), true);
      const archivedList = await request(app, 'GET', '/api/v1/content-assets?limit=100&status=ARCHIVED', member);
      assert.ok(archivedList.json().items.length >= 1);
      assert.equal(archivedList.json().items.every((item: { status: string }) => item.status === 'ARCHIVED'), true);
      assert.equal((await request(app, 'GET', '/api/v1/content-assets?limit=100&status=INVALID', member)).statusCode, 400);

      const detail = await request(app, 'GET', `/api/v1/content-assets/${assetId}`, member);
      assert.equal(detail.json().item.status, 'ARCHIVED');
      assert.equal(detail.json().item.revisions.length, 2);

      const revision = await request(app, 'POST', `/api/v1/content-assets/${assetId}/revisions`, member, {
        content: '归档后不得追加版本',
      });
      assert.equal(revision.statusCode, 409);
      assert.equal(revision.json().error, 'CONTENT_ASSET_ARCHIVED');
      const validation = await request(app, 'POST', `/api/v1/content-assets/${assetId}/validate`, member, {});
      assert.equal(validation.statusCode, 409);
      assert.equal(validation.json().error, 'CONTENT_ASSET_ARCHIVED');

      assert.equal((await request(app, 'POST', `/api/v1/content-assets/${assetId}/archive`, other, {})).statusCode, 404);
      assert.equal((await request(app, 'POST', `/api/v1/content-assets/${assetId}/restore`, other, {})).statusCode, 404);

      const restored = await request(app, 'POST', `/api/v1/content-assets/${assetId}/restore`, member, {});
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal(restored.json().item.status, 'ACTIVE');
      const restoredList = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      assert.equal(restoredList.json().items.some((item: { id: string }) => item.id === assetId), true);

      const watch = await request(app, 'POST', '/api/v1/content-assets/paste', member, {
        tenantId, title: '检查进行中归档', content: '这项资产在检查完成前不能归档。',
      });
      assert.equal(watch.statusCode, 201, watch.body);
      const watchId = watch.json().item.id as string;
      const enqueued = await request(app, 'POST', `/api/v1/content-assets/${watchId}/validate`, member, {});
      assert.equal(enqueued.statusCode, 202, enqueued.body);
      const blocked = await request(app, 'POST', `/api/v1/content-assets/${watchId}/archive`, member, {});
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().error, 'CONTENT_ASSET_VALIDATION_RUNNING');
      const completed = await agent.once();
      assert.equal(completed.job?.status, 'SUCCEEDED');
      const archivedAfterCheck = await request(app, 'POST', `/api/v1/content-assets/${watchId}/archive`, member, {});
      assert.equal(archivedAfterCheck.statusCode, 200, archivedAfterCheck.body);
      assert.equal(archivedAfterCheck.json().item.status, 'ARCHIVED');

      const audits = await database.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE action IN ('content.asset.archived','content.asset.restored') AND resource_id = $1 ORDER BY occurred_at, action",
        [assetId],
      );
      assert.deepEqual(audits.rows.map((row) => row.action), ['content.asset.archived', 'content.asset.restored']);
    });

  } finally {
    if (app) await app.close();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Worker 对内容哈希和执行包篡改失败关闭，不返回外部副作用', async () => {
  const content = '用于执行包校验的正文';
  const payload = {
    readOnly: true,
    submit: false,
    saveDraft: false,
    title: '执行包测试',
    content,
    contentSha256: createHash('sha256').update(content).digest('hex'),
    executionPackage: EXECUTION_PACKAGE,
    executionPackageSha256: EXECUTION_PACKAGE_SHA256,
    rulePackSha256: RULE_PACK_SHA256,
  };
  const valid = await executeContentValidation(payload);
  assert.equal((valid.gateReport as { status: string }).status, 'PASS');
  assert.equal(valid.externalSideEffects, false);
  await assert.rejects(executeContentValidation({ ...payload, content: '被篡改的正文' }), /SHA-256/);
  await assert.rejects(executeContentValidation({ ...payload, executionPackageSha256: '0'.repeat(64) }), /执行包版本不一致/);
  await assert.rejects(executeContentValidation({ ...payload, readOnly: false }), /必须明确只读/);
});
