-- Atomic Version Switch Commit Claims (idempotency + zero-row guard + lost-response recovery)
CREATE TABLE IF NOT EXISTS version_switch_commits (
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  commit_token TEXT NOT NULL UNIQUE,
  target_version_id TEXT NOT NULL,
  prev_version_id TEXT,
  target_run_id TEXT,
  target_instance_id TEXT,
  prev_instance_id TEXT,
  published_slug TEXT,
  status TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_vsc_project_env
  ON version_switch_commits(project_id, environment, created_at DESC);

-- Retryable Sandbox Cleanup Queue (prevents leaking stopped instances and never kills active ones)
CREATE TABLE IF NOT EXISTS sandbox_cleanup_queue (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  next_retry_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cleanup_pending_instance
  ON sandbox_cleanup_queue(instance_id)
  WHERE status = 'pending';
