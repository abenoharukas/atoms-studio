-- Atoms Studio Workspace Connectors Table
CREATE TABLE IF NOT EXISTS connectors (
  workspace_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, provider_id)
);

CREATE INDEX IF NOT EXISTS idx_connectors_workspace ON connectors(workspace_id, enabled);
