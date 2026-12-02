CREATE TABLE account_groups (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  platforms text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_by text NOT NULL REFERENCES hub_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX account_groups_tenant_idx
  ON account_groups (tenant_id, status, created_at);

CREATE UNIQUE INDEX account_groups_active_name_idx
  ON account_groups (tenant_id, lower(name)) WHERE status = 'ACTIVE';