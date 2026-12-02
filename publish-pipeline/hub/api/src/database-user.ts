import { randomUUID } from 'node:crypto';
import type { HubDatabase } from './database.js';
import { hashPassword } from './auth.js';
import type { Role, UserRecord } from './types.js';

export interface NewDatabaseUser {
  login: string;
  displayName: string;
  role: Role;
  tenantIds: string[] | ['*'];
  password: string;
  mustChangePassword?: boolean;
}

export async function createDatabaseUser(database: HubDatabase, input: NewDatabaseUser): Promise<UserRecord> {
  if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(input.login)) throw new Error('无效登录名');
  if (!['ADMIN', 'VIEWER', 'MEMBER'].includes(input.role)) throw new Error('无效角色');
  if (input.tenantIds.length === 0 && input.role !== 'MEMBER') throw new Error('除 MEMBER 外，至少指定一个租户范围');
  if (input.role === 'MEMBER' && input.tenantIds.length > 0) throw new Error('MEMBER 必须通过客户归属或授权获得客户，不能使用静态租户范围');
  if (input.role === 'ADMIN' && !input.tenantIds.includes('*')) throw new Error('ADMIN 必须使用全部租户范围 *');
  if (input.role !== 'ADMIN' && input.tenantIds.includes('*')) throw new Error('只有管理员可以获得全部租户范围');
  const migrated = await database.query<{ version: string }>("SELECT version FROM schema_migrations WHERE version = '006_member_customers'");
  if (migrated.rowCount !== 1) throw new Error('DATABASE_MIGRATION_REQUIRED: 请先执行 db:migrate');
  const allTenants = input.tenantIds.includes('*');
  if (!allTenants && input.tenantIds.length > 0) {
    const tenants = await database.query<{ id: string }>('SELECT id FROM tenants WHERE id = ANY($1::text[])', [input.tenantIds]);
    if (tenants.rows.length !== new Set(input.tenantIds).size) throw new Error('一个或多个租户 ID 不存在，请先导入并核对租户');
  }
  const user: UserRecord = {
    id: randomUUID(),
    login: input.login,
    display_name: input.displayName,
    role: input.role,
    tenant_ids: input.tenantIds,
    password_hash: await hashPassword(input.password),
    disabled: false,
    must_change_password: input.mustChangePassword ?? input.role === 'MEMBER',
  };
  await database.transaction(async (transaction) => {
    const duplicate = await transaction.query<{ id: string }>('SELECT id FROM hub_users WHERE login = $1', [input.login]);
    if (duplicate.rowCount > 0) throw new Error(`登录名已存在：${input.login}`);
    await transaction.query(
      `INSERT INTO hub_users
         (id, login, display_name, role, all_tenants, password_hash, disabled, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, false, $7)`,
      [user.id, user.login, user.display_name, user.role, allTenants, user.password_hash, Boolean(user.must_change_password)],
    );
    if (!allTenants) {
      for (const tenantId of new Set(input.tenantIds)) {
        await transaction.query('INSERT INTO user_tenant_scopes (user_id, tenant_id) VALUES ($1, $2)', [user.id, tenantId]);
      }
    }
  });
  return user;
}
