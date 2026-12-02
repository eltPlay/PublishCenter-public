export type Role = 'ADMIN' | 'VIEWER' | 'MEMBER';
export type LegacyReviewStatus = 'PENDING' | 'NEEDS_MAPPING' | 'REVIEWED';

export interface Tenant {
  id: string;
  source_label: string;
  display_name: string;
  environment: 'UNREVIEWED' | 'PRODUCTION' | 'STAGING' | 'TEST';
  review_status: LegacyReviewStatus;
  home_worker_id: string | null;
  owner_user_id?: string | null;
  owner_display_name?: string | null;
  customer_source?: 'NEW' | 'LEGACY_IMPORT';
  customer_status?: 'ACTIVE' | 'ARCHIVED';
}

export interface Worker {
  id: string;
  label: string;
  state: 'UNKNOWN' | 'ONLINE' | 'DEGRADED' | 'OFFLINE';
  capabilities: string[];
  max_concurrency: number;
  last_heartbeat_at: string | null;
}

export interface PublishIntent {
  id: string;
  tenant_id: string;
  platform: string;
  title: string;
  legacy_key: string;
  legacy_status: string;
  content_revision_id: string;
}

export interface PublishAttempt {
  id: string;
  intent_id: string;
  tenant_id: string;
  platform: string;
  state: 'PENDING' | 'RUNNING' | 'UNKNOWN' | 'SUCCEEDED' | 'FAILED' | 'NEEDS_HUMAN';
  submission_stage: 'RECONCILED' | 'LEGACY_UNKNOWN';
  legacy_status: string;
  started_at: string | null;
  ended_at: string | null;
}

export interface Job {
  id: string;
  tenant_id: string;
  intent_id: string;
  platform: string;
  title: string;
  state: 'SCHEDULED' | 'READY' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'BLOCKED' | 'UNKNOWN' | 'HISTORICAL' | 'RETRYABLE_FAILED' | 'NEEDS_HUMAN';
  legacy_status: string;
  scheduled_at: string | null;
  last_event_at: string | null;
}

export interface JobEvent {
  id: string;
  job_id: string | null;
  tenant_id: string;
  platform: string | null;
  phase: string;
  status: string;
  occurred_at: string | null;
  payload: Record<string, string | number | boolean | null>;
}

export interface DeliveryItem {
  id: string;
  intent_id: string;
  tenant_id: string;
  platform: string;
  title: string;
  url: string;
  legacy_status: string;
  visitor_visible: boolean | null;
  verified_at: string | null;
}

export interface ImportReport {
  tenants: number;
  unreviewed_tenants: number;
  intents: number;
  attempts: number;
  jobs: number;
  events: number;
  deliveries: number;
  workers: number;
  malformed_feed_lines: number;
  unassigned_records: number;
  by_legacy_status: Record<string, number>;
}

export interface ReadModel {
  schema_version: 1;
  generated_at: string;
  classification: 'confidential-read-model';
  source: {
    root: string;
    progress_sha256: string;
    feed_sha256: string;
    registry_sha256: string;
  };
  tenants: Tenant[];
  workers: Worker[];
  intents: PublishIntent[];
  attempts: PublishAttempt[];
  jobs: Job[];
  events: JobEvent[];
  deliveries: DeliveryItem[];
  import_report: ImportReport;
}

export interface UserRecord {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  tenant_ids: string[] | ['*'];
  password_hash: string;
  disabled: boolean;
  must_change_password?: boolean;
}

export interface PublicUser {
  id: string;
  login: string;
  display_name: string;
  role: Role;
  tenant_ids: string[] | ['*'];
  must_change_password: boolean;
}

export interface AuthContext {
  user: PublicUser;
  session_id: string;
}

export interface ListQuery {
  tenant_id?: string;
  platform?: string;
  status?: string;
  limit: number;
  offset: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}
