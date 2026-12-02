BEGIN;

ALTER TABLE execution_jobs DROP CONSTRAINT execution_jobs_job_type_check;
ALTER TABLE execution_jobs
  ADD CONSTRAINT execution_jobs_job_type_check
  CHECK (job_type IN ('synthetic.echo', 'legacy.shunqi.dry_run'));

CREATE TABLE tenant_aliases (
  source_label text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_code text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
