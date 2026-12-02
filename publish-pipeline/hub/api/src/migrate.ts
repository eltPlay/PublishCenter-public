import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HubDatabase } from './database.js';

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../migrations/', import.meta.url));

export async function migrateDatabase(database: HubDatabase): Promise<string[]> {
  const appliedNow: string[] = [];
  await database.transaction(async (transaction) => {
    await transaction.query("SELECT pg_advisory_xact_lock(hashtext($1))", ['publishcenter_hub_migrations']);
    await transaction.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await transaction.query<{ version: string }>('SELECT version FROM schema_migrations');
    const versions = new Set(applied.rows.map((row) => row.version));
    const files = (await readdir(MIGRATIONS_DIRECTORY)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
    for (const file of files) {
      const version = path.basename(file, '.sql');
      if (versions.has(version)) continue;
      const sql = await readFile(path.join(MIGRATIONS_DIRECTORY, file), 'utf8');
      await transaction.execute(sql);
      await transaction.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
      versions.add(version);
      appliedNow.push(version);
    }
  });
  return appliedNow;
}
