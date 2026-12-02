BEGIN;

CREATE TABLE worker_enrollments (
  id text PRIMARY KEY,
  token_hash char(64) NOT NULL UNIQUE,
  label text NOT NULL,
  max_concurrency integer NOT NULL DEFAULT 1 CHECK (max_concurrency BETWEEN 1 AND 16),
  worker_id text REFERENCES workers(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE worker_sessions (
  session_hash char(64) PRIMARY KEY,
  worker_id text NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  hostname text NOT NULL,
  version text NOT NULL,
  network jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX worker_sessions_worker_idx ON worker_sessions(worker_id, expires_at DESC);

CREATE TABLE execution_jobs (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  job_type text NOT NULL CHECK (job_type = 'synthetic.echo'),
  group_key text NOT NULL,
  target_worker_id text REFERENCES workers(id),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','LEASED','RUNNING','SUCCEEDED','RETRY_WAIT','UNKNOWN','CANCELLED','DEAD')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 2 CHECK (max_attempts BETWEEN 1 AND 20),
  available_at timestamptz NOT NULL DEFAULT now(),
  submission_started_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX execution_jobs_claim_idx ON execution_jobs(status, available_at, created_at);
CREATE INDEX execution_jobs_tenant_idx ON execution_jobs(tenant_id, created_at DESC);

CREATE TABLE execution_leases (
  id text PRIMARY KEY,
  job_id text NOT NULL REFERENCES execution_jobs(id),
  worker_id text NOT NULL REFERENCES workers(id),
  session_hash char(64) NOT NULL REFERENCES worker_sessions(session_hash),
  token_hash char(64) NOT NULL UNIQUE,
  group_key text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  released_at timestamptz,
  release_reason text,
  completion_status text,
  result jsonb
);
CREATE UNIQUE INDEX execution_leases_active_job_idx ON execution_leases(job_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX execution_leases_active_group_idx ON execution_leases(group_key) WHERE released_at IS NULL;
CREATE INDEX execution_leases_expiry_idx ON execution_leases(expires_at) WHERE released_at IS NULL;

CREATE TABLE execution_events (
  id text PRIMARY KEY,
  job_id text REFERENCES execution_jobs(id),
  worker_id text REFERENCES workers(id),
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX execution_events_job_idx ON execution_events(job_id, created_at);

COMMIT;
