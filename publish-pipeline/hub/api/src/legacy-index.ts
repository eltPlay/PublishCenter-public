import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { HubDatabase } from './database.js';
import { HubHttpError } from './http-error.js';
import { DOCX_MEDIA_TYPE, extractDocxText } from './docx.js';
import { sniffImage } from './media.js';
import type { PublicUser } from './types.js';

export const LEGACY_INDEX_ROOTS: { root: string; label: string }[] = [
  { root: '知识库', label: '企业知识库' },
  { root: '企业配图', label: '企业配图图库' },
  { root: '产物库/文档', label: '历史成稿与文档' },
];

const MAX_FILES_PER_RUN = 2000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_DEPTH = 8;

export interface LegacyIndexSummary {
  directory: string;
  registered: number;
  refreshed: number;
  unchanged: number;
  skipped_unsupported: number;
  skipped_too_large: number;
  skipped_duplicate: number;
  missing: number;
  scanned: number;
}

interface ScannedFile {
  relativePath: string;
  absolutePath: string;
  size: number;
  mtime: Date;
  sha256: string;
  assetType: 'DOCUMENT' | 'IMAGE';
  mediaType: string;
  filename: string;
}

function classify(filename: string): { assetType: 'DOCUMENT' | 'IMAGE'; mediaType: string } | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return { assetType: 'DOCUMENT', mediaType: 'text/markdown' };
  if (lower.endsWith('.txt')) return { assetType: 'DOCUMENT', mediaType: 'text/plain' };
  if (lower.endsWith('.docx')) return { assetType: 'DOCUMENT', mediaType: DOCX_MEDIA_TYPE };
  if (/\.(?:png|jpe?g|gif|webp)$/u.test(lower)) return { assetType: 'IMAGE', mediaType: 'image/*' };
  return null;
}

/**
 * 旧文件只读索引：把知识库／企业配图／历史成稿目录登记为客户内容资产。
 * 只读取元数据与哈希，不复制、不修改、不删除任何原件；正文与图片在授权读取时按需回源并复核哈希。
 */
export class LegacyIndexService {
  constructor(private readonly database: HubDatabase, private readonly workspaceRoot: string) {}

  private assertAdmin(user: PublicUser): void {
    if (user.role !== 'ADMIN') throw new HubHttpError('FORBIDDEN', '旧文件索引只能由管理员操作', 403);
  }

  async roots(user: PublicUser) {
    this.assertAdmin(user);
    const items: { root: string; label: string; exists: boolean }[] = [];
    for (const item of LEGACY_INDEX_ROOTS) {
      let exists = false;
      try {
        exists = (await stat(path.join(this.workspaceRoot, item.root))).isDirectory();
      } catch {
        exists = false;
      }
      items.push({ ...item, exists });
    }
    return { items, workspace_root: this.workspaceRoot };
  }

