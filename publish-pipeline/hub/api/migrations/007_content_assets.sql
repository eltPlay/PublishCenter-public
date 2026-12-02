CREATE TABLE content_assets (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title text NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('DOCUMENT', 'ARTICLE')),
  source text NOT NULL CHECK (source IN ('UPLOAD', 'PASTE', 'LEGACY_IMPORT')),
  current_revision_id text,
  created_by text NOT NULL REFERENCES hub_users(id),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE content_revisions
  ADD COLUMN asset_id text REFERENCES content_assets(id) ON DELETE CASCADE,
  ADD COLUMN revision_number integer CHECK (revision_number > 0),
  ADD COLUMN original_filename text,
  ADD COLUMN media_type text,
  ADD COLUMN content_text text,
  ADD COLUMN created_by text REFERENCES hub_users(id);

ALTER TABLE content_assets
  ADD CONSTRAINT content_assets_current_revision_fk
  FOREIGN KEY (current_revision_id) REFERENCES content_revisions(id);

CREATE UNIQUE INDEX content_revisions_asset_version_idx
  ON content_revisions (asset_id, revision_number) WHERE asset_id IS NOT NULL;
CREATE INDEX content_assets_tenant_time_idx
  ON content_assets (tenant_id, status, created_at DESC);

ALTER TABLE execution_jobs DROP CONSTRAINT execution_jobs_job_type_check;
ALTER TABLE execution_jobs
  ADD CONSTRAINT execution_jobs_job_type_check
  CHECK (job_type IN ('synthetic.echo', 'legacy.shunqi.dry_run', 'content.validate'));

CREATE INDEX execution_jobs_content_asset_idx
  ON execution_jobs ((payload->>'assetId'), created_at DESC)
  WHERE job_type = 'content.validate';
