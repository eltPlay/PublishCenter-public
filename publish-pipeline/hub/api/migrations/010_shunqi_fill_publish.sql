-- 010：顺企 F fill-only 与 G 单链试切两 lane 入 execution_jobs 类型白名单。
ALTER TABLE execution_jobs DROP CONSTRAINT IF EXISTS execution_jobs_job_type_check;
ALTER TABLE execution_jobs
  ADD CONSTRAINT execution_jobs_job_type_check
  CHECK (job_type IN ('synthetic.echo', 'legacy.shunqi.dry_run', 'legacy.shunqi.fill_only', 'legacy.shunqi.publish', 'content.validate'));