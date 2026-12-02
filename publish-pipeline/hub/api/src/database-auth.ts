import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { HubDatabase } from './database.js';
import type { AuthProvider } from './auth-contract.js';
import { hashPassword, LoginRateLimitError, verifyPassword } from './auth.js';
import type { PublicUser, Role, UserRecord } from './types.js';

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MINUTES = 15;
const LOGIN_MAX_FAILURES = 5;

interface UserRow {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  all_tenants: boolean;
  password_hash: string;
  disabled: boolean;
  must_change_password: boolean;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class DatabaseAuthService implements AuthProvider {
  private constructor(private readonly database: HubDatabase) {}

  static async load(database: HubDatabase): Promise<DatabaseAuthService> {
    const migrated = await database.query<{ version: string }>("SELECT version FROM schema_migrations WHERE version = '006_member_customers'");
    if (migrated.rowCount !== 1) throw new Error('DATABASE_MIGRATION_REQUIRED: 请先执行 db:migrate');
    return new DatabaseAuthService(database);
  }

  async isConfigured(): Promise<boolean> {
    const result = await this.database.query<{ configured: boolean }>('SELECT EXISTS (SELECT 1 FROM hub_users) AS configured');
    return result.rows[0]?.configured === true;
  }

  private async withScopes(row: UserRow): Promise<UserRecord> {
    const allTenants = row.role === 'ADMIN';
    const scopes = allTenants ? { rows: [] as { tenant_id: string }[] } : row.role === 'MEMBER'
      ? await this.database.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM (
           SELECT id AS tenant_id FROM tenants WHERE owner_user_id = $1 AND customer_status = 'ACTIVE'
           UNION
           SELECT cm.tenant_id FROM customer_memberships cm
           JOIN tenants t ON t.id = cm.tenant_id
           WHERE cm.user_id = $1 AND cm.status = 'ACTIVE' AND t.customer_status = 'ACTIVE'
         ) scopes ORDER BY tenant_id`,
        [row.id],
      )
      : await this.database.query<{ tenant_id: string }>(
        `SELECT us.tenant_id FROM user_tenant_scopes us
         JOIN tenants t ON t.id = us.tenant_id
         WHERE us.user_id = $1 AND t.customer_status = 'ACTIVE'
         ORDER BY us.tenant_id`,
        [row.id],
      );
    return {
      id: row.id,
      login: row.login,
      display_name: row.display_name,
      role: row.role,
      tenant_ids: allTenants ? ['*'] : scopes.rows.map((scope) => scope.tenant_id),
      password_hash: row.password_hash,
      disabled: row.disabled,
      must_change_password: row.must_change_password,
    };
  }

  private publicUser(user: UserRecord): PublicUser {
    return {
      id: user.id,
      login: user.login,
      display_name: user.display_name,
      role: user.role,
      tenant_ids: user.tenant_ids,
      must_change_password: Boolean(user.must_change_password),
    };
  }

  private async byLogin(login: string): Promise<UserRecord | null> {
    const result = await this.database.query<UserRow>('SELECT * FROM hub_users WHERE login = $1', [login]);
    return result.rows[0] ? this.withScopes(result.rows[0]) : null;
  }

  private async byId(id: string): Promise<UserRecord | null> {
    const result = await this.database.query<UserRow>('SELECT * FROM hub_users WHERE id = $1', [id]);
    return result.rows[0] ? this.withScopes(result.rows[0]) : null;
  }

  private async audit(userId: string | null, action: string, resourceId: string | null, detail: Record<string, unknown>): Promise<void> {
    await this.database.query(
      `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
       VALUES ($1, $2, NULL, $3, 'session', $4, $5::jsonb)`,
      [randomUUID(), userId, action, resourceId, JSON.stringify(detail)],
    );
  }

  async login(login: string, password: string, remoteAddress: string): Promise<{ session_id: string; user: PublicUser } | null> {
    if (!(await this.isConfigured())) throw new Error('AUTH_NOT_CONFIGURED');
    const keyHash = hash(`${remoteAddress}|${login}`);
    const failures = await this.database.query<{ failure_count: number; reset_at: Date | string }>(
      'SELECT failure_count, reset_at FROM auth_login_failures WHERE key_hash = $1',
      [keyHash],
    );
    const failure = failures.rows[0];
    if (failure && failure.failure_count >= LOGIN_MAX_FAILURES && new Date(failure.reset_at).getTime() > Date.now()) {
      throw new LoginRateLimitError();
    }

    const user = await this.byLogin(login);
    const valid = user && !user.disabled ? await verifyPassword(password, user.password_hash) : false;
    if (!user || user.disabled || !valid) {
      await this.database.query(
        `INSERT INTO auth_login_failures (key_hash, failure_count, reset_at)
         VALUES ($1, 1, now() + ($2::text || ' minutes')::interval)
         ON CONFLICT (key_hash) DO UPDATE SET
           failure_count = CASE WHEN auth_login_failures.reset_at <= now() THEN 1 ELSE auth_login_failures.failure_count + 1 END,
           reset_at = CASE WHEN auth_login_failures.reset_at <= now()
             THEN now() + ($2::text || ' minutes')::interval
             ELSE auth_login_failures.reset_at END,
           updated_at = now()`,
        [keyHash, LOGIN_WINDOW_MINUTES],
      );
      await this.audit(user?.id ?? null, 'auth.login.failed', null, { login, reason: 'invalid_credentials' });
      return null;
    }

    await this.database.query('DELETE FROM auth_login_failures WHERE key_hash = $1', [keyHash]);
    const sessionId = randomBytes(32).toString('base64url');
    const sessionHash = hash(sessionId);
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        'INSERT INTO hub_sessions (session_hash, user_id, expires_at) VALUES ($1, $2, $3)',
        [sessionHash, user.id, new Date(Date.now() + SESSION_TTL_MS)],
      );
      await transaction.query('UPDATE hub_users SET last_login_at = now() WHERE id = $1', [user.id]);
    });
    const safeUser = this.publicUser(user);
    await this.audit(user.id, 'auth.login.succeeded', sessionHash, { login });
    return { session_id: sessionId, user: safeUser };
  }

  async authenticate(sessionId: string | undefined) {
    if (!sessionId) return null;
    const sessionHash = hash(sessionId);
    const result = await this.database.query<{ user_id: string; expires_at: Date | string; revoked_at: Date | string | null }>(
      'SELECT user_id, expires_at, revoked_at FROM hub_sessions WHERE session_hash = $1',
      [sessionHash],
    );
    const session = result.rows[0];
    if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) return null;
    const user = await this.byId(session.user_id);
    if (!user || user.disabled) return null;
    await this.database.query(
      "UPDATE hub_sessions SET last_seen_at = now() WHERE session_hash = $1 AND last_seen_at < now() - interval '5 minutes'",
      [sessionHash],
    );
    return { session_id: sessionId, user: this.publicUser(user) };
  }

  async changePassword(sessionId: string, currentPassword: string, newPassword: string): Promise<PublicUser | null> {
    const context = await this.authenticate(sessionId);
    if (!context) return null;
    const user = await this.byId(context.user.id);
    if (!user || !(await verifyPassword(currentPassword, user.password_hash))) return null;
    const nextHash = await hashPassword(newPassword);
    await this.database.transaction(async (transaction) => {
      await transaction.query(
        `UPDATE hub_users
         SET password_hash = $2, must_change_password = false, updated_at = now()
         WHERE id = $1`,
        [user.id, nextHash],
      );
      await transaction.query(
        `UPDATE hub_sessions SET revoked_at = now()
         WHERE user_id = $1 AND session_hash <> $2 AND revoked_at IS NULL`,
        [user.id, hash(sessionId)],
      );
      await transaction.query(
        `INSERT INTO audit_logs (id, actor_user_id, tenant_id, action, resource_type, resource_id, detail)
         VALUES ($1, $2, NULL, 'auth.password.changed', 'user', $2, '{}'::jsonb)`,
        [randomUUID(), user.id],
      );
    });
    return this.publicUser({ ...user, password_hash: nextHash, must_change_password: false });
  }

  async logout(sessionId: string): Promise<void> {
    const sessionHash = hash(sessionId);
    const result = await this.database.query<{ user_id: string }>(
      'UPDATE hub_sessions SET revoked_at = now() WHERE session_hash = $1 AND revoked_at IS NULL RETURNING user_id',
      [sessionHash],
    );
    if (result.rows[0]) await this.audit(result.rows[0].user_id, 'auth.logout', sessionHash, {});
  }
}
