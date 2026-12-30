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

  await db
    .prepare(`UPDATE build_runs SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds)
    .run();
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

export async function commitVersionAtomically(
  db: D1Database,
  params: {
    runId?: string;
    projectId: string;
    expectedBaseVersionId?: string | null;
    label: string;
    summary: string;
    blueprint: ProjectBlueprint;
    files: VirtualFiles;
    dataScope?: string;
    isDraft?: boolean;
    nextTitle?: string;
    nextTagline?: string;
    modelId?: string;
    switchActive?: boolean;
    statusAfter?: 'ready' | 'building';
  }
): Promise<{
  versionId: string;
  versionNum: number;
  label: string;
  conflictDetected: boolean;
}> {
  const MAX_RETRIES = 4;
  const isDraft = Boolean(params.isDraft);
  const shouldSwitchActive = params.switchActive !== false && !isDraft;
  const dataScope = params.dataScope?.trim() || 'default';
  const statusAfter = params.statusAfter ?? 'ready';
  const cleanLabelSuffix =
    params.label.replace(/^Version\s+\d+\s*·\s*/i, '').trim() || '版本快照';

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
    const versionId = `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          versionId,
          params.projectId,
          versionNum,
          finalLabel,
          params.summary,
          JSON.stringify(params.blueprint),
          JSON.stringify(params.files),
          dataScope,
          isDraft ? 1 : 0,
          now
        ),
    ];

    if (shouldSwitchActive) {
      statements.push(
        db
          .prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = ?, active_version_id = ?, model_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            nextTitle,
            nextTagline,
            statusAfter,
            versionId,
            nextModelId,
            now,
            params.projectId
          )
      );
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = ?, model_id = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            nextTitle,
            nextTagline,
            statusAfter,
            nextModelId,
            now,
            params.projectId
          )
      );
    }

    if (params.runId) {
      if (isDraft) {
        statements.push(
          db
            .prepare(
              `UPDATE build_runs
               SET status = 'draft_saved', stage = 'draft_saved', result_version_id = ?, updated_at = ?
               WHERE id = ?`
            )
            .bind(versionId, now, params.runId)
        );
      } else {
        statements.push(
          db
            .prepare(
              `UPDATE build_runs
               SET status = 'completed', stage = 'completed', result_version_id = ?, error_message = NULL, updated_at = ?
               WHERE id = ?`
            )
            .bind(versionId, now, params.runId)
        );
      }
    }

    try {
      await db.batch(statements);
      return {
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
    : new Error('Atomic version commit failed after retries');
}
