import { randomUUID } from 'node:crypto';
import type { HubDatabase } from './database.js';
import { HubHttpError } from './http-error.js';
import type { PublicUser, Tenant } from './types.js';

interface CustomerRow extends Tenant {
  owner_display_name: string | null;
}

export interface CustomerMembership {
  user_id: string;
  login: string;
  display_name: string;
  granted_by: string;
  granted_at: string;
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

async function audit(
  database: HubDatabase,
  actor: PublicUser,
  action: string,
  tenantId: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await database.query(
    `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
     VALUES ($1, $2, $3, $4, 'customer', $3, $5::jsonb)`,
    [randomUUID(), actor.id, tenantId, action, JSON.stringify(detail)],
  );
}

function accessCondition(actor: PublicUser): { sql: string; params: string[] } {
  if (actor.role === 'ADMIN') return { sql: 'TRUE', params: [] };
  if (actor.role === 'MEMBER') {
    return {
      sql: `t.customer_status = 'ACTIVE' AND (
        t.owner_user_id = $2 OR EXISTS (
          SELECT 1 FROM customer_memberships cm
          WHERE cm.tenant_id = t.id AND cm.user_id = $2 AND cm.status = 'ACTIVE'
        )
      )`,
      params: [actor.id],
    };
  }
  return {
    sql: `t.customer_status = 'ACTIVE' AND EXISTS (
      SELECT 1 FROM user_tenant_scopes us WHERE us.tenant_id = t.id AND us.user_id = $2
    )`,
    params: [actor.id],
  };
}

export class CustomerService {
  constructor(private readonly database: HubDatabase) {}

  private async find(database: HubDatabase, actor: PublicUser, tenantId: string): Promise<CustomerRow> {
    const access = accessCondition(actor);
    const result = await database.query<CustomerRow>(
      `SELECT t.id, t.source_label, t.display_name, t.environment, t.review_status, t.home_worker_id,
              t.owner_user_id, u.display_name AS owner_display_name, t.customer_source, t.customer_status
       FROM tenants t LEFT JOIN hub_users u ON u.id = t.owner_user_id
       WHERE t.id = $1 AND ${access.sql}`,
      [tenantId, ...access.params],
    );
    const customer = result.rows[0];
    if (!customer) throw new HubHttpError('CUSTOMER_NOT_FOUND', '客户不存在或不可访问', 404);
    return customer;
  }

  async get(actor: PublicUser, tenantId: string): Promise<CustomerRow> {
    return this.find(this.database, actor, tenantId);
  }

  async create(actor: PublicUser, displayName: string): Promise<CustomerRow> {
    if (!['ADMIN', 'MEMBER'].includes(actor.role)) {
      throw new HubHttpError('FORBIDDEN', '当前角色不能新增客户', 403);
    }
    const id = `customer-${randomUUID()}`;
    return this.database.transaction(async (transaction) => {
      await transaction.query(
        `INSERT INTO tenants
           (id, source_label, display_name, environment, review_status, owner_user_id, customer_source)
         VALUES ($1, $2, $3, 'UNREVIEWED', 'PENDING', $4, 'NEW')`,
        [id, `new:${id}`, displayName.trim(), actor.id],
      );
      await audit(transaction, actor, 'customer.created', id, { display_name: displayName.trim() });
      return this.find(transaction, actor, id);
    });
  }

  async rename(actor: PublicUser, tenantId: string, displayName: string): Promise<CustomerRow> {
    if (!['ADMIN', 'MEMBER'].includes(actor.role)) {
      throw new HubHttpError('FORBIDDEN', '当前角色不能修改客户资料', 403);
    }
    return this.database.transaction(async (transaction) => {
      await this.find(transaction, actor, tenantId);
      await transaction.query(
        'UPDATE tenants SET display_name = $2, updated_at = now() WHERE id = $1',
        [tenantId, displayName.trim()],
      );
      await audit(transaction, actor, 'customer.renamed', tenantId, { display_name: displayName.trim() });
      return this.find(transaction, actor, tenantId);
    });
  }

  async archive(actor: PublicUser, tenantId: string): Promise<void> {
    await this.database.transaction(async (transaction) => {
      await this.find(transaction, actor, tenantId);
      await transaction.query(
        "UPDATE tenants SET customer_status = 'ARCHIVED', updated_at = now() WHERE id = $1",
        [tenantId],
      );
      await audit(transaction, actor, 'customer.archived', tenantId);
    });
  }

  async memberships(actor: PublicUser, tenantId: string): Promise<CustomerMembership[]> {
    await this.find(this.database, actor, tenantId);
    const result = await this.database.query<{
      user_id: string;
      login: string;
      display_name: string;
      granted_by: string;
      granted_at: unknown;
    }>(
      `SELECT cm.user_id, u.login, u.display_name, cm.granted_by, cm.granted_at
       FROM customer_memberships cm JOIN hub_users u ON u.id = cm.user_id
       WHERE cm.tenant_id = $1 AND cm.status = 'ACTIVE'
       ORDER BY u.display_name, u.login`,
      [tenantId],
    );
    return result.rows.map((row) => ({ ...row, granted_at: iso(row.granted_at) }));
  }

  async grant(actor: PublicUser, tenantId: string, targetUserId: string): Promise<void> {
    await this.database.transaction(async (transaction) => {
      const customer = await this.find(transaction, actor, tenantId);
      if (customer.customer_status !== 'ACTIVE') {
        throw new HubHttpError('CUSTOMER_ARCHIVED', '已归档客户不能新增授权', 409);
      }
      if (customer.owner_user_id === targetUserId) {
        throw new HubHttpError('OWNER_ALREADY_ALLOWED', '客户创建者已经拥有访问权限', 409);
      }
      const target = await transaction.query<{ login: string; role: string; disabled: boolean }>(
        'SELECT login, role, disabled FROM hub_users WHERE id = $1',
        [targetUserId],
      );
      const user = target.rows[0];
      if (!user || user.disabled || user.role !== 'MEMBER') {
        throw new HubHttpError('INVALID_MEMBER', '只能分配给可用的同事账号', 400);
      }
      await transaction.query(
        `INSERT INTO customer_memberships (tenant_id, user_id, granted_by, status, revoked_at)
         VALUES ($1, $2, $3, 'ACTIVE', NULL)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET
           granted_by = EXCLUDED.granted_by,
           granted_at = now(),
           status = 'ACTIVE',
           revoked_at = NULL`,
        [tenantId, targetUserId, actor.id],
      );
      await audit(transaction, actor, 'customer.membership.granted', tenantId, {
        target_user_id: targetUserId,
        target_login: user.login,
      });
    });
  }

  async revoke(actor: PublicUser, tenantId: string, targetUserId: string): Promise<void> {
    await this.database.transaction(async (transaction) => {
      const customer = await this.find(transaction, actor, tenantId);
      if (customer.owner_user_id === targetUserId) {
        throw new HubHttpError('OWNER_ACCESS_REQUIRED', '不能移除客户创建者的归属权限', 409);
      }
      const updated = await transaction.query(
        `UPDATE customer_memberships
         SET status = 'REVOKED', revoked_at = now()
         WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
        [tenantId, targetUserId],
      );
      if (updated.rowCount !== 1) throw new HubHttpError('MEMBERSHIP_NOT_FOUND', '授权记录不存在', 404);
      await audit(transaction, actor, 'customer.membership.revoked', tenantId, { target_user_id: targetUserId });
    });
  }
}
