-- Atoms Studio (Atoms Demo) D1 Schema
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready',
  active_version_id TEXT,
  published_slug TEXT UNIQUE,
  published_version_id TEXT,
  model_id TEXT NOT NULL DEFAULT '@cf/qwen/qwen2.5-coder-32b-instruct',
  is_featured INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_featured ON projects(is_featured, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_slug ON projects(published_slug);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version_num INTEGER NOT NULL,
  label TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  blueprint_json TEXT NOT NULL DEFAULT '{}',
  files_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(project_id, version_num)
);

CREATE INDEX IF NOT EXISTS idx_versions_project ON versions(project_id, version_num DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  agent_id TEXT,
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_project ON messages(project_id, seq ASC);

CREATE TABLE IF NOT EXISTS app_kv_store (
  project_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  item_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, collection, item_key)
);

CREATE INDEX IF NOT EXISTS idx_app_kv_project ON app_kv_store(project_id, collection, updated_at DESC);
