-- 013 风控待办分派（M0）＋远程接管会话（M1）
BEGIN;

CREATE TABLE risk_tickets (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform text NOT NULL,
  enterprise text,
  account_code text,
  group_key text,
  worker_id text NOT NULL REFERENCES workers(id),
  job_id text,
  screenshot text,
  note text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'DISMISSED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text REFERENCES hub_users(id)
);
CREATE INDEX risk_tickets_tenant_idx ON risk_tickets (tenant_id, status, created_at DESC);
CREATE INDEX risk_tickets_open_idx ON risk_tickets (status, created_at DESC);

CREATE TABLE remote_sessions (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  worker_id text NOT NULL REFERENCES workers(id),
  platform text NOT NULL,
  enterprise text,
  account_code text,
  group_key text,
  kind text NOT NULL DEFAULT 'browser' CHECK (kind IN ('browser')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'STOPPED')),
  job_id text,
  created_by text REFERENCES hub_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  stopped_at timestamptz
);
CREATE INDEX remote_sessions_worker_idx ON remote_sessions (worker_id, status);
CREATE INDEX remote_sessions_tenant_idx ON remote_sessions (tenant_id, status, created_at DESC);

COMMIT;