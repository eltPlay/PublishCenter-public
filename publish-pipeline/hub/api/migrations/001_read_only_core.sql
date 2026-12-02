CREATE TABLE tenants (
  id text PRIMARY KEY,
  source_label text NOT NULL UNIQUE,
  display_name text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('UNREVIEWED', 'PRODUCTION', 'STAGING', 'TEST')),
  review_status text NOT NULL CHECK (review_status IN ('PENDING', 'NEEDS_MAPPING', 'REVIEWED')),
  home_worker_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (environment = 'UNREVIEWED' OR review_status = 'REVIEWED')
);

CREATE TABLE hub_users (
  id text PRIMARY KEY,
  login text NOT NULL UNIQUE,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('ADMIN', 'VIEWER')),
  all_tenants boolean NOT NULL DEFAULT false,
  password_hash text NOT NULL,
  disabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (password_hash LIKE 'scrypt$%')
);

CREATE TABLE user_tenant_scopes (
  user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, tenant_id)
);

CREATE TABLE workers (
  id text PRIMARY KEY,
  label text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('UNKNOWN', 'OFFLINE', 'ONLINE', 'DRAINING', 'DISABLED')),
  capabilities jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(capabilities) = 'array'),
  max_concurrency integer NOT NULL DEFAULT 0 CHECK (max_concurrency >= 0),
  last_heartbeat_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenants
  ADD CONSTRAINT tenants_home_worker_fk FOREIGN KEY (home_worker_id) REFERENCES workers(id);

CREATE TABLE content_revisions (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  content_sha256 text NOT NULL,
  gate_result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(gate_result) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, content_sha256)
);

CREATE TABLE publish_intents (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  content_revision_id text NOT NULL REFERENCES content_revisions(id),
  platform text NOT NULL,
  title text NOT NULL,
  legacy_status text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE publish_attempts (
  id text PRIMARY KEY,
  intent_id text NOT NULL REFERENCES publish_intents(id),
  tenant_id text NOT NULL REFERENCES tenants(id),
  platform text NOT NULL,
  state text NOT NULL CHECK (state IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'UNKNOWN', 'RETRYABLE_FAILED', 'NEEDS_HUMAN')),
  submission_stage text NOT NULL CHECK (submission_stage IN ('NOT_STARTED', 'AFTER_SUBMIT', 'RECONCILED', 'LEGACY_UNKNOWN')),
  legacy_status text,
  started_at timestamptz,
  ended_at timestamptz,
  error jsonb,
  CHECK (state <> 'UNKNOWN' OR submission_stage = 'AFTER_SUBMIT')
);

CREATE TABLE jobs (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  intent_id text REFERENCES publish_intents(id),
  platform text,
  title text,
  job_type text NOT NULL DEFAULT 'legacy.social.publish',
  state text NOT NULL CHECK (state IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'RETRYABLE_FAILED', 'NEEDS_HUMAN', 'CANCELED')),
  legacy_status text,
  idempotency_key text NOT NULL UNIQUE,
  scheduled_at timestamptz,
  last_event_at timestamptz
);

CREATE TABLE job_events (
  id text PRIMARY KEY,
  job_id text REFERENCES jobs(id),
  tenant_id text NOT NULL REFERENCES tenants(id),
  platform text,
  phase text NOT NULL,
  status text NOT NULL,
  occurred_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object')
);

CREATE TABLE delivery_items (
  id text PRIMARY KEY,
  intent_id text NOT NULL REFERENCES publish_intents(id),
  tenant_id text NOT NULL REFERENCES tenants(id),
  platform text NOT NULL,
  url text NOT NULL,
  visitor_visible boolean,
  verified_at timestamptz,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object')
);

CREATE TABLE audit_logs (
  id text PRIMARY KEY,
  actor_user_id text REFERENCES hub_users(id),
  tenant_id text REFERENCES tenants(id),
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX publish_intents_tenant_platform_idx ON publish_intents (tenant_id, platform);
CREATE INDEX publish_attempts_tenant_state_idx ON publish_attempts (tenant_id, state);
CREATE INDEX jobs_tenant_schedule_idx ON jobs (tenant_id, scheduled_at DESC);
CREATE INDEX job_events_tenant_time_idx ON job_events (tenant_id, occurred_at DESC);
CREATE INDEX delivery_items_tenant_platform_idx ON delivery_items (tenant_id, platform);
CREATE INDEX audit_logs_tenant_time_idx ON audit_logs (tenant_id, occurred_at DESC);
