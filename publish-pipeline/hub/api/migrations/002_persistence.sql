CREATE TABLE import_runs (
  id text PRIMARY KEY,
  generated_at timestamptz NOT NULL,
  progress_sha256 text NOT NULL CHECK (progress_sha256 ~ '^[0-9a-f]{64}$'),
  feed_sha256 text NOT NULL CHECK (feed_sha256 ~ '^[0-9a-f]{64}$'),
  registry_sha256 text NOT NULL CHECK (registry_sha256 ~ '^[0-9a-f]{64}$'),
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hub_sessions (
  session_hash text PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE auth_login_failures (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  failure_count integer NOT NULL CHECK (failure_count > 0),
  reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX hub_sessions_user_expiry_idx ON hub_sessions (user_id, expires_at);
CREATE INDEX hub_sessions_expiry_idx ON hub_sessions (expires_at) WHERE revoked_at IS NULL;
CREATE INDEX auth_login_failures_reset_idx ON auth_login_failures (reset_at);
CREATE INDEX import_runs_generated_idx ON import_runs (generated_at DESC);
CREATE INDEX audit_logs_action_time_idx ON audit_logs (action, occurred_at DESC);
CREATE INDEX audit_logs_actor_time_idx ON audit_logs (actor_user_id, occurred_at DESC);
