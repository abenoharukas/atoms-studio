-- Sandbox Scoped Data Tokens (short-lived, renewable, revocable per run)
CREATE TABLE IF NOT EXISTS sandbox_data_tokens (
  token_hash TEXT PRIMARY KEY,
  token_id TEXT,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  run_id TEXT,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sandbox_tokens_instance ON sandbox_data_tokens(instance_id, revoked);
CREATE INDEX IF NOT EXISTS idx_sandbox_tokens_run ON sandbox_data_tokens(run_id, revoked);

-- Authoritative Active Serving Run Registry (separates preview vs published environments atomically)
CREATE TABLE IF NOT EXISTS project_active_runs (
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  version_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, environment)
);
