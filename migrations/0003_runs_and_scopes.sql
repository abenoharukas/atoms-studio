-- Durable Build Runs, Draft/Diagnostics Persistence & Explicit Data Scopes
CREATE TABLE IF NOT EXISTS build_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  idempotency_key TEXT,
  base_version_id TEXT,
  prompt TEXT NOT NULL,
  team_mode INTEGER NOT NULL DEFAULT 1,
  race_mode INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'queued',
  status TEXT NOT NULL DEFAULT 'running',
  error_message TEXT,
  result_version_id TEXT,
  draft_files_json TEXT,
  diagnostics_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_build_runs_project ON build_runs(project_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_build_runs_idem ON build_runs(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE versions ADD COLUMN data_scope TEXT NOT NULL DEFAULT 'default';
ALTER TABLE versions ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0;
