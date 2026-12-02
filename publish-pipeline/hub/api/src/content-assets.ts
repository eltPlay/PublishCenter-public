import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { HubDatabase, SqlValue } from './database.js';
import { HubHttpError } from './http-error.js';
import { ForbiddenError } from './repository.js';
import type { WorkerControl } from './worker-control.js';
import type { PublicUser } from './types.js';
import { DOCX_MEDIA_TYPE, MAX_DOCX_BYTES, extractDocxText } from './docx.js';
import { MAX_IMAGE_BYTES, imageBasicGate, sniffImage } from './media.js';

const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_REFERENCE_FILE_BYTES = 50 * 1024 * 1024;

interface AssetRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  title: string;
  asset_type: 'DOCUMENT' | 'ARTICLE' | 'IMAGE';
  source: 'UPLOAD' | 'PASTE' | 'LEGACY_IMPORT';
  reuse_mode: 'STORED' | 'REFERENCE';
  source_path: string | null;
  source_size: number | string | null;
  source_mtime: Date | string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  revision_id: string;
  revision_number: number;
  content_sha256: string;
  original_filename: string | null;
  media_type: string | null;
  byte_size: number | null;
  gate_result: Record<string, unknown>;
  revision_created_at: Date | string;
}

interface ListQuery {
  tenant_id?: string;
  status?: 'ACTIVE' | 'ARCHIVED' | 'ALL';
  asset_type?: 'DOCUMENT' | 'ARTICLE' | 'IMAGE';
  source?: 'UPLOAD' | 'PASTE' | 'LEGACY_IMPORT';
  limit: number;
  offset: number;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function count(value: unknown): number {
  return Number(value ?? 0);
}

function asset(row: AssetRow, includeSourcePath: boolean) {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    tenant_name: row.tenant_name,
    title: row.title,
    asset_type: row.asset_type,
    source: row.source,
    reuse_mode: row.reuse_mode,
    source_path: includeSourcePath ? row.source_path : null,
    source_size: row.source_size === null ? null : Number(row.source_size),
    source_mtime: row.source_mtime ? iso(row.source_mtime) : null,
    has_file: row.reuse_mode === 'REFERENCE' || row.byte_size !== null,
    status: row.status,
    created_by: row.created_by,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    current_revision: {
      id: row.revision_id,
      revision_number: row.revision_number,
      content_sha256: row.content_sha256,
      original_filename: row.original_filename,
      media_type: row.media_type,
      byte_size: row.byte_size,
      gate_result: row.gate_result,
      created_at: iso(row.revision_created_at),
    },
  };
}

const SELECT_ASSET = `SELECT a.id, a.tenant_id, t.display_name AS tenant_name, a.title, a.asset_type, a.source,
  a.reuse_mode, a.source_path, a.source_size, a.source_mtime,
  a.status, a.created_by, a.created_at, a.updated_at,
  r.id AS revision_id, r.revision_number, r.content_sha256, r.original_filename, r.media_type, r.byte_size,
  r.gate_result, r.created_at AS revision_created_at
  FROM content_assets a
  JOIN tenants t ON t.id = a.tenant_id
  JOIN content_revisions r ON r.id = a.current_revision_id`;

function decodeUploadBase64(contentBase64: string, maxBytes: number, tooLargeMessage: string): Buffer {
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(contentBase64) || contentBase64.length % 4 !== 0) {
    throw new HubHttpError('INVALID_UPLOAD_BASE64', '上传内容不是有效的 Base64', 400);
  }
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.toString('base64') !== contentBase64) throw new HubHttpError('INVALID_UPLOAD_BASE64', '上传内容不是规范 Base64', 400);
  if (bytes.length > maxBytes) throw new HubHttpError('CONTENT_TOO_LARGE', tooLargeMessage, 413);
  return bytes;
}

function assertUploadFilename(filename: string): void {
  if (!filename || filename.length > 200 || /[\\/\u0000]/u.test(filename)) {
    throw new HubHttpError('INVALID_UPLOAD_FILENAME', '文件名不能包含路径，长度不超过 200 个字符', 400);
  }
}

export class ContentAssetService {
  constructor(
    private readonly database: HubDatabase,
    private readonly workerControl: WorkerControl | null,
    private readonly workspaceRoot = '',
  ) {}

