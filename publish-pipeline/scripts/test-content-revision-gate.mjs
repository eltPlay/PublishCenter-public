// 1128 r13s 硬线机器校验：内容正本/创作归属门禁（assertContentRevisionBinding）。
// 只读断言，不入队、不改库。复验：runtime\node\node.exe publish-pipeline\scripts\test-content-revision-gate.mjs
import { PgDatabase } from '../hub/api/dist/database.js';
import { WorkerControl } from '../hub/api/dist/worker-control.js';
const db = new PgDatabase(process.env.HUB_DATABASE_URL);
const control = new WorkerControl(db);
let pass = 0, fail = 0;
const expect = async (name, fn, code) => {
  try { await fn(); if (code) { console.log('FAIL', name, 'expected reject', code); fail++; } else { pass++; } }
  catch (e) { const c = e && e.code; if (code && c === code) pass++; else { console.log('FAIL', name, 'got', c, 'want', code); fail++; } }
};
try {
  const cur = await db.query("SELECT a.id AS asset_id, r.id AS rev_id, r.content_text, r.content_sha256 FROM content_assets a JOIN content_revisions r ON r.id=a.current_revision_id WHERE a.id='asset_8c34c977-ee81-4026-bf6b-fb77a2e71366'");
  const row = cur.rows[0];
  if (!row) { console.log('FAIL fixture missing'); process.exit(1); }
  await expect('valid binding resolves', () => control.assertContentRevisionBinding(row.asset_id, row.rev_id, row.content_text, row.content_sha256), null);
  await expect('missing asset rejected', () => control.assertContentRevisionBinding('', row.rev_id, row.content_text, row.content_sha256), 'CONTENT_REVISION_REQUIRED');
  await expect('missing revision rejected', () => control.assertContentRevisionBinding(row.asset_id, '', row.content_text, row.content_sha256), 'CONTENT_REVISION_REQUIRED');
  await expect('sha drift rejected', () => control.assertContentRevisionBinding(row.asset_id, row.rev_id, row.content_text, '0'.repeat(64)), 'CONTENT_REVISION_MISMATCH');
  await expect('content drift rejected', () => control.assertContentRevisionBinding(row.asset_id, row.rev_id, row.content_text + 'x', row.content_sha256), 'CONTENT_REVISION_MISMATCH');
  await expect('foreign revision rejected', () => control.assertContentRevisionBinding(row.asset_id, 'rev_b138fd78-0e49-4568-adfe-1763475d428a', row.content_text, row.content_sha256), 'CONTENT_REVISION_MISMATCH');
  console.log(`content-revision-gate: pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
} finally { control.close(); await db.close(); }