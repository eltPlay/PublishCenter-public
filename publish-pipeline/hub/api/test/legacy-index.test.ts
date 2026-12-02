import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { fixtureModel } from './helpers.js';
import { PGliteDatabase } from './pglite-database.js';
import { PNG_1PX, jpegBytes, makeDocx } from './media-fixtures.js';

const ORIGIN = 'https://hub.example.test';
const PASSWORD = 'REDACTED';

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  assert.equal(typeof value, 'string');
  return String(value).split(';')[0]!;
}

async function request(app: FastifyInstance | null, method: 'GET' | 'POST' | 'PUT', url: string, cookie?: string, payload?: Record<string, unknown>) {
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

test('旧文件只读索引：登记、幂等、哈希复核、路径安全与客户隔离', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-legacy-index-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    const knowledge = path.join(workspace, '知识库', '测试客户知识库');
    const images = path.join(workspace, '企业配图', '测试客户');
    const documents = path.join(workspace, '产物库', '文档');
    await mkdir(knowledge, { recursive: true });
    await mkdir(path.join(knowledge, '子目录'), { recursive: true });
    await mkdir(path.join(knowledge, '_隔离目录'), { recursive: true });
    await mkdir(images, { recursive: true });
    await mkdir(documents, { recursive: true });
    await writeFile(path.join(knowledge, 'a.md'), '# 知识库文档 A\n\n正文甲。', 'utf8');
    await writeFile(path.join(knowledge, 'b.txt'), '纯文本资料乙。', 'utf8');
    await writeFile(path.join(knowledge, 'c.docx'), makeDocx(['DOCX 知识段落']));
    await writeFile(path.join(knowledge, 'd.png'), PNG_1PX);
    await writeFile(path.join(knowledge, '子目录', 'e.md'), '# 子目录文档 E', 'utf8');
    await writeFile(path.join(knowledge, '跳过.pdf'), Buffer.from('%PDF-1.4 fake'));
    await writeFile(path.join(knowledge, '跳过.exe'), Buffer.from('MZ fake'));
    await writeFile(path.join(knowledge, '_隔离目录', 'x.md'), '隔离内容', 'utf8');
    await writeFile(path.join(knowledge, '.hidden.md'), '隐藏内容', 'utf8');
    await writeFile(path.join(images, 'img1.png'), Buffer.concat([PNG_1PX, Buffer.from('img1-unique')]));
    await writeFile(path.join(images, 'img2.jpg'), jpegBytes('legacy-jpeg'));
    await writeFile(path.join(images, 'img3.png'), PNG_1PX);
    await writeFile(path.join(images, 'bad.png'), Buffer.from('不是图片内容'), 'utf8');

    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    await createDatabaseUser(database, { login: 'index-admin', displayName: '索引管理员', role: 'ADMIN', tenantIds: ['*'], password: PASSWORD });
    await createDatabaseUser(database, { login: 'index-member', displayName: '索引同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    await createDatabaseUser(database, { login: 'index-other', displayName: '另一同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    const control = new WorkerControl(database);
    app = await buildApp({ database, workerControl: control, allowedOrigins: [ORIGIN], workspaceRoot: workspace });
    const admin = await login(app, 'index-admin');
    const member = await login(app, 'index-member');
    const other = await login(app, 'index-other');
    const customer = await request(app, 'POST', '/api/v1/tenants', member, { displayName: '索引测试客户' });
    assert.equal(customer.statusCode, 201, customer.body);
    const tenantId = customer.json().item.id as string;
    const knowledgeDir = '知识库/测试客户知识库';

    await t.test('索引根目录只对管理员展示', async () => {
      const roots = await request(app, 'GET', '/api/v1/content-assets/legacy-index/roots', admin);
      assert.equal(roots.statusCode, 200, roots.body);
      assert.equal(roots.json().items.length, 3);
      assert.equal(roots.json().items.every((item: { exists: boolean }) => item.exists), true);
      assert.equal((await request(app, 'GET', '/api/v1/content-assets/legacy-index/roots', member)).statusCode, 403);
    });

    await t.test('首次索引登记文本、DOCX 与图片，跳过不支持与隔离文件', async () => {
      const run = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: knowledgeDir });
      assert.equal(run.statusCode, 200, run.body);
      const summary = run.json().item;
      assert.equal(summary.registered, 5);
      assert.equal(summary.scanned, 5);
      assert.equal(summary.skipped_unsupported, 2);
      assert.equal(summary.unchanged, 0);
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100&source=LEGACY_IMPORT', member);
      assert.equal(list.json().total, 5);
      for (const item of list.json().items) {
        assert.equal(item.reuse_mode, 'REFERENCE');
        assert.equal(item.source_path, null, '普通用户不应看到服务器路径');
      }
      const adminList = await request(app, 'GET', '/api/v1/content-assets?limit=100&source=LEGACY_IMPORT', admin);
      for (const item of adminList.json().items) {
        assert.equal(typeof item.source_path, 'string');
        assert.ok(item.source_path.startsWith(`${knowledgeDir}/`));
      }
      const imageItems = list.json().items.filter((item: { asset_type: string }) => item.asset_type === 'IMAGE');
      assert.equal(imageItems.length, 1);
    });

    await t.test('授权同事可回源读取正文与图片，其他同事完全不可见', async () => {
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      const byTitle = new Map(list.json().items.map((item: { title: string; id: string }) => [item.title, item.id]));
      const markdownId = byTitle.get('a') as string;
      const imageId = byTitle.get('d') as string;
      assert.ok(markdownId && imageId);
      const detail = await request(app, 'GET', `/api/v1/content-assets/${markdownId}`, member);
      assert.equal(detail.statusCode, 200, detail.body);
      assert.equal(detail.json().item.source_status, 'OK');
      assert.equal(detail.json().item.content, '# 知识库文档 A\n\n正文甲。');
      const file = await request(app, 'GET', `/api/v1/content-assets/${imageId}/file`, member);
      assert.equal(file.statusCode, 200);
      assert.deepEqual(file.rawPayload, PNG_1PX);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${markdownId}`, other)).statusCode, 404);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${imageId}/file`, other)).statusCode, 404);
      assert.equal((await request(app, 'GET', '/api/v1/content-assets?limit=100', other)).json().total, 0);
      const docxId = byTitle.get('c') as string;
      const docxDetail = await request(app, 'GET', `/api/v1/content-assets/${docxId}`, member);
      assert.equal(docxDetail.json().item.content, 'DOCX 知识段落');
    });

    await t.test('重复索引幂等；原件变化后重建索引追加新版本', async () => {
      const again = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: knowledgeDir });
      assert.equal(again.json().item.unchanged, 5);
      assert.equal(again.json().item.registered, 0);
      await writeFile(path.join(knowledge, 'a.md'), '# 知识库文档 A（修订）\n\n正文甲修订。', 'utf8');
      const refreshed = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: knowledgeDir });
      assert.equal(refreshed.json().item.refreshed, 1);
      assert.equal(refreshed.json().item.unchanged, 4);
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      const markdown = list.json().items.find((item: { title: string }) => item.title === 'a');
      assert.equal(markdown.current_revision.revision_number, 2);
      const detail = await request(app, 'GET', `/api/v1/content-assets/${markdown.id}`, member);
      assert.equal(detail.json().item.content, '# 知识库文档 A（修订）\n\n正文甲修订。');
      assert.equal(detail.json().item.revisions.length, 2);
    });

    await t.test('原件被改动但未重建索引时拒绝读取；缺失原件明确提示', async () => {
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      const textItem = list.json().items.find((item: { title: string }) => item.title === 'b');
      const docxItem = list.json().items.find((item: { title: string }) => item.title === 'c');
      await writeFile(path.join(knowledge, 'b.txt'), '外部改动后的内容', 'utf8');
      const changed = await request(app, 'GET', `/api/v1/content-assets/${textItem.id}`, member);
      assert.equal(changed.json().item.source_status, 'CHANGED');
      assert.equal(changed.json().item.content, '');
      const changedFile = await request(app, 'GET', `/api/v1/content-assets/${textItem.id}/file`, member);
      assert.equal(changedFile.statusCode, 409);
      assert.equal(changedFile.json().error, 'CONTENT_SOURCE_CHANGED');
      const changedValidate = await request(app, 'POST', `/api/v1/content-assets/${textItem.id}/validate`, member, {});
      assert.equal(changedValidate.statusCode, 409);

      await rm(path.join(knowledge, 'c.docx'));
      const missing = await request(app, 'GET', `/api/v1/content-assets/${docxItem.id}`, member);
      assert.equal(missing.json().item.source_status, 'MISSING');
      const missingFile = await request(app, 'GET', `/api/v1/content-assets/${docxItem.id}/file`, member);
      assert.equal(missingFile.statusCode, 410);
      const rerun = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: knowledgeDir });
      assert.equal(rerun.json().item.missing, 1);
      assert.equal(rerun.json().item.refreshed, 1);
    });

    await t.test('路径穿越、根目录本身、隔离目录与非白名单目录全部拒绝', async () => {
      for (const directory of ['../..', '知识库/../../..', 'D:/Windows', '/etc', 'publish-pipeline', '知识库', '知识库/_隔离目录', '知识库/测试客户知识库/../../别的客户']) {
        const rejected = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory });
        assert.ok(rejected.statusCode >= 400, `目录 ${directory} 应被拒绝，实际 ${rejected.statusCode}`);
      }
      const notFound = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: '知识库/不存在的目录' });
      assert.equal(notFound.statusCode, 404);
      assert.equal((await request(app, 'POST', '/api/v1/content-assets/legacy-index', member, { tenantId, directory: knowledgeDir })).statusCode, 403);
    });

    await t.test('企业配图索引按文件头识别，伪装图片被跳过', async () => {
      const run = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId, directory: '企业配图/测试客户' });
      assert.equal(run.statusCode, 200, run.body);
      assert.equal(run.json().item.registered, 2);
      assert.equal(run.json().item.skipped_unsupported, 1);
      assert.equal(run.json().item.skipped_duplicate, 1);
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100&asset_type=IMAGE', member);
      assert.equal(list.json().total, 3);
    });

    await t.test('删除索引只移除登记，绝不触碰原件；审计保留来源路径', async () => {
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', admin);
      const imageItem = list.json().items.find((item: { title: string; reuse_mode: string }) => item.title === 'img1' && item.reuse_mode === 'REFERENCE');
      assert.ok(imageItem);
      const deleted = await request(app, 'POST', `/api/v1/content-assets/${imageItem.id}/delete`, admin, { confirmTitle: 'img1' });
      assert.equal(deleted.statusCode, 200, deleted.body);
      const stillThere = await readFile(path.join(images, 'img1.png'));
      assert.deepEqual(stillThere, Buffer.concat([PNG_1PX, Buffer.from('img1-unique')]));
      const audit = await database.query<{ detail: { source_path?: string } }>(
        "SELECT detail FROM audit_logs WHERE resource_id = $1 AND action = 'content.asset.deleted'", [imageItem.id],
      );
      assert.equal(audit.rows.length, 1);
      assert.equal(audit.rows[0]!.detail.source_path, '企业配图/测试客户/img1.png');
    });

    await t.test('索引资产不能手工追加版本；归档客户不能继续索引', async () => {
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', member);
      const reference = list.json().items.find((item: { reuse_mode: string }) => item.reuse_mode === 'REFERENCE');
      const edit = await request(app, 'POST', `/api/v1/content-assets/${reference.id}/revisions`, member, { content: '试图改写索引资产' });
      assert.equal(edit.statusCode, 409);
      assert.equal(edit.json().error, 'REFERENCE_ASSET_READ_ONLY');
      const fileRevision = await request(app, 'POST', `/api/v1/content-assets/${reference.id}/file-revision`, member, {
        filename: 'x.png', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(fileRevision.statusCode, 409);

      const second = await request(app, 'POST', '/api/v1/tenants', member, { displayName: '待归档客户' });
      const secondId = second.json().item.id;
      const archived = await request(app, 'POST', `/api/v1/tenants/${secondId}/archive`, admin, {});
      assert.equal(archived.statusCode, 200, archived.body);
      const rejected = await request(app, 'POST', '/api/v1/content-assets/legacy-index', admin, { tenantId: secondId, directory: knowledgeDir });
      assert.equal(rejected.statusCode, 404);
    });
  } finally {
    if (app) await app.close();
    await pglite.close();
    await rm(workspace, { recursive: true, force: true });
  }
});