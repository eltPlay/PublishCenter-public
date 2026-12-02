import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgDatabase } from './database.js';
import { importReadModel } from './database-import.js';
import { buildReadModel } from './legacy.js';

function argument(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
}

const url = process.env.HUB_DATABASE_URL;
if (!url) throw new Error('必须设置 HUB_DATABASE_URL；不会使用默认数据库或默认口令');
const defaultRoot = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const workspaceRoot = path.resolve(argument('--root') ?? defaultRoot);
const model = await buildReadModel(workspaceRoot);
const database = new PgDatabase(url);
try {
  const result = await importReadModel(database, model);
  console.log(JSON.stringify({ ok: true, import_id: result.importId, report: result.report, legacy_files_modified: false }, null, 2));
} finally {
  await database.close();
}
