import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PublicUser, Role, UserRecord } from './types.js';

function scrypt(password: string, salt: Buffer, length: number, options: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, length, options, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

interface Session {
  user: PublicUser;
  expires_at: number;
}

interface FailureWindow {
  count: number;
  reset_at: number;
}

export class LoginRateLimitError extends Error {
  constructor() {
    super('登录失败次数过多，请稍后再试');
    this.name = 'LoginRateLimitError';
  }
}

function publicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    login: user.login,
    display_name: user.display_name,
    role: user.role,
    tenant_ids: [...user.tenant_ids] as string[] | ['*'],
    must_change_password: Boolean(user.must_change_password),
  };
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12) throw new Error('密码至少 12 个字符');
  const salt = randomBytes(16);
  const derived = (await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 })) as Buffer;
  return ['scrypt', '16384', '8', '1', salt.toString('base64url'), derived.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (n !== 16384 || r !== 8 || p !== 1) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  if (salt.length !== 16 || expected.length !== 64) return false;
  const actual = (await scrypt(password, salt, expected.length, { N: n, r, p })) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function validateUsers(value: unknown): UserRecord[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { users?: unknown }).users)) {
    throw new Error('用户文件必须包含 users 数组');
  }
  const users = (value as { users: UserRecord[] }).users;
  const logins = new Set<string>();
  for (const user of users) {
    if (!user.id || !/^[a-zA-Z0-9_.-]{3,64}$/.test(user.login)) throw new Error('用户 ID 或登录名无效');
    if (logins.has(user.login)) throw new Error(`重复登录名：${user.login}`);
    logins.add(user.login);
    if (!['ADMIN', 'VIEWER', 'MEMBER'].includes(user.role)) throw new Error(`无效角色：${user.role as Role}`);
    if (!Array.isArray(user.tenant_ids) || (user.tenant_ids.length === 0 && user.role !== 'MEMBER')) {
      throw new Error('除 MEMBER 外，每个用户必须声明租户范围');
    }
    if (user.role !== 'ADMIN' && user.tenant_ids.includes('*')) throw new Error('只有管理员可以获得全部租户范围');
    if (!user.password_hash.startsWith('scrypt$')) throw new Error('只接受 scrypt 密码哈希');
    user.disabled = Boolean(user.disabled);
    user.must_change_password = Boolean(user.must_change_password);
  }
  return users;
}

export class AuthService {
  private readonly sessions = new Map<string, Session>();
  private readonly failures = new Map<string, FailureWindow>();

  private constructor(private readonly users: UserRecord[], private readonly configured: boolean) {}

  static async load(filePath: string): Promise<AuthService> {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
      return new AuthService(validateUsers(parsed), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new AuthService([], false);
      throw error;
    }
  }

  async isConfigured(): Promise<boolean> {
    return this.configured;
  }

  async login(login: string, password: string, remoteAddress: string): Promise<{ session_id: string; user: PublicUser } | null> {
    if (!this.configured) throw new Error('AUTH_NOT_CONFIGURED');
    const key = `${remoteAddress}|${login}`;
    const now = Date.now();
    const window = this.failures.get(key);
    if (window && window.reset_at > now && window.count >= LOGIN_MAX_FAILURES) throw new LoginRateLimitError();
    if (window && window.reset_at <= now) this.failures.delete(key);

    const user = this.users.find((candidate) => candidate.login === login && !candidate.disabled);
    const valid = user ? await verifyPassword(password, user.password_hash) : false;
    if (!user || !valid) {
      const current = this.failures.get(key);
      this.failures.set(key, {
        count: (current?.count ?? 0) + 1,
        reset_at: current?.reset_at ?? now + LOGIN_WINDOW_MS,
      });
      return null;
    }
    this.failures.delete(key);
    const sessionId = randomBytes(32).toString('base64url');
    const safeUser = publicUser(user);
    this.sessions.set(sessionId, { user: safeUser, expires_at: now + SESSION_TTL_MS });
    return { session_id: sessionId, user: safeUser };
  }

  async authenticate(sessionId: string | undefined): Promise<{ session_id: string; user: PublicUser } | null> {
    if (!sessionId) return null;
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.expires_at <= Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }
    const current = this.users.find((user) => user.id === session.user.id && !user.disabled);
    if (!current) return null;
    session.user = publicUser(current);
    return { session_id: sessionId, user: session.user };
  }

  async changePassword(sessionId: string, currentPassword: string, newPassword: string): Promise<PublicUser | null> {
    const context = await this.authenticate(sessionId);
    const user = context ? this.users.find((candidate) => candidate.id === context.user.id) : null;
    if (!context || !user || !(await verifyPassword(currentPassword, user.password_hash))) return null;
    user.password_hash = await hashPassword(newPassword);
    user.must_change_password = false;
    const safeUser = publicUser(user);
    for (const [id, session] of this.sessions) {
      if (session.user.id !== user.id) continue;
      if (id === sessionId) session.user = safeUser;
      else this.sessions.delete(id);
    }
    return safeUser;
  }

  async logout(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
}
