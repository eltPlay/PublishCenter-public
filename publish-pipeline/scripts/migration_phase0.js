#!/usr/bin/env node
/**
 * PublishCenter Hub Phase 0 —— 只读基线、契约校验与自测。
 *
 * 用法（工作空间根）：
 *   runtime\node\node.exe publish-pipeline\scripts\migration_phase0.js snapshot
 *   runtime\node\node.exe publish-pipeline\scripts\migration_phase0.js validate
 *   runtime\node\node.exe publish-pipeline\scripts\migration_phase0.js --selftest
 *
 * 安全边界：
 *   · 不调用 publish/probe，不启动浏览器，不访问外部平台。
 *   · 快照只记录结构、计数、时间范围、相对路径和哈希，不记录正文、URL、Cookie、口令。
 *   · 唯一默认写入位是 临时文件/phase0-baseline/baseline-snapshot.json。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const PIPE = path.resolve(__dirname, '..');
const ROOT = path.resolve(PIPE, '..');
const PHASE_DIR = path.join(PIPE, 'lib', 'migration', 'phase0');
const DEFAULT_OUTPUT = path.join('临时文件', 'phase0-baseline', 'baseline-snapshot.json');
const CORE_FILES = [
  'publish-pipeline/index.js',
  'publish-pipeline/auth-manager/server.js',
  'publish-pipeline/auth-manager/public/index-unified.html',
  'publish-pipeline/auth-manager/store.js',
  'publish-pipeline/auth-manager/enterprises.json',
  'publish-pipeline/auth-manager/client-scope.json',
  'publish-pipeline/config.json',
  'publish-pipeline/lib/state.js',
  'publish-pipeline/lib/publock.js',
  'publish-pipeline/lib/registry.js',
  'publish-pipeline/lib/driver.js',
  'publish-pipeline/lib/wsroot.js',
  'publish-pipeline/lib/client-scope.js',
  'publish-pipeline/cron/daily-night.taskbook.md',
  'publish-pipeline/cron/daily-morning.taskbook.md',
  'publish-pipeline/cron/tenant_f-selfmedia-create.taskbook.md',
  'publish-pipeline/cron/tenant_f-selfmedia-publish.taskbook.md',
  'publish-pipeline/sites/official-site/publish.js',
  'publish-pipeline/scripts/md2batch.py',
  'publish-pipeline/scripts/delivery_report.js',
  'publish-pipeline/scripts/collect_links.py',
  'publish-pipeline/scripts/deploy_http_server.js',
  'publish-pipeline/scripts/make_update_package.py',
  '.workbuddy/skills/geo-article-publish/scripts/backend_manual_import.js',
  '.workbuddy/skills/geo-article-publish/scripts/media_batch_publish.js',
  '.workbuddy/skills/geo-article-publish/scripts/tenant_f_geo_publish.js',
  '.workbuddy/skills/geo-article-generator/scripts/create_website_content.js',
  'runtime/selfcheck.js'
];
const SECRET_KEYS = new Set([
  'password', 'passwd', 'pwd', 'cookie', 'cookies', 'set-cookie', 'authorization',
  'token', 'access_token', 'refresh_token', 'secret', 'client_secret',
  'credential', 'credentials', 'session_key'
]);
const CONTENT_KEYS = new Set(['title', 'content', 'html', 'body', 'url', 'external_url', 'images']);

function posix(p) { return p.split(path.sep).join('/'); }
function inside(root, rel) {
  const base = path.resolve(root);
  const target = path.resolve(base, rel);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('路径越出工作空间: ' + rel);
  return target;
}
function rel(root, target) { return posix(path.relative(root, target)); }
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function hashFile(root, relative) {
  const file = inside(root, relative);
  const exists = fs.existsSync(file) && fs.statSync(file).isFile();
  return { path: relative, exists, bytes: exists ? fs.statSync(file).size : 0, sha256: exists ? sha256(file) : null };
}
function countBy(values) {
  const out = {};
  for (const value of values) {
    const key = String(value == null || value === '' ? 'missing' : value);
    out[key] = (out[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[0].localeCompare(b[0])));
}
function normalizeEnterprises(raw) {
  const list = raw && Array.isArray(raw.list) ? raw.list : [];
  return {
    entry_count: list.length,
    entries: list.map(item => typeof item === 'string' ? item : String(item && item.name || '')).filter(Boolean).sort(),
    has_global_active: Boolean(raw && Object.prototype.hasOwnProperty.call(raw, 'active')),
    port_offset_count: raw && raw.portOffsets && typeof raw.portOffsets === 'object' ? Object.keys(raw.portOffsets).length : 0
  };
}
function summarizeProgress(raw) {
  const rows = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.values(raw) : [];
  const fields = new Set();
  const statuses = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    Object.keys(row).forEach(key => fields.add(key));
    statuses.push(row.status);
  }
  return { record_count: rows.length, status_counts: countBy(statuses), field_names: [...fields].sort() };
}
function summarizeFeedText(text) {
  const fields = new Set();
  const steps = [];
  const statuses = [];
  const times = [];
  let records = 0;
  let malformed = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not object');
      records += 1;
      Object.keys(row).forEach(key => fields.add(key));
      steps.push(row.step);
      statuses.push(row.status);
      if (typeof row.ts === 'string') times.push(row.ts);
    } catch (_) { malformed += 1; }
  }
  times.sort();
  return {
    record_count: records,
    malformed_count: malformed,
    step_counts: countBy(steps),
    status_counts: countBy(statuses),
    field_names: [...fields].sort(),
    first_ts: times[0] || null,
    last_ts: times[times.length - 1] || null
  };
}
function assertSnapshotSafe(value, location = '$') {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (SECRET_KEYS.has(normalized)) throw new Error('快照含敏感字段 ' + location + '.' + key);
    if (CONTENT_KEYS.has(normalized)) throw new Error('快照含业务内容字段 ' + location + '.' + key);
    assertSnapshotSafe(child, location + '.' + key);
  }
}
function adapterInventory(root) {
  const dir = inside(root, 'publish-pipeline/platforms');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.(v3|v4)\.js$/.test(f)).sort() : [];
  const adapters = files.map(file => {
    const full = path.join(dir, file);
    const row = {
      file: 'publish-pipeline/platforms/' + file,
      sha256: sha256(full),
      name: null,
      publish_signature: false,
      probe_signature: false,
      capabilities: [],
      load_error: false
    };
    try {
      const adapter = require(full);
      row.name = adapter && adapter.name ? String(adapter.name) : null;
      row.publish_signature = Boolean(adapter && typeof adapter.publish === 'function');
      row.probe_signature = Boolean(adapter && typeof adapter.probe === 'function');
      row.capabilities = adapter && adapter.meta && Array.isArray(adapter.meta.capabilities) ? [...adapter.meta.capabilities].sort() : [];
    } catch (_) { row.load_error = true; }
    return row;
  });
  let registered = [];
  try {
    const registry = require(path.join(PIPE, 'lib', 'registry.js'));
    registered = registry.list().map(a => a.name).filter(Boolean).sort();
  } catch (_) { registered = []; }
  return { file_count: files.length, registered_names: registered, load_error_count: adapters.filter(a => a.load_error).length, adapters };
}
function scopeSummary(root) {
  const file = inside(root, 'publish-pipeline/auth-manager/client-scope.json');
  if (!fs.existsSync(file)) return { exists: false, valid: false, error_code: 'ENOENT', scope_row_count: 0, assignment_count: 0, machine_count: 0 };
  // 直接复用生产正本解析器，避免基线另写一套结构判断后与 fail-closed 语义漂移。
  const scope = require(path.join(PIPE, 'lib', 'client-scope.js')).load({ role: 'company', scopeFile: file });
  const rows = scope.rows || [];
  return {
    exists: true,
    valid: !scope.err,
    error_code: scope.code || null,
    scope_row_count: rows.length,
    assignment_count: rows.reduce((sum, row) => sum + row.platforms.length, 0),
    machine_count: new Set(rows.map(row => row.machine)).size
  };
}
function configSummary(root) {
  const file = inside(root, 'publish-pipeline/config.json');
  if (!fs.existsSync(file)) return { exists: false };
  const raw = readJson(file);
  const safe = {};
  for (const key of ['headless', 'idleCloseMin', 'idleCheckMin', 'recycleDefault', 'role']) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) safe[key] = raw[key];
  }
  return { exists: true, settings: safe };
}
function workflowInventory(root) {
  const dir = inside(root, 'publish-pipeline/cron');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.(taskbook\.md|prompt\.txt|json)$/.test(f)).sort() : [];
  return files.map(file => hashFile(root, 'publish-pipeline/cron/' + file));
}
function gitSummary(root) {
  try {
    const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dirtyText = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', ...CORE_FILES], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const dirty = dirtyText.split(/\r?\n/).filter(Boolean).map(line => line.slice(3)).sort();
    return { head, core_dirty_paths: dirty };
  } catch (_) { return { head: null, core_dirty_paths: [] }; }
}
function buildSnapshot(root = ROOT) {
  const progressFile = inside(root, 'publish-pipeline/progress.json');
  const feedFile = inside(root, 'publish-pipeline/auth-state/publish-feed.jsonl');
  const enterpriseFile = inside(root, 'publish-pipeline/auth-manager/enterprises.json');
  const snapshot = {
    schema_version: '0.1.0',
    generated_at: new Date().toISOString(),
    capture_mode: 'read_only_runtime_not_validated',
    git: gitSummary(root),
    core_files: CORE_FILES.map(file => hashFile(root, file)),
    enterprises: fs.existsSync(enterpriseFile) ? normalizeEnterprises(readJson(enterpriseFile)) : { entry_count: 0, entries: [], has_global_active: false, port_offset_count: 0 },
    adapters: adapterInventory(root),
    workflows: workflowInventory(root),
    progress: fs.existsSync(progressFile) ? summarizeProgress(readJson(progressFile)) : { record_count: 0, status_counts: {}, field_names: [] },
    feed: fs.existsSync(feedFile) ? summarizeFeedText(fs.readFileSync(feedFile, 'utf8')) : { record_count: 0, malformed_count: 0, step_counts: {}, status_counts: {}, field_names: [], first_ts: null, last_ts: null },
    client_scope: scopeSummary(root),
    runtime: configSummary(root),
    sensitive_values_included: false,
    external_actions_executed: false
  };
  assertSnapshotSafe(snapshot);
  return snapshot;
}
function resolveOutput(root, requested) {
  const output = inside(root, requested || DEFAULT_OUTPUT);
  const allowed = inside(root, path.join('临时文件', 'phase0-baseline'));
  if (output !== allowed && !output.startsWith(allowed + path.sep)) throw new Error('快照只能写入临时文件/phase0-baseline');
  return output;
}
function writeSnapshot(root = ROOT, requested) {
  const snapshot = buildSnapshot(root);
  const output = resolveOutput(root, requested);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temp = output + '.' + process.pid + '.' + crypto.randomBytes(5).toString('hex') + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  fs.renameSync(temp, output);
  return { output, snapshot };
}
function schemaErrors(schema, value, location = '$') {
  const errors = [];
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  if (value === null) {
    if (types.includes('null')) return errors;
    errors.push(location + ' 不允许 null');
    return errors;
  }
  const actual = Array.isArray(value) ? 'array' : typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
  const typeMatches = !types.length || types.some(type => type === actual || (type === 'number' && typeof value === 'number') || (type === 'integer' && Number.isInteger(value)));
  if (!typeMatches) {
    errors.push(location + ' 类型应为 ' + types.join('|') + '，实际为 ' + actual);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(location + ' 不在枚举范围内');
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errors.push(location + ' 长度不足');
    if (schema.pattern && !(new RegExp(schema.pattern).test(value))) errors.push(location + ' 格式不匹配');
  }
  if (typeof value === 'number' && schema.minimum != null && value < schema.minimum) errors.push(location + ' 小于最小值');
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(location + ' 数组项不足');
    if (schema.uniqueItems && new Set(value.map(v => JSON.stringify(v))).size !== value.length) errors.push(location + ' 数组项重复');
    if (schema.items) value.forEach((item, index) => errors.push(...schemaErrors(schema.items, item, location + '[' + index + ']')));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties || {};
    for (const key of schema.required || []) if (!Object.prototype.hasOwnProperty.call(value, key)) errors.push(location + ' 缺少 ' + key);
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(properties, key)) errors.push(location + ' 含未声明字段 ' + key);
    for (const [key, child] of Object.entries(value)) if (properties[key]) errors.push(...schemaErrors(properties[key], child, location + '.' + key));
  }
  return errors;
}
function assertContractExamples(contracts) {
  const errors = [];
  for (const [name, schema] of Object.entries(contracts.schemas || {})) {
    if (!Array.isArray(schema.examples) || !schema.examples.length) errors.push(name + ' 缺少示例');
    for (const [index, example] of (schema.examples || []).entries()) {
      for (const error of schemaErrors(schema, example)) errors.push(name + '.examples[' + index + '] ' + error);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return Object.keys(contracts.schemas || {}).length;
}
function validateRepository(root = ROOT) {
  const parity = readJson(path.join(PHASE_DIR, 'feature-parity.json'));
  const dictionary = readJson(path.join(PHASE_DIR, 'data-dictionary.json'));
  const contracts = readJson(path.join(PHASE_DIR, 'contracts.json'));
  const checks = [];
  function check(name, fn) {
    try { checks.push({ name, ok: true, detail: fn() }); }
    catch (error) { checks.push({ name, ok: false, detail: error.message }); }
  }
  check('contract_examples', () => assertContractExamples(contracts) + ' schemas');
  check('adapter_parity', () => {
    const inventory = adapterInventory(root);
    const expected = parity.platforms.map(p => p.id).sort();
    const actual = [...inventory.registered_names];
    if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('平台注册不一致 expected=' + expected.join(',') + ' actual=' + actual.join(','));
    if (inventory.load_error_count) throw new Error('适配器加载失败 ' + inventory.load_error_count);
    const missingSignature = inventory.adapters.filter(a => a.name && expected.includes(a.name) && (!a.publish_signature || !a.probe_signature));
    if (missingSignature.length) throw new Error('适配器契约缺函数 ' + missingSignature.map(a => a.name).join(','));
    return actual.length + ' active adapters';
  });
  check('parity_paths_and_ids', () => {
    const rows = [...parity.platforms, ...parity.workflows];
    const ids = rows.map(row => row.id);
    if (new Set(ids).size !== ids.length) throw new Error('功能 ID 重复');
    const missing = rows.filter(row => !fs.existsSync(inside(root, row.current_entry))).map(row => row.current_entry);
    if (missing.length) throw new Error('功能入口不存在 ' + missing.join(','));
    return rows.length + ' capabilities';
  });
  check('data_dictionary', () => {
    const names = dictionary.entities.map(e => e.name);
    if (new Set(names).size !== names.length) throw new Error('目标实体重名');
    const missing = dictionary.legacy_mappings.filter(m => !fs.existsSync(inside(root, m.source))).map(m => m.source);
    if (missing.length) throw new Error('旧数据源不存在 ' + missing.join(','));
    for (const mapping of dictionary.legacy_mappings) {
      if (mapping.classification === 'secret' && !['metadata_only', 'reauthorize_no_import'].includes(mapping.migration_policy)) throw new Error('秘密数据迁移策略不安全 ' + mapping.source);
    }
    return names.length + ' entities / ' + dictionary.legacy_mappings.length + ' mappings';
  });
  check('snapshot_safety', () => {
    const snapshot = buildSnapshot(root);
    assertSnapshotSafe(snapshot);
    if (snapshot.adapters.load_error_count) throw new Error('快照存在适配器加载失败');
    const missingCore = snapshot.core_files.filter(f => !f.exists).map(f => f.path);
    if (missingCore.length) throw new Error('核心文件缺失 ' + missingCore.join(','));
    return snapshot.adapters.registered_names.length + ' adapters / ' + snapshot.progress.record_count + ' progress records';
  });
  const failed = checks.filter(c => !c.ok);
  return { ok: failed.length === 0, checks, failed_count: failed.length };
}
function selftest() {
  const contracts = readJson(path.join(PHASE_DIR, 'contracts.json'));
  const results = [];
  function test(name, fn) {
    try { fn(); results.push({ name, ok: true }); }
    catch (error) { results.push({ name, ok: false, error: error.message }); }
  }
  function assert(condition, message) { if (!condition) throw new Error(message); }
  test('全部契约示例通过', () => assert(assertContractExamples(contracts) === 6, 'schema 数不符'));
  test('缺少 tenant_id 被拒绝', () => {
    const schema = contracts.schemas.schedule;
    const value = JSON.parse(JSON.stringify(schema.examples[0]));
    delete value.tenant_id;
    assert(schemaErrors(schema, value).some(e => e.includes('tenant_id')), '未拒绝缺字段');
  });
  test('非法任务状态被拒绝', () => {
    const schema = contracts.schemas.job;
    const value = { ...schema.examples[0], state: 'FAILED_AND_RETRY_NOW' };
    assert(schemaErrors(schema, value).some(e => e.includes('枚举')), '未拒绝非法状态');
  });
  test('重复账号被拒绝', () => {
    const schema = contracts.schemas.schedule;
    const value = { ...schema.examples[0], channel_account_ids: ['channel_demo', 'channel_demo'] };
    assert(schemaErrors(schema, value).some(e => e.includes('重复')), '未拒绝重复账号');
  });
  test('未声明字段被拒绝', () => {
    const schema = contracts.schemas.worker_event;
    const value = { ...schema.examples[0], cookie: 'must-not-pass' };
    assert(schemaErrors(schema, value).some(e => e.includes('未声明')), '未拒绝额外字段');
  });
  test('快照秘密字段被拒绝', () => {
    let rejected = false;
    try { assertSnapshotSafe({ nested: { token: 'x' } }); } catch (_) { rejected = true; }
    assert(rejected, '秘密字段未拦截');
  });
  test('快照正文与链接字段被拒绝', () => {
    let rejected = false;
    try { assertSnapshotSafe({ nested: { title: 'x' } }); } catch (_) { rejected = true; }
    assert(rejected, '正文字段未拦截');
  });
  test('企业注册两种形态兼容', () => {
    assert(normalizeEnterprises({ list: ['甲', { name: '乙' }], active: '甲' }).entry_count === 2, '企业列表解析失败');
  });
  test('进度摘要只留结构', () => {
    const summary = summarizeProgress({ '标题:csdn': { title: 'secret-title', status: 'done', url: 'https://example.invalid' } });
    assert(summary.status_counts.done === 1 && !Object.prototype.hasOwnProperty.call(summary, 'title'), '进度摘要异常');
    assertSnapshotSafe(summary);
  });
  test('feed 摘要吞掉坏行但不泄密', () => {
    const summary = summarizeFeedText('{"step":"done","title":"x","err":"cookie=abc"}\nnot-json\n');
    assert(summary.record_count === 1 && summary.malformed_count === 1, 'feed 计数错误');
    assertSnapshotSafe(summary);
  });
  test('输出目录越界被拒绝', () => {
    let rejected = false;
    try { resolveOutput(ROOT, '../outside.json'); } catch (_) { rejected = true; }
    assert(rejected, '越界输出未拦截');
  });
  test('秘密数据迁移策略 fail-closed', () => {
    const dictionary = readJson(path.join(PHASE_DIR, 'data-dictionary.json'));
    const secretMappings = dictionary.legacy_mappings.filter(m => m.classification === 'secret');
    assert(secretMappings.length >= 2 && secretMappings.every(m => ['metadata_only', 'reauthorize_no_import'].includes(m.migration_policy)), '秘密迁移策略缺失');
  });
  test('UNKNOWN 契约要求对账阶段', () => {
    const example = contracts.schemas.publish_attempt.examples[0];
    assert(example.state === 'UNKNOWN' && example.submission_stage === 'AFTER_SUBMIT' && example.error_code === 'SUBMIT_OUTCOME_UNKNOWN', 'UNKNOWN 示例不完整');
  });
  const failed = results.filter(r => !r.ok);
  for (const row of results) console.log((row.ok ? 'PASS ' : 'FAIL ') + row.name + (row.error ? ' — ' + row.error : ''));
  console.log('SELFTEST ' + (failed.length ? 'FAIL' : 'PASS') + ' ' + (results.length - failed.length) + '/' + results.length);
  return failed.length ? 1 : 0;
}
function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const command = argv[0] || 'validate';
  if (command === 'snapshot') {
    const outputIndex = argv.indexOf('--output');
    const requested = outputIndex >= 0 ? argv[outputIndex + 1] : null;
    const result = writeSnapshot(ROOT, requested);
    console.log(JSON.stringify({ ok: true, output: rel(ROOT, result.output), adapters: result.snapshot.adapters.registered_names.length, workflows: result.snapshot.workflows.length, progress_records: result.snapshot.progress.record_count, feed_records: result.snapshot.feed.record_count }, null, 2));
    return 0;
  }
  if (command === 'validate') {
    const result = validateRepository(ROOT);
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  throw new Error('未知命令: ' + command);
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error('PHASE0 ERROR: ' + error.message); process.exitCode = 1; }
}

module.exports = {
  ROOT, PIPE, PHASE_DIR, CORE_FILES, posix, inside, normalizeEnterprises,
  summarizeProgress, summarizeFeedText, assertSnapshotSafe, adapterInventory,
  buildSnapshot, resolveOutput, writeSnapshot, schemaErrors, assertContractExamples,
  validateRepository, selftest
};
