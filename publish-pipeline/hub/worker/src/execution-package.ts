import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface RuleDefinition {
  id: string;
  kind: 'required' | 'max_length' | 'no_control_characters';
  field: 'title' | 'content';
  severity: 'BLOCKER' | 'WARNING';
  message: string;
  limit?: number;
}

export interface ExecutionPackage {
  schema_version: 1;
  package_id: string;
  package_version: string;
  gate_schema_version: 1;
  capabilities: string[];
  external_side_effects: false;
  rule_pack: {
    id: string;
    version: string;
    description: string;
    rules: RuleDefinition[];
  };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function stableJson(value: unknown): string {
  return stable(value);
}

export function sha256Json(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

const manifest = JSON.parse(readFileSync(new URL('../execution-package.json', import.meta.url), 'utf8')) as ExecutionPackage;
if (manifest.schema_version !== 1 || manifest.external_side_effects !== false || !manifest.capabilities.includes('content.validate')) {
  throw new Error('只读内容执行包格式或安全边界无效');
}

export const EXECUTION_PACKAGE = manifest;
export const EXECUTION_PACKAGE_SHA256 = sha256Json(manifest);
export const RULE_PACK_SHA256 = sha256Json(manifest.rule_pack);