  private assertTenantWrite(user: PublicUser, tenantId: string): void {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能新增内容', 403);
    if (user.role !== 'ADMIN' && !new Set(user.tenant_ids).has(tenantId)) {
      throw new HubHttpError('CUSTOMER_NOT_FOUND', '客户不存在或不可访问', 404);
    }
  }

  private async findRow(database: HubDatabase, user: PublicUser, id: string): Promise<AssetRow> {
    const params: SqlValue[] = [id];
    const scope = user.role === 'ADMIN' ? '' : 'AND a.tenant_id = ANY($2::text[])';
    if (user.role !== 'ADMIN') params.push([...user.tenant_ids]);
    const result = await database.query<AssetRow>(`${SELECT_ASSET} WHERE a.id = $1 ${scope}`, params);
    const row = result.rows[0];
    if (!row) throw new HubHttpError('CONTENT_ASSET_NOT_FOUND', '内容资产不存在或不可访问', 404);
    return row;
  }

  async list(user: PublicUser, query: ListQuery) {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (user.role !== 'ADMIN') {
      const allowed = new Set(user.tenant_ids);
      if (query.tenant_id && !allowed.has(query.tenant_id)) throw new ForbiddenError();
      params.push([...allowed]);
      where.push(`a.tenant_id = ANY($${params.length}::text[])`);
    }
    if (query.tenant_id) {
      params.push(query.tenant_id);
      where.push(`a.tenant_id = $${params.length}`);
    }
    if (query.status === 'ARCHIVED') {
      where.push("a.status = 'ARCHIVED'");
    } else if (query.status !== 'ALL') {
      where.push("a.status = 'ACTIVE'");
    }
    if (query.asset_type) {
      params.push(query.asset_type);
      where.push(`a.asset_type = $${params.length}`);
    }
    if (query.source) {
      params.push(query.source);
      where.push(`a.source = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = await this.database.query<{ count: unknown }>(`SELECT COUNT(*) AS count FROM content_assets a ${clause}`, params);
    params.push(query.limit, query.offset);
    const result = await this.database.query<AssetRow>(
      `${SELECT_ASSET} ${clause} ORDER BY a.created_at DESC, a.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const includeSourcePath = user.role === 'ADMIN';
    return { items: result.rows.map((row) => asset(row, includeSourcePath)), total: count(total.rows[0]?.count), limit: query.limit, offset: query.offset };
  }

  private validateTextContent(content: string): void {
    if (!content.trim()) throw new HubHttpError('EMPTY_CONTENT', '正文不能为空', 400);
    if (content.includes('\u0000')) throw new HubHttpError('NUL_CONTENT_REJECTED', '正文包含数据库不能保存的 NUL 字符，请先清理', 400);
    if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
      throw new HubHttpError('CONTENT_TOO_LARGE', '单个文本内容不能超过 1 MiB', 413);
    }
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u.test(content)) {
      throw new HubHttpError('SENSITIVE_MATERIAL_REJECTED', '内容包含私钥，已拒绝写入内容库', 400);
    }
  }

