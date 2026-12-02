import { PgDatabase } from './database.js';
import { migrateDatabase } from './migrate.js';

const url = process.env.HUB_DATABASE_URL;
if (!url) throw new Error('必须设置 HUB_DATABASE_URL；不会使用默认数据库或默认口令');
const database = new PgDatabase(url);
try {
  const applied = await migrateDatabase(database);
  console.log(JSON.stringify({ ok: true, applied, storage: 'postgresql' }, null, 2));
} finally {
  await database.close();
}
