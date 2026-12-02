import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildReadModel } from '../src/legacy.js';

test('旧数据只读导入保守映射并剥离事件敏感字段', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'publishcenter-hub-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = path.join(root, 'publish-pipeline', 'auth-manager');
  const authState = path.join(root, 'publish-pipeline', 'auth-state');
  await mkdir(auth, { recursive: true });
  await mkdir(authState, { recursive: true });
  await writeFile(path.join(auth, 'enterprises.json'), JSON.stringify({ active: '企业A', list: [{ name: '企业A' }] }), 'utf8');
  await writeFile(path.join(auth, 'client-scope.json'), '{}', 'utf8');
  await writeFile(path.join(root, 'publish-pipeline', 'progress.json'), JSON.stringify({
    '企业A:测试标题:csdn': { status: 'done', url: 'https://example.test/a', ts: '2026-11-17T00:00:00.000Z' },
    '企业B:无链接标题:sohu': { status: 'done', url: 'javascript:alert(1)', ts: '2026-11-17T00:00:00.000Z' },
    orphan: { status: 'retry' },
  }), 'utf8');
  await writeFile(path.join(authState, 'publish-feed.jsonl'), [
    JSON.stringify({ ts: '2026-11-17T00:00:00.000Z', phase: 'item', status: 'done', ent: '企业A', platform: 'csdn', title: '测试标题', url: 'https://secret.invalid', err: 'secret', token: 'secret', seq: 1 }),
    '{bad-json',
  ].join('\n'), 'utf8');

  const model = await buildReadModel(root, { scopeLoader: () => ({ rows: [], err: null }) });
  assert.equal(model.intents.length, 3);
  assert.equal(model.deliveries.length, 1);
  assert.equal(model.import_report.malformed_feed_lines, 1);
  assert.equal(model.import_report.unassigned_records, 1);
  assert.equal(model.tenants.find((tenant) => tenant.source_label === '企业B')?.review_status, 'NEEDS_MAPPING');
  const withoutUrl = model.attempts.find((attempt) => attempt.platform === 'sohu');
  assert.equal(withoutUrl?.state, 'NEEDS_HUMAN');
  assert.equal(withoutUrl?.submission_stage, 'LEGACY_UNKNOWN');
  const event = model.events[0]!;
  assert.equal(event.job_id, model.jobs[0]!.id);
  assert.deepEqual(event.payload, { seq: 1 });
  assert.equal(JSON.stringify(event.payload).includes('secret'), false);
});
