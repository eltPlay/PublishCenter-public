// 共享领域类型（自 App.vue 搬入，供各视图 composable 复用）。
export type Role = 'ADMIN' | 'VIEWER' | 'MEMBER';
export interface User { id: string; login: string; display_name: string; role: Role; tenant_ids: string[]; must_change_password: boolean }
export interface Tenant {
  id: string;
  source_label: string;
  display_name: string;
  environment: string;
  review_status: string;
  home_worker_id: string | null;
  owner_user_id: string | null;
  owner_display_name: string | null;
  customer_source: 'NEW' | 'LEGACY_IMPORT';
  customer_status: 'ACTIVE' | 'ARCHIVED';
}
export interface ManagedUser {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  status: 'ACTIVE' | 'DISABLED';
  must_change_password: boolean;
  created_at: string;
  last_login_at: string | null;
}
export interface Membership { user_id: string; login: string; display_name: string; granted_at: string }
export interface Job { id: string; title: string; platform: string; state: string; legacy_status: string; scheduled_at: string | null }
export interface Intent { id: string; tenant_id: string; title: string; platform: string; legacy_status: string }
export interface Attempt { id: string; intent_id: string; platform: string; state: string; submission_stage: string; legacy_status: string }
export interface Delivery { id: string; title: string; platform: string; url: string; legacy_status: string; visitor_visible: boolean | null; verified_at: string | null }
export interface Worker { id: string; label: string; state: string; capabilities: string[]; max_concurrency: number; last_heartbeat_at: string | null }
export interface EventItem { id: string; phase: string; status: string; platform: string | null; occurred_at: string | null }
export interface Overview {
  generated_at: string;
  tenants: { total: number; unreviewed: number };
  jobs: { total: number; by_state: Record<string, number> };
  deliveries: { total: number; visitor_recheck_pending: number };
  workers: { total: number | null; state: string };
  recent_events: EventItem[];
}
export interface Page<T> { items: T[]; total: number }
export interface Health { storage: 'file' | 'postgresql'; production_publishing?: boolean; dry_run_only?: boolean }
export interface Reconciliation { generated_at: string; source_hashes: Record<string, string>; report: Record<string, number | Record<string, number>> }
export interface AuditItem { id: string; occurred_at: string; actor_login: string | null; action: string; resource_type: string | null; resource_id: string | null; detail: Record<string, unknown> }
export interface ExecutionJob {
  id: string;
  tenant_id: string;
  group_key: string;
  job_type: string;
  target_worker_id: string | null;
  payload: { title?: string; message?: string };
  status: string;
  attempts: number;
  max_attempts: number;
  worker_label: string | null;
  result?: { publicUrl?: string } | null;
  submission_started_at: string | null;
  created_at: string;
}
export interface WorkerBinding {
  id: string;
  tenant_id: string;
  tenant_name: string;
  group_key: string;
  worker_id: string;
  worker_label: string;
  worker_state: string;
  capabilities: string[];
  enabled: boolean;
  updated_by: string | null;
  updated_at: string;
}

export interface GateCheck { rule_id: string; status: 'PASS' | 'FAIL'; severity: 'BLOCKER' | 'WARNING'; message: string }
export interface GateReport {
  schema_version: number;
  mode?: string;
  status: 'PASS' | 'FAIL';
  publish_eligibility: 'NOT_EVALUATED';
  content_sha256: string;
  execution_package?: { id: string; version: string; sha256: string };
  rule_pack?: { id: string; version: string; sha256: string };
  summary: { total: number; passed: number; failed: number };
  checks: GateCheck[];
  validated_at: string;
}
export interface ContentRevision {
  id: string;
  revision_number: number;
  content_sha256: string;
  original_filename: string | null;
  media_type: string | null;
  byte_size: number | null;
  gate_result: GateReport | Record<string, never>;
  created_at: string;
}
export interface ContentValidation { id: string; status: string; last_error: string | null; created_at: string; completed_at: string | null }
export interface ContentAsset {
  id: string;
  tenant_id: string;
  tenant_name: string;
  title: string;
  asset_type: 'DOCUMENT' | 'ARTICLE' | 'IMAGE';
  source: 'UPLOAD' | 'PASTE' | 'LEGACY_IMPORT';
  reuse_mode: 'STORED' | 'REFERENCE';
  source_path: string | null;
  source_size: number | null;
  source_mtime: string | null;
  source_status?: 'OK' | 'CHANGED' | 'MISSING' | null;
  has_file: boolean;
  status: 'ACTIVE' | 'ARCHIVED';
  created_by: string;
  created_at: string;
  current_revision: ContentRevision;
  content?: string;
  revisions?: ContentRevision[];
  validations?: ContentValidation[];
}
export interface LegacyIndexSummary {
  directory: string;
  registered: number;
  refreshed: number;
  unchanged: number;
  skipped_unsupported: number;
  skipped_too_large: number;
  skipped_duplicate: number;
  missing: number;
  scanned: number;
}
export interface AccountGroup {
  id: string;
  tenant_id: string;
  name: string;
  platforms: string[];
  status: 'ACTIVE' | 'ARCHIVED';
  created_by: string;
  created_at: string;
  updated_at: string;
}