  private async createAsset(
    user: PublicUser,
    input: {
      tenantId: string;
      title: string;
      assetType: 'DOCUMENT' | 'ARTICLE' | 'IMAGE';
      source: 'UPLOAD' | 'PASTE';
      originalFilename?: string;
      mediaType?: string;
      contentText: string | null;
      contentBytes: Buffer | null;
      contentSha256: string;
      gateResult?: Record<string, unknown>;
    },
  ) {
    this.assertTenantWrite(user, input.tenantId);
    const title = input.title.trim();
    if (!title || title.length > 200) throw new HubHttpError('INVALID_CONTENT_TITLE', '标题需为 1–200 个字符', 400);
    if (input.contentText !== null) this.validateTextContent(input.contentText);
    return this.database.transaction(async (transaction) => {
      const tenant = await transaction.query<{ id: string }>(
        "SELECT id FROM tenants WHERE id = $1 AND customer_status = 'ACTIVE'",
        [input.tenantId],
      );
      if (!tenant.rows.length) throw new HubHttpError('CUSTOMER_NOT_FOUND', '客户不存在、已归档或不可访问', 404);
      await transaction.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${input.tenantId}:${input.contentSha256}`]);
      const duplicate = await transaction.query<{ asset_id: string }>(
        'SELECT asset_id FROM content_revisions WHERE tenant_id = $1 AND content_sha256 = $2 AND asset_id IS NOT NULL',
        [input.tenantId, input.contentSha256],
      );
      const duplicateAssetId = duplicate.rows[0]?.asset_id;
      if (duplicateAssetId) {
        const existing = await this.findRow(transaction, user, duplicateAssetId);
        return { item: { ...asset(existing, user.role === 'ADMIN'), content: input.contentText ?? '' }, duplicate: true };
      }
      const assetId = `asset_${randomUUID()}`;
      const revisionId = `rev_${randomUUID()}`;
      await transaction.query(
        `INSERT INTO content_assets (id, tenant_id, title, asset_type, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [assetId, input.tenantId, title, input.assetType, input.source, user.id],
      );
      await transaction.query(
        `INSERT INTO content_revisions
           (id, tenant_id, content_sha256, gate_result, asset_id, revision_number, original_filename, media_type, content_text, content_bytes, byte_size, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6, $7, $8, $9, $10, $11)`,
        [
          revisionId, input.tenantId, input.contentSha256, JSON.stringify(input.gateResult ?? {}), assetId,
          input.originalFilename ?? null, input.mediaType ?? null, input.contentText,
          input.contentBytes, input.contentBytes ? input.contentBytes.length : null, user.id,
        ],
      );
      await transaction.query('UPDATE content_assets SET current_revision_id = $2 WHERE id = $1', [assetId, revisionId]);
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.created', 'content_asset', $4, $5::jsonb)`,
        [
          randomUUID(), user.id, input.tenantId, assetId,
          JSON.stringify({
            title, source: input.source, asset_type: input.assetType, revision_id: revisionId, content_sha256: input.contentSha256,
            ...(input.contentBytes ? { byte_size: input.contentBytes.length } : {}),
          }),
        ],
      );
      const created = await this.findRow(transaction, user, assetId);
      return { item: { ...asset(created, user.role === 'ADMIN'), content: input.contentText ?? '' }, duplicate: false };
    });
  }

  async createFromPaste(user: PublicUser, input: { tenantId: string; title: string; content: string }) {
    return this.createAsset(user, {
      tenantId: input.tenantId,
      title: input.title,
      assetType: 'ARTICLE',
      source: 'PASTE',
      mediaType: 'text/plain',
      contentText: input.content,
      contentBytes: null,
      contentSha256: createHash('sha256').update(input.content, 'utf8').digest('hex'),
    });
  }

  async createFromUpload(user: PublicUser, input: { tenantId: string; title: string; filename: string; contentBase64: string }) {
    this.assertTenantWrite(user, input.tenantId);
    assertUploadFilename(input.filename);
    if (!/\.(?:md|markdown|txt)$/iu.test(input.filename)) {
      throw new HubHttpError('INVALID_UPLOAD_FILENAME', '文本上传只支持 .md、.markdown、.txt 文件；DOCX 与图片请使用对应上传入口', 400);
    }
    const bytes = decodeUploadBase64(input.contentBase64, MAX_CONTENT_BYTES, '单个文本文件不能超过 1 MiB');
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new HubHttpError('UPLOAD_NOT_UTF8', '文件必须是有效 UTF-8 文本', 400);
    }
    const mediaType = input.filename.toLowerCase().endsWith('.txt') ? 'text/plain' : 'text/markdown';
    return this.createAsset(user, {
      tenantId: input.tenantId,
      title: input.title,
      assetType: 'DOCUMENT',
      source: 'UPLOAD',
      originalFilename: input.filename,
      mediaType,
      contentText: content,
      contentBytes: null,
      contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    });
  }

  private parseDocxUpload(filename: string, contentBase64: string): { bytes: Buffer; text: string } {
    assertUploadFilename(filename);
    if (!/\.docx$/iu.test(filename)) throw new HubHttpError('INVALID_UPLOAD_FILENAME', 'DOCX 上传只支持 .docx 文件', 400);
    const bytes = decodeUploadBase64(contentBase64, MAX_DOCX_BYTES, '单个 DOCX 文件不能超过 8 MiB');
    const text = extractDocxText(bytes);
    return { bytes, text };
  }

  private parseImageUpload(filename: string, contentBase64: string): { bytes: Buffer; mediaType: string } {
    assertUploadFilename(filename);
    const extension = /\.([a-z0-9]+)$/iu.exec(filename)?.[1]?.toLowerCase() ?? '';
    if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) {
      throw new HubHttpError('INVALID_UPLOAD_FILENAME', '图片只支持 PNG、JPEG、WebP、GIF 文件', 400);
    }
    const bytes = decodeUploadBase64(contentBase64, MAX_IMAGE_BYTES, '单张图片不能超过 5 MiB');
    const sniffed = sniffImage(bytes);
    if (!sniffed) throw new HubHttpError('INVALID_IMAGE_FORMAT', '文件内容不是受支持的图片格式（按文件头识别）', 400);
    if (!sniffed.extensions.includes(extension)) {
      throw new HubHttpError('INVALID_IMAGE_FORMAT', '图片扩展名与文件内容不一致，已拒绝', 400);
    }
    return { bytes, mediaType: sniffed.mediaType };
  }

  async createFromDocxUpload(user: PublicUser, input: { tenantId: string; title: string; filename: string; contentBase64: string }) {
    this.assertTenantWrite(user, input.tenantId);
    const { bytes, text } = this.parseDocxUpload(input.filename, input.contentBase64);
    return this.createAsset(user, {
      tenantId: input.tenantId,
      title: input.title,
      assetType: 'DOCUMENT',
      source: 'UPLOAD',
      originalFilename: input.filename,
      mediaType: DOCX_MEDIA_TYPE,
      contentText: text,
      contentBytes: bytes,
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  async createFromImageUpload(user: PublicUser, input: { tenantId: string; title: string; filename: string; contentBase64: string }) {
    this.assertTenantWrite(user, input.tenantId);
    const { bytes, mediaType } = this.parseImageUpload(input.filename, input.contentBase64);
    const contentSha256 = createHash('sha256').update(bytes).digest('hex');
    return this.createAsset(user, {
      tenantId: input.tenantId,
      title: input.title,
      assetType: 'IMAGE',
      source: 'UPLOAD',
      originalFilename: input.filename,
      mediaType,
      contentText: null,
      contentBytes: bytes,
      contentSha256,
      gateResult: imageBasicGate(mediaType, contentSha256),
    });
  }

  private referenceAbsolute(row: AssetRow): string {
    if (!this.workspaceRoot) {
      throw new HubHttpError('WORKSPACE_ROOT_UNAVAILABLE', '服务端未配置工作空间根目录，无法回源读取旧文件', 503);
    }
    const absolute = path.resolve(this.workspaceRoot, row.source_path!);
    const root = path.resolve(this.workspaceRoot);
    if (!absolute.startsWith(root + path.sep)) {
      throw new HubHttpError('INDEX_DIRECTORY_NOT_ALLOWED', '旧文件路径超出工作空间范围，已拒绝', 400);
    }
    return absolute;
  }

  private async readReferenceBytes(row: AssetRow): Promise<Buffer> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.referenceAbsolute(row));
    } catch (error) {
      if (error instanceof HubHttpError) throw error;
      throw new HubHttpError('CONTENT_SOURCE_MISSING', '旧文件已不在原位置，请管理员重建索引或归档该资产', 410);
    }
    if (bytes.length > MAX_REFERENCE_FILE_BYTES) {
      throw new HubHttpError('CONTENT_SOURCE_TOO_LARGE', '旧文件超过 50 MiB 回源上限', 413);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== row.content_sha256) {
      throw new HubHttpError('CONTENT_SOURCE_CHANGED', '旧文件内容已变化（哈希不一致），请管理员重建索引后再读取', 409);
    }
    return bytes;
  }

  private referenceContent(row: AssetRow, bytes: Buffer): string {
    if (row.asset_type === 'IMAGE') return '';
    if (row.media_type === DOCX_MEDIA_TYPE) return extractDocxText(bytes);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  async get(user: PublicUser, id: string) {
    const row = await this.findRow(this.database, user, id);
    let content = '';
    let sourceStatus: 'OK' | 'CHANGED' | 'MISSING' | null = null;
    if (row.reuse_mode === 'REFERENCE') {
      try {
        const bytes = await this.readReferenceBytes(row);
        content = this.referenceContent(row, bytes);
        sourceStatus = 'OK';
      } catch (error) {
        if (error instanceof HubHttpError && error.code === 'CONTENT_SOURCE_MISSING') sourceStatus = 'MISSING';
        else if (error instanceof HubHttpError && error.code === 'CONTENT_SOURCE_CHANGED') sourceStatus = 'CHANGED';
        else throw error;
      }
    } else {
      const revision = await this.database.query<{ content_text: string | null }>(
        'SELECT content_text FROM content_revisions WHERE id = $1 AND tenant_id = $2',
        [row.revision_id, row.tenant_id],
      );
      content = revision.rows[0]?.content_text ?? '';
    }
    const revisions = await this.database.query<{
      id: string; revision_number: number; content_sha256: string; original_filename: string | null; media_type: string | null;
      byte_size: number | null; gate_result: Record<string, unknown>; created_at: Date | string;
    }>(
      `SELECT id, revision_number, content_sha256, original_filename, media_type, byte_size, gate_result, created_at
       FROM content_revisions WHERE asset_id = $1 AND tenant_id = $2 ORDER BY revision_number DESC`,
      [id, row.tenant_id],
    );
    const validations = await this.database.query<{
      id: string;
      status: string;
      last_error: string | null;
      created_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT id, status, last_error, created_at, completed_at FROM execution_jobs
       WHERE job_type = 'content.validate' AND tenant_id = $2 AND payload->>'assetId' = $1
       ORDER BY created_at DESC LIMIT 10`,
      [id, row.tenant_id],
    );
    return {
      ...asset(row, user.role === 'ADMIN'),
      content,
      source_status: sourceStatus,
      revisions: revisions.rows.map((item) => ({ ...item, created_at: iso(item.created_at) })),
      validations: validations.rows.map((item) => ({
        ...item,
        created_at: iso(item.created_at),
        completed_at: item.completed_at ? iso(item.completed_at) : null,
      })),
    };
  }

  /** 读取原始文件字节：入库资产取当前版本 bytea；旧文件索引回源并复核哈希。 */
  async getFile(user: PublicUser, id: string): Promise<{ bytes: Buffer; mediaType: string; filename: string; inline: boolean }> {
    const row = await this.findRow(this.database, user, id);
    let bytes: Buffer;
    if (row.reuse_mode === 'REFERENCE') {
      bytes = await this.readReferenceBytes(row);
    } else {
      const revision = await this.database.query<{ content_bytes: Buffer | Uint8Array | null }>(
        'SELECT content_bytes FROM content_revisions WHERE id = $1 AND tenant_id = $2',
        [row.revision_id, row.tenant_id],
      );
      const stored = revision.rows[0]?.content_bytes;
      if (!stored) throw new HubHttpError('CONTENT_FILE_NOT_AVAILABLE', '该资产没有原始文件，正文请在详情中查看', 404);
      bytes = Buffer.from(stored);
    }
    const mediaType = row.media_type ?? 'application/octet-stream';
    return {
      bytes,
      mediaType,
      filename: row.original_filename ?? `${row.title}.bin`,
      inline: mediaType.startsWith('image/'),
    };
  }

  async addRevision(user: PublicUser, id: string, input: { content: string; title?: string }) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能新增内容版本', 403);
    this.validateTextContent(input.content);
    const nextTitle = input.title === undefined ? null : input.title.trim();
    if (nextTitle !== null && (!nextTitle || nextTitle.length > 200)) {
      throw new HubHttpError('INVALID_CONTENT_TITLE', '标题需为 1–200 个字符', 400);
    }
    const contentSha256 = createHash('sha256').update(input.content, 'utf8').digest('hex');
    return this.database.transaction(async (transaction) => {
      const current = await this.findRow(transaction, user, id);
      if (current.reuse_mode === 'REFERENCE') {
        throw new HubHttpError('REFERENCE_ASSET_READ_ONLY', '旧文件索引资产只读引用原件，请由管理员重建索引刷新版本', 409);
      }
      if (current.asset_type === 'IMAGE' || current.media_type === DOCX_MEDIA_TYPE) {
        throw new HubHttpError('USE_FILE_REVISION', 'DOCX 与图片资产请上传新文件作为新版本，不能直接编辑正文', 400);
      }
      if (current.status !== 'ACTIVE') throw new HubHttpError('CONTENT_ASSET_ARCHIVED', '已归档资产不能新增版本', 409);
      await transaction.query('SELECT id FROM content_assets WHERE id = $1 FOR UPDATE', [id]);
      if (current.content_sha256 === contentSha256) {
        return { item: { ...asset(current, user.role === 'ADMIN'), content: input.content }, duplicate: true };
      }
      const duplicate = await transaction.query<{ asset_id: string; revision_number: number }>(
        'SELECT asset_id, revision_number FROM content_revisions WHERE tenant_id = $1 AND content_sha256 = $2 AND asset_id IS NOT NULL LIMIT 1',
        [current.tenant_id, contentSha256],
      );
      if (duplicate.rows[0]) {
        if (duplicate.rows[0].asset_id === id) {
          throw new HubHttpError('REVISION_ALREADY_EXISTS', `相同正文已存在于本资产 v${duplicate.rows[0].revision_number}，不重复新增`, 409);
        }
        throw new HubHttpError('CONTENT_ALREADY_EXISTS_IN_OTHER_ASSET', '相同正文已存在于该客户的另一内容资产，不重复建档', 409);
      }
      const revisionId = `rev_${randomUUID()}`;
      const revisionNumber = current.revision_number + 1;
      await transaction.query(
        `INSERT INTO content_revisions
           (id, tenant_id, content_sha256, gate_result, asset_id, revision_number, media_type, content_text, created_by)
         VALUES ($1, $2, $3, '{}'::jsonb, $4, $5, 'text/plain', $6, $7)`,
        [revisionId, current.tenant_id, contentSha256, id, revisionNumber, input.content, user.id],
      );
      await transaction.query(
        `UPDATE content_assets SET current_revision_id = $2, title = COALESCE($3, title), updated_at = now()
         WHERE id = $1`,
        [id, revisionId, nextTitle],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.revised', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), user.id, current.tenant_id, id, JSON.stringify({
          previous_revision_id: current.revision_id,
          previous_revision_number: current.revision_number,
          revision_id: revisionId,
          revision_number: revisionNumber,
          content_sha256: contentSha256,
        })],
      );
      const updated = await this.findRow(transaction, user, id);
      return { item: { ...asset(updated, user.role === 'ADMIN'), content: input.content }, duplicate: false };
    });
  }

  /** DOCX／图片资产上传新文件作为新版本；文本资产仍走正文编辑。 */
  async addFileRevision(user: PublicUser, id: string, input: { filename: string; contentBase64: string }) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能新增内容版本', 403);
    return this.database.transaction(async (transaction) => {
      const current = await this.findRow(transaction, user, id);
      if (current.reuse_mode === 'REFERENCE') {
        throw new HubHttpError('REFERENCE_ASSET_READ_ONLY', '旧文件索引资产只读引用原件，请由管理员重建索引刷新版本', 409);
      }
      if (current.status !== 'ACTIVE') throw new HubHttpError('CONTENT_ASSET_ARCHIVED', '已归档资产不能新增版本', 409);
      let contentText: string | null = null;
      let contentBytes: Buffer;
      let mediaType: string;
      let gateResult: Record<string, unknown> = {};
      if (current.asset_type === 'IMAGE') {
        const parsed = this.parseImageUpload(input.filename, input.contentBase64);
        contentBytes = parsed.bytes;
        mediaType = parsed.mediaType;
      } else if (current.media_type === DOCX_MEDIA_TYPE) {
        const parsed = this.parseDocxUpload(input.filename, input.contentBase64);
        contentBytes = parsed.bytes;
        contentText = parsed.text;
        this.validateTextContent(contentText);
        mediaType = DOCX_MEDIA_TYPE;
      } else {
        throw new HubHttpError('FILE_REVISION_UNSUPPORTED', '文本资产请使用正文编辑保存新版本', 400);
      }
      const contentSha256 = createHash('sha256').update(contentBytes).digest('hex');
      if (current.asset_type === 'IMAGE') gateResult = imageBasicGate(mediaType, contentSha256);
      await transaction.query('SELECT id FROM content_assets WHERE id = $1 FOR UPDATE', [id]);
      if (current.content_sha256 === contentSha256) {
        return { item: { ...asset(current, user.role === 'ADMIN'), content: contentText ?? '' }, duplicate: true };
      }
      const duplicate = await transaction.query<{ asset_id: string; revision_number: number }>(
        'SELECT asset_id, revision_number FROM content_revisions WHERE tenant_id = $1 AND content_sha256 = $2 AND asset_id IS NOT NULL LIMIT 1',
        [current.tenant_id, contentSha256],
      );
      if (duplicate.rows[0]) {
        if (duplicate.rows[0].asset_id === id) {
          throw new HubHttpError('REVISION_ALREADY_EXISTS', `相同文件已存在于本资产 v${duplicate.rows[0].revision_number}，不重复新增`, 409);
        }
        throw new HubHttpError('CONTENT_ALREADY_EXISTS_IN_OTHER_ASSET', '相同文件已存在于该客户的另一内容资产，不重复建档', 409);
      }
      const revisionId = `rev_${randomUUID()}`;
      const revisionNumber = current.revision_number + 1;
      await transaction.query(
        `INSERT INTO content_revisions
           (id, tenant_id, content_sha256, gate_result, asset_id, revision_number, original_filename, media_type, content_text, content_bytes, byte_size, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [revisionId, current.tenant_id, contentSha256, JSON.stringify(gateResult), id, revisionNumber,
          input.filename, mediaType, contentText, contentBytes, contentBytes.length, user.id],
      );
      await transaction.query(
        'UPDATE content_assets SET current_revision_id = $2, updated_at = now() WHERE id = $1',
        [id, revisionId],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.revised', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), user.id, current.tenant_id, id, JSON.stringify({
          previous_revision_id: current.revision_id,
          previous_revision_number: current.revision_number,
          revision_id: revisionId,
          revision_number: revisionNumber,
          content_sha256: contentSha256,
          original_filename: input.filename,
          byte_size: contentBytes.length,
        })],
      );
      const updated = await this.findRow(transaction, user, id);
      return { item: { ...asset(updated, user.role === 'ADMIN'), content: contentText ?? '' }, duplicate: false };
    });
  }

  private async assertNoRunningValidation(database: HubDatabase, id: string, tenantId: string): Promise<void> {
    const running = await database.query<{ count: unknown }>(
      `SELECT COUNT(*) AS count FROM execution_jobs
       WHERE job_type = 'content.validate' AND tenant_id = $2 AND payload->>'assetId' = $1
         AND status IN ('PENDING', 'RETRY_WAIT', 'LEASED', 'RUNNING')`,
      [id, tenantId],
    );
    if (count(running.rows[0]?.count) > 0) {
      throw new HubHttpError('CONTENT_ASSET_VALIDATION_RUNNING', '基础检查仍在排队或执行，完成后才能操作', 409);
    }
  }

  async archive(user: PublicUser, id: string) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能归档内容资产', 403);
    return this.database.transaction(async (transaction) => {
      await transaction.query('SELECT id FROM content_assets WHERE id = $1 FOR UPDATE', [id]);
      const current = await this.findRow(transaction, user, id);
      if (current.status === 'ARCHIVED') return { item: asset(current, user.role === 'ADMIN'), already: true };
      await this.assertNoRunningValidation(transaction, id, current.tenant_id);
      await transaction.query("UPDATE content_assets SET status = 'ARCHIVED', updated_at = now() WHERE id = $1", [id]);
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.archived', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), user.id, current.tenant_id, id, JSON.stringify({
          revision_id: current.revision_id,
          revision_number: current.revision_number,
          content_sha256: current.content_sha256,
        })],
      );
      const updated = await this.findRow(transaction, user, id);
      return { item: asset(updated, user.role === 'ADMIN'), already: false };
    });
  }

  async restore(user: PublicUser, id: string) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能恢复内容资产', 403);
    return this.database.transaction(async (transaction) => {
      await transaction.query('SELECT id FROM content_assets WHERE id = $1 FOR UPDATE', [id]);
      const current = await this.findRow(transaction, user, id);
      if (current.status === 'ACTIVE') return { item: asset(current, user.role === 'ADMIN'), already: true };
      await transaction.query("UPDATE content_assets SET status = 'ACTIVE', updated_at = now() WHERE id = $1", [id]);
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.restored', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), user.id, current.tenant_id, id, JSON.stringify({
          revision_id: current.revision_id,
          revision_number: current.revision_number,
          content_sha256: current.content_sha256,
        })],
      );
      const updated = await this.findRow(transaction, user, id);
      return { item: asset(updated, user.role === 'ADMIN'), already: false };
    });
  }

  /** 彻底删除资产与全部版本（含入库文件字节）；旧文件索引只删除登记，绝不触碰原件。 */
  async delete(user: PublicUser, id: string, confirmTitle: string) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能删除内容资产', 403);
    return this.database.transaction(async (transaction) => {
      await transaction.query('SELECT id FROM content_assets WHERE id = $1 FOR UPDATE', [id]);
      const current = await this.findRow(transaction, user, id);
      if (user.role !== 'ADMIN' && current.created_by !== user.id) {
        throw new HubHttpError('CONTENT_DELETE_FORBIDDEN', '只有资产创建者或管理员可以彻底删除', 403);
      }
      if (confirmTitle !== current.title) {
        throw new HubHttpError('DELETE_CONFIRM_TITLE_MISMATCH', '请输入完整的资产标题以确认彻底删除', 400);
      }
      await this.assertNoRunningValidation(transaction, id, current.tenant_id);
      const revisions = await transaction.query<{ revision_number: number; content_sha256: string }>(
        'SELECT revision_number, content_sha256 FROM content_revisions WHERE asset_id = $1 AND tenant_id = $2 ORDER BY revision_number',
        [id, current.tenant_id],
      );
      await transaction.query('DELETE FROM content_assets WHERE id = $1', [id]);
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.asset.deleted', 'content_asset', $4, $5::jsonb)`,
        [randomUUID(), user.id, current.tenant_id, id, JSON.stringify({
          title: current.title,
          asset_type: current.asset_type,
          reuse_mode: current.reuse_mode,
          ...(current.source_path ? { source_path: current.source_path } : {}),
          revision_count: revisions.rows.length,
          revisions: revisions.rows,
        })],
      );
      return { ok: true as const, deleted: { id, title: current.title, revisions: revisions.rows.length } };
    });
  }

  async validate(user: PublicUser, id: string, requestedWorkerId?: string) {
    if (!['ADMIN', 'MEMBER'].includes(user.role)) throw new HubHttpError('FORBIDDEN', '历史只读账号不能发起内容检查', 403);
    if (!this.workerControl) throw new HubHttpError('WORKER_CONTROL_UNAVAILABLE', '当前存储模式不支持执行电脑检查', 503);
    const detail = await this.get(user, id);
    if (detail.asset_type === 'IMAGE') {
      throw new HubHttpError('IMAGE_VALIDATION_UNSUPPORTED', '图片暂不支持执行电脑检查；上传时已完成服务端格式与大小基础检查', 400);
    }
    if (detail.status !== 'ACTIVE') {
      throw new HubHttpError('CONTENT_ASSET_ARCHIVED', '已归档资产不能发起基础检查，请先恢复资产', 409);
    }
    if (detail.reuse_mode === 'REFERENCE' && detail.source_status !== 'OK') {
      throw new HubHttpError('CONTENT_SOURCE_CHANGED', '旧文件已变化或缺失，请管理员重建索引后再发起检查', 409);
    }
    if (!detail.content.trim()) throw new HubHttpError('EMPTY_CONTENT', '正文不能为空', 400);
    const revision = detail.current_revision;
    return this.workerControl.enqueueContentValidation({
      tenantId: detail.tenant_id,
      assetId: detail.id,
      revisionId: revision.id,
      title: detail.title,
      content: detail.content,
      contentSha256: revision.content_sha256,
      targetWorkerId: user.role === 'ADMIN' ? requestedWorkerId ?? null : null,
      actorUserId: user.id,
    });
  }
}