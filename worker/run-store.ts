import type {
  BuildRunRecord,
  BuildRunStatus,
  ProjectBlueprint,
  VirtualFiles,
} from '../src/types.ts';

interface BuildRunRow {
  id: string;
  project_id: string;
  workspace_id: string;
  idempotency_key: string | null;
  base_version_id: string | null;
  prompt: string;
  team_mode: number;
  race_mode: number;
  stage: string;
  status: string;
  error_message: string | null;
  result_version_id: string | null;
  draft_files_json: string | null;
  diagnostics_json: string | null;
  created_at: string;
  updated_at: string;
}

const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|authorization|password|anon[_-]?key|credential)/i;

const VALID_RUN_STATUSES = new Set<BuildRunStatus>([
  'running',
  'completed',
  'failed',
  'no_change',
  'draft_saved',
  'stopped',
]);

function redactStringSecrets(value: string): string {
  return value.replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[REDACTED]');
}

function redactRecursive(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringSecrets(value);
  if (typeof value !== 'object') return value;

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactStringSecrets(value.message),
    };
  }

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactRecursive(entry, seen);
    }
  }
  return out;
}

export function redactForLog(obj: unknown): unknown {
  return redactRecursive(obj, new WeakSet<object>());
}

function safeParseJsonField<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function mapBuildRunRow(row: BuildRunRow): BuildRunRecord {
  const status: BuildRunStatus = VALID_RUN_STATUSES.has(row.status as BuildRunStatus)
    ? (row.status as BuildRunStatus)
    : 'failed';
  return {
    id: row.id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    idempotencyKey: row.idempotency_key,
    baseVersionId: row.base_version_id,
    prompt: row.prompt,
    teamMode: Boolean(row.team_mode),
    raceMode: Boolean(row.race_mode),
    stage: row.stage,
    status,
    errorMessage: row.error_message,
    resultVersionId: row.result_version_id,
    draftFiles: safeParseJsonField<VirtualFiles>(row.draft_files_json),
    diagnostics: safeParseJsonField<string[]>(row.diagnostics_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|constraint failed/i.test(msg);
}

export async function createOrGetBuildRun(
  db: D1Database,
  params: {
    runId?: string;
    projectId: string;
    workspaceId: string;
    idempotencyKey?: string | null;
    baseVersionId: string | null;
    prompt: string;
    teamMode: boolean;
    raceMode: boolean;
  }
): Promise<{ run: BuildRunRecord; deduplicated: boolean }> {
  const cleanIdem = params.idempotencyKey?.trim() || null;

  if (cleanIdem) {
    const existing = await db
      .prepare(
        'SELECT * FROM build_runs WHERE project_id = ? AND idempotency_key = ? LIMIT 1'
      )
      .bind(params.projectId, cleanIdem)
      .first<BuildRunRow>();
    if (existing) {
      return { run: mapBuildRunRow(existing), deduplicated: true };
    }
  }

  const id =
    params.runId?.trim() ||
    `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const now = new Date().toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO build_runs (
          id, project_id, workspace_id, idempotency_key, base_version_id,
          prompt, team_mode, race_mode, stage, status,
          error_message, result_version_id, draft_files_json, diagnostics_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        params.projectId,
        params.workspaceId,
        cleanIdem,
        params.baseVersionId,
        params.prompt,
        params.teamMode ? 1 : 0,
        params.raceMode ? 1 : 0,
        'queued',
        'running',
        null,
        null,
        null,
        null,
        now,
        now
      )
      .run();
  } catch (err) {
    if (cleanIdem && isUniqueConstraintError(err)) {
      const raced = await db
        .prepare(
          'SELECT * FROM build_runs WHERE project_id = ? AND idempotency_key = ? LIMIT 1'
        )
        .bind(params.projectId, cleanIdem)
        .first<BuildRunRow>();
      if (raced) {
        return { run: mapBuildRunRow(raced), deduplicated: true };
      }
    }
    throw err;
  }

  return {
    run: {
      id,
      projectId: params.projectId,
      workspaceId: params.workspaceId,
      idempotencyKey: cleanIdem,
      baseVersionId: params.baseVersionId,
      prompt: params.prompt,
      teamMode: params.teamMode,
      raceMode: params.raceMode,
      stage: 'queued',
      status: 'running',
      errorMessage: null,
      resultVersionId: null,
      draftFiles: null,
      diagnostics: null,
      createdAt: now,
      updatedAt: now,
    },
    deduplicated: false,
  };
}

export async function updateBuildRun(
  db: D1Database,
  runId: string,
  patch: {
    stage?: string;
    status?: BuildRunStatus;
    errorMessage?: string | null;
    resultVersionId?: string | null;
    draftFiles?: VirtualFiles | null;
    diagnostics?: string[] | null;
    allowFromStopped?: boolean;
  }
): Promise<void> {
  const sets: string[] = [];
  const binds: unknown[] = [];

  if (patch.stage !== undefined) {
    sets.push('stage = ?');
    binds.push(patch.stage);
  }
  if (patch.status !== undefined) {
    sets.push('status = ?');
    binds.push(patch.status);
  }
  if (patch.errorMessage !== undefined) {
    sets.push('error_message = ?');
    binds.push(patch.errorMessage);
  }
  if (patch.resultVersionId !== undefined) {
    sets.push('result_version_id = ?');
    binds.push(patch.resultVersionId);
  }
  if (patch.draftFiles !== undefined) {
    sets.push('draft_files_json = ?');
    binds.push(patch.draftFiles === null ? null : JSON.stringify(patch.draftFiles));
  }
  if (patch.diagnostics !== undefined) {
    sets.push('diagnostics_json = ?');
    binds.push(patch.diagnostics === null ? null : JSON.stringify(patch.diagnostics));
  }

  sets.push('updated_at = ?');
  binds.push(new Date().toISOString());
  binds.push(runId);

  const whereClause = patch.allowFromStopped
    ? 'WHERE id = ?'
    : "WHERE id = ? AND status != 'stopped'";

  await db
    .prepare(`UPDATE build_runs SET ${sets.join(', ')} ${whereClause}`)
    .bind(...binds)
    .run();
}

export interface StopBuildRunResult {
  found: boolean;
  stopped: boolean;
  alreadyCompleted: boolean;
  alreadyStopped: boolean;
  runId: string | null;
  status: BuildRunStatus | null;
  resultVersionId: string | null;
}

export async function stopBuildRunAtomically(
  db: D1Database,
  projectId: string,
  requestedRunId?: string | null
): Promise<StopBuildRunResult> {
  let targetRunId = requestedRunId?.trim() || null;
  if (!targetRunId) {
    const latestRunning = await db
      .prepare(
        "SELECT id FROM build_runs WHERE project_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1"
      )
      .bind(projectId)
      .first<{ id: string }>();
    if (!latestRunning) {
      return {
        found: false,
        stopped: false,
        alreadyCompleted: false,
        alreadyStopped: false,
        runId: null,
        status: null,
        resultVersionId: null,
      };
    }
    targetRunId = latestRunning.id;
  }

  const now = new Date().toISOString();
  const upd = await db
    .prepare(
      `UPDATE build_runs
       SET status = 'stopped', stage = 'stopped', error_message = 'Stopped by user', updated_at = ?
       WHERE id = ? AND project_id = ? AND status = 'running'`
    )
    .bind(now, targetRunId, projectId)
    .run();

  if (Number(upd.meta?.changes ?? 0) === 1) {
    return {
      found: true,
      stopped: true,
      alreadyCompleted: false,
      alreadyStopped: false,
      runId: targetRunId,
      status: 'stopped',
      resultVersionId: null,
    };
  }

  const existing = await db
    .prepare(
      'SELECT id, status, result_version_id FROM build_runs WHERE id = ? AND project_id = ? LIMIT 1'
    )
    .bind(targetRunId, projectId)
    .first<{ id: string; status: BuildRunStatus; result_version_id: string | null }>();

  if (!existing) {
    return {
      found: false,
      stopped: false,
      alreadyCompleted: false,
      alreadyStopped: false,
      runId: targetRunId,
      status: null,
      resultVersionId: null,
    };
  }

  return {
    found: true,
    stopped: existing.status === 'stopped',
    alreadyCompleted: existing.status === 'completed',
    alreadyStopped: existing.status === 'stopped',
    runId: existing.id,
    status: existing.status,
    resultVersionId: existing.result_version_id,
  };
}

export async function getBuildRun(
  db: D1Database,
  projectId: string,
  runId: string
): Promise<BuildRunRecord | null> {
  const row = await db
    .prepare('SELECT * FROM build_runs WHERE project_id = ? AND id = ? LIMIT 1')
    .bind(projectId, runId)
    .first<BuildRunRow>();
  return row ? mapBuildRunRow(row) : null;
}

export async function listProjectRuns(
  db: D1Database,
  projectId: string,
  limit = 20
): Promise<BuildRunRecord[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit || 20)));
  const res = await db
    .prepare(
      'SELECT * FROM build_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?'
    )
    .bind(projectId, safeLimit)
    .all<BuildRunRow>();
  return (res.results || []).map(mapBuildRunRow);
}

export type VersionSwitchCommitOperation =
  | 'save_version'
  | 'activate_version'
  | 'publish'
  | 'race_adopt'
  | 'sandbox_sync'
  | 'build_commit'
  | 'race_commit'
  | 'race_survivor';

export interface VersionSwitchCommitRow {
  request_id: string;
  project_id: string;
  environment: 'preview' | 'published';
  operation: string;
  payload_hash: string;
  commit_token: string;
  target_version_id: string;
  prev_version_id: string | null;
  target_run_id: string | null;
  target_instance_id: string | null;
  prev_instance_id: string | null;
  published_slug: string | null;
  status: string;
  created_at: string;
}

export interface VersionSwitchCommitScope {
  projectId: string;
  environment: 'preview' | 'published';
  operation: VersionSwitchCommitOperation;
  requestId: string;
  payloadHash: string;
}

export type VersionSwitchCommitLookup =
  | { status: 'none' }
  | { status: 'matched'; row: VersionSwitchCommitRow }
  | {
      status: 'conflict';
      row: VersionSwitchCommitRow;
      reason: 'legacy_unverifiable' | 'payload_mismatch';
    };

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeJson(v);
      }
    }
    return sorted;
  }
  return value;
}

export async function computeCommitPayloadHash(payload: unknown): Promise<string> {
  const text = JSON.stringify(canonicalizeJson(payload));
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface SandboxCleanupQueueRow {
  id: string;
  project_id: string;
  environment: string;
  instance_id: string;
  reason: string;
  attempts: number;
  last_error: string | null;
  status: 'pending' | 'done' | 'abandoned';
  next_retry_at: string;
  created_at: string;
  updated_at: string;
}

const initializedCommitDbs = new WeakSet<object>();

export async function ensureAtomicCommitTables(db: D1Database): Promise<void> {
  if (initializedCommitDbs.has(db as unknown as object)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS project_active_runs (
        project_id TEXT NOT NULL,
        environment TEXT NOT NULL,
        version_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, environment)
      )`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS version_switch_commits (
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
      )`
    )
    .run();
  const tableInfo = await db
    .prepare('PRAGMA table_info(version_switch_commits)')
    .all<{ name: string }>();
  const cols = new Set((tableInfo.results || []).map((r) => r.name));
  if (!cols.has('operation') || !cols.has('payload_hash')) {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS version_switch_commits_v2 (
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
        )`
      )
      .run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO version_switch_commits_v2 (
          project_id, environment, operation, request_id, payload_hash,
          commit_token, target_version_id, prev_version_id, target_run_id,
          target_instance_id, prev_instance_id, published_slug, status, created_at
        )
        SELECT
          project_id, environment, '', request_id, '',
          commit_token, target_version_id, prev_version_id, target_run_id,
          target_instance_id, prev_instance_id, published_slug, status, created_at
        FROM version_switch_commits`
      )
      .run();
    await db.prepare('DROP TABLE IF EXISTS version_switch_commits').run();
    await db
      .prepare('ALTER TABLE version_switch_commits_v2 RENAME TO version_switch_commits')
      .run();
  }
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_vsc_project_env
       ON version_switch_commits(project_id, environment, created_at DESC)`
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_vsc_project_env_req
       ON version_switch_commits(project_id, environment, request_id)`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sandbox_cleanup_queue (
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
      )`
    )
    .run();
  await db
    .prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_cleanup_pending_instance
       ON sandbox_cleanup_queue(instance_id)
       WHERE status = 'pending'`
    )
    .run();
  initializedCommitDbs.add(db as unknown as object);
}

export async function lookupVersionSwitchCommit(
  db: D1Database,
  scope: VersionSwitchCommitScope
): Promise<VersionSwitchCommitLookup> {
  await ensureAtomicCommitTables(db);
  const row = await db
    .prepare(
      `SELECT * FROM version_switch_commits
       WHERE project_id = ? AND environment = ? AND request_id = ?
         AND (operation = ? OR operation = '')
       ORDER BY CASE WHEN operation = ? THEN 0 ELSE 1 END
       LIMIT 1`
    )
    .bind(
      scope.projectId,
      scope.environment,
      scope.requestId,
      scope.operation,
      scope.operation
    )
    .first<VersionSwitchCommitRow>();

  if (!row) {
    return { status: 'none' };
  }
  if (!row.operation || !row.payload_hash || row.operation !== scope.operation) {
    return { status: 'conflict', row, reason: 'legacy_unverifiable' };
  }
  if (!scope.payloadHash || row.payload_hash !== scope.payloadHash) {
    return { status: 'conflict', row, reason: 'payload_mismatch' };
  }
  return { status: 'matched', row };
}

export async function isInstanceActiveInAnyEnv(
  db: D1Database,
  instanceId: string
): Promise<boolean> {
  await ensureAtomicCommitTables(db);
  const row = await db
    .prepare('SELECT 1 AS ok FROM project_active_runs WHERE instance_id = ? LIMIT 1')
    .bind(instanceId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

export async function enqueueSandboxCleanup(
  db: D1Database,
  params: {
    projectId: string;
    environment: string;
    instanceId: string;
    reason: string;
    lastError?: string | null;
    retryDelayMs?: number;
  }
): Promise<void> {
  await ensureAtomicCommitTables(db);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const nextRetryAt = new Date(now + (params.retryDelayMs ?? 15_000)).toISOString();
  const id = `cln_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  try {
    await db
      .prepare(
        `INSERT INTO sandbox_cleanup_queue (
          id, project_id, environment, instance_id, reason,
          attempts, last_error, status, next_retry_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, 'pending', ?, ?, ?)`
      )
      .bind(
        id,
        params.projectId,
        params.environment,
        params.instanceId,
        params.reason,
        params.lastError ?? null,
        nextRetryAt,
        nowIso,
        nowIso
      )
      .run();
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    await db
      .prepare(
        `UPDATE sandbox_cleanup_queue
         SET attempts = attempts + 1, last_error = ?, next_retry_at = ?, updated_at = ?
         WHERE instance_id = ? AND status = 'pending'`
      )
      .bind(params.lastError ?? null, nextRetryAt, nowIso, params.instanceId)
      .run();
  }
}

