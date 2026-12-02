import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReadModel } from './legacy.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const defaultRoot = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const workspaceRoot = path.resolve(argument('--root') ?? defaultRoot);
const allowedDirectory = path.join(workspaceRoot, '临时文件', 'phase1-hub');
const output = path.resolve(argument('--out') ?? path.join(allowedDirectory, 'read-model.json'));
const relative = path.relative(allowedDirectory, output);
if (relative.startsWith('..') || path.isAbsolute(relative)) {
  throw new Error('只读数据模型只能写入工作空间的 临时文件/phase1-hub/');
}

const model = await buildReadModel(workspaceRoot);
await mkdir(path.dirname(output), { recursive: true });
const temporary = `${output}.${process.pid}.tmp`;
await writeFile(temporary, `${JSON.stringify(model, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
await rename(temporary, output);
console.log(JSON.stringify({ ok: true, output, report: model.import_report }, null, 2));
