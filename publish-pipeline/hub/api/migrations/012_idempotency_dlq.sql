-- 012：幂等键防双发（at-least-once 队列的唯一约束去重）＋支持 DLQ 重跑只读 lane
ALTER TABLE execution_jobs ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_execution_jobs_active_idem
  ON execution_jobs (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('PENDING','LEASED','RUNNING','RETRY_WAIT');