export async function listDueSandboxCleanups(
  db: D1Database,
  limit = 10
): Promise<SandboxCleanupQueueRow[]> {
  await ensureAtomicCommitTables(db);
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare(
      `SELECT * FROM sandbox_cleanup_queue
       WHERE status = 'pending' AND next_retry_at <= ?
       ORDER BY next_retry_at ASC
       LIMIT ?`
    )
    .bind(nowIso, Math.max(1, Math.min(50, limit)))
    .all<SandboxCleanupQueueRow>();
  return res.results || [];
}

export async function markSandboxCleanupDone(
  db: D1Database,
  id: string
): Promise<void> {
  await ensureAtomicCommitTables(db);
  await db
    .prepare(
      `UPDATE sandbox_cleanup_queue SET status = 'done', updated_at = ? WHERE id = ?`
    )
    .bind(new Date().toISOString(), id)
    .run();
}

export async function recordSandboxCleanupFailure(
  db: D1Database,
  id: string,
  errorMessage: string
): Promise<void> {
  await ensureAtomicCommitTables(db);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const nextRetryAt = new Date(now + 30_000).toISOString();
  await db
    .prepare(
      `UPDATE sandbox_cleanup_queue
       SET attempts = attempts + 1, last_error = ?, next_retry_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(errorMessage, nextRetryAt, nowIso, id)
    .run();
}

export interface AtomicVersionCommitParams {
  requestId?: string;
  operation?: VersionSwitchCommitOperation;
  payloadHash?: string;
  runId?: string;
  projectId: string;
  environment?: 'preview' | 'published';
  expectedBaseVersionId?: string | null;
  expectedActiveVersionId?: string | null;
  expectedRunRevision?: number | null;
  nextRun?: { runId: string; instanceId: string } | null;
  prevInstanceId?: string | null;
  existingVersionId?: string;
  promoteDraftVersionId?: string;
  preallocatedVersionId?: string;
  label?: string;
  summary?: string;
  blueprint?: ProjectBlueprint;
  files?: VirtualFiles;
  dataScope?: string;
  isDraft?: boolean;
  nextTitle?: string;
  nextTagline?: string;
  modelId?: string;
  switchActive?: boolean;
  statusAfter?: 'ready' | 'building';
  publishedSlug?: string;
  raceAdoptMessage?: { messageId: string; metaJson: string };
}

export interface AtomicVersionCommitResult {
  committed: boolean;
  deduplicated: boolean;
  conflict: boolean;
  payloadConflict?: boolean;
  stopped?: boolean;
  conflictReason?: string;
  requestId: string;
  commitToken: string | null;
  versionId: string;
  versionNum: number;
  label: string;
  publishedSlug?: string | null;
  runRevision?: number | null;
  targetInstanceId?: string | null;
  prevInstanceId?: string | null;
  conflictDetected: boolean;
}

export async function commitVersionAtomically(
  db: D1Database,
  params: AtomicVersionCommitParams
): Promise<AtomicVersionCommitResult> {
  await ensureAtomicCommitTables(db);
  const MAX_RETRIES = 4;
  const environment: 'preview' | 'published' = params.environment ?? 'preview';
  const isDraft = Boolean(params.isDraft);
  const requestId =
    params.requestId?.trim() ||
    `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  // Pure draft save (no active_version / published / active_run switch)
  const isPureDraftSave =
    isDraft &&
    environment === 'preview' &&
    params.switchActive === false &&
    params.nextRun === undefined &&
    !params.existingVersionId &&
    !params.promoteDraftVersionId;

  if (isPureDraftSave) {
    const dataScope = params.dataScope?.trim() || 'default';
    const statusAfter = params.statusAfter ?? 'ready';
    const cleanLabelSuffix =
      (params.label || '').replace(/^Version\s+\d+\s*·\s*/i, '').trim() || '版本草稿';
    let lastError: unknown = null;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const [projRow, maxVerRow] = await Promise.all([
        db
          .prepare(
            'SELECT active_version_id, title, tagline, model_id FROM projects WHERE id = ?'
          )
          .bind(params.projectId)
          .first<{
            active_version_id: string | null;
            title: string;
            tagline: string;
            model_id: string;
          }>(),
        db
          .prepare(
            'SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM versions WHERE project_id = ?'
          )
          .bind(params.projectId)
          .first<{ max_ver: number }>(),
      ]);

      const currentActiveId = projRow?.active_version_id ?? null;
      const conflictDetected =
        params.expectedBaseVersionId !== undefined &&
        currentActiveId !== (params.expectedBaseVersionId ?? null);

      const versionNum = (maxVerRow?.max_ver ?? 0) + 1;
      const versionId =
        params.preallocatedVersionId ||
        `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const finalLabel = `Version ${versionNum} · ${cleanLabelSuffix}`;
      const now = new Date().toISOString();

      const nextTitle = params.nextTitle ?? projRow?.title ?? 'Atoms Web App';
      const nextTagline = params.nextTagline ?? projRow?.tagline ?? '';
      const nextModelId =
        params.modelId ?? projRow?.model_id ?? '@cf/qwen/qwen2.5-coder-32b-instruct';

      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            `INSERT INTO versions (
              id, project_id, version_num, label, summary,
              blueprint_json, files_json, data_scope, is_draft, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .bind(
            versionId,
            params.projectId,
            versionNum,
            finalLabel,
            params.summary || '',
            JSON.stringify(params.blueprint || {}),
            JSON.stringify(params.files || {}),
            dataScope,
            now
          ),
        db
          .prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = ?, model_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(nextTitle, nextTagline, statusAfter, nextModelId, now, params.projectId),
      ];

      if (params.runId) {
        statements.push(
          db
            .prepare(
              `UPDATE build_runs
               SET status = 'draft_saved', stage = 'draft_saved', result_version_id = ?, updated_at = ?
               WHERE id = ? AND project_id = ? AND status = 'running'`
            )
            .bind(versionId, now, params.runId, params.projectId)
        );
      }

      try {
        await db.batch(statements);
        return {
          committed: true,
          deduplicated: false,
          conflict: false,
          requestId,
          commitToken: null,
          versionId,
          versionNum,
          label: finalLabel,
          conflictDetected,
        };
      } catch (err) {
        lastError = err;
        if (isUniqueConstraintError(err) && attempt < MAX_RETRIES - 1) {
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Draft version save failed after retries');
  }

  const operation: VersionSwitchCommitOperation =
    params.operation ?? (environment === 'published' ? 'publish' : 'save_version');
  const payloadHash =
    params.payloadHash?.trim() ||
    (await computeCommitPayloadHash({
      operation,
      environment,
      existingVersionId: params.existingVersionId ?? null,
      promoteDraftVersionId: params.promoteDraftVersionId ?? null,
      expectedBaseVersionId: params.expectedBaseVersionId ?? null,
      expectedActiveVersionId: params.expectedActiveVersionId ?? null,
      publishedSlug: params.publishedSlug ?? null,
      label: params.label ?? null,
      files: params.files ?? null,
    }));
  const commitScope: VersionSwitchCommitScope = {
    projectId: params.projectId,
    environment,
    operation,
    requestId,
    payloadHash,
  };

  // Atomic Switch / Commit path: single D1 batch gated by conditional commit_token claim
  const buildIdempotentResult = async (
    existing: VersionSwitchCommitRow
  ): Promise<AtomicVersionCommitResult> => {
    const verRow = await db
      .prepare('SELECT version_num, label FROM versions WHERE id = ? AND project_id = ? LIMIT 1')
      .bind(existing.target_version_id, existing.project_id)
      .first<{ version_num: number; label: string }>();
    const activeRun = await db
      .prepare(
        'SELECT revision FROM project_active_runs WHERE project_id = ? AND environment = ? LIMIT 1'
      )
      .bind(existing.project_id, existing.environment)
      .first<{ revision: number }>();
    return {
      committed: true,
      deduplicated: true,
      conflict: false,
      requestId: existing.request_id,
      commitToken: existing.commit_token,
      versionId: existing.target_version_id,
      versionNum: verRow?.version_num ?? 0,
      label: verRow?.label ?? '',
      publishedSlug: existing.published_slug,
      runRevision: activeRun?.revision ?? null,
      targetInstanceId: existing.target_instance_id,
      prevInstanceId: existing.prev_instance_id,
      conflictDetected: false,
    };
  };

  // Fast-path idempotency check before attempting commit
  const preLookup = await lookupVersionSwitchCommit(db, commitScope);
  if (preLookup.status === 'matched') {
    return await buildIdempotentResult(preLookup.row);
  }
  if (preLookup.status === 'conflict') {
    return {
      committed: false,
      deduplicated: false,
      conflict: true,
      payloadConflict: true,
      conflictReason: preLookup.reason,
      requestId,
      commitToken: null,
      versionId: params.existingVersionId || params.promoteDraftVersionId || '',
      versionNum: 0,
      label: '',
      conflictDetected: true,
    };
  }

  const shouldSwitchActive = params.switchActive !== false && environment === 'preview';
  const dataScope = params.dataScope?.trim() || 'default';
  const statusAfter = params.statusAfter ?? 'ready';
  const cleanLabelSuffix =
    (params.label || '').replace(/^Version\s+\d+\s*·\s*/i, '').trim() || '版本快照';

  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const [projRow, maxVerRow, existingVerRow] = await Promise.all([
      db
        .prepare(
          'SELECT active_version_id, published_version_id, published_slug, title, tagline, model_id FROM projects WHERE id = ?'
        )
        .bind(params.projectId)
        .first<{
          active_version_id: string | null;
          published_version_id: string | null;
          published_slug: string | null;
          title: string;
          tagline: string;
          model_id: string;
        }>(),
      !params.existingVersionId && !params.promoteDraftVersionId
        ? db
            .prepare(
              'SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM versions WHERE project_id = ?'
            )
            .bind(params.projectId)
            .first<{ max_ver: number }>()
        : Promise.resolve(null),
      params.existingVersionId || params.promoteDraftVersionId
        ? db
            .prepare(
              'SELECT id, version_num, label FROM versions WHERE id = ? AND project_id = ?'
            )
            .bind(
              params.existingVersionId || params.promoteDraftVersionId!,
              params.projectId
            )
            .first<{ id: string; version_num: number; label: string }>()
        : Promise.resolve(null),
    ]);

    if (!projRow) {
      return {
        committed: false,
        deduplicated: false,
        conflict: true,
        requestId,
        commitToken: null,
        versionId: params.existingVersionId || params.promoteDraftVersionId || '',
        versionNum: 0,
        label: '',
        conflictDetected: true,
      };
    }

    if (
      (params.existingVersionId || params.promoteDraftVersionId) &&
      !existingVerRow
    ) {
      return {
        committed: false,
        deduplicated: false,
        conflict: true,
        requestId,
        commitToken: null,
        versionId: params.existingVersionId || params.promoteDraftVersionId || '',
        versionNum: 0,
        label: '',
        conflictDetected: true,
      };
    }

    const creatingNewVersion =
      !params.existingVersionId && !params.promoteDraftVersionId;
    const versionNum = creatingNewVersion
      ? (maxVerRow?.max_ver ?? 0) + 1
      : existingVerRow!.version_num;
    const versionId = creatingNewVersion
      ? params.preallocatedVersionId ||
        `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
      : existingVerRow!.id;
    const finalLabel = creatingNewVersion
      ? `Version ${versionNum} · ${cleanLabelSuffix}`
      : params.promoteDraftVersionId && params.label
        ? `Version ${versionNum} · ${cleanLabelSuffix}`
        : existingVerRow!.label;

    const commitToken = `tok_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = new Date().toISOString();

    const nextTitle = params.nextTitle ?? projRow.title ?? 'Atoms Web App';
    const nextTagline = params.nextTagline ?? projRow.tagline ?? '';
    const nextModelId =
      params.modelId ?? projRow.model_id ?? '@cf/qwen/qwen2.5-coder-32b-instruct';
    const prevVersionId =
      environment === 'published'
        ? projRow.published_version_id
        : projRow.active_version_id;
    const targetSlug =
      environment === 'published'
        ? params.publishedSlug ?? projRow.published_slug ?? null
        : null;

    // Statement 0: Conditional Claim Insert (single atomic precondition gatekeeper)
    const whereClauses: string[] = [
      'p.id = ?',
      "NOT EXISTS (SELECT 1 FROM version_switch_commits c WHERE c.project_id = p.id AND c.environment = ? AND c.request_id = ? AND (c.operation = ? OR c.operation = ''))",
    ];
    const claimBinds: unknown[] = [
      requestId,
      params.projectId,
      environment,
      operation,
      payloadHash,
      commitToken,
      versionId,
      prevVersionId,
      params.nextRun ? params.nextRun.runId : null,
      params.nextRun ? params.nextRun.instanceId : null,
      params.prevInstanceId ?? null,
      targetSlug,
      now,
      params.projectId,
      environment,
      requestId,
      operation,
    ];

    if (params.runId) {
      whereClauses.push(
        "EXISTS (SELECT 1 FROM build_runs br WHERE br.id = ? AND br.project_id = p.id AND br.status = 'running')"
      );
      claimBinds.push(params.runId);
    }

    if (environment === 'preview') {
      if (params.expectedBaseVersionId !== undefined) {
        whereClauses.push('p.active_version_id IS ?');
        claimBinds.push(params.expectedBaseVersionId ?? null);
      }
    } else {
      if (params.expectedBaseVersionId !== undefined) {
        whereClauses.push('p.published_version_id IS ?');
        claimBinds.push(params.expectedBaseVersionId ?? null);
      }
      if (params.expectedActiveVersionId !== undefined) {
        whereClauses.push('p.active_version_id IS ?');
        claimBinds.push(params.expectedActiveVersionId ?? null);
      }
      if (targetSlug) {
        whereClauses.push(
          'NOT EXISTS (SELECT 1 FROM projects other WHERE other.published_slug = ? AND other.id != p.id)'
        );
        claimBinds.push(targetSlug);
      }
    }

    if (params.expectedRunRevision !== undefined) {
      if (params.expectedRunRevision === null) {
        whereClauses.push(
          'NOT EXISTS (SELECT 1 FROM project_active_runs r WHERE r.project_id = p.id AND r.environment = ?)'
        );
        claimBinds.push(environment);
      } else {
        whereClauses.push(
          'EXISTS (SELECT 1 FROM project_active_runs r WHERE r.project_id = p.id AND r.environment = ? AND r.revision = ?)'
        );
        claimBinds.push(environment, params.expectedRunRevision);
      }
    }

    if (params.existingVersionId || params.promoteDraftVersionId) {
      whereClauses.push(
        'EXISTS (SELECT 1 FROM versions v WHERE v.id = ? AND v.project_id = p.id)'
      );
      claimBinds.push(versionId);
    }

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO version_switch_commits (
            request_id, project_id, environment, operation, payload_hash, commit_token,
            target_version_id, prev_version_id, target_run_id, target_instance_id,
            prev_instance_id, published_slug, status, created_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?
          FROM projects p
          WHERE ${whereClauses.join(' AND ')}`
        )
        .bind(...claimBinds),
    ];

    // Statement 1: Version insert OR draft promotion (historical rollback copies nothing)
    if (creatingNewVersion) {
      statements.push(
        db
          .prepare(
            `INSERT INTO versions (
              id, project_id, version_num, label, summary,
              blueprint_json, files_json, data_scope, is_draft, created_at
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, 0, ?
            WHERE EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(
            versionId,
            params.projectId,
            versionNum,
            finalLabel,
            params.summary || '',
            JSON.stringify(params.blueprint || {}),
            JSON.stringify(params.files || {}),
            dataScope,
            now,
            commitToken
          )
      );
    } else if (params.promoteDraftVersionId) {
      statements.push(
        db
          .prepare(
            `UPDATE versions
             SET is_draft = 0, label = ?, summary = ?
             WHERE id = ? AND project_id = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(
            finalLabel,
            params.summary ?? '',
            versionId,
            params.projectId,
            commitToken
          )
      );
    }

    // Statement 2: Update projects (strictly separated preview vs published)
    if (environment === 'preview' && shouldSwitchActive) {
      statements.push(
        db
          .prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = ?, active_version_id = ?, model_id = ?, updated_at = ?
             WHERE id = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(
            nextTitle,
            nextTagline,
            statusAfter,
            versionId,
            nextModelId,
            now,
            params.projectId,
            commitToken
          )
      );
    } else if (environment === 'preview' && params.statusAfter !== undefined) {
      statements.push(
        db
          .prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = ?, model_id = ?, updated_at = ?
             WHERE id = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(
            nextTitle,
            nextTagline,
            statusAfter,
            nextModelId,
            now,
            params.projectId,
            commitToken
          )
      );
    } else if (environment === 'published') {
      statements.push(
        db
          .prepare(
            `UPDATE projects
             SET published_slug = ?, published_version_id = ?, updated_at = ?
             WHERE id = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(targetSlug, versionId, now, params.projectId, commitToken)
      );
    }

    // Statement 3: Update / Insert / Unbind project_active_runs (same batch!)
    let nextRunRevision: number | null = null;
    if (params.nextRun) {
      if (params.expectedRunRevision === null || params.expectedRunRevision === undefined) {
        nextRunRevision = 1;
        statements.push(
          db
            .prepare(
              `INSERT INTO project_active_runs (
                project_id, environment, version_id, run_id, instance_id, revision, updated_at
              )
              SELECT ?, ?, ?, ?, ?, 1, ?
              WHERE EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
            )
            .bind(
              params.projectId,
              environment,
              versionId,
              params.nextRun.runId,
              params.nextRun.instanceId,
              now,
              commitToken
            )
        );
      } else {
        nextRunRevision = params.expectedRunRevision + 1;
        statements.push(
          db
            .prepare(
              `UPDATE project_active_runs
               SET version_id = ?, run_id = ?, instance_id = ?, revision = ?, updated_at = ?
               WHERE project_id = ? AND environment = ? AND revision = ?
                 AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
            )
            .bind(
              versionId,
              params.nextRun.runId,
              params.nextRun.instanceId,
              nextRunRevision,
              now,
              params.projectId,
              environment,
              params.expectedRunRevision,
              commitToken
            )
        );
      }
    } else if (params.nextRun === null) {
      // Switching from sandbox to built-in preview: unbind old sandbox run synchronously
      statements.push(
        db
          .prepare(
            `DELETE FROM project_active_runs
             WHERE project_id = ? AND environment = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(params.projectId, environment, commitToken)
      );
    }

    // Statement 4: Optional build_run completion in same batch
    if (params.runId) {
      statements.push(
        db
          .prepare(
            `UPDATE build_runs
             SET status = 'completed', stage = 'completed', result_version_id = ?, error_message = NULL, updated_at = ?
             WHERE id = ? AND project_id = ? AND status = 'running'
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(versionId, now, params.runId, params.projectId, commitToken)
      );
    }

    // Statement 5: Optional race winner message update in same batch
    if (params.raceAdoptMessage) {
      statements.push(
        db
          .prepare(
            `UPDATE messages
             SET meta_json = ?
             WHERE id = ? AND project_id = ?
               AND EXISTS (SELECT 1 FROM version_switch_commits WHERE commit_token = ?)`
          )
          .bind(
            params.raceAdoptMessage.metaJson,
            params.raceAdoptMessage.messageId,
            params.projectId,
            commitToken
          )
      );
    }

    try {
      const results = await db.batch(statements);
      const claimChanges = Number(results[0]?.meta?.changes ?? 0);
      if (claimChanges === 1) {
        return {
          committed: true,
          deduplicated: false,
          conflict: false,
          requestId,
          commitToken,
          versionId,
          versionNum,
          label: finalLabel,
          publishedSlug: targetSlug,
          runRevision: nextRunRevision,
          targetInstanceId: params.nextRun ? params.nextRun.instanceId : null,
          prevInstanceId: params.prevInstanceId ?? null,
          conflictDetected: false,
        };
      }

      // 0 rows claimed: check if duplicate request_id, payload conflict, stopped run, or genuine 409 conflict
      const lookup = await lookupVersionSwitchCommit(db, commitScope);
      if (lookup.status === 'matched') {
        return await buildIdempotentResult(lookup.row);
      }
      if (lookup.status === 'conflict') {
        return {
          committed: false,
          deduplicated: false,
          conflict: true,
          payloadConflict: true,
          conflictReason: lookup.reason,
          requestId,
          commitToken: null,
          versionId,
          versionNum,
          label: finalLabel,
          publishedSlug: targetSlug,
          runRevision: null,
          targetInstanceId: params.nextRun ? params.nextRun.instanceId : null,
          prevInstanceId: params.prevInstanceId ?? null,
          conflictDetected: true,
        };
      }

      if (params.runId) {
        const runRow = await db
          .prepare('SELECT status FROM build_runs WHERE id = ? AND project_id = ? LIMIT 1')
          .bind(params.runId, params.projectId)
          .first<{ status: BuildRunStatus }>();
        if (runRow?.status === 'stopped') {
          return {
            committed: false,
            deduplicated: false,
            conflict: true,
            stopped: true,
            conflictReason: 'run_stopped',
            requestId,
            commitToken: null,
            versionId,
            versionNum,
            label: finalLabel,
            publishedSlug: targetSlug,
            runRevision: null,
            targetInstanceId: params.nextRun ? params.nextRun.instanceId : null,
            prevInstanceId: params.prevInstanceId ?? null,
            conflictDetected: true,
          };
        }
      }

      return {
        committed: false,
        deduplicated: false,
        conflict: true,
        requestId,
        commitToken: null,
        versionId,
        versionNum,
        label: finalLabel,
        publishedSlug: targetSlug,
        runRevision: null,
        targetInstanceId: params.nextRun ? params.nextRun.instanceId : null,
        prevInstanceId: params.prevInstanceId ?? null,
        conflictDetected: true,
      };
    } catch (err) {
      lastError = err;
      // Check if response was lost AFTER D1 actually committed this request_id
      const committedAfterErr = await lookupVersionSwitchCommit(db, commitScope).catch(
        () => ({ status: 'none' } as const)
      );
      if (committedAfterErr.status === 'matched') {
        const res = await buildIdempotentResult(committedAfterErr.row);
        // If our exact commitToken landed, this attempt won (not a duplicate replay),
        // so caller should still retire prevInstanceId and NEVER destroy targetInstanceId.
        if (committedAfterErr.row.commit_token === commitToken) {
          res.deduplicated = false;
        }
        return res;
      }
      if (committedAfterErr.status === 'conflict') {
        return {
          committed: false,
          deduplicated: false,
          conflict: true,
          payloadConflict: true,
          conflictReason: committedAfterErr.reason,
          requestId,
          commitToken: null,
          versionId,
          versionNum,
          label: finalLabel,
          publishedSlug: targetSlug,
          runRevision: null,
          targetInstanceId: params.nextRun ? params.nextRun.instanceId : null,
          prevInstanceId: params.prevInstanceId ?? null,
          conflictDetected: true,
        };
      }
      if (creatingNewVersion && isUniqueConstraintError(err) && attempt < MAX_RETRIES - 1) {
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Atomic version commit failed after retries');
}
