import { randomBytes } from 'node:crypto';
import { PgDatabase } from './database.js';
import { createDatabaseUser } from './database-user.js';
import type { Role } from './types.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const url = process.env.HUB_DATABASE_URL;
if (!url) throw new Error('必须设置 HUB_DATABASE_URL；不会使用默认数据库或默认口令');
const login = argument('--login');
if (!login) throw new Error('必须提供 --login');
const role = (argument('--role') ?? 'VIEWER').toUpperCase() as Role;
const tenantArgument = argument('--tenant');
const tenantIds = tenantArgument === '*' ? (['*'] as ['*']) : (tenantArgument ?? '').split(',').map((item) => item.trim()).filter(Boolean);
const password = randomBytes(18).toString('base64url');
const database = new PgDatabase(url);
try {
  const user = await createDatabaseUser(database, {
    login,
    displayName: argument('--display') ?? login,
    role,
    tenantIds,
    password,
  });
  console.log(JSON.stringify({
    ok: true,
    user: { id: user.id, login: user.login, display_name: user.display_name, role: user.role, tenant_ids: user.tenant_ids },
    password_once: password,
    notice: '密码仅显示这一次；数据库只保存 scrypt 哈希。',
  }, null, 2));
} finally {
  await database.close();
}
