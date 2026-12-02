import { randomUUID } from 'node:crypto';
import type { HubDatabase } from './database.js';
import { HubHttpError } from './http-error.js';
import type { PublicUser } from './types.js';
import type { CustomerService } from './customer-service.js';
import { PLATFORM_KEYS } from './platforms.js';

export interface AccountGroup {
  id: string;
  tenant_id: string;
  name: string;
  platforms: string[];
  status: 'ACTIVE' | 'ARCHIVED';
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface AccountGroupRow extends Omit<AccountGroup, 'created_at' | 'updated_at'> {
  created_at: unknown;
  updated_at: unknown;
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function map(row: AccountGroupRow): AccountGroup {
  return { ...row, created_at: iso(row.created_at), updated_at: iso(row.updated_at) };
}

async function audit(
  database: HubDatabase,
  actor: PublicUser,
  action: string,
  tenantId: string,
  groupId: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await database.query(
    `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
     VALUES ($1, $2, $3, $4, 'account_group', $5, $6::jsonb)`,
    [randomUUID(), actor.id, tenantId, action, groupId, JSON.stringify(detail)],
  );
}

function normalizePlatforms(platforms: unknown): string[] {
  if (!Array.isArray(platforms) || platforms.length < 1 || platforms.length > 15) {
    throw new HubHttpError('INVALID_PLATFORMS', '请至少选择 1 个平台，最多 15 个', 400);
  }
  const seen = new Set<string>();
  for (const key of platforms) {
    if (typeof key !== 'string' || !PLATFORM_KEYS.has(key)) {
      throw new HubHttpError('INVALID_PLATFORMS', '包含目录之外的平台', 400);
    }
    seen.add(key);
  }
  return [...seen];
}

export class AccountGroupService {
  constructor(
    private readonly database: HubDatabase,
    private readonly customers: CustomerService,
  ) {}

  private assertWriter(actor: PublicUser): void {
    if (!['ADMIN', 'MEMBER'].includes(actor.role)) {
      throw new HubHttpError('FORBIDDEN', '当前角色不能管理账号组', 403);
    }
  }

  private async findGroup(database: HubDatabase, tenantId: string, groupId: string): Promise<AccountGroupRow> {
    const result = await database.query<AccountGroupRow>(
      'SELECT id, tenant_id, name, platforms, status, created_by, created_at, updated_at FROM account_groups WHERE id = $1 AND tenant_id = $2',
      [groupId, tenantId],
    );
    const group = result.rows[0];
    if (!group) throw new HubHttpError('GROUP_NOT_FOUND', '账号组不存在或不可访问', 404);
    return group;
  }

  private async assertNameFree(database: HubDatabase, tenantId: string, name: string, excludeId?: string): Promise<void> {
    const result = await database.query(
      `SELECT 1 FROM account_groups WHERE tenant_id = $1 AND lower(name) = lower($2) AND status = 'ACTIVE' AND id <> $3`,
      [tenantId, name, excludeId ?? ''],
    );
    if (result.rowCount !== 0) {
      throw new HubHttpError('GROUP_NAME_EXISTS', '该客户下已有同名账号组', 409);
    }
  }

  async list(actor: PublicUser, tenantId: string): Promise<AccountGroup[]> {
    await this.customers.get(actor, tenantId);
    const result = await this.database.query<AccountGroupRow>(
      'SELECT id, tenant_id, name, platforms, status, created_by, created_at, updated_at FROM account_groups WHERE tenant_id = $1 ORDER BY created_at, id',
      [tenantId],
    );
    return result.rows.map(map);
  }

  async create(actor: PublicUser, tenantId: string, name: string, platforms: unknown): Promise<AccountGroup> {
    this.assertWriter(actor);
    const customer = await this.customers.get(actor, tenantId);
    if (customer.customer_status !== 'ACTIVE') {
      throw new HubHttpError('CUSTOMER_ARCHIVED', '已归档客户不能新增账号组', 409);
    }
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || trimmed.length > 80) {
      throw new HubHttpError('INVALID_GROUP_NAME', '账号组名称需为 1-80 个字符', 400);
    }
    const normalized = normalizePlatforms(platforms);
    const id = `ag-${randomUUID()}`;
    return this.database.transaction(async (transaction) => {
      await this.assertNameFree(transaction, tenantId, trimmed);
      await transaction.query(
        `INSERT INTO account_groups (id, tenant_id, name, platforms, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, tenantId, trimmed, normalized, actor.id],
      );
      await audit(transaction, actor, 'account_group.created', tenantId, id, { name: trimmed, platforms: normalized });
      return map(await this.findGroup(transaction, tenantId, id));
    });
  }

  async update(
    actor: PublicUser,
    tenantId: string,
    groupId: string,
    patch: { name?: unknown; platforms?: unknown },
  ): Promise<AccountGroup> {
    this.assertWriter(actor);
    const customer = await this.customers.get(actor, tenantId);
    if (customer.customer_status !== 'ACTIVE') {
      throw new HubHttpError('CUSTOMER_ARCHIVED', '已归档客户不能修改账号组', 409);
    }
    const hasName = patch.name !== undefined;
    const hasPlatforms = patch.platforms !== undefined;
    if (!hasName && !hasPlatforms) {
      throw new HubHttpError('EMPTY_PATCH', '请提供要修改的名称或平台', 400);
    }
    let trimmed: string | undefined;
    if (hasName) {
      trimmed = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!trimmed || trimmed.length > 80) {
        throw new HubHttpError('INVALID_GROUP_NAME', '账号组名称需为 1-80 个字符', 400);
      }
    }
    const normalized = hasPlatforms ? normalizePlatforms(patch.platforms) : undefined;
    return this.database.transaction(async (transaction) => {
      const group = await this.findGroup(transaction, tenantId, groupId);
      if (group.status !== 'ACTIVE') {
        throw new HubHttpError('GROUP_ARCHIVED', '已归档账号组不能修改', 409);
      }
      if (trimmed !== undefined) await this.assertNameFree(transaction, tenantId, trimmed, groupId);
      await transaction.query(
        `UPDATE account_groups SET name = COALESCE($3, name), platforms = COALESCE($4, platforms), updated_at = now()
         WHERE id = $1 AND tenant_id = $2`,
        [groupId, tenantId, trimmed ?? null, normalized ?? null],
      );
      await audit(transaction, actor, 'account_group.updated', tenantId, groupId, {
        ...(trimmed !== undefined ? { name: trimmed } : {}),
        ...(normalized !== undefined ? { platforms: normalized } : {}),
      });
      return map(await this.findGroup(transaction, tenantId, groupId));
    });
  }

  async archive(actor: PublicUser, tenantId: string, groupId: string): Promise<void> {
    this.assertWriter(actor);
    await this.customers.get(actor, tenantId);
    await this.database.transaction(async (transaction) => {
      const group = await this.findGroup(transaction, tenantId, groupId);
      if (group.status !== 'ACTIVE') {
        throw new HubHttpError('GROUP_ARCHIVED', '账号组已归档', 409);
      }
      await transaction.query(
        "UPDATE account_groups SET status = 'ARCHIVED', updated_at = now() WHERE id = $1 AND tenant_id = $2",
        [groupId, tenantId],
      );
      await audit(transaction, actor, 'account_group.archived', tenantId, groupId);
    });
  }
}