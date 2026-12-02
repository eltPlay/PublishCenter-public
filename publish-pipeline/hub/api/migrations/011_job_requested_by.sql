-- 011：执行任务登记发起人，供普通用户只看自己的执行记录（前后端闭环）
ALTER TABLE execution_jobs ADD COLUMN IF NOT EXISTS requested_by_user_id text;
CREATE INDEX IF NOT EXISTS idx_execution_jobs_requested_by ON execution_jobs (requested_by_user_id, created_at DESC);