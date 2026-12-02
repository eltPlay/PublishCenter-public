import { createHash } from 'node:crypto';
import {
  EXECUTION_PACKAGE,
  EXECUTION_PACKAGE_SHA256,
  RULE_PACK_SHA256,
  stableJson,
  type RuleDefinition,
} from './execution-package.js';

export interface GateCheck {
  rule_id: string;
  status: 'PASS' | 'FAIL';
  severity: 'BLOCKER' | 'WARNING';
  message: string;
  details?: Record<string, number | string | boolean | null>;
}

export interface ContentGateReport {
  schema_version: 1;
  status: 'PASS' | 'FAIL';
  publish_eligibility: 'NOT_EVALUATED';
  read_only: true;
  external_side_effects: false;
  content_sha256: string;
  execution_package: { id: string; version: string; sha256: string };
  rule_pack: { id: string; version: string; sha256: string };
  summary: { total: number; passed: number; failed: number };
  checks: GateCheck[];
  validated_at: string;
}

function inputHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function evaluate(rule: RuleDefinition, input: { title: string; content: string }): GateCheck {
  const value = input[rule.field];
  if (rule.kind === 'required') {
    const passed = value.trim().length > 0;
    return { rule_id: rule.id, status: passed ? 'PASS' : 'FAIL', severity: rule.severity, message: rule.message };
  }
  if (rule.kind === 'max_length') {
    const length = [...value].length;
    const passed = Number.isInteger(rule.limit) && length <= rule.limit!;
    return {
      rule_id: rule.id,
      status: passed ? 'PASS' : 'FAIL',
      severity: rule.severity,
      message: rule.message,
      details: { actual_length: length, limit: rule.limit ?? null },
    };
  }
  if (rule.kind === 'no_control_characters') {
    const passed = !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value);
    return { rule_id: rule.id, status: passed ? 'PASS' : 'FAIL', severity: rule.severity, message: rule.message };
  }
  return {
    rule_id: rule.id,
    status: 'FAIL',
    severity: 'BLOCKER',
    message: '执行电脑不支持该规则，已失败关闭',
  };
}

export async function executeContentValidation(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (payload.readOnly !== true || payload.submit !== false || payload.saveDraft !== false) {
    throw new Error('内容检查任务必须明确只读且关闭提交和草稿');
  }
  if (typeof payload.title !== 'string' || typeof payload.content !== 'string' || typeof payload.contentSha256 !== 'string') {
    throw new Error('内容检查任务缺少标题、正文或内容哈希');
  }
  if (inputHash(payload.content) !== payload.contentSha256) throw new Error('正文与任务声明的 SHA-256 不一致');
  if (payload.executionPackageSha256 !== EXECUTION_PACKAGE_SHA256 || stableJson(payload.executionPackage) !== stableJson(EXECUTION_PACKAGE)) {
    throw new Error('Hub 与 Worker 的只读内容执行包版本不一致');
  }
  if (typeof payload.rulePackSha256 !== 'string' || payload.rulePackSha256 !== RULE_PACK_SHA256) {
    throw new Error('Hub 与 Worker 的内容规则包版本不一致');
  }
  const input = { title: payload.title, content: payload.content };
  const checks = EXECUTION_PACKAGE.rule_pack.rules.map((rule) => evaluate(rule, input));
  const failed = checks.filter((check) => check.status === 'FAIL').length;
  const report: ContentGateReport = {
    schema_version: EXECUTION_PACKAGE.gate_schema_version,
    status: failed > 0 ? 'FAIL' : 'PASS',
    publish_eligibility: 'NOT_EVALUATED',
    read_only: true,
    external_side_effects: false,
    content_sha256: payload.contentSha256,
    execution_package: {
      id: EXECUTION_PACKAGE.package_id,
      version: EXECUTION_PACKAGE.package_version,
      sha256: EXECUTION_PACKAGE_SHA256,
    },
    rule_pack: {
      id: EXECUTION_PACKAGE.rule_pack.id,
      version: EXECUTION_PACKAGE.rule_pack.version,
      sha256: RULE_PACK_SHA256,
    },
    summary: { total: checks.length, passed: checks.length - failed, failed },
    checks,
    validated_at: new Date().toISOString(),
  };
  return {
    contentValidation: true,
    readOnly: true,
    dryRun: true,
    submissionStarted: false,
    externalSideEffects: false,
    gateReport: report,
  };
}
