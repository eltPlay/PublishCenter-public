ALTER TABLE hub_users DROP CONSTRAINT IF EXISTS hub_users_role_check;
ALTER TABLE hub_users
  ADD CONSTRAINT hub_users_role_check CHECK (role IN ('ADMIN', 'VIEWER', 'MEMBER')),
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_login_at timestamptz,
  ADD CONSTRAINT hub_users_all_tenants_admin_check CHECK (role = 'ADMIN' OR all_tenants = false);

ALTER TABLE tenants
  ADD COLUMN owner_user_id text REFERENCES hub_users(id),
  ADD COLUMN customer_source text NOT NULL DEFAULT 'LEGACY_IMPORT' CHECK (customer_source IN ('NEW', 'LEGACY_IMPORT')),
  ADD COLUMN customer_status text NOT NULL DEFAULT 'ACTIVE' CHECK (customer_status IN ('ACTIVE', 'ARCHIVED')),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE customer_memberships (
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  granted_by text NOT NULL REFERENCES hub_users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, user_id),
  CHECK ((status = 'ACTIVE' AND revoked_at IS NULL) OR (status = 'REVOKED'))
);

CREATE INDEX tenants_owner_idx ON tenants (owner_user_id, customer_status);
CREATE INDEX customer_memberships_user_idx ON customer_memberships (user_id, status, tenant_id);
CREATE INDEX audit_logs_resource_time_idx ON audit_logs (resource_type, resource_id, occurred_at DESC);
