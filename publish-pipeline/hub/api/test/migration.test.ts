import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { migrateDatabase } from '../src/migrate.js';
import { PGliteDatabase } from './pglite-database.js';

test('PostgreSQL 001–013 迁移可重复执行且约束有效', async () => {
  const pglite = new PGlite();
  const database = new PGliteDatabase(pglite);
  try {
    const applied = await migrateDatabase(database);
    const versions = ['001_read_only_core', '002_persistence', '003_worker_control', '004_publish_dry_run', '005_tenant_worker_bindings', '006_member_customers', '007_content_assets', '008_content_media_and_reference', '009_account_groups', '010_shunqi_fill_publish', '011_job_requested_by', '012_idempotency_dlq', '013_risk_remote'];
    assert.deepEqual(applied, versions);
    assert.deepEqual(await migrateDatabase(database), []);
    const tables = await database.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    assert.ok(tables.rows.length >= 22);
    const version = await database.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(version.rows.map((row) => row.version), versions);
    const mediaColumns = await database.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'content_assets' AND column_name IN ('reuse_mode', 'source_path', 'source_size', 'source_mtime')",
    );
    assert.equal(mediaColumns.rows.length, 4);
    const bytesColumn = await database.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'content_revisions' AND column_name = 'content_bytes'",
    );
    assert.equal(bytesColumn.rows.length, 1);
    const groupColumns = await database.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'account_groups' AND column_name IN ('platforms', 'status')",
    );
    assert.equal(groupColumns.rows.length, 2);
    await database.query(
      "INSERT INTO tenants (id, source_label, display_name, environment, review_status) VALUES ('tenant-a', '企业A', '企业A', 'UNREVIEWED', 'PENDING')",
    );
    await assert.rejects(database.query(
      "INSERT INTO tenants (id, source_label, display_name, environment, review_status) VALUES ('tenant-b', '企业B', '企业B', 'PRODUCTION', 'PENDING')",
    ));
    const unknownWorker = await database.query<{ state: string }>(
      "INSERT INTO workers (id, label, state) VALUES ('worker-a', 'worker-a', 'UNKNOWN') RETURNING state",
    );
    assert.equal(unknownWorker.rows[0]?.state, 'UNKNOWN');
    await assert.rejects(database.query(
      "INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, payload) VALUES ('job-real-publish', 'tenant-a', 'real.publish', 'a', '{}')",
    ));
    await database.query(
      "INSERT INTO execution_jobs (id, tenant_id, job_type, group_key, payload) VALUES ('job-dry-run', 'tenant-a', 'legacy.shunqi.dry_run', 'a', '{}')",
    );
  } finally {
    await database.close();
  }
});
