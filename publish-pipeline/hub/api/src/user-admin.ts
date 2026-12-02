import { randomUUID } from 'node:crypto';
import type { HubDatabase } from './database.js';
import { hashPassword } from './auth.js';
import { HubHttpError } from './http-error.js';
import type { PublicUser, Role } from './types.js';

interface UserAdminRow {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  disabled: boolean;
  must_change_password: boolean;
  created_at: Date | string;
  last_login_at: Date | string | null;
}

export interface ManagedUser {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  status: 'ACTIVE' | 'DISABLED';
  must_change_password: boolean;
  created_at: string;
  last_login_at: string | null;
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : value instanceof Date ? value.toISOString() : String(value);
}

function managedUser(row: UserAdminRow): ManagedUser {
  return {
    id: row.id,
    login: row.login,
    display_name: row.display_name,
    role: row.role,
    status: row.disabled ? 'DISABLED' : 'ACTIVE',
    must_change_password: row.must_change_password,
    created_at: iso(row.created_at)!,
    last_login_at: iso(row.last_login_at),
  };
}

async function audit(
  database: HubDatabase,
  actor: PublicUser,
  action: string,
  targetUserId: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await database.query(
    `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
     VALUES ($1, $2, NULL, $3, 'user', $4, $5::jsonb)`,
    [randomUUID(), actor.id, action, targetUserId, JSON.stringify(detail)],
  );
}

export class UserAdminService {
  constructor(private readonly database: HubDatabase) {}

  async list(): Promise<ManagedUser[]> {
    const result = await this.database.query<UserAdminRow>(
      `SELECT id, login, display_name, role, disabled, must_change_password, created_at, last_login_at
       FROM hub_users ORDER BY disabled, created_at, login`,
    );
    return result.rows.map(managedUser);
  }

  async create(
    actor: PublicUser,
    input: { login: string; displayName: string; role: 'ADMIN' | 'MEMBER'; password: string },
  ): Promise<ManagedUser> {
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(input.login)) {
      throw new HubHttpError('INVALID_LOGIN', '登录名需为 3–64 位字母、数字、点、下划线或连字符', 400);
    }
    const id = randomUUID();
    const passwordHash = await hashPassword(input.password);
    return this.database.transaction(async (transaction) => {
      const duplicate = await transaction.query<{ id: string }>('SELECT id FROM hub_users WHERE login = $1', [input.login]);
      if (duplicate.rowCount > 0) throw new HubHttpError('LOGIN_EXISTS', '登录名已存在', 409);
      const inserted = await transaction.query<UserAdminRow>(
        `INSERT INTO hub_users
           (id, login, display_name, role, all_tenants, password_hash, disabled, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6, false, true)
         RETURNING id, login, display_name, role, disabled, must_change_password, created_at, last_login_at`,
        [id, input.login, input.displayName.trim(), input.role, input.role === 'ADMIN', passwordHash],
      );
      await audit(transaction, actor, 'user.created', id, { login: input.login, role: input.role });
      return managedUser(inserted.rows[0]!);
    });
  }

  async disable(actor: PublicUser, targetUserId: string): Promise<void> {
    if (actor.id === targetUserId) throw new HubHttpError('CANNOT_DISABLE_SELF', '不能停用当前登录的管理员账号', 409);
    await this.database.transaction(async (transaction) => {
      const target = await transaction.query<{ id: string; login: string; role: Role; disabled: boolean }>(
        'SELECT id, login, role, disabled FROM hub_users WHERE id = $1 FOR UPDATE',
        [targetUserId],
      );
      const user = target.rows[0];
      if (!user) throw new HubHttpError('USER_NOT_FOUND', '用户不存在', 404);
      if (user.role === 'ADMIN' && !user.disabled) {
        const admins = await transaction.query<{ count: string }>(
          "SELECT COUNT(*) AS count FROM hub_users WHERE role = 'ADMIN' AND disabled = false",
        );
        if (Number(admins.rows[0]?.count ?? 0) <= 1) {
          throw new HubHttpError('LAST_ADMIN_REQUIRED', '必须保留至少一名可用管理员', 409);
        }
      }
      await transaction.query(
        'UPDATE hub_users SET disabled = true, updated_at = now() WHERE id = $1',
        [targetUserId],
      );
      await transaction.query(
        'UPDATE hub_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [targetUserId],
      );
      await audit(transaction, actor, 'user.disabled', targetUserId, { login: user.login });
    });
  }

  async resetPassword(actor: PublicUser, targetUserId: string, newPassword: string): Promise<void> {
    const passwordHash = await hashPassword(newPassword);
    await this.database.transaction(async (transaction) => {
      const target = await transaction.query<{ login: string }>(
        'SELECT login FROM hub_users WHERE id = $1 FOR UPDATE',
        [targetUserId],
      );
      if (!target.rows[0]) throw new HubHttpError('USER_NOT_FOUND', '用户不存在', 404);
      await transaction.query(
        `UPDATE hub_users
         SET password_hash = $2, must_change_password = true, updated_at = now()
         WHERE id = $1`,
        [targetUserId, passwordHash],
      );
      await transaction.query(
        'UPDATE hub_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [targetUserId],
      );
      await audit(transaction, actor, 'user.password.reset', targetUserId, { login: target.rows[0].login });
    });
  }
}
