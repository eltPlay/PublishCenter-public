BEGIN;

CREATE TABLE tenant_worker_bindings (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  group_key text NOT NULL,
  worker_id text NOT NULL REFERENCES workers(id),
  capabilities jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_by text,
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, group_key),
  CHECK (length(group_key) BETWEEN 1 AND 200),
  CHECK (jsonb_typeof(capabilities) = 'array')
);

CREATE INDEX idx_tenant_worker_bindings_lookup
  ON tenant_worker_bindings (tenant_id, group_key, enabled);
CREATE INDEX idx_tenant_worker_bindings_worker
  ON tenant_worker_bindings (worker_id);

COMMIT;
