import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from './auth.js';
import type { Role, UserRecord } from './types.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const login = argument('--login');
if (!login || !/^[a-zA-Z0-9_.-]{3,64}$/.test(login)) throw new Error('必须提供有效的 --login');
const role = (argument('--role') ?? 'VIEWER').toUpperCase() as Role;
if (!['ADMIN', 'VIEWER', 'MEMBER'].includes(role)) throw new Error('--role 只支持 ADMIN、VIEWER 或 MEMBER');
const tenantArgument = argument('--tenant');
if (role === 'VIEWER' && !tenantArgument) throw new Error('VIEWER 必须用 --tenant 指定租户 ID，多个用逗号分隔');
const tenantIds = tenantArgument === '*' ? (['*'] as ['*']) : (tenantArgument ?? '').split(',').map((item) => item.trim()).filter(Boolean);
if (tenantIds.length === 0 && role !== 'MEMBER') throw new Error('除 MEMBER 外，至少指定一个租户范围');
if (role === 'MEMBER' && tenantIds.length > 0) throw new Error('MEMBER 的客户权限由客户归属与授权决定，不接受 --tenant');
if (role === 'ADMIN' && tenantArgument !== '*') throw new Error('ADMIN 必须用 --tenant * 明确全部租户范围');
if (role !== 'ADMIN' && tenantIds.includes('*')) throw new Error('只有管理员可以获得全部租户范围');

const defaultRoot = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const allowedDirectory = path.join(defaultRoot, '临时文件', 'phase1-hub');
const output = path.resolve(argument('--out') ?? path.join(allowedDirectory, 'users.json'));
const relative = path.relative(allowedDirectory, output);
if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('用户文件只能写入 临时文件/phase1-hub/');

let users: UserRecord[] = [];
try {
  const current = JSON.parse(await readFile(output, 'utf8')) as { users: UserRecord[] };
  users = current.users;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
if (users.some((user) => user.login === login)) throw new Error(`登录名已存在：${login}`);

const password = randomBytes(18).toString('base64url');
const user: UserRecord = {
  id: randomUUID(),
  login,
  display_name: argument('--display') ?? login,
  role,
  tenant_ids: tenantIds,
  password_hash: await hashPassword(password),
  disabled: false,
  must_change_password: role === 'MEMBER',
};
users.push(user);
await mkdir(path.dirname(output), { recursive: true });
const temporary = `${output}.${process.pid}.tmp`;
await writeFile(temporary, `${JSON.stringify({ schema_version: 1, users }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
await rename(temporary, output);
console.log(JSON.stringify({
  ok: true,
  output,
  user: { id: user.id, login: user.login, display_name: user.display_name, role: user.role, tenant_ids: user.tenant_ids },
  password_once: password,
  notice: '密码仅显示这一次；文件只保存 scrypt 哈希。',
}, null, 2));