  private normalizeDirectory(directory: string): { root: string; relative: string } {
    const trimmed = directory.trim().replace(/\\/g, '/').replace(/^\.\//u, '');
    if (!trimmed || trimmed.length > 300 || trimmed.includes('\u0000')
      || trimmed.startsWith('/') || /^[a-zA-Z]:/u.test(trimmed)
      || trimmed.split('/').some((segment) => segment === '..' || segment === '')) {
      throw new HubHttpError('INVALID_INDEX_DIRECTORY', '目录必须是工作空间内的相对路径，不能包含上级跳转', 400);
    }
    const matched = LEGACY_INDEX_ROOTS.find((item) => trimmed.startsWith(`${item.root}/`));
    if (!matched) {
      throw new HubHttpError('INDEX_ROOT_NOT_ALLOWED', `只允许索引 ${LEGACY_INDEX_ROOTS.map((item) => item.root).join('、')} 下的子目录`, 400);
    }
    if (trimmed.split('/').some((segment) => segment.startsWith('.') || segment.startsWith('_'))) {
      throw new HubHttpError('INDEX_DIRECTORY_EXCLUDED', '隐藏目录与隔离目录（_ 开头）不能索引', 400);
    }
    return { root: matched.root, relative: trimmed };
  }

  private async walk(directory: string, absolute: string, depth: number, files: ScannedFile[], counters: { unsupported: number; tooLarge: number }): Promise<void> {
    if (depth > MAX_DEPTH) return;
    const entries = await readdir(absolute, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= MAX_FILES_PER_RUN) return;
      if (entry.name.startsWith('.') || entry.name.startsWith('_') || entry.name === 'node_modules') continue;
      const childAbsolute = path.join(absolute, entry.name);
      const childRelative = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        await this.walk(childRelative, childAbsolute, depth + 1, files, counters);
      } else if (entry.isFile()) {
        const kind = classify(entry.name);
        if (!kind) {
          counters.unsupported += 1;
          continue;
        }
        const info = await stat(childAbsolute);
        if (info.size > MAX_FILE_BYTES || info.size === 0) {
          counters.tooLarge += 1;
          continue;
        }
        const bytes = await readFile(childAbsolute);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        let mediaType = kind.mediaType;
        if (kind.assetType === 'IMAGE') {
          const sniffed = sniffImage(bytes);
          if (!sniffed) {
            counters.unsupported += 1;
            continue;
          }
          mediaType = sniffed.mediaType;
        } else if (mediaType === DOCX_MEDIA_TYPE) {
          try {
            extractDocxText(bytes);
          } catch {
            counters.unsupported += 1;
            continue;
          }
        } else {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch {
            counters.unsupported += 1;
            continue;
          }
        }
        files.push({
          relativePath: childRelative,
          absolutePath: childAbsolute,
          size: info.size,
          mtime: info.mtime,
          sha256,
          assetType: kind.assetType,
          mediaType,
          filename: entry.name,
        });
      }
    }
  }

  async subdirs(user: PublicUser, root: string): Promise<{ items: string[] }> {
    if (user.role !== 'ADMIN') throw new HubHttpError('FORBIDDEN', '需要 ADMIN 权限', 403);
    const known = LEGACY_INDEX_ROOTS.find((item) => item.root === root);
    if (!known) throw new HubHttpError('INDEX_ROOT_NOT_ALLOWED', '未知资产类别', 400);
    const entries = await readdir(path.join(this.workspaceRoot, root), { withFileTypes: true });
    const items = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
    return { items };
  }

  async run(user: PublicUser, input: { tenantId: string; directory: string }): Promise<LegacyIndexSummary> {
    this.assertAdmin(user);
    const { relative } = this.normalizeDirectory(input.directory);
    const absolute = path.join(this.workspaceRoot, relative);
    let real: string;
    let rootReal: string;
    try {
      real = await realpath(absolute);
      rootReal = await realpath(this.workspaceRoot);
    } catch {
      throw new HubHttpError('INDEX_DIRECTORY_NOT_FOUND', '目录不存在或不可读取', 404);
    }
    if (!real.startsWith(rootReal + path.sep)) {
      throw new HubHttpError('INDEX_DIRECTORY_NOT_ALLOWED', '目录解析后超出工作空间范围，已拒绝', 400);
    }
    const summary: LegacyIndexSummary = {
      directory: relative, registered: 0, refreshed: 0, unchanged: 0,
      skipped_unsupported: 0, skipped_too_large: 0, skipped_duplicate: 0, missing: 0, scanned: 0,
    };
    const files: ScannedFile[] = [];
    const counters = { unsupported: 0, tooLarge: 0 };
    await this.walk(relative, real, 1, files, counters);
    summary.scanned = files.length;
    summary.skipped_unsupported = counters.unsupported;
    summary.skipped_too_large = counters.tooLarge;

    await this.database.transaction(async (transaction) => {
      await transaction.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`legacy-index:${input.tenantId}:${relative}`]);
      const tenant = await transaction.query<{ id: string }>(
        "SELECT id FROM tenants WHERE id = $1 AND customer_status = 'ACTIVE'",
        [input.tenantId],
      );
      if (!tenant.rows.length) throw new HubHttpError('CUSTOMER_NOT_FOUND', '客户不存在、已归档或不可访问', 404);

      const existing = await transaction.query<{ id: string; source_path: string; content_sha256: string; revision_number: number; revision_id: string }>(
        `SELECT a.id, a.source_path, r.content_sha256, r.revision_number, r.id AS revision_id
         FROM content_assets a JOIN content_revisions r ON r.id = a.current_revision_id
         WHERE a.tenant_id = $1 AND a.reuse_mode = 'REFERENCE'`,
        [input.tenantId],
      );
      const existingByPath = new Map(existing.rows.map((row) => [row.source_path, row]));
      const knownSha = await transaction.query<{ content_sha256: string }>(
        'SELECT content_sha256 FROM content_revisions WHERE tenant_id = $1',
        [input.tenantId],
      );
      const shaSet = new Set(knownSha.rows.map((row) => row.content_sha256));

      for (const file of files) {
        const current = existingByPath.get(file.relativePath);
        if (current && current.content_sha256 === file.sha256) {
          summary.unchanged += 1;
          continue;
        }
        if (shaSet.has(file.sha256)) {
          summary.skipped_duplicate += 1;
          continue;
        }
        if (current) {
          const revisionId = `rev_${randomUUID()}`;
          await transaction.query(
            `INSERT INTO content_revisions
               (id, tenant_id, content_sha256, gate_result, asset_id, revision_number, original_filename, media_type, byte_size, created_by)
             VALUES ($1, $2, $3, '{}'::jsonb, $4, $5, $6, $7, $8, $9)`,
            [revisionId, input.tenantId, file.sha256, current.id, current.revision_number + 1, file.filename, file.mediaType, file.size, user.id],
          );
          await transaction.query(
            'UPDATE content_assets SET current_revision_id = $2, source_size = $3, source_mtime = $4, updated_at = now() WHERE id = $1',
            [current.id, revisionId, file.size, file.mtime],
          );
          await transaction.query(
            `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
             VALUES ($1, $2, $3, 'content.asset.reindexed', 'content_asset', $4, $5::jsonb)`,
            [randomUUID(), user.id, input.tenantId, current.id, JSON.stringify({
              source_path: file.relativePath, previous_sha256: current.content_sha256, content_sha256: file.sha256, revision_number: current.revision_number + 1,
            })],
          );
          shaSet.add(file.sha256);
          summary.refreshed += 1;
          continue;
        }
        const assetId = `asset_${randomUUID()}`;
        const revisionId = `rev_${randomUUID()}`;
        const title = file.filename.replace(/\.[^.]+$/u, '').slice(0, 200) || file.filename.slice(0, 200);
        await transaction.query(
          `INSERT INTO content_assets (id, tenant_id, title, asset_type, source, created_by, reuse_mode, source_path, source_size, source_mtime)
           VALUES ($1, $2, $3, $4, 'LEGACY_IMPORT', $5, 'REFERENCE', $6, $7, $8)`,
          [assetId, input.tenantId, title, file.assetType, user.id, file.relativePath, file.size, file.mtime],
        );
        await transaction.query(
          `INSERT INTO content_revisions
             (id, tenant_id, content_sha256, gate_result, asset_id, revision_number, original_filename, media_type, byte_size, created_by)
           VALUES ($1, $2, $3, '{}'::jsonb, $4, 1, $5, $6, $7, $8)`,
          [revisionId, input.tenantId, file.sha256, assetId, file.filename, file.mediaType, file.size, user.id],
        );
        await transaction.query('UPDATE content_assets SET current_revision_id = $2 WHERE id = $1', [assetId, revisionId]);
        await transaction.query(
          `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
           VALUES ($1, $2, $3, 'content.asset.created', 'content_asset', $4, $5::jsonb)`,
          [randomUUID(), user.id, input.tenantId, assetId, JSON.stringify({
            title, source: 'LEGACY_IMPORT', reuse_mode: 'REFERENCE', source_path: file.relativePath,
            revision_id: revisionId, content_sha256: file.sha256,
          })],
        );
        shaSet.add(file.sha256);
        summary.registered += 1;
      }

      const scannedPaths = new Set(files.map((file) => file.relativePath));
      for (const row of existing.rows) {
        if (row.source_path.startsWith(`${relative}/`) && !scannedPaths.has(row.source_path)) summary.missing += 1;
      }
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, $3, 'content.legacy_index.run', 'legacy_index', $4, $5::jsonb)`,
        [randomUUID(), user.id, input.tenantId, relative, JSON.stringify(summary)],
      );
    });
    return summary;
  }
}