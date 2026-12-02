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
import { DOCX_MEDIA_TYPE } from '../src/docx.js';
import { fixtureModel } from './helpers.js';
import { PGliteDatabase } from './pglite-database.js';
import { PNG_1PX, gifBytes, makeDocx, makeZip } from './media-fixtures.js';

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

test('DOCX 与图片资产：上传、原始文件、文件新版本、彻底删除与权限隔离', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-media-assets-'));
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  let app: FastifyInstance | null = null;
  try {
    await migrateDatabase(database);
    await importReadModel(database, fixtureModel());
    await createDatabaseUser(database, { login: 'media-admin', displayName: '媒体管理员', role: 'ADMIN', tenantIds: ['*'], password: PASSWORD });
    await createDatabaseUser(database, { login: 'media-member', displayName: '媒体同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    await createDatabaseUser(database, { login: 'media-other', displayName: '另一同事', role: 'MEMBER', tenantIds: [], password: PASSWORD, mustChangePassword: false });
    const control = new WorkerControl(database);
    app = await buildApp({ database, workerControl: control, allowedOrigins: [ORIGIN], workspaceRoot: directory });
    const admin = await login(app, 'media-admin');
    const member = await login(app, 'media-member');
    const other = await login(app, 'media-other');
    const customer = await request(app, 'POST', '/api/v1/tenants', member, { displayName: '媒体资产测试客户' });
    assert.equal(customer.statusCode, 201, customer.body);
    const tenantId = customer.json().item.id as string;

    const docxBytes = makeDocx(['第一段：DOCX 上传验收', '第二段：只读门禁，不发布']);
    let docxAssetId = '';
    let imageAssetId = '';

    await t.test('DOCX 上传提取正文并保留原始文件（deflate 与 stored 两种压缩）', async () => {
      const uploaded = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: 'DOCX 验收稿', filename: 'plan.docx', contentBase64: docxBytes.toString('base64'),
      });
      assert.equal(uploaded.statusCode, 201, uploaded.body);
      const item = uploaded.json().item;
      docxAssetId = item.id;
      assert.equal(item.asset_type, 'DOCUMENT');
      assert.equal(item.current_revision.media_type, DOCX_MEDIA_TYPE);
      assert.equal(item.current_revision.byte_size, docxBytes.length);
      assert.equal(item.has_file, true);
      assert.equal(uploaded.json().item.content, '第一段：DOCX 上传验收\n第二段：只读门禁，不发布');

      const stored = makeDocx(['stored 压缩段落'], 0);
      const storedUpload = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: 'stored 文档', filename: 'stored.docx', contentBase64: stored.toString('base64'),
      });
      assert.equal(storedUpload.statusCode, 201, storedUpload.body);
      assert.equal(storedUpload.json().item.content, 'stored 压缩段落');

      const duplicate = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: '重复上传', filename: 'plan.docx', contentBase64: docxBytes.toString('base64'),
      });
      assert.equal(duplicate.statusCode, 200);
      assert.equal(duplicate.json().duplicate, true);
      assert.equal(duplicate.json().item.id, docxAssetId);

      const file = await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}/file`, member);
      assert.equal(file.statusCode, 200);
      assert.equal(file.headers['content-type'], DOCX_MEDIA_TYPE);
      assert.match(String(file.headers['content-disposition']), /^attachment/);
      assert.deepEqual(file.rawPayload, docxBytes);

      const detail = await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}`, member);
      assert.equal(detail.json().item.content, '第一段：DOCX 上传验收\n第二段：只读门禁，不发布');
      assert.equal(detail.json().item.source_path, null, '普通用户不应看到服务器路径');
    });

    await t.test('损坏、缺少正文部件、空正文与扩展名不符的 DOCX 全部拒绝', async () => {
      const notZip = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: '坏文件', filename: 'bad.docx', contentBase64: Buffer.from('this is not a zip').toString('base64'),
      });
      assert.equal(notZip.statusCode, 400);
      assert.equal(notZip.json().error, 'INVALID_DOCX');
      const missingPart = makeZip([{ name: 'word/other.xml', data: Buffer.from('<x/>') }]);
      const missing = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: '缺部件', filename: 'missing.docx', contentBase64: missingPart.toString('base64'),
      });
      assert.equal(missing.statusCode, 400);
      assert.equal(missing.json().error, 'INVALID_DOCX');
      const emptyDocx = makeDocx([]);
      const empty = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: '空正文', filename: 'empty.docx', contentBase64: emptyDocx.toString('base64'),
      });
      assert.equal(empty.statusCode, 400);
      assert.equal(empty.json().error, 'EMPTY_CONTENT');
      const wrongExtension = await request(app, 'POST', '/api/v1/content-assets/upload-docx', member, {
        tenantId, title: '扩展名', filename: 'plan.doc', contentBase64: docxBytes.toString('base64'),
      });
      assert.equal(wrongExtension.statusCode, 400);
    });

    await t.test('图片上传按文件头识别，服务端基础检查通过，原始文件可预览', async () => {
      const uploaded = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '验收配图', filename: 'photo.png', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(uploaded.statusCode, 201, uploaded.body);
      const item = uploaded.json().item;
      imageAssetId = item.id;
      assert.equal(item.asset_type, 'IMAGE');
      assert.equal(item.current_revision.media_type, 'image/png');
      assert.equal(item.current_revision.gate_result.mode, 'server-basic');
      assert.equal(item.current_revision.gate_result.status, 'PASS');
      assert.equal(item.current_revision.gate_result.publish_eligibility, 'NOT_EVALUATED');

      const file = await request(app, 'GET', `/api/v1/content-assets/${imageAssetId}/file`, member);
      assert.equal(file.statusCode, 200);
      assert.equal(file.headers['content-type'], 'image/png');
      assert.match(String(file.headers['content-disposition']), /^inline/);
      assert.deepEqual(file.rawPayload, PNG_1PX);

      const duplicate = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '重复图片', filename: 'photo.png', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(duplicate.statusCode, 200);
      assert.equal(duplicate.json().duplicate, true);

      const noFile = await request(app, 'GET', `/api/v1/content-assets/${imageAssetId}/file`);
      assert.equal(noFile.statusCode, 401);
    });

    await t.test('伪装扩展名、SVG 与超大图片全部拒绝', async () => {
      const svg = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: 'SVG', filename: 'x.svg', contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
      });
      assert.equal(svg.statusCode, 400);
      const fakePng = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '假 PNG', filename: 'fake.png', contentBase64: Buffer.from('<svg/>').toString('base64'),
      });
      assert.equal(fakePng.statusCode, 400);
      assert.equal(fakePng.json().error, 'INVALID_IMAGE_FORMAT');
      const mismatch = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '扩展名不符', filename: 'photo.jpg', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(mismatch.statusCode, 400);
      assert.equal(mismatch.json().error, 'INVALID_IMAGE_FORMAT');
      const oversized = Buffer.concat([PNG_1PX.subarray(0, 8), Buffer.alloc(5 * 1024 * 1024 + 1 - 8)]);
      const tooLarge = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '超大', filename: 'big.png', contentBase64: oversized.toString('base64'),
      });
      assert.equal(tooLarge.statusCode, 413);
    });

    await t.test('其他同事不能读取、下载、上传或删除；客户编号不可探测', async () => {
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}`, other)).statusCode, 404);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${imageAssetId}/file`, other)).statusCode, 404);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}/file`, other)).statusCode, 404);
      const crossUpload = await request(app, 'POST', '/api/v1/content-assets/upload-image', other, {
        tenantId, title: '越权', filename: 'x.png', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(crossUpload.statusCode, 404);
      const crossDelete = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/delete`, other, { confirmTitle: 'DOCX 验收稿' });
      assert.equal(crossDelete.statusCode, 404);
      const list = await request(app, 'GET', '/api/v1/content-assets?limit=100', other);
      assert.equal(list.json().total, 0);
    });

    await t.test('图片不走执行电脑检查；DOCX/图片不能编辑正文，文本资产不能传文件版本', async () => {
      const imageValidate = await request(app, 'POST', `/api/v1/content-assets/${imageAssetId}/validate`, member, {});
      assert.equal(imageValidate.statusCode, 400);
      assert.equal(imageValidate.json().error, 'IMAGE_VALIDATION_UNSUPPORTED');
      const editDocx = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/revisions`, member, { content: '试图直接编辑 DOCX 正文' });
      assert.equal(editDocx.statusCode, 400);
      assert.equal(editDocx.json().error, 'USE_FILE_REVISION');
      const pasted = await request(app, 'POST', '/api/v1/content-assets/paste', member, { tenantId, title: '纯文本', content: '文本资产正文' });
      assert.equal(pasted.statusCode, 201);
      const textFileRevision = await request(app, 'POST', `/api/v1/content-assets/${pasted.json().item.id}/file-revision`, member, {
        filename: 'a.docx', contentBase64: docxBytes.toString('base64'),
      });
      assert.equal(textFileRevision.statusCode, 400);
      assert.equal(textFileRevision.json().error, 'FILE_REVISION_UNSUPPORTED');
    });

    await t.test('DOCX 与图片上传新文件成为新版本，旧版本保留，重复文件不重复新增', async () => {
      const nextDocx = makeDocx(['更新后的第一段', '更新后的第二段']);
      const revised = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/file-revision`, member, {
        filename: 'plan-v2.docx', contentBase64: nextDocx.toString('base64'),
      });
      assert.equal(revised.statusCode, 201, revised.body);
      assert.equal(revised.json().item.current_revision.revision_number, 2);
      assert.equal(revised.json().item.content, '更新后的第一段\n更新后的第二段');
      const detail = await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}`, member);
      assert.equal(detail.json().item.revisions.length, 2);
      const file = await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}/file`, member);
      assert.deepEqual(file.rawPayload, nextDocx);
      const duplicate = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/file-revision`, member, {
        filename: 'plan-v2.docx', contentBase64: nextDocx.toString('base64'),
      });
      assert.equal(duplicate.statusCode, 200);
      assert.equal(duplicate.json().duplicate, true);

      const gif1 = gifBytes('frame-one');
      const gifUpload = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: 'GIF 图', filename: 'a.gif', contentBase64: gif1.toString('base64'),
      });
      assert.equal(gifUpload.statusCode, 201, gifUpload.body);
      const gif2 = gifBytes('frame-two');
      const gifRevised = await request(app, 'POST', `/api/v1/content-assets/${gifUpload.json().item.id}/file-revision`, member, {
        filename: 'b.gif', contentBase64: gif2.toString('base64'),
      });
      assert.equal(gifRevised.statusCode, 201, gifRevised.body);
      assert.equal(gifRevised.json().item.current_revision.revision_number, 2);
      assert.equal(gifRevised.json().item.current_revision.media_type, 'image/gif');
      const wrongKind = await request(app, 'POST', `/api/v1/content-assets/${gifUpload.json().item.id}/file-revision`, member, {
        filename: 'c.png', contentBase64: Buffer.concat([PNG_1PX, Buffer.from('unique-tail')]).toString('base64'),
      });
      assert.equal(wrongKind.statusCode, 201, '图片资产允许不同受支持格式的新版本');
    });

    await t.test('彻底删除需要完整标题确认；创建者或管理员可删，版本一并清理', async () => {
      const wrongConfirm = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/delete`, member, { confirmTitle: 'DOCX 验收' });
      assert.equal(wrongConfirm.statusCode, 400);
      assert.equal(wrongConfirm.json().error, 'DELETE_CONFIRM_TITLE_MISMATCH');

      const users = await request(app, 'GET', '/api/v1/users', admin);
      const otherUser = users.json().items.find((item: { login: string }) => item.login === 'media-other');
      const granted = await request(app, 'PUT', `/api/v1/tenants/${tenantId}/memberships`, admin, { userId: otherUser.id });
      assert.equal(granted.statusCode, 200, granted.body);
      const nonCreatorDelete = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/delete`, other, { confirmTitle: 'DOCX 验收稿' });
      assert.equal(nonCreatorDelete.statusCode, 403);
      assert.equal(nonCreatorDelete.json().error, 'CONTENT_DELETE_FORBIDDEN');

      const deleted = await request(app, 'POST', `/api/v1/content-assets/${docxAssetId}/delete`, member, { confirmTitle: 'DOCX 验收稿' });
      assert.equal(deleted.statusCode, 200, deleted.body);
      assert.equal(deleted.json().deleted.revisions, 2);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${docxAssetId}`, member)).statusCode, 404);
      const revisions = await database.query<{ count: string }>('SELECT COUNT(*) AS count FROM content_revisions WHERE asset_id = $1', [docxAssetId]);
      assert.equal(Number(revisions.rows[0]!.count), 0);
      const audit = await database.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE resource_id = $1 AND action = 'content.asset.deleted'", [docxAssetId],
      );
      assert.equal(audit.rows.length, 1);

      const adminDelete = await request(app, 'POST', `/api/v1/content-assets/${imageAssetId}/delete`, admin, { confirmTitle: '验收配图' });
      assert.equal(adminDelete.statusCode, 200, adminDelete.body);
      assert.equal((await request(app, 'GET', `/api/v1/content-assets/${imageAssetId}/file`, member)).statusCode, 404);
    });

    await t.test('图片资产归档与恢复仍然可用，归档后不能追加文件版本', async () => {
      const uploaded = await request(app, 'POST', '/api/v1/content-assets/upload-image', member, {
        tenantId, title: '归档图片', filename: 'archive.png', contentBase64: PNG_1PX.toString('base64'),
      });
      assert.equal(uploaded.statusCode, 201);
      const id = uploaded.json().item.id;
      const archived = await request(app, 'POST', `/api/v1/content-assets/${id}/archive`, member, {});
      assert.equal(archived.statusCode, 200);
      const revisionWhileArchived = await request(app, 'POST', `/api/v1/content-assets/${id}/file-revision`, member, {
        filename: 'new.gif', contentBase64: gifBytes('archived').toString('base64'),
      });
      assert.equal(revisionWhileArchived.statusCode, 409);
      const restored = await request(app, 'POST', `/api/v1/content-assets/${id}/restore`, member, {});
      assert.equal(restored.statusCode, 200);
      assert.equal(restored.json().item.status, 'ACTIVE');
    });
  } finally {
    if (app) await app.close();
    await pglite.close();
    await rm(directory, { recursive: true, force: true });
  }
});