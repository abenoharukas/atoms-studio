-- 0005: Scope version_switch_commits by (project_id, environment, operation, request_id) + payload_hash
-- Legacy rows from 0004 are migrated with empty operation/payload_hash so they are never reused ambiguously.

CREATE TABLE IF NOT EXISTS version_switch_commits_v2 (
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  operation TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL DEFAULT '',
  commit_token TEXT NOT NULL UNIQUE,
  target_version_id TEXT NOT NULL,
  prev_version_id TEXT,
  target_run_id TEXT,
  target_instance_id TEXT,
  prev_instance_id TEXT,
  published_slug TEXT,
  status TEXT NOT NULL DEFAULT 'committed',
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, environment, operation, request_id)
);

INSERT OR IGNORE INTO version_switch_commits_v2 (
  project_id,
  environment,
  operation,
  request_id,
  payload_hash,
  commit_token,
  target_version_id,
  prev_version_id,
  target_run_id,
  target_instance_id,
  prev_instance_id,
  published_slug,
  status,
  created_at
)
SELECT
  project_id,
  environment,
  '',
  request_id,
  '',
  commit_token,
  target_version_id,
  prev_version_id,
  target_run_id,
  target_instance_id,
  prev_instance_id,
  published_slug,
  status,
  created_at
FROM version_switch_commits;

DROP TABLE IF EXISTS version_switch_commits;
ALTER TABLE version_switch_commits_v2 RENAME TO version_switch_commits;

CREATE INDEX IF NOT EXISTS idx_vsc_project_env
  ON version_switch_commits(project_id, environment, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_vsc_project_env_req
  ON version_switch_commits(project_id, environment, request_id);
