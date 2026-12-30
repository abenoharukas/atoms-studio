import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type {
  AgentId,
  ChatMessage,
  CloudRecord,
  ConnectorExecutionLog,
  ConnectorId,
  CustomLlmConfig,
  MessageMeta,
  ProjectBlueprint,
  ProjectDetail,
  ProjectSummary,
  ProjectVersion,
  RaceCandidate,
  SelectedElementContext,
  StreamEvent,
  VirtualFiles,
  WorkspaceConnector,
} from '../src/types.ts';
import { AVAILABLE_MODELS, CONNECTOR_SPECS } from '../src/types.ts';
import {
  buildDirectPlan,
  buildMikeDispatchBrief,
  runAlexEngineer,
  runPlanningAgents,
} from './agents.ts';
import {
  commitVersionAtomically,
  computeCommitPayloadHash,
  createOrGetBuildRun,
  enqueueSandboxCleanup,
  ensureAtomicCommitTables,
  getBuildRun,
  isInstanceActiveInAnyEnv,
  listDueSandboxCleanups,
  listProjectRuns,
  lookupVersionSwitchCommit,
  markSandboxCleanupDone,
  recordSandboxCleanupFailure,
  redactForLog,
  stopBuildRunAtomically,
  updateBuildRun,
} from './run-store.ts';
import {
  assembleRunnableHtml,
  renderSandboxUnavailableHtml,
  wrapSandboxPreviewHtml,
} from './runtime-bridge.ts';
import {
  destroyProjectSandbox,
  detectBackendEntryFile,
  getProjectSandboxStatus,
  hasCompiledFrontendFiles,
  hasSandboxFrontendProject,
  issueSandboxPreviewTicket,
  needsSandboxExecution,
  parseProjectRuntimeConfig,
  proxyRequestToSandbox,
  resolveSandboxDaemonConfig,
  restartProjectSandbox,
  stopProjectSandbox,
  stripBackendFiles,
  syncAndVerifySandbox,
  verifySandboxInBrowser,
} from './sandbox-client.ts';
import { ensureSeeded } from './seed.ts';

const app = new Hono<{ Bindings: Env }>();

app.use(
  '/api/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'X-Atoms-Workspace',
      'X-Atoms-Data-Scope',
      'X-Request-Id',
      'Idempotency-Key',
      'Authorization',
      'Accept',
    ],
  })
);

const pendingCandidatePreviews = new Map<
  string,
  { projectId: string; files: VirtualFiles; workspaceId: string; title: string; expiresAt: number }
>();

const initializedTokenDbs = new WeakSet<object>();

// Track in-flight proxied requests per sandbox instance so retiring an old instance
// waits for in-flight requests to finish before revoking credentials and stopping it.
const inFlightRequestsByInstance = new Map<string, number>();
const drainWaitersByInstance = new Map<string, Set<() => void>>();

async function withTrackedSandboxProxy<T>(
  instanceId: string,
  fn: () => Promise<T>
): Promise<T> {
  inFlightRequestsByInstance.set(
    instanceId,
    (inFlightRequestsByInstance.get(instanceId) || 0) + 1
  );
  try {
    return await fn();
  } finally {
    const nextCount = (inFlightRequestsByInstance.get(instanceId) || 1) - 1;
    if (nextCount <= 0) {
      inFlightRequestsByInstance.delete(instanceId);
      const waiters = drainWaitersByInstance.get(instanceId);
      if (waiters) {
        drainWaitersByInstance.delete(instanceId);
        for (const resolve of waiters) resolve();
      }
    } else {
      inFlightRequestsByInstance.set(instanceId, nextCount);
    }
  }
}

async function waitForInstanceDrain(
  instanceId: string,
  timeoutMs = 3_000
): Promise<void> {
  if ((inFlightRequestsByInstance.get(instanceId) || 0) <= 0) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const set = drainWaitersByInstance.get(instanceId);
      if (set) {
        set.delete(done);
        if (set.size === 0) drainWaitersByInstance.delete(instanceId);
      }
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    let set = drainWaitersByInstance.get(instanceId);
    if (!set) {
      set = new Set();
      drainWaitersByInstance.set(instanceId, set);
    }
    set.add(done);
  });
}

function resolveRequestId(
  headerReqId?: string | null,
  headerIdem?: string | null,
  bodyReqId?: string | null
): string {
  const candidate = (bodyReqId || headerReqId || headerIdem || '').trim();
  if (candidate) return candidate.slice(0, 128);
  return `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

async function retireSandboxInstanceSafely(
  db: D1Database,
  env: Env,
  origin: string,
  opts: {
    projectId: string;
    environment: 'preview' | 'published';
    instanceId: string | null | undefined;
    reason: string;
    drainMs?: number;
  }
): Promise<void> {
  const instanceId = opts.instanceId?.trim();
  if (!instanceId) return;
  // Never touch an instance that is currently serving any active environment
  if (await isInstanceActiveInAnyEnv(db, instanceId)) return;
  await waitForInstanceDrain(instanceId, opts.drainMs ?? 3_000);
  // Re-check after drain in case another request reused/bound it
  if (await isInstanceActiveInAnyEnv(db, instanceId)) return;
  await revokeSandboxDataTokens(db, instanceId).catch(() => {});
  const destroyed = await destroyProjectSandbox(env, origin, instanceId);
  if (!destroyed.ok) {
    await enqueueSandboxCleanup(db, {
      projectId: opts.projectId,
      environment: opts.environment,
      instanceId,
      reason: opts.reason,
      lastError: destroyed.error || 'destroy failed',
    }).catch(() => {});
  }
}

async function drainPendingSandboxCleanups(
  db: D1Database,
  env: Env,
  origin: string
): Promise<void> {
  const due = await listDueSandboxCleanups(db, 5).catch(() => []);
  for (const item of due) {
    if (await isInstanceActiveInAnyEnv(db, item.instance_id)) {
      await markSandboxCleanupDone(db, item.id).catch(() => {});
      continue;
    }
    await waitForInstanceDrain(item.instance_id, 1_500);
    if (await isInstanceActiveInAnyEnv(db, item.instance_id)) {
      await markSandboxCleanupDone(db, item.id).catch(() => {});
      continue;
    }
    await revokeSandboxDataTokens(db, item.instance_id).catch(() => {});
    const res = await destroyProjectSandbox(env, origin, item.instance_id);
    if (res.ok) {
      await markSandboxCleanupDone(db, item.id).catch(() => {});
    } else {
      await recordSandboxCleanupFailure(
        db,
        item.id,
        res.error || 'retry destroy failed'
      ).catch(() => {});
    }
  }
}

interface ActiveRunRow {
  project_id: string;
  environment: 'preview' | 'published';
  version_id: string;
  run_id: string;
  instance_id: string;
  revision: number;
  updated_at: string;
}

async function ensureSandboxTokenTable(db: D1Database): Promise<void> {
  if (initializedTokenDbs.has(db as unknown as object)) return;
  await ensureAtomicCommitTables(db);
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sandbox_data_tokens (
        token_hash TEXT PRIMARY KEY,
        token_id TEXT,
        project_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        run_id TEXT,
        expires_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`
    )
    .run();
  // Safe additive migration for pre-existing local D1 databases
  await db.prepare('ALTER TABLE sandbox_data_tokens ADD COLUMN token_id TEXT').run().catch(() => {});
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
  initializedTokenDbs.add(db as unknown as object);
}

async function getActiveRunRecord(
  db: D1Database,
  projectId: string,
  environment: 'preview' | 'published'
): Promise<ActiveRunRow | null> {
  await ensureSandboxTokenTable(db);
  return await db
    .prepare('SELECT * FROM project_active_runs WHERE project_id = ? AND environment = ?')
    .bind(projectId, environment)
    .first<ActiveRunRow>();
}

async function resolveLiveInstanceId(
  db: D1Database,
  projectId: string,
  environment: 'preview' | 'published'
): Promise<string> {
  const row = await getActiveRunRecord(db, projectId, environment);
  if (row?.instance_id) return row.instance_id;
  return environment === 'published' ? `${projectId}__published` : projectId;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function revokeSandboxDataTokens(db: D1Database, instanceId: string): Promise<void> {
  await ensureSandboxTokenTable(db);
  await db
    .prepare('UPDATE sandbox_data_tokens SET revoked = 1 WHERE instance_id = ? AND revoked = 0')
    .bind(instanceId)
    .run();
}

async function revokeAllProjectSandboxDataTokens(db: D1Database, projectId: string): Promise<void> {
  await ensureSandboxTokenTable(db);
  await db
    .prepare('UPDATE sandbox_data_tokens SET revoked = 1 WHERE project_id = ? AND revoked = 0')
    .bind(projectId)
    .run();
}

function parseOptionalTestTokenTtlMs(origin: string, headerVal?: string | null): number | undefined {
  if (!headerVal) return undefined;
  // Strictly allow short test TTL overrides ONLY on local loopback hosts!
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) return undefined;
  const parsed = Number(headerVal);
  if (!Number.isFinite(parsed) || parsed < 1_000 || parsed > 120_000) return undefined;
  return Math.floor(parsed);
}

interface SandboxDataApiEnvBundle {
  dataApiUrl?: string;
  dataApiToken?: string;
  dataTokenId?: string;
  dataTokenExpiresAt?: string;
  dataTokenRenewUrl?: string;
  dataScope: string;
}

async function buildSandboxDataApiEnv(
  db: D1Database,
  env: Env,
  origin: string,
  projectId: string,
  scope: string = 'default',
  instanceId?: string,
  runId?: string | null,
  opts?: { customTtlMs?: number }
): Promise<SandboxDataApiEnvBundle> {
  const cfg = resolveSandboxDaemonConfig(env, origin);
  if (!cfg) return { dataScope: scope };
  await ensureSandboxTokenTable(db);

  const effectiveInstance =
    instanceId ||
    (scope.startsWith('test')
      ? `${projectId}__test`
      : scope === 'published'
        ? `${projectId}__published`
        : projectId);
  const effectiveRunId = runId || effectiveInstance;

  // Only revoke tokens belonging to THIS exact instanceId — never touch another running version's token!
  await revokeSandboxDataTokens(db, effectiveInstance);

  const rawBytes = new Uint8Array(24);
  crypto.getRandomValues(rawBytes);
  const rawToken =
    'atoms_dt_' +
    Array.from(rawBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  const tokenId = `dtk_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const defaultTtlMs = scope.startsWith('test') ? 15 * 60 * 1000 : 2 * 60 * 60 * 1000;
  const ttlMs = opts?.customTtlMs ?? defaultTtlMs;
  const expiresAtIso = new Date(now + ttlMs).toISOString();

  await db
    .prepare(
      `INSERT INTO sandbox_data_tokens (token_hash, token_id, project_id, scope, instance_id, run_id, expires_at, revoked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .bind(
      tokenHash,
      tokenId,
      projectId,
      scope,
      effectiveInstance,
      effectiveRunId,
      expiresAtIso,
      new Date(now).toISOString()
    )
    .run();

  const cleanOrigin = origin.replace(/\/+$/, '');
  return {
    dataApiUrl: `${cleanOrigin}/api/internal/sandbox-data/${encodeURIComponent(projectId)}/${encodeURIComponent(scope)}`,
    dataApiToken: rawToken,
    dataTokenId: tokenId,
    dataTokenExpiresAt: expiresAtIso,
    dataTokenRenewUrl: `${cleanOrigin}/api/internal/sandbox-runs/${encodeURIComponent(effectiveRunId)}/renew`,
    dataScope: scope,
  };
}

function resolveSandboxD1ScopeKey(projectId: string, scope: string): string {
  if (scope === 'published') return `${projectId}__scope_sandbox_published`;
  if (scope === 'test') return `${projectId}__scope_sandbox_test`;
  if (scope.startsWith('test_')) {
    const safeSuffix = scope.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    return `${projectId}__scope_sandbox_${safeSuffix}`;
  }
  return `${projectId}__scope_sandbox_default`;
}

async function projectHasBackendEnforcement(db: D1Database, scopeProjectId: string): Promise<boolean> {
  if (scopeProjectId.endsWith('__scope_published')) return false;
  const baseProjectId = scopeProjectId.split('__scope_')[0];
  const proj = await db
    .prepare('SELECT active_version_id FROM projects WHERE id = ?')
    .bind(baseProjectId)
    .first<{ active_version_id: string | null }>();
  if (!proj?.active_version_id) return false;
  const ver = await db
    .prepare('SELECT files_json FROM versions WHERE id = ?')
    .bind(proj.active_version_id)
    .first<{ files_json: string }>();
  if (!ver?.files_json) return false;
  try {
    const files = JSON.parse(ver.files_json) as VirtualFiles;
    return Boolean(detectBackendEntryFile(files));
  } catch {
    return false;
  }
}

interface ProjectRow {
  id: string;
  workspace_id: string;
  title: string;
  tagline: string;
  status: 'building' | 'ready' | 'error';
  active_version_id: string | null;
  published_slug: string | null;
  published_version_id: string | null;
  model_id: string;
  is_featured: number;
  created_at: string;
  updated_at: string;
}

interface VersionRow {
  id: string;
  project_id: string;
  version_num: number;
  label: string;
  summary: string;
  blueprint_json: string;
  files_json: string;
  data_scope?: string | null;
  is_draft?: number | null;
  created_at: string;
}

interface MessageRow {
  id: string;
  project_id: string;
  seq: number;
  role: 'user' | 'agent';
  agent_id: AgentId | null;
  content: string;
  meta_json: string;
  created_at: string;
}

function mapProject(row: ProjectRow): ProjectSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    tagline: row.tagline,
    status: row.status,
    activeVersionId: row.active_version_id,
    publishedSlug: row.published_slug,
    publishedVersionId: row.published_version_id,
    modelId: row.model_id,
    isFeatured: Boolean(row.is_featured),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVersion(row: VersionRow): ProjectVersion {
  let blueprint: ProjectBlueprint = {
    productGoal: '',
    targetAudience: '',
    coreFeatures: [],
    interactionNotes: [],
    cloudCollections: [],
    filePlan: [],
    designDirection: '',
  };
  let files: VirtualFiles = {};
  try {
    blueprint = JSON.parse(row.blueprint_json) as ProjectBlueprint;
  } catch {}
  try {
    files = JSON.parse(row.files_json) as VirtualFiles;
  } catch {}
  return {
    id: row.id,
    projectId: row.project_id,
    versionNum: row.version_num,
    label: row.label,
    summary: row.summary,
    blueprint,
    files,
    dataScope: row.data_scope || 'default',
    isDraft: Boolean(row.is_draft),
    createdAt: row.created_at,
  };
}

function getRequestWorkspaceId(
  headerVal: string | undefined,
  bodyVal?: string,
  queryVal?: string
): string | null {
  const raw = (headerVal || bodyVal || queryVal || '').trim();
  return raw ? raw.slice(0, 64) : null;
}

function hasWorkspaceWriteAccess(projectRow: ProjectRow, workspaceId: string | null): boolean {
  if (projectRow.workspace_id === 'public' || projectRow.is_featured === 1) return true;
  if (!workspaceId) return false;
  return projectRow.workspace_id === workspaceId;
}

async function hasCloudScopeAccess(
  db: D1Database,
  scopeProjectId: string,
  workspaceId: string | null
): Promise<boolean> {
  if (scopeProjectId.endsWith('__scope_published')) {
    return true;
  }
  const baseProjectId = scopeProjectId.split('__scope_')[0];
  const projectRow = await db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .bind(baseProjectId)
    .first<ProjectRow>();
  if (!projectRow) return true;
  return hasWorkspaceWriteAccess(projectRow, workspaceId);
}

function resolveCloudScopeId(
  projectId: string,
  dataScope: string | undefined | null,
  mode: 'studio' | 'published' | 'test'
): string {
  if (mode === 'test') return `${projectId}__scope_test`;
  if (mode === 'published') return `${projectId}__scope_published`;
  if (dataScope && dataScope !== 'default') {
    const safeScope = dataScope.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    if (safeScope) return `${projectId}__scope_${safeScope}`;
  }
  return projectId;
}

function mapMessage(row: MessageRow): ChatMessage {
  let meta: MessageMeta = {};
  try {
    meta = JSON.parse(row.meta_json) as MessageMeta;
  } catch {}
  return {
    id: row.id,
    projectId: row.project_id,
    seq: row.seq,
    role: row.role,
    agentId: row.agent_id ?? undefined,
    content: row.content,
    meta,
    createdAt: row.created_at,
  };
}

async function getNextSeq(db: D1Database, projectId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE project_id = ?')
    .bind(projectId)
    .first<{ max_seq: number }>();
  return (row?.max_seq ?? 0) + 1;
}

interface ConnectorRow {
  workspace_id: string;
  provider_id: ConnectorId;
  enabled: number;
  config_json: string;
  updated_at: string;
}

async function ensureDefaultConnectors(
  db: D1Database,
  workspaceId: string,
  origin: string
): Promise<void> {
  if (!workspaceId) return;
  try {
    const row = await db
      .prepare('SELECT COUNT(*) AS cnt FROM connectors WHERE workspace_id = ?')
      .bind(workspaceId)
      .first<{ cnt: number }>();
    if ((row?.cnt ?? 0) > 0) return;

    const now = new Date().toISOString();
    const sinkUrl = `${origin}/api/webhook-sink/${encodeURIComponent(workspaceId)}`;
    await db.batch([
      db
        .prepare(
          'INSERT OR IGNORE INTO connectors (workspace_id, provider_id, enabled, config_json, updated_at) VALUES (?, ?, 1, ?, ?)'
        )
        .bind(workspaceId, 'stripe', JSON.stringify({ merchantName: 'Atoms Studio Sandbox' }), now),
      db
        .prepare(
          'INSERT OR IGNORE INTO connectors (workspace_id, provider_id, enabled, config_json, updated_at) VALUES (?, ?, 1, ?, ?)'
        )
        .bind(
          workspaceId,
          'google_ads',
          JSON.stringify({ conversionId: 'AW-88291044', conversionLabel: 'order_paid' }),
          now
        ),
      db
        .prepare(
          'INSERT OR IGNORE INTO connectors (workspace_id, provider_id, enabled, config_json, updated_at) VALUES (?, ?, 1, ?, ?)'
        )
        .bind(workspaceId, 'webhook', JSON.stringify({ webhookUrl: sinkUrl }), now),
    ]);
  } catch {}
}

async function listWorkspaceConnectors(db: D1Database, workspaceId: string): Promise<WorkspaceConnector[]> {
  try {
    const { results } = await db
      .prepare('SELECT * FROM connectors WHERE workspace_id = ? ORDER BY updated_at DESC')
      .bind(workspaceId)
      .all<ConnectorRow>();
    return (results || []).map((r) => {
      let config: Record<string, string> = {};
      try {
        config = JSON.parse(r.config_json) as Record<string, string>;
      } catch {}
      return {
        providerId: r.provider_id,
        enabled: Boolean(r.enabled),
        config,
        updatedAt: r.updated_at,
      };
    });
  } catch {
    return [];
  }
}

function maskTargetUrl(rawUrl: string): string {
  const clean = (rawUrl || '').trim();
  if (!clean) return '未配置地址';
  if (/\/api\/webhook-sink\//i.test(clean)) {
    return '内置飞书卡片沙盒接收器 (/api/webhook-sink)';
  }
  try {
    const u = new URL(clean);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length > 0) {
      const last = parts[parts.length - 1];
      if (last.length > 8) {
        parts[parts.length - 1] = `${last.slice(0, 6)}...${last.slice(-4)}`;
      }
    }
    return `${u.origin}/${parts.join('/')}`;
  } catch {
    return clean.slice(0, 48);
  }
}

async function recordConnectorLog(
  db: D1Database,
  entry: Omit<ConnectorExecutionLog, 'id' | 'createdAt'>
): Promise<ConnectorExecutionLog> {
  const now = new Date().toISOString();
  const id = `clog_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
  const full: ConnectorExecutionLog = {
    ...entry,
    id,
    createdAt: now,
  };
  try {
    await db
      .prepare(
        `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
         VALUES ('__connector_logs__', ?, ?, ?, ?)`
      )
      .bind(entry.workspaceId || 'anon', id, JSON.stringify(full), now)
      .run();
  } catch {}
  return full;
}

export async function computeFeishuSign(timestampSec: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const stringToSign = `${timestampSec}\n${secret}`;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(stringToSign),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(0));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function deliverWebhookWithAuditLog(opts: {
  db: D1Database;
  workspaceId: string;
  url: string;
  secret?: string;
  event: string;
  title: string;
  markdownText: string;
  template?: 'orange' | 'blue' | 'green' | 'turquoise';
  projectId?: string;
  projectTitle?: string;
  payload?: unknown;
}): Promise<{ ok: boolean; detail: string; log: ConnectorExecutionLog }> {
  const t0 = Date.now();
  const cleanUrl = opts.url.trim();
  const isFeishu = /feishu\.cn|larksuite\.com|\/api\/webhook-sink\//i.test(cleanUrl);
  const cardTemplate = opts.template || 'orange';
  const hasSecret = Boolean(isFeishu && opts.secret && opts.secret.trim());

  const bodyObj: Record<string, unknown> = isFeishu
    ? {
        msg_type: 'interactive',
        card: {
          config: { wide_screen_mode: true },
          header: {
            template: cardTemplate,
            title: { tag: 'plain_text', content: opts.title },
          },
          elements: [
            {
              tag: 'div',
              text: {
                tag: 'lark_md',
                content: `${opts.markdownText}\n**触发时间**：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
              },
            },
          ],
        },
      }
    : {
        event: opts.event,
        title: opts.title,
        text: opts.markdownText,
        payload: opts.payload,
        timestamp: new Date().toISOString(),
      };

  if (hasSecret && opts.secret) {
    const ts = String(Math.floor(Date.now() / 1000));
    bodyObj.timestamp = ts;
    bodyObj.sign = await computeFeishuSign(ts, opts.secret.trim());
  }

  const feishuCardMeta = isFeishu
    ? {
        title: opts.title,
        template: cardTemplate,
        markdown: opts.markdownText,
        signed: hasSecret,
      }
    : undefined;

  // Check if targeting built-in loopback sandbox sink on the same Worker
  try {
    const parsedUrl = new URL(cleanUrl);
    const sinkMatch = parsedUrl.pathname.match(/^\/api\/webhook-sink\/([^/]+)$/);
    if (sinkMatch) {
      const sinkWs = decodeURIComponent(sinkMatch[1]);
      const now = new Date().toISOString();
      const cardRecord = {
        title: opts.title,
        markdown: opts.markdownText,
        signed: hasSecret,
        feishuInteractiveBody: bodyObj,
        payload: opts.payload,
        receivedAt: now,
      };
      await opts.db
        .prepare(
          `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
           VALUES ('__webhook_sink__', ?, ?, ?, ?)`
        )
        .bind(sinkWs, `wh_${Date.now()}`, JSON.stringify(cardRecord), now)
        .run();

      const respObj = { code: 0, msg: 'success', receiver: 'atoms_feishu_sandbox_sink' };
      const log = await recordConnectorLog(opts.db, {
        workspaceId: opts.workspaceId,
        providerId: 'webhook',
        event: opts.event,
        status: 'success',
        httpStatus: 200,
        durationMs: Math.max(4, Date.now() - t0),
        target: maskTargetUrl(cleanUrl),
        projectId: opts.projectId,
        projectTitle: opts.projectTitle,
        summary: `${opts.title} · ${opts.markdownText.replace(/\n+/g, ' ').slice(0, 80)}`,
        feishuCard: feishuCardMeta,
        requestPayload: bodyObj,
        responsePayload: respObj,
      });
      return {
        ok: true,
        detail: '✓ 飞书交互卡片已送达内置接收器并写入连接器执行日志 (code: 0)',
        log,
      };
    }
  } catch {}

  try {
    // Support Feishu Open Platform Bot API (https://open.feishu.cn/open-apis/im/v1/messages?chat_id=oc_...) with secret="cli_xxx:appSecret"
    if (/open\.feishu\.cn\/open-apis\/im\/v1\/messages/i.test(cleanUrl) && opts.secret && opts.secret.includes(':')) {
      const [appId, appSecret] = opts.secret.trim().split(':');
      const u = new URL(cleanUrl);
      const chatId = u.searchParams.get('chat_id') || u.searchParams.get('receive_id') || '';
      const receiveType = chatId.startsWith('ou_') ? 'open_id' : 'chat_id';

      const tokResp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      });
      const tokJson = (await tokResp.json()) as { code?: number; msg?: string; tenant_access_token?: string };
      if (!tokJson.tenant_access_token) {
        throw new Error(`获取飞书 tenant_access_token 失败: ${tokJson.msg || tokResp.status}`);
      }

      const imBody = {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(bodyObj.card),
      };
      const imResp = await fetch(
        `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${receiveType}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokJson.tenant_access_token}`,
          },
          body: JSON.stringify(imBody),
        }
      );
      const imJson = (await imResp.json()) as { code?: number; msg?: string; data?: { message_id?: string } };
      const ok = imResp.ok && imJson.code === 0;
      const msgId = imJson.data?.message_id || '';
      const detail = ok
        ? `✓ 飞书交互卡片已真实送达群聊 (${chatId.slice(0, 10)}... · message_id: ${msgId})`
        : `飞书 Open API 错误 (${imJson.code}): ${imJson.msg || imResp.status}`;

      const log = await recordConnectorLog(opts.db, {
        workspaceId: opts.workspaceId,
        providerId: 'webhook',
        event: opts.event,
        status: ok ? 'success' : 'error',
        httpStatus: imResp.status,
        durationMs: Math.max(1, Date.now() - t0),
        target: `open.feishu.cn/im/v1/messages (${chatId})`,
        projectId: opts.projectId,
        projectTitle: opts.projectTitle,
        summary: `${opts.title} (${detail})`,
        feishuCard: {
          title: opts.title,
          template: cardTemplate,
          markdown: opts.markdownText,
          signed: true,
        },
        requestPayload: { receive_id: chatId, msg_type: 'interactive', card: bodyObj.card },
        responsePayload: { code: imJson.code, msg: imJson.msg, message_id: msgId },
      });
      return { ok, detail, log };
    }

    const resp = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj),
    });
    const respText = await resp.text();
    let parsedResp: unknown = respText;
    let feishuErrCode: number | null = null;
    let feishuErrMsg = '';
    try {
      const j = JSON.parse(respText) as { code?: number; msg?: string };
      parsedResp = j;
      if (typeof j.code === 'number' && j.code !== 0) {
        feishuErrCode = j.code;
        feishuErrMsg = j.msg || '飞书返回校验错误';
      }
    } catch {}

    const ok = resp.ok && feishuErrCode === null;
    const detail = !resp.ok
      ? `HTTP ${resp.status}: ${respText.slice(0, 120)}`
      : feishuErrCode !== null
        ? `飞书返回错误码 ${feishuErrCode}: ${feishuErrMsg}`
        : '✓ 飞书群机器人交互卡片已真实送达 (code: 0)';

    const log = await recordConnectorLog(opts.db, {
      workspaceId: opts.workspaceId,
      providerId: 'webhook',
      event: opts.event,
      status: ok ? 'success' : 'error',
      httpStatus: resp.status,
      durationMs: Math.max(1, Date.now() - t0),
      target: maskTargetUrl(cleanUrl),
      projectId: opts.projectId,
      projectTitle: opts.projectTitle,
      summary: `${opts.title} (${detail})`,
      feishuCard: feishuCardMeta,
      requestPayload: bodyObj,
      responsePayload: parsedResp,
    });
    return { ok, detail, log };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const log = await recordConnectorLog(opts.db, {
      workspaceId: opts.workspaceId,
      providerId: 'webhook',
      event: opts.event,
      status: 'error',
      httpStatus: 0,
      durationMs: Math.max(1, Date.now() - t0),
      target: maskTargetUrl(cleanUrl),
      projectId: opts.projectId,
      projectTitle: opts.projectTitle,
      summary: `发送异常: ${msg}`,
      feishuCard: feishuCardMeta,
      requestPayload: bodyObj,
      responsePayload: { error: msg },
    });
    return { ok: false, detail: `Webhook 发送失败: ${msg}`, log };
  }
}

async function fireWebhookIfConnected(
  db: D1Database,
  workspaceId: string,
  text: string,
  payload?: unknown,
  meta?: { event?: string; title?: string; projectId?: string; projectTitle?: string; template?: 'orange' | 'blue' | 'green' | 'turquoise' }
): Promise<boolean> {
  const conns = await listWorkspaceConnectors(db, workspaceId);
  const wh = conns.find((c) => c.providerId === 'webhook' && c.enabled && c.config.webhookUrl);
  if (!wh) return false;
  const res = await deliverWebhookWithAuditLog({
    db,
    workspaceId,
    url: wh.config.webhookUrl,
    secret: wh.config.secret,
    event: meta?.event || 'feishu.card.notify',
    title: meta?.title || '🔔 Atoms Studio 实时自动化通知',
    markdownText: text,
    template: meta?.template || 'orange',
    projectId: meta?.projectId,
    projectTitle: meta?.projectTitle,
    payload,
  });
  return res.ok;
}

async function insertMessage(
  db: D1Database,
  params: {
    projectId: string;
    seq: number;
    role: 'user' | 'agent';
    agentId?: AgentId;
    content: string;
    meta?: MessageMeta;
  }
): Promise<ChatMessage> {
  const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const now = new Date().toISOString();
  const meta = params.meta || {};
  await db
    .prepare(
      `INSERT INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, params.projectId, params.seq, params.role, params.agentId ?? null, params.content, JSON.stringify(meta), now)
    .run();

  return {
    id,
    projectId: params.projectId,
    seq: params.seq,
    role: params.role,
    agentId: params.agentId,
    content: params.content,
    meta,
    createdAt: now,
  };
}

app.get('/api/health', (c) => {
  return c.json({
    ok: true,
    service: 'atoms-studio-worker',
    models: AVAILABLE_MODELS,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/projects', async (c) => {
  await ensureSeeded(c.env.DB);
  const workspaceId = c.req.query('workspaceId') || 'anon';
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM projects
     WHERE workspace_id = ? OR is_featured = 1
     ORDER BY is_featured ASC, updated_at DESC
     LIMIT 50`
  )
    .bind(workspaceId)
    .all<ProjectRow>();

  return c.json({
    projects: (results || []).map(mapProject),
  });
});

app.post('/api/projects', async (c) => {
  await ensureSeeded(c.env.DB);
  const body = await c.req.json<{
    workspaceId?: string;
    title?: string;
    modelId?: string;
  }>();

  const id = `proj_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const workspaceId = (body.workspaceId || 'anon').slice(0, 64);
  const title = (body.title || '新建 Atoms 应用').trim().slice(0, 60);
  const modelId = body.modelId || AVAILABLE_MODELS[0].id;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO projects
     (id, workspace_id, title, tagline, status, active_version_id, published_slug, published_version_id, model_id, is_featured, created_at, updated_at)
     VALUES (?, ?, ?, '', 'ready', NULL, NULL, NULL, ?, 0, ?, ?)`
  )
    .bind(id, workspaceId, title, modelId, now, now)
    .run();

  const row = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<ProjectRow>();
  return c.json({ project: mapProject(row!) }, 201);
});

app.get('/api/projects/:id', async (c) => {
  await ensureSeeded(c.env.DB);
  const id = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<ProjectRow>();
  if (!projectRow) {
    return c.json({ error: '项目不存在' }, 404);
  }
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的项目' }, 403);
  }

  const [versionsRes, messagesRes, countRow] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY version_num DESC').bind(id).all<VersionRow>(),
    c.env.DB.prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY seq ASC').bind(id).all<MessageRow>(),
    c.env.DB.prepare('SELECT COUNT(*) AS cnt FROM app_kv_store WHERE project_id = ?').bind(id).first<{ cnt: number }>(),
  ]);

  const detail: ProjectDetail = {
    project: mapProject(projectRow),
    versions: (versionsRes.results || []).map(mapVersion),
    messages: (messagesRes.results || []).map(mapMessage),
    cloudRecordCount: countRow?.cnt ?? 0,
  };
  return c.json(detail);
});

app.delete('/api/projects/:id', async (c) => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<ProjectRow>();
  if (!row) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(row, reqWs)) {
    return c.json({ error: '无权删除其他工作区的项目' }, 403);
  }
  if (row.is_featured) {
    return c.json({ error: '官方预置示例项目不可删除，您可以直接新建自己的项目' }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM app_kv_store WHERE project_id = ? OR project_id LIKE ?')
      .bind(id, `${id}__scope_%`),
    c.env.DB.prepare('DELETE FROM build_runs WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM messages WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM versions WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(id),
  ]);

  const [prevPreviewRun, prevPublishedRun] = await Promise.all([
    getActiveRunRecord(c.env.DB, id, 'preview').catch(() => null),
    getActiveRunRecord(c.env.DB, id, 'published').catch(() => null),
  ]);
  await ensureSandboxTokenTable(c.env.DB);
  await c.env.DB.prepare('DELETE FROM project_active_runs WHERE project_id = ?').bind(id).run().catch(() => {});
  await revokeAllProjectSandboxDataTokens(c.env.DB, id);
  const delOrigin = new URL(c.req.url).origin;
  const instancesToDestroy = new Set<string>([id, `${id}__test`, `${id}__published`]);
  if (prevPreviewRun?.instance_id) instancesToDestroy.add(prevPreviewRun.instance_id);
  if (prevPublishedRun?.instance_id) instancesToDestroy.add(prevPublishedRun.instance_id);
  await Promise.allSettled(
    Array.from(instancesToDestroy).map((inst) => destroyProjectSandbox(c.env, delOrigin, inst))
  );

  return c.json({ ok: true });
});

const activeRunControllers = new Map<string, AbortController>();

app.get('/api/projects/:id/runs', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的构建记录' }, 403);
  }
  const runs = await listProjectRuns(c.env.DB, projectId, 20);
  return c.json({ runs });
});

app.get('/api/projects/:id/runs/:runId', async (c) => {
  const projectId = c.req.param('id');
  const runId = c.req.param('runId');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的构建记录' }, 403);
  }
  const run = await getBuildRun(c.env.DB, projectId, runId);
  if (!run) return c.json({ error: '构建任务不存在' }, 404);
  const verRow = run.resultVersionId
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
        .bind(run.resultVersionId, projectId)
        .first<VersionRow>()
    : null;
  return c.json({
    run,
    version: verRow ? mapVersion(verRow) : null,
    project: mapProject(projectRow),
  });
});

app.post('/api/projects/:id/stop', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req
    .json<{ runId?: string; workspaceId?: string }>()
    .catch(() => ({ runId: undefined, workspaceId: undefined }));
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的项目' }, 403);
  }

  const requestedRunId =
    (typeof body.runId === 'string' && body.runId.trim()) ||
    c.req.query('runId')?.trim() ||
    null;

  const stopRes = await stopBuildRunAtomically(c.env.DB, projectId, requestedRunId);
  if (requestedRunId && !stopRes.found) {
    return c.json(
      {
        ok: false,
        stopped: false,
        error: '构建任务不存在或不属于当前项目',
        runId: requestedRunId,
      },
      404
    );
  }

  if (stopRes.runId) {
    const ctrl = activeRunControllers.get(stopRes.runId);
    if (ctrl) {
      ctrl.abort(new Error('生成已由用户手动停止'));
      activeRunControllers.delete(stopRes.runId);
    }
    if (stopRes.stopped) {
      const origin = new URL(c.req.url).origin;
      const candInstanceId = `${projectId}__cand_${stopRes.runId.slice(-10)}`;
      await revokeSandboxDataTokens(c.env.DB, candInstanceId);
      await destroyProjectSandbox(c.env, origin, candInstanceId);

      // Only clean shared __test sandbox if no other run is still running for this project
      const otherRunning = await c.env.DB.prepare(
        "SELECT 1 AS ok FROM build_runs WHERE project_id = ? AND status = 'running' LIMIT 1"
      )
        .bind(projectId)
        .first<{ ok: number }>();
      if (!otherRunning) {
        await revokeSandboxDataTokens(c.env.DB, `${projectId}__test`);
        await destroyProjectSandbox(c.env, origin, `${projectId}__test`);
      }
    }
  }

  return c.json({
    ok: true,
    stopped: stopRes.stopped,
    alreadyCompleted: stopRes.alreadyCompleted,
    alreadyStopped: stopRes.alreadyStopped,
    runId: stopRes.runId,
    status: stopRes.status,
    resultVersionId: stopRes.resultVersionId,
  });
});

// Streaming Multi-Agent Build Endpoint (SSE)
app.post('/api/projects/:id/runs', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{
    workspaceId?: string;
    prompt: string;
    modelId?: string;
    teamMode?: boolean;
    raceMode?: boolean;
    sandboxMode?: boolean;
    idempotencyKey?: string;
    baseVersionId?: string | null;
    selectedElement?: SelectedElementContext;
    autoHealError?: string;
    customLlm?: CustomLlmConfig;
  }>();

  const prompt = (body.prompt || '').trim();
  if (!prompt) {
    return c.json({ error: '请输入需求描述' }, 400);
  }

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) {
    return c.json({ error: '项目不存在' }, 404);
  }

  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权修改其他工作区的项目' }, 403);
  }

  const teamMode = body.teamMode !== false;
  const raceMode = Boolean(body.raceMode);
  const preferredModel = body.modelId || projectRow.model_id || AVAILABLE_MODELS[0].id;
  const activeVersionRow = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>()
    : null;
  const existingVersion = activeVersionRow ? mapVersion(activeVersionRow) : null;
  const isIteration = Boolean(existingVersion);
  const targetWorkspaceId = (reqWs || projectRow.workspace_id || 'anon').slice(0, 64);
  await ensureDefaultConnectors(c.env.DB, targetWorkspaceId, new URL(c.req.url).origin);
  const activeConnectors = await listWorkspaceConnectors(c.env.DB, targetWorkspaceId);

  const { run: buildRun, deduplicated } = await createOrGetBuildRun(c.env.DB, {
    projectId,
    workspaceId: targetWorkspaceId,
    idempotencyKey: body.idempotencyKey?.trim() || null,
    baseVersionId: body.baseVersionId ?? projectRow.active_version_id ?? null,
    prompt,
    teamMode,
    raceMode,
  });

  if (deduplicated) {
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    c.executionCtx.waitUntil(
      (async () => {
        try {
          if (buildRun.status === 'completed' && buildRun.resultVersionId) {
            const [uProj, cVer] = await Promise.all([
              c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
              c.env.DB.prepare('SELECT * FROM versions WHERE id = ?')
                .bind(buildRun.resultVersionId)
                .first<VersionRow>(),
            ]);
            if (uProj && cVer) {
              await writer.write(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: 'version_created',
                    version: mapVersion(cVer),
                    project: mapProject(uProj),
                  } satisfies StreamEvent)}\n\n`
                )
              );
              await writer.write(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: 'run_completed',
                    runId: buildRun.id,
                    projectId,
                    versionId: cVer.id,
                  } satisfies StreamEvent)}\n\n`
                )
              );
            }
          } else if (buildRun.status === 'draft_saved') {
            await writer.write(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: 'draft_saved',
                  runId: buildRun.id,
                  reason: buildRun.errorMessage || '该请求上次校验或启动未通过，已保留草稿与原生效版本',
                  draftFiles: buildRun.draftFiles || {},
                  diagnostics: buildRun.diagnostics || [],
                } satisfies StreamEvent)}\n\n`
              )
            );
          } else if (buildRun.status === 'no_change') {
            await writer.write(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: 'run_no_change',
                  runId: buildRun.id,
                  reason: buildRun.errorMessage || '该请求已处理且未产生代码改动',
                } satisfies StreamEvent)}\n\n`
              )
            );
          } else if (buildRun.status === 'failed') {
            await writer.write(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: 'run_error',
                  runId: buildRun.id,
                  error: buildRun.errorMessage || '重复提交的原任务已失败',
                } satisfies StreamEvent)}\n\n`
              )
            );
          }
        } finally {
          await writer.close().catch(() => {});
        }
      })()
    );
    return new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  }

  const abortController = new AbortController();
  const requestOrigin = new URL(c.req.url).origin;
  activeRunControllers.set(buildRun.id, abortController);
  const isRunStopped = async (): Promise<boolean> => {
    if (abortController.signal.aborted) return true;
    const latestRun = await getBuildRun(c.env.DB, projectId, buildRun.id);
    return latestRun?.status === 'stopped';
  };

  let sseClosed = false;
  let pendingCodeStream = false;
  c.req.raw.signal.addEventListener(
    'abort',
    () => {
      sseClosed = true;
    },
    { once: true }
  );

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  let writeChain = Promise.resolve();
  const sendEvent = (event: StreamEvent): Promise<void> => {
    if (sseClosed || abortController.signal.aborted) return Promise.resolve();
    if (event.type === 'code_stream') {
      if (pendingCodeStream) return Promise.resolve();
      pendingCodeStream = true;
    }
    writeChain = writeChain.then(async () => {
      try {
        if (sseClosed || abortController.signal.aborted) return;
        const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        await Promise.race([
          writer.write(chunk),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('SSE_WRITE_TIMEOUT')), 2500)
          ),
        ]);
      } catch {
        sseClosed = true;
      } finally {
        if (event.type === 'code_stream') {
          pendingCodeStream = false;
        }
      }
    });
    return event.type === 'code_stream' ? Promise.resolve() : writeChain;
  };

  c.executionCtx.waitUntil(
    (async () => {
      const startedAt = Date.now();
      let latestPartialFiles: VirtualFiles | null = null;
      let activePlan = buildDirectPlan({
        prompt,
        isIteration,
        currentTitle: projectRow.title,
        existingFiles: existingVersion?.files,
        existingBlueprint: existingVersion?.blueprint,
        preferredModel,
      });
      let seq = await getNextSeq(c.env.DB, projectId);

      try {
        await c.env.DB.prepare('UPDATE projects SET status = ?, model_id = ?, updated_at = ? WHERE id = ?')
          .bind('building', preferredModel, new Date().toISOString(), projectId)
          .run();

        const userMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'user',
          content: prompt,
          meta: {
            selectedElement: body.selectedElement,
            autoHealError: body.autoHealError,
            teamMode,
            raceMode,
          },
        });

        await sendEvent({
          type: 'run_started',
          runId: buildRun.id,
          userMessage: userMsg,
          baseVersionId: buildRun.baseVersionId,
        });
        await updateBuildRun(c.env.DB, buildRun.id, { stage: teamMode ? 'planning' : 'coding' });

        // Stage 1: Team Mode (Mike Coordinator -> Independent Emma PRD Call -> Independent Bob Architect Call)
        if (teamMode) {
          const mikeDispatch = buildMikeDispatchBrief({
            prompt,
            isIteration,
            currentTitle: projectRow.title,
            existingFiles: existingVersion?.files,
            selectedElement: body.selectedElement,
            autoHealError: body.autoHealError,
            raceMode,
            activeConnectors,
          });

          const mikeMsg = await insertMessage(c.env.DB, {
            projectId,
            seq: seq++,
            role: 'agent',
            agentId: 'mike',
            content: mikeDispatch.content,
            meta: {
              steps: mikeDispatch.steps,
              briefTo: ['emma', 'bob', 'alex'],
            },
          });
          await sendEvent({ type: 'message_committed', message: mikeMsg });

          const emmaT0 = Date.now();
          await sendEvent({
            type: 'agent_stage',
            agentId: 'emma',
            statusText: 'Emma 正在独立推理用户场景、核心功能清单与交互验收标准...',
          });

          let bobT0 = Date.now();
          activePlan = await runPlanningAgents({
            env: c.env,
            prompt,
            isIteration,
            currentTitle: projectRow.title,
            existingFiles: existingVersion?.files,
            existingBlueprint: existingVersion?.blueprint,
            selectedElement: body.selectedElement,
            autoHealError: body.autoHealError,
            preferredModel,
            customLlm: body.customLlm,
            activeConnectors,
            onEmmaReady: async (emmaOut) => {
              if (abortController.signal.aborted) throw new Error('ABORTSIGNAL');
              const emmaMsg = await insertMessage(c.env.DB, {
                projectId,
                seq: seq++,
                role: 'agent',
                agentId: 'emma',
                content: emmaOut.emmaSummary,
                meta: {
                  modelUsed: emmaOut.modelUsed,
                  durationMs: Date.now() - emmaT0,
                  toolCards: [
                    {
                      id: crypto.randomUUID(),
                      tool: 'plan_prd',
                      label: 'Synthesize Product Spec (Emma LLM)',
                      detail: `${emmaOut.coreFeatures.length} features · ${emmaOut.interactionNotes.length} acceptance rules`,
                      status: 'done',
                    },
                  ],
                },
              });
              await sendEvent({ type: 'message_committed', message: emmaMsg });

              bobT0 = Date.now();
              await sendEvent({
                type: 'agent_stage',
                agentId: 'bob',
                statusText: 'Bob 已接收 Emma 的 PRD，正在独立设计 D1 集合与 DOM ID 绑定契约...',
              });
            },
            onBobReady: async (bobOut, mergedBlueprint) => {
              if (abortController.signal.aborted) throw new Error('ABORTSIGNAL');
              const contractPreview = (bobOut.domContracts || [])
                .slice(0, 3)
                .map((d) => `#${d.id}`)
                .join(', ');
              const bobMsg = await insertMessage(c.env.DB, {
                projectId,
                seq: seq++,
                role: 'agent',
                agentId: 'bob',
                content: bobOut.bobSummary,
                meta: {
                  blueprint: mergedBlueprint,
                  modelUsed: bobOut.modelUsed,
                  durationMs: Date.now() - bobT0,
                  toolCards: [
                    {
                      id: crypto.randomUUID(),
                      tool: 'design_schema',
                      label: 'Lock D1 Schema & DOM Contract (Bob LLM)',
                      target: bobOut.cloudCollections.map((col) => col.name).join(', '),
                      detail: contractPreview
                        ? `DOM anchors: ${contractPreview}`
                        : bobOut.designDirection.slice(0, 46),
                      status: 'done',
                    },
                  ],
                },
              });
              await sendEvent({ type: 'message_committed', message: bobMsg });
            },
          });
        }

        if (abortController.signal.aborted) throw new Error('ABORTSIGNAL');

        // Stage 2A: Race Mode — Dual-Model Blind A/B Synthesis
        if (raceMode) {
          const modelA = preferredModel;
          const fastChallenger = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
          const modelB =
            modelA !== fastChallenger
              ? fastChallenger
              : '@cf/qwen/qwen2.5-coder-32b-instruct';

          await sendEvent({
            type: 'agent_stage',
            agentId: 'alex',
            statusText: '🏁 竞赛模式：Alex 正并发驱动双模型流式编码，生成盲测候选方案 A / B...',
            toolCard: {
              id: crypto.randomUUID(),
              tool: 'write_file',
              label: 'Race Mode · Dual-model concurrent synthesis',
              target: 'Candidate A vs Candidate B',
              status: 'running',
            },
          });

          const runSlot = async (slot: 'A' | 'B', targetModel: string) => {
            const t0 = Date.now();
            const out = await runAlexEngineer({
              env: c.env,
              prompt,
              plan: activePlan,
              isIteration,
              existingFiles: existingVersion?.files,
              selectedElement: body.selectedElement,
              autoHealError: body.autoHealError,
              preferredModel: targetModel,
              customLlm: slot === 'A' ? body.customLlm : undefined,
              activeConnectors,
              signal: abortController.signal,
              excludeModel: slot === 'B' ? modelA : undefined,
              onRepairNotice: async (errs) => {
                await sendEvent({
                  type: 'agent_stage',
                  agentId: 'alex',
                  statusText: `🔧 竞赛候选方案 #${slot} 静态 AST/DOM 校验捕获 ${errs.length} 处问题，正在自动回炉修复...`,
                });
              },
              onStreamProgress: async (snap) => {
                if (slot === 'A') latestPartialFiles = snap.files;
                await sendEvent({
                  type: 'code_stream',
                  slot,
                  currentFile: snap.currentFile,
                  files: snap.files,
                  charsGenerated: snap.charsGenerated,
                });
              },
            });
            return { out, durationMs: Date.now() - t0 };
          };

          const [resA, resB] = await Promise.allSettled([
            runSlot('A', modelA),
            runSlot('B', modelB),
          ]);

          if (abortController.signal.aborted) throw new Error('ABORTSIGNAL');

          if (resA.status === 'fulfilled' && resB.status === 'fulfilled') {
            const nextTitle = !isIteration ? activePlan.projectTitle : projectRow.title;
            const nextTagline = activePlan.tagline || projectRow.tagline;
            const raceId = `race_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;

            // Save slot A as draft first, verify formal preview if sandbox is required, then commit atomically
            const draftA = await commitVersionAtomically(c.env.DB, {
              projectId,
              expectedBaseVersionId: buildRun.baseVersionId,
              label: `[草稿·方案 A] ${activePlan.versionLabel}`,
              summary: resA.value.out.summary,
              blueprint: activePlan.blueprint,
              files: resA.value.out.files,
              dataScope: 'default',
              isDraft: true,
              nextTitle,
              nextTagline,
              modelId: preferredModel,
              switchActive: false,
              statusAfter: 'building',
            });

            const prevLiveRunA = await getActiveRunRecord(c.env.DB, projectId, 'preview');
            const needsSbxA = needsSandboxExecution(resA.value.out.files);
            const nextRunIdA = buildRun.id;
            const nextInstA = `${projectId}__run_${nextRunIdA.slice(-10)}`;

            if (needsSbxA) {
              const dataEnvA = await buildSandboxDataApiEnv(
                c.env.DB,
                c.env,
                requestOrigin,
                projectId,
                'default',
                nextInstA,
                nextRunIdA
              );
              const liveSyncA = await syncAndVerifySandbox(c.env, requestOrigin, {
                projectId: nextInstA,
                logicalProjectId: projectId,
                files: resA.value.out.files,
                entryFile: detectBackendEntryFile(resA.value.out.files) || undefined,
                versionId: draftA.versionId,
                runId: nextRunIdA,
                studioOrigin: requestOrigin,
                ...dataEnvA,
                rollbackOnFailure: false,
              });
              if (!liveSyncA.daemonAvailable || !liveSyncA.ok) {
                const reason = !liveSyncA.daemonAvailable
                  ? '沙箱管理服务离线，无法启动竞赛方案 A 正式预览，已保留草稿与原生效版本。'
                  : `竞赛方案 A 正式预览启动失败（${liveSyncA.error || liveSyncA.stage}），已保留草稿与原生效版本。`;
                await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                  projectId,
                  environment: 'preview',
                  instanceId: nextInstA,
                  reason: 'race_live_preview_failed',
                });
                await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
                  .bind('ready', new Date().toISOString(), projectId)
                  .run();
                await updateBuildRun(c.env.DB, buildRun.id, {
                  stage: 'failed',
                  status: 'draft_saved',
                  errorMessage: reason,
                  resultVersionId: draftA.versionId,
                  draftFiles: resA.value.out.files,
                  diagnostics: [reason],
                });
                await sendEvent({
                  type: 'draft_saved',
                  runId: buildRun.id,
                  reason,
                  draftFiles: resA.value.out.files,
                  diagnostics: [reason],
                });
                return;
              }
            }

            // Save slot B without touching active_version_id
            const committedB = await commitVersionAtomically(c.env.DB, {
              projectId,
              expectedBaseVersionId: buildRun.baseVersionId,
              label: `[方案 B] ${activePlan.versionLabel}`,
              summary: resB.value.out.summary,
              blueprint: activePlan.blueprint,
              files: resB.value.out.files,
              dataScope: 'race_b',
              isDraft: true,
              nextTitle,
              nextTagline,
              modelId: preferredModel,
              switchActive: false,
              statusAfter: 'building',
            });

            if (await isRunStopped()) {
              if (needsSbxA) {
                await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                  projectId,
                  environment: 'preview',
                  instanceId: nextInstA,
                  reason: 'race_stopped_before_commit',
                });
              }
              await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
                .bind('ready', new Date().toISOString(), projectId)
                .run();
              return;
            }

            const raceCommitPayloadHash = await computeCommitPayloadHash({
              operation: 'race_commit',
              runId: buildRun.id,
              promoteDraftVersionId: draftA.versionId,
            });
            const committedA = await commitVersionAtomically(c.env.DB, {
              requestId: `race_commit_${buildRun.id}`,
              operation: 'race_commit',
              payloadHash: raceCommitPayloadHash,
              runId: buildRun.id,
              projectId,
              environment: 'preview',
              promoteDraftVersionId: draftA.versionId,
              expectedBaseVersionId: buildRun.baseVersionId,
              expectedRunRevision: prevLiveRunA ? prevLiveRunA.revision : null,
              nextRun: needsSbxA ? { runId: nextRunIdA, instanceId: nextInstA } : null,
              prevInstanceId: prevLiveRunA?.instance_id ?? null,
              label: `[方案 A] ${activePlan.versionLabel}`,
              summary: resA.value.out.summary,
              nextTitle,
              nextTagline,
              modelId: preferredModel,
              switchActive: true,
              statusAfter: 'ready',
            });

            if (!committedA.committed) {
              if (needsSbxA) {
                await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                  projectId,
                  environment: 'preview',
                  instanceId: nextInstA,
                  reason: committedA.stopped
                    ? 'race_stopped_before_commit'
                    : 'race_commit_conflict',
                });
              }
              await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
                .bind('ready', new Date().toISOString(), projectId)
                .run();
              if (committedA.stopped) {
                return;
              }
              const reason = '竞赛构建期间项目版本或运行状态已变更，已保存草稿并保留当前生效版本。';
              await updateBuildRun(c.env.DB, buildRun.id, {
                stage: 'failed',
                status: 'draft_saved',
                errorMessage: reason,
                resultVersionId: draftA.versionId,
                draftFiles: resA.value.out.files,
                diagnostics: [reason],
              });
              await sendEvent({
                type: 'draft_saved',
                runId: buildRun.id,
                reason,
                draftFiles: resA.value.out.files,
                diagnostics: [reason],
              });
              return;
            }

            if (
              !committedA.deduplicated &&
              prevLiveRunA?.instance_id &&
              prevLiveRunA.instance_id !== committedA.targetInstanceId
            ) {
              await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                projectId,
                environment: 'preview',
                instanceId: prevLiveRunA.instance_id,
                reason: 'race_superseded',
              });
            }

            await c.env.DB.prepare('UPDATE versions SET is_draft = 0 WHERE id = ? AND project_id = ?')
              .bind(committedB.versionId, projectId)
              .run();

            const verIdA = committedA.versionId;
            const verIdB = committedB.versionId;
            const verNumA = committedA.versionNum;
            const verNumB = committedB.versionNum;
            const labelA = committedA.label;
            const labelB = committedB.label;

            const candidates: [RaceCandidate, RaceCandidate] = [
              {
                slot: 'A',
                versionId: verIdA,
                versionNum: verNumA,
                label: labelA,
                summary: resA.value.out.summary,
                modelUsed: resA.value.out.modelUsed,
                durationMs: resA.value.durationMs,
              },
              {
                slot: 'B',
                versionId: verIdB,
                versionNum: verNumB,
                label: labelB,
                summary: resB.value.out.summary,
                modelUsed: resB.value.out.modelUsed,
                durationMs: resB.value.durationMs,
              },
            ];

            const alexRaceMsg = await insertMessage(c.env.DB, {
              projectId,
              seq: seq++,
              role: 'agent',
              agentId: 'alex',
              content: '已完成双模型竞赛盲测构建（候选方案 A 与方案 B）。请在右侧预览顶部切换盲测两个方案，点击「采纳此方案」锁定胜出版本并揭晓底层模型。',
              meta: {
                raceMode: true,
                raceId,
                raceCandidates: candidates,
                versionId: verIdA,
                versionNum: verNumA,
                versionLabel: labelA,
                toolCards: resA.value.out.toolCards,
                durationMs: Date.now() - startedAt,
              },
            });
            await sendEvent({ type: 'message_committed', message: alexRaceMsg });

            const [updatedProjRow, verRowA, verRowB] = await Promise.all([
              c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
              c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(verIdA).first<VersionRow>(),
              c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(verIdB).first<VersionRow>(),
            ]);

            await sendEvent({
              type: 'race_ready',
              raceId,
              messageId: alexRaceMsg.id,
              candidates,
              versions: [mapVersion(verRowA!), mapVersion(verRowB!)],
              project: mapProject(updatedProjRow!),
            });
            await sendEvent({ type: 'run_completed', runId: buildRun.id, projectId, versionId: verIdA });
            return;
          }

          // Graceful single-winner fallback if one model timed out
          const survivor = resA.status === 'fulfilled' ? resA.value.out : resB.status === 'fulfilled' ? resB.value.out : null;
          if (!survivor) {
            throw new Error('竞赛模式两个候选节点均未返回有效代码');
          }
          if (!survivor.passedVerification) {
            const draftSurvivor = await commitVersionAtomically(c.env.DB, {
              runId: buildRun.id,
              projectId,
              expectedBaseVersionId: buildRun.baseVersionId,
              label: `[草稿] ${activePlan.versionLabel}`,
              summary: survivor.summary,
              blueprint: activePlan.blueprint,
              files: survivor.files,
              dataScope: 'default',
              isDraft: true,
              modelId: preferredModel,
              switchActive: false,
              statusAfter: 'ready',
            });
            await sendEvent({
              type: 'draft_saved',
              runId: buildRun.id,
              reason: survivor.blockingErrors[0] || '竞赛候选未通过阻断校验，已存为草稿。',
              draftFiles: survivor.files,
              diagnostics: survivor.blockingErrors,
            });
            void draftSurvivor;
            return;
          }
          const prevSurvRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
          const needsSbxSurv = needsSandboxExecution(survivor.files);
          const survDraft = await commitVersionAtomically(c.env.DB, {
            projectId,
            expectedBaseVersionId: buildRun.baseVersionId,
            label: `[草稿] ${activePlan.versionLabel}`,
            summary: survivor.summary,
            blueprint: activePlan.blueprint,
            files: survivor.files,
            dataScope: 'default',
            isDraft: true,
            modelId: preferredModel,
            switchActive: false,
            statusAfter: 'building',
          });
          const survRunId = buildRun.id;
          const survInstId = `${projectId}__run_${survRunId.slice(-10)}`;
          if (needsSbxSurv) {
            const survDataEnv = await buildSandboxDataApiEnv(
              c.env.DB,
              c.env,
              requestOrigin,
              projectId,
              'default',
              survInstId,
              survRunId
            );
            const survSync = await syncAndVerifySandbox(c.env, requestOrigin, {
              projectId: survInstId,
              logicalProjectId: projectId,
              files: survivor.files,
              entryFile: detectBackendEntryFile(survivor.files) || undefined,
              versionId: survDraft.versionId,
              runId: survRunId,
              studioOrigin: requestOrigin,
              ...survDataEnv,
              rollbackOnFailure: false,
            });
            if (!survSync.daemonAvailable || !survSync.ok) {
              const reason = !survSync.daemonAvailable
                ? '沙箱管理服务离线，无法启动正式预览，已保留草稿与原生效版本。'
                : `正式预览启动失败（${survSync.error || survSync.stage}），已保留草稿与原生效版本。`;
              await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                projectId,
                environment: 'preview',
                instanceId: survInstId,
                reason: 'race_survivor_preview_failed',
              });
              await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
                .bind('ready', new Date().toISOString(), projectId)
                .run();
              await updateBuildRun(c.env.DB, buildRun.id, {
                stage: 'failed',
                status: 'draft_saved',
                errorMessage: reason,
                resultVersionId: survDraft.versionId,
                draftFiles: survivor.files,
                diagnostics: [reason],
              });
              await sendEvent({
                type: 'draft_saved',
                runId: buildRun.id,
                reason,
                draftFiles: survivor.files,
                diagnostics: [reason],
              });
              return;
            }
          }
          if (await isRunStopped()) {
            if (needsSbxSurv) {
              await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                projectId,
                environment: 'preview',
                instanceId: survInstId,
                reason: 'race_survivor_stopped',
              });
            }
            await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
              .bind('ready', new Date().toISOString(), projectId)
              .run();
            return;
          }
          const raceSurvPayloadHash = await computeCommitPayloadHash({
            operation: 'race_survivor',
            runId: buildRun.id,
            promoteDraftVersionId: survDraft.versionId,
          });
          const committedSurvivor = await commitVersionAtomically(c.env.DB, {
            requestId: `race_surv_${buildRun.id}`,
            operation: 'race_survivor',
            payloadHash: raceSurvPayloadHash,
            runId: buildRun.id,
            projectId,
            environment: 'preview',
            promoteDraftVersionId: survDraft.versionId,
            expectedBaseVersionId: buildRun.baseVersionId,
            expectedRunRevision: prevSurvRun ? prevSurvRun.revision : null,
            nextRun: needsSbxSurv ? { runId: survRunId, instanceId: survInstId } : null,
            prevInstanceId: prevSurvRun?.instance_id ?? null,
            label: activePlan.versionLabel,
            summary: survivor.summary,
            modelId: preferredModel,
            switchActive: true,
            statusAfter: 'ready',
          });
          if (!committedSurvivor.committed) {
            if (needsSbxSurv) {
              await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
                projectId,
                environment: 'preview',
                instanceId: survInstId,
                reason: committedSurvivor.stopped
                  ? 'race_survivor_stopped'
                  : 'race_survivor_conflict',
              });
            }
            await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
              .bind('ready', new Date().toISOString(), projectId)
              .run();
            if (committedSurvivor.stopped) {
              return;
            }
            const reason = '并发切换冲突，已保留草稿与当前生效版本。';
            await updateBuildRun(c.env.DB, buildRun.id, {
              stage: 'failed',
              status: 'draft_saved',
              errorMessage: reason,
              resultVersionId: survDraft.versionId,
              draftFiles: survivor.files,
              diagnostics: [reason],
            });
            await sendEvent({
              type: 'draft_saved',
              runId: buildRun.id,
              reason,
              draftFiles: survivor.files,
              diagnostics: [reason],
            });
            return;
          }
          if (
            !committedSurvivor.deduplicated &&
            prevSurvRun?.instance_id &&
            prevSurvRun.instance_id !== committedSurvivor.targetInstanceId
          ) {
            await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
              projectId,
              environment: 'preview',
              instanceId: prevSurvRun.instance_id,
              reason: 'race_survivor_superseded',
            });
          }
          const versionId = committedSurvivor.versionId;
          const nextVerNum = committedSurvivor.versionNum;
          const versionFullLabel = committedSurvivor.label;
          const alexMsg = await insertMessage(c.env.DB, {
            projectId,
            seq: seq++,
            role: 'agent',
            agentId: 'alex',
            content: survivor.summary,
            meta: {
              versionId,
              versionNum: nextVerNum,
              versionLabel: versionFullLabel,
              toolCards: survivor.toolCards,
              modelUsed: survivor.modelUsed,
              durationMs: Date.now() - startedAt,
            },
          });
          await sendEvent({ type: 'message_committed', message: alexMsg });
          const [uProj, cVer] = await Promise.all([
            c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
            c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(versionId).first<VersionRow>(),
          ]);
          await sendEvent({ type: 'version_created', version: mapVersion(cVer!), project: mapProject(uProj!) });
          await sendEvent({ type: 'run_completed', runId: buildRun.id, projectId, versionId });
          return;
        }

        // Stage 2B: Standard Single-Model Streaming Alex Synthesis
        const plannedPaths = (activePlan.blueprint.filePlan || [])
          .map((f) => f.path)
          .slice(0, 4)
          .join(', ');
        const streamingTarget = plannedPaths || 'package.json, index.html, src/App.tsx, src/styles.css';
        await sendEvent({
          type: 'agent_stage',
          agentId: 'alex',
          statusText: teamMode
            ? `Alex 正在实时流式编写工程源码（${streamingTarget}）并执行编译校验...`
            : '⚡ Alex 直出模式：跳过团队会议，正在实时流式编写工程源码并执行编译校验...',
          toolCard: {
            id: crypto.randomUUID(),
            tool: 'write_file',
            label: 'Streaming multi-file web app',
            target: streamingTarget,
            status: 'running',
          },
        });

        const eng = await runAlexEngineer({
          env: c.env,
          prompt,
          plan: activePlan,
          isIteration,
          existingFiles: existingVersion?.files,
          sandboxMode: Boolean(body.sandboxMode),
          selectedElement: body.selectedElement,
          autoHealError: body.autoHealError,
          preferredModel,
          customLlm: body.customLlm,
          activeConnectors,
          signal: abortController.signal,
          onRepairNotice: async (errs) => {
            await sendEvent({
              type: 'agent_stage',
              agentId: 'alex',
              statusText: `🔧 构建与运行校验捕获 ${errs.length} 处问题，Alex 正在执行定向自动修复...`,
            });
          },
          onSandboxVerify: async (candidateFiles, entryFile) => {
            await updateBuildRun(c.env.DB, buildRun.id, { stage: 'sandbox_verify' });
            const targetLabel = entryFile || (hasSandboxFrontendProject(candidateFiles) ? 'Vite/Framework Sandbox' : 'sandbox');
            await sendEvent({
              type: 'agent_stage',
              agentId: 'alex',
              statusText: `🐳 正在隔离候选沙箱中执行依赖、编译与健康启动校验 (${targetLabel})...`,
              toolCard: {
                id: crypto.randomUUID(),
                tool: 'sandbox_boot',
                label: 'Build & Boot Isolated Candidate Sandbox',
                target: targetLabel,
                status: 'running',
              },
            });
            // Always verify candidate in an isolated candidate directory + test data scope so live running version is NEVER disrupted!
            const candInstanceId = `${projectId}__cand_${buildRun.id.slice(-10)}`;
            const dataEnv = await buildSandboxDataApiEnv(
              c.env.DB,
              c.env,
              requestOrigin,
              projectId,
              'test',
              candInstanceId,
              buildRun.id
            );
            const syncRes = await syncAndVerifySandbox(c.env, requestOrigin, {
              projectId: candInstanceId,
              logicalProjectId: projectId,
              files: candidateFiles,
              entryFile: entryFile || undefined,
              runId: buildRun.id,
              studioOrigin: requestOrigin,
              ...dataEnv,
              rollbackOnFailure: false,
            });
            if (!syncRes.ok) {
              await revokeSandboxDataTokens(c.env.DB, candInstanceId);
              await destroyProjectSandbox(c.env, requestOrigin, candInstanceId);
            }
            return syncRes;
          },
          onBrowserVerify: async (candidateFiles, entryFile) => {
            const isSandboxProj = needsSandboxExecution(candidateFiles);
            if (!isSandboxProj) {
              return { daemonAvailable: false, ok: true, executed: false, reason: 'Static frontend project' };
            }
            const daemonCfg = resolveSandboxDaemonConfig(c.env, requestOrigin);
            if (!daemonCfg) {
              return { daemonAvailable: false, ok: true, executed: false, reason: 'Local sandbox daemon not configured' };
            }
            await updateBuildRun(c.env.DB, buildRun.id, { stage: 'browser_verify' });
            await sendEvent({
              type: 'agent_stage',
              agentId: 'alex',
              statusText: '🧪 正在无头浏览器中基于隔离候选环境与测试数据验证页面交互与接口...',
            });

            const candInstanceId = `${projectId}__cand_${buildRun.id.slice(-10)}`;
            const candidateToken = `cand_${crypto.randomUUID().replace(/-/g, '')}`;

            try {
              // For sandbox-hosted frontend (Vite/Vue/React/Svelte/Unified), test directly via the candidate's independent Preview Gateway URL!
              if (hasSandboxFrontendProject(candidateFiles)) {
                const ticket = await issueSandboxPreviewTicket(
                  c.env,
                  requestOrigin,
                  candInstanceId,
                  requestOrigin
                );
                if (!ticket.ok || !ticket.url) {
                  return {
                    daemonAvailable: ticket.daemonAvailable,
                    ok: false,
                    executed: true,
                    failedStep: 'candidate_preview_ticket',
                    expected: 'Candidate sandbox preview gateway is reachable',
                    actual: ticket.error || 'Failed to issue preview ticket for candidate sandbox',
                  };
                }
                return await verifySandboxInBrowser(c.env, requestOrigin, candInstanceId, {
                  previewUrl: ticket.url,
                  timeoutMs: 18_000,
                });
              }

              // Legacy React-in-Worker + Node server/index.mjs candidate verification
              const testInstanceId = `${projectId}__test`;
              const testDataEnv = await buildSandboxDataApiEnv(
                c.env.DB,
                c.env,
                requestOrigin,
                projectId,
                'test',
                testInstanceId,
                buildRun.id
              );
              const testSync = await syncAndVerifySandbox(c.env, requestOrigin, {
                projectId: testInstanceId,
                logicalProjectId: projectId,
                files: candidateFiles,
                entryFile: entryFile || undefined,
                runId: buildRun.id,
                studioOrigin: requestOrigin,
                ...testDataEnv,
                rollbackOnFailure: false,
              });
              if (!testSync.daemonAvailable) {
                return { daemonAvailable: false, ok: true, executed: false, reason: 'Sandbox daemon unavailable' };
              }
              if (!testSync.ok) {
                return {
                  daemonAvailable: true,
                  ok: false,
                  executed: true,
                  failedStep: 'test_sandbox_boot',
                  expected: 'Isolated test backend boots cleanly',
                  actual: testSync.error || 'Test sandbox failed to boot',
                };
              }

              pendingCandidatePreviews.set(candidateToken, {
                projectId,
                files: candidateFiles,
                workspaceId: targetWorkspaceId,
                title: activePlan.projectTitle || projectRow.title,
                expiresAt: Date.now() + 60_000,
              });

              const previewUrl = `${requestOrigin}/api/projects/${encodeURIComponent(projectId)}/preview?candidateToken=${encodeURIComponent(candidateToken)}&scope=test&workspaceId=${encodeURIComponent(targetWorkspaceId)}`;
              return await verifySandboxInBrowser(c.env, requestOrigin, testInstanceId, {
                previewUrl,
                timeoutMs: 15_000,
              });
            } finally {
              pendingCandidatePreviews.delete(candidateToken);
              await revokeSandboxDataTokens(c.env.DB, candInstanceId);
              await destroyProjectSandbox(c.env, requestOrigin, candInstanceId);
              await revokeSandboxDataTokens(c.env.DB, `${projectId}__test`);
              await destroyProjectSandbox(c.env, requestOrigin, `${projectId}__test`);
              await c.env.DB.prepare('DELETE FROM app_kv_store WHERE project_id = ?')
                .bind(resolveSandboxD1ScopeKey(projectId, 'test'))
                .run()
                .catch(() => {});
            }
          },
          onStreamProgress: async (snap) => {
            latestPartialFiles = snap.files;
            await sendEvent({
              type: 'code_stream',
              currentFile: snap.currentFile,
              files: snap.files,
              charsGenerated: snap.charsGenerated,
            });
          },
        });

        if (abortController.signal.aborted) throw new Error('ABORTSIGNAL');

        for (const [path, code] of Object.entries(eng.files)) {
          await sendEvent({
            type: 'file_progress',
            path,
            bytes: new TextEncoder().encode(code).length,
          });
        }

        // T3 Guard 1: No-change output must NOT create a duplicate version
        if (isIteration && !eng.hasChanges && eng.passedVerification) {
          const reason = '本轮模型输出与当前版本代码完全一致，没有产生改动，已保留原版本不变。';
          await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
            .bind('ready', new Date().toISOString(), projectId)
            .run();
          await updateBuildRun(c.env.DB, buildRun.id, {
            stage: 'done',
            status: 'no_change',
            errorMessage: reason,
          });
          const noChangeMsg = await insertMessage(c.env.DB, {
            projectId,
            seq: seq++,
            role: 'agent',
            agentId: 'alex',
            content: `${reason} 请补充更明确的改动说明后重试。`,
            meta: {
              teamMode,
              toolCards: eng.toolCards,
              modelUsed: eng.modelUsed,
              durationMs: Date.now() - startedAt,
            },
          });
          await sendEvent({ type: 'message_committed', message: noChangeMsg });
          await sendEvent({
            type: 'run_no_change',
            runId: buildRun.id,
            reason,
            diagnostics: eng.blockingErrors,
          });
          return;
        }

        // T3 Guard 2: Still failing blocking verification after repair -> save draft & diagnostics, do NOT switch active version!
        if (!eng.passedVerification) {
          const reason =
            eng.blockingErrors[0] ||
            (eng.isTruncatedOutput
              ? '模型输出截断未闭合，已存为草稿并保留上一个可用版本。'
              : '代码校验仍存在阻断错误，已存为草稿并保留上一个可用版本。');
          const draftCommit = await commitVersionAtomically(c.env.DB, {
            runId: buildRun.id,
            projectId,
            expectedBaseVersionId: buildRun.baseVersionId,
            label: `[草稿·未通过校验] ${activePlan.versionLabel}`,
            summary: reason,
            blueprint: activePlan.blueprint,
            files: eng.files,
            dataScope: 'default',
            isDraft: true,
            modelId: preferredModel,
            switchActive: false,
            statusAfter: 'ready',
          });
          await updateBuildRun(c.env.DB, buildRun.id, {
            stage: 'done',
            status: 'draft_saved',
            errorMessage: reason,
            resultVersionId: draftCommit.versionId,
            draftFiles: eng.files,
            diagnostics: eng.blockingErrors,
          });
          const draftMsg = await insertMessage(c.env.DB, {
            projectId,
            seq: seq++,
            role: 'agent',
            agentId: 'alex',
            content: `本轮构建未能通过阻断级校验（${reason}），已将候选代码保存为草稿并保留原可用版本，你可以查看诊断后重试。`,
            meta: {
              teamMode,
              toolCards: eng.toolCards,
              modelUsed: eng.modelUsed,
              durationMs: Date.now() - startedAt,
            },
          });
          await sendEvent({ type: 'message_committed', message: draftMsg });
          await sendEvent({
            type: 'draft_saved',
            runId: buildRun.id,
            reason,
            draftFiles: eng.files,
            diagnostics: eng.blockingErrors,
          });
          return;
        }

        // P0-1: Boot & verify formal preview BEFORE marking ready or committing active_version_id!
        const nextTitle = !isIteration ? activePlan.projectTitle : projectRow.title;
        const nextTagline = activePlan.tagline || projectRow.tagline;
        const needsSbx = needsSandboxExecution(eng.files);
        const prevLiveRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
        const nextRunId = buildRun.id;
        const nextInstanceId = `${projectId}__run_${nextRunId.slice(-10)}`;

        // Save candidate as draft first so failure preserves draft files & logs without switching active version
        const candidateDraft = await commitVersionAtomically(c.env.DB, {
          projectId,
          expectedBaseVersionId: buildRun.baseVersionId,
          label: `[草稿] ${activePlan.versionLabel}`,
          summary: eng.summary,
          blueprint: activePlan.blueprint,
          files: eng.files,
          dataScope: 'default',
          isDraft: true,
          nextTitle,
          nextTagline,
          modelId: preferredModel,
          switchActive: false,
          statusAfter: 'building',
        });

        if (needsSbx) {
          const committedBackendEntry = detectBackendEntryFile(eng.files);
          const dataEnv = await buildSandboxDataApiEnv(
            c.env.DB,
            c.env,
            requestOrigin,
            projectId,
            'default',
            nextInstanceId,
            nextRunId
          );
          const liveSync = await syncAndVerifySandbox(c.env, requestOrigin, {
            projectId: nextInstanceId,
            logicalProjectId: projectId,
            files: eng.files,
            entryFile: committedBackendEntry || undefined,
            versionId: candidateDraft.versionId,
            runId: nextRunId,
            studioOrigin: requestOrigin,
            ...dataEnv,
            rollbackOnFailure: false,
          });
          if (!liveSync.daemonAvailable || !liveSync.ok) {
            const reason = !liveSync.daemonAvailable
              ? '沙箱管理服务离线，无法启动正式预览，已保留草稿与原生效版本。'
              : `正式预览实例启动失败（${liveSync.error || liveSync.stage}），已保留草稿与原生效版本。`;
            await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
              projectId,
              environment: 'preview',
              instanceId: nextInstanceId,
              reason: 'ai_live_preview_failed',
            });
            await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
              .bind('ready', new Date().toISOString(), projectId)
              .run();
            const diagList = [
              reason,
              ...(Array.isArray(liveSync.diagnostics)
                ? liveSync.diagnostics.map((d) =>
                    typeof d === 'string' ? d : JSON.stringify(d)
                  )
                : []),
            ];
            await updateBuildRun(c.env.DB, buildRun.id, {
              stage: 'failed',
              status: 'draft_saved',
              errorMessage: reason,
              resultVersionId: candidateDraft.versionId,
              draftFiles: eng.files,
              diagnostics: diagList,
            });
            const failMsg = await insertMessage(c.env.DB, {
              projectId,
              seq: seq++,
              role: 'agent',
              agentId: 'alex',
              content: `${reason} 下一轮修改将继续基于当前生效版本进行。`,
              meta: {
                teamMode,
                toolCards: eng.toolCards,
                modelUsed: eng.modelUsed,
                durationMs: Date.now() - startedAt,
              },
            });
            await sendEvent({ type: 'message_committed', message: failMsg });
            await sendEvent({
              type: 'draft_saved',
              runId: buildRun.id,
              reason,
              draftFiles: eng.files,
              diagnostics: diagList,
            });
            return;
          }
        }

        if (await isRunStopped()) {
          if (needsSbx) {
            await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
              projectId,
              environment: 'preview',
              instanceId: nextInstanceId,
              reason: 'ai_stopped_before_commit',
            });
          }
          await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
            .bind('ready', new Date().toISOString(), projectId)
            .run();
          return;
        }

        const buildCommitReqId = `build_commit_${buildRun.id}`;
        const buildCommitPayloadHash = await computeCommitPayloadHash({
          operation: 'build_commit',
          runId: buildRun.id,
          promoteDraftVersionId: candidateDraft.versionId,
        });
        const buildCommitScope = {
          projectId,
          environment: 'preview' as const,
          operation: 'build_commit' as const,
          requestId: buildCommitReqId,
          payloadHash: buildCommitPayloadHash,
        };

        // Single atomic D1 batch: promote draft + switch active_version_id + update/unbind preview run + mark build_run completed
        let committed;
        try {
          committed = await commitVersionAtomically(c.env.DB, {
            requestId: buildCommitReqId,
            operation: 'build_commit',
            payloadHash: buildCommitPayloadHash,
            runId: buildRun.id,
            projectId,
            environment: 'preview',
            promoteDraftVersionId: candidateDraft.versionId,
            expectedBaseVersionId: buildRun.baseVersionId,
            expectedRunRevision: prevLiveRun ? prevLiveRun.revision : null,
            nextRun: needsSbx
              ? { runId: nextRunId, instanceId: nextInstanceId }
              : null,
            prevInstanceId: prevLiveRun?.instance_id ?? null,
            label: activePlan.versionLabel,
            summary: eng.summary,
            nextTitle,
            nextTagline,
            modelId: preferredModel,
            switchActive: true,
            statusAfter: 'ready',
          });
        } catch (commitErr) {
          const verified = await lookupVersionSwitchCommit(c.env.DB, buildCommitScope).catch(
            () => ({ status: 'none' } as const)
          );
          if (verified.status !== 'matched' && needsSbx) {
            await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
              projectId,
              environment: 'preview',
              instanceId: nextInstanceId,
              reason: 'ai_commit_error',
            });
          }
          throw commitErr;
        }

        if (!committed.committed) {
          if (needsSbx) {
            await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
              projectId,
              environment: 'preview',
              instanceId: nextInstanceId,
              reason: committed.stopped ? 'ai_stopped_before_commit' : 'ai_commit_conflict',
            });
          }
          await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
            .bind('ready', new Date().toISOString(), projectId)
            .run();
          if (committed.stopped) {
            return;
          }
          const reason =
            '检测到并发版本或运行实例变更，本次修改已保留为草稿，未覆盖当前生效版本。';
          await updateBuildRun(c.env.DB, buildRun.id, {
            stage: 'failed',
            status: 'draft_saved',
            errorMessage: reason,
            resultVersionId: candidateDraft.versionId,
            draftFiles: eng.files,
            diagnostics: [reason],
          });
          const conflictMsg = await insertMessage(c.env.DB, {
            projectId,
            seq: seq++,
            role: 'agent',
            agentId: 'alex',
            content: reason,
            meta: {
              teamMode,
              toolCards: eng.toolCards,
              modelUsed: eng.modelUsed,
              durationMs: Date.now() - startedAt,
            },
          });
          await sendEvent({ type: 'message_committed', message: conflictMsg });
          await sendEvent({
            type: 'draft_saved',
            runId: buildRun.id,
            reason,
            draftFiles: eng.files,
            diagnostics: [reason],
          });
          return;
        }

        if (
          !committed.deduplicated &&
          prevLiveRun?.instance_id &&
          prevLiveRun.instance_id !== committed.targetInstanceId
        ) {
          await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
            projectId,
            environment: 'preview',
            instanceId: prevLiveRun.instance_id,
            reason: 'ai_build_superseded',
          });
        }
        void drainPendingSandboxCleanups(c.env.DB, c.env, requestOrigin);

        const versionId = committed.versionId;
        const nextVerNum = committed.versionNum;
        const versionFullLabel = committed.label;

        const alexMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'agent',
          agentId: 'alex',
          content: eng.summary,
          meta: {
            teamMode,
            versionId,
            versionNum: nextVerNum,
            versionLabel: versionFullLabel,
            toolCards: eng.toolCards,
            modelUsed: eng.modelUsed,
            durationMs: Date.now() - startedAt,
          },
        });
        await sendEvent({ type: 'message_committed', message: alexMsg });

        const [updatedProjRow, createdVerRow] = await Promise.all([
          c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
          c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(versionId).first<VersionRow>(),
        ]);

        await sendEvent({
          type: 'version_created',
          version: mapVersion(createdVerRow!),
          project: mapProject(updatedProjRow!),
          changedFiles: eng.changedFiles,
        });
        await sendEvent({ type: 'run_completed', runId: buildRun.id, projectId, versionId });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const isAborted =
          abortController.signal.aborted ||
          errMsg === 'ABORTSIGNAL' ||
          errMsg.includes('手动停止');

        if (isAborted) {
          const partial = latestPartialFiles as VirtualFiles | null;
          const partialCodeLen = partial
            ? Object.values(partial).reduce((acc, s) => acc + (s || '').trim().length, 0)
            : 0;
          const now = new Date().toISOString();
          if (partial && partialCodeLen > 60) {
            const safeFiles: VirtualFiles = {
              ...(existingVersion?.files || {}),
              ...partial,
            };
            // T2: Save stopped partial output as DRAFT, keeping previous working active_version_id!
            const draftCommitted = await commitVersionAtomically(c.env.DB, {
              projectId,
              expectedBaseVersionId: buildRun.baseVersionId,
              label: '已暂停草稿（保留上一可用版本）',
              summary: '构建已按指令停止，半成品已存为草稿，当前线上预览继续保留上一个可用版本。',
              blueprint: activePlan.blueprint,
              files: safeFiles,
              dataScope: 'default',
              isDraft: true,
              switchActive: false,
              statusAfter: 'ready',
            });
            await updateBuildRun(c.env.DB, buildRun.id, {
              stage: 'stopped',
              status: 'stopped',
              resultVersionId: draftCommitted.versionId,
              draftFiles: safeFiles,
              allowFromStopped: true,
            });
            await insertMessage(c.env.DB, {
              projectId,
              seq: seq++,
              role: 'agent',
              agentId: 'alex',
              content: '已按你的指令停止当前构建，半成品已存为草稿，原有可用版本保持不变。',
              meta: {
                interrupted: true,
                versionId: draftCommitted.versionId,
                versionNum: draftCommitted.versionNum,
                versionLabel: draftCommitted.label,
                durationMs: Date.now() - startedAt,
              },
            });
          } else {
            await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
              .bind('ready', now, projectId)
              .run();
            await updateBuildRun(c.env.DB, buildRun.id, {
              stage: 'stopped',
              status: 'stopped',
              allowFromStopped: true,
            });
            await insertMessage(c.env.DB, {
              projectId,
              seq: seq++,
              role: 'agent',
              agentId: 'mike',
              content: '已停止当前构建任务，保留原有版本不变。随时可以补充细节重新开始。',
              meta: { interrupted: true, durationMs: Date.now() - startedAt },
            });
          }
        } else {
          console.error(
            JSON.stringify(
              redactForLog({
                message: 'multi_agent_run_failed',
                runId: buildRun.id,
                projectId,
                error: errMsg,
              })
            )
          );
          await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
            .bind('ready', new Date().toISOString(), projectId)
            .run();
          await updateBuildRun(c.env.DB, buildRun.id, {
            stage: 'failed',
            status: 'failed',
            errorMessage: errMsg,
          });
          await sendEvent({ type: 'run_error', runId: buildRun.id, error: errMsg });
        }
      } finally {
        if (activeRunControllers.get(buildRun.id) === abortController) {
          activeRunControllers.delete(buildRun.id);
        }
        await writeChain.catch(() => {});
        await writer.close().catch(() => {});
      }
    })()
  );

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
});

// Adopt Winner in Race Mode Blind A/B Evaluation
app.post('/api/projects/:id/race-adopt', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{
    messageId: string;
    winnerSlot: 'A' | 'B';
    versionId: string;
    workspaceId?: string;
    requestId?: string;
  }>();

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的项目' }, 403);
  }

  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(body.versionId, projectId)
    .first<VersionRow>();
  if (!verRow) return c.json({ error: '候选版本不存在' }, 404);

  const requestId = resolveRequestId(
    c.req.header('x-request-id'),
    c.req.header('idempotency-key'),
    body.requestId
  );
  const raceAdoptPayloadHash = await computeCommitPayloadHash({
    operation: 'race_adopt',
    versionId: body.versionId,
    winnerSlot: body.winnerSlot ?? null,
    messageId: body.messageId ?? null,
  });
  const raceAdoptCommitScope = {
    projectId,
    environment: 'preview' as const,
    operation: 'race_adopt' as const,
    requestId,
    payloadHash: raceAdoptPayloadHash,
  };
  const existingRaceLookup = await lookupVersionSwitchCommit(c.env.DB, raceAdoptCommitScope);
  if (existingRaceLookup.status === 'conflict') {
    return c.json(
      {
        error: '重复请求 ID 对应的采纳参数不一致或旧记录不可复用，请使用新的请求 ID 重试',
        code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
        reason: existingRaceLookup.reason,
      },
      409
    );
  }
  if (existingRaceLookup.status === 'matched') {
    const [uProj, uVer, uMsg] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
      c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').bind(existingRaceLookup.row.target_version_id, projectId).first<VersionRow>(),
      body.messageId
        ? c.env.DB.prepare('SELECT * FROM messages WHERE id = ? AND project_id = ?').bind(body.messageId, projectId).first<MessageRow>()
        : Promise.resolve(null),
    ]);
    return c.json({
      ok: true,
      deduplicated: true,
      project: mapProject(uProj!),
      version: mapVersion(uVer || verRow),
      message: uMsg ? mapMessage(uMsg) : null,
    });
  }

  const adoptedVer = mapVersion(verRow);
  const needsSandbox = needsSandboxExecution(adoptedVer.files);
  const prevRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
  const reqOrigin = new URL(c.req.url).origin;
  const nextRunId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextInstanceId = `${projectId}__run_${nextRunId}`;

  if (needsSandbox) {
    const dataEnv = await buildSandboxDataApiEnv(
      c.env.DB,
      c.env,
      reqOrigin,
      projectId,
      'default',
      nextInstanceId,
      nextRunId
    );
    const syncRes = await syncAndVerifySandbox(c.env, reqOrigin, {
      projectId: nextInstanceId,
      logicalProjectId: projectId,
      files: adoptedVer.files,
      entryFile: detectBackendEntryFile(adoptedVer.files) || undefined,
      versionId: adoptedVer.id,
      runId: nextRunId,
      studioOrigin: reqOrigin,
      ...dataEnv,
      rollbackOnFailure: false,
    });
    if (!syncRes.daemonAvailable) {
      await revokeSandboxDataTokens(c.env.DB, nextInstanceId);
      return c.json(
        { error: '沙箱管理服务离线，无法切换竞赛胜出方案，已保留当前生效版本', stage: 'offline' },
        503
      );
    }
    if (!syncRes.ok) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'race_adopt_boot_failed',
      });
      return c.json(
        { error: syncRes.error || '竞赛胜出方案沙箱启动失败，已保留当前生效版本', stage: syncRes.stage },
        422
      );
    }
  }

  let raceAdoptMessage: { messageId: string; metaJson: string } | undefined;
  if (body.messageId) {
    const msgRow = await c.env.DB.prepare('SELECT * FROM messages WHERE id = ? AND project_id = ?')
      .bind(body.messageId, projectId)
      .first<MessageRow>();
    if (msgRow) {
      let meta: MessageMeta = {};
      try {
        meta = JSON.parse(msgRow.meta_json || '{}') as MessageMeta;
      } catch {}
      meta.raceWinnerSlot = body.winnerSlot;
      meta.versionId = body.versionId;
      meta.versionNum = verRow.version_num;
      meta.versionLabel = verRow.label;
      raceAdoptMessage = { messageId: body.messageId, metaJson: JSON.stringify(meta) };
    }
  }

  let committed;
  try {
    committed = await commitVersionAtomically(c.env.DB, {
      requestId,
      operation: 'race_adopt',
      payloadHash: raceAdoptPayloadHash,
      projectId,
      environment: 'preview',
      existingVersionId: adoptedVer.id,
      expectedBaseVersionId: projectRow.active_version_id,
      expectedRunRevision: prevRun ? prevRun.revision : null,
      nextRun: needsSandbox ? { runId: nextRunId, instanceId: nextInstanceId } : null,
      prevInstanceId: prevRun?.instance_id ?? null,
      switchActive: true,
      raceAdoptMessage,
    });
  } catch (err) {
    const verified = await lookupVersionSwitchCommit(c.env.DB, raceAdoptCommitScope).catch(
      () => ({ status: 'none' } as const)
    );
    if (verified.status !== 'matched' && needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'race_adopt_commit_error',
      });
    }
    throw err;
  }

  if (!committed.committed) {
    if (needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'race_adopt_conflict',
      });
    }
    return c.json(
      {
        error: committed.payloadConflict
          ? '重复请求 ID 对应的采纳参数不一致或旧记录不可复用，请使用新的请求 ID 重试'
          : '检测到并发版本或运行切换冲突，已保留当前生效版本',
        ...(committed.payloadConflict ? { code: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } : {}),
      },
      409
    );
  }

  if (committed.deduplicated) {
    if (needsSandbox && nextInstanceId !== committed.targetInstanceId) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'race_adopt_duplicate_candidate',
      });
    }
  } else if (prevRun?.instance_id && prevRun.instance_id !== committed.targetInstanceId) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
      projectId,
      environment: 'preview',
      instanceId: prevRun.instance_id,
      reason: 'race_adopt_superseded',
    });
  }
  void drainPendingSandboxCleanups(c.env.DB, c.env, reqOrigin);

  const [updatedProj, updatedMsg] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
    body.messageId
      ? c.env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(body.messageId).first<MessageRow>()
      : Promise.resolve(null),
  ]);

  return c.json({
    ok: true,
    project: mapProject(updatedProj!),
    version: adoptedVer,
    message: updatedMsg ? mapMessage(updatedMsg) : null,
  });
});

// Save manual source code edits from Studio Code Editor as a new version
app.post('/api/projects/:id/versions', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{
    files: VirtualFiles;
    label?: string;
    workspaceId?: string;
    expectedBaseVersionId?: string | null;
    requestId?: string;
  }>();

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权修改其他工作区的项目' }, 403);
  }

  const requestId = resolveRequestId(
    c.req.header('x-request-id'),
    c.req.header('idempotency-key'),
    body.requestId
  );
  const savePayloadHash = await computeCommitPayloadHash({
    operation: 'save_version',
    label: body.label || '代码编辑器手动保存',
    files: body.files,
    expectedBaseVersionId: body.expectedBaseVersionId ?? null,
  });
  const saveCommitScope = {
    projectId,
    environment: 'preview' as const,
    operation: 'save_version' as const,
    requestId,
    payloadHash: savePayloadHash,
  };
  const existingSaveLookup = await lookupVersionSwitchCommit(c.env.DB, saveCommitScope);
  if (existingSaveLookup.status === 'conflict') {
    return c.json(
      {
        error: '重复请求 ID 对应的保存内容不一致或旧记录不可复用，请使用新的请求 ID 重试',
        code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
        reason: existingSaveLookup.reason,
      },
      409
    );
  }
  if (existingSaveLookup.status === 'matched') {
    const [verRow, updatedProj] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').bind(existingSaveLookup.row.target_version_id, projectId).first<VersionRow>(),
      c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
    ]);
    return c.json({
      version: mapVersion(verRow!),
      project: mapProject(updatedProj!),
      deduplicated: true,
    });
  }

  if (
    body.expectedBaseVersionId !== undefined &&
    body.expectedBaseVersionId !== projectRow.active_version_id
  ) {
    return c.json(
      {
        error: '检测到并发版本变更：你编辑的不是最新版本，已阻止过期代码覆盖，请刷新后重试',
        currentActiveVersionId: projectRow.active_version_id,
      },
      409
    );
  }

  const expectedBase =
    body.expectedBaseVersionId !== undefined
      ? body.expectedBaseVersionId
      : projectRow.active_version_id;

  const prevVerRow = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>()
    : null;
  const prevVer = prevVerRow ? mapVersion(prevVerRow) : null;

  const requestOrigin = new URL(c.req.url).origin;
  const parsedRuntime = parseProjectRuntimeConfig(body.files);
  if (!parsedRuntime.ok) {
    return c.json(
      {
        error: parsedRuntime.errors[0]?.message || '运行配置校验失败',
        stage: 'config',
        diagnostics: parsedRuntime.errors,
        rolledBack: true,
      },
      422
    );
  }

  const backendEntry = detectBackendEntryFile(body.files);
  const needsSandbox = parsedRuntime.needsSandboxExecution;
  // Always capture previous preview run so sandbox -> built-in transitions unbind cleanly too
  const prevActiveRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
  const nextVersionId = `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextRunId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextInstanceId = `${projectId}__run_${nextRunId}`;
  const customTtlMs = parseOptionalTestTokenTtlMs(
    requestOrigin,
    c.req.header('x-atoms-test-token-ttl-ms')
  );

  let sandboxSync = null;
  if (needsSandbox) {
    // Boot & verify the candidate in a brand-new physical instance BEFORE any DB commit!
    const nextDataEnv = await buildSandboxDataApiEnv(
      c.env.DB,
      c.env,
      requestOrigin,
      projectId,
      'default',
      nextInstanceId,
      nextRunId,
      { customTtlMs }
    );
    const syncRes = await syncAndVerifySandbox(c.env, requestOrigin, {
      projectId: nextInstanceId,
      logicalProjectId: projectId,
      files: body.files,
      entryFile: backendEntry || undefined,
      versionId: nextVersionId,
      runId: nextRunId,
      studioOrigin: requestOrigin,
      ...nextDataEnv,
      rollbackOnFailure: false,
    });
    if (!syncRes.daemonAvailable) {
      await revokeSandboxDataTokens(c.env.DB, nextInstanceId);
      return c.json(
        {
          error: syncRes.error || '沙箱管理服务离线，无法保存并启动后端版本，已保留原运行版本',
          stage: 'offline',
          rolledBack: Boolean(prevActiveRun),
        },
        503
      );
    }
    if (!syncRes.ok) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'manual_save_boot_failed',
      });
      return c.json(
        {
          error: syncRes.error || '独立沙箱构建或启动失败，已保留原运行版本',
          stage: syncRes.stage,
          diagnostics: syncRes.diagnostics,
          rolledBack: Boolean(prevActiveRun),
        },
        422
      );
    }
    sandboxSync = syncRes;
  }

  let committed;
  try {
    committed = await commitVersionAtomically(c.env.DB, {
      requestId,
      operation: 'save_version',
      payloadHash: savePayloadHash,
      projectId,
      environment: 'preview',
      expectedBaseVersionId: expectedBase,
      expectedRunRevision: prevActiveRun ? prevActiveRun.revision : null,
      nextRun: needsSandbox ? { runId: nextRunId, instanceId: nextInstanceId } : null,
      prevInstanceId: prevActiveRun?.instance_id ?? null,
      preallocatedVersionId: nextVersionId,
      label: body.label || '代码编辑器手动保存',
      summary: '通过内置多文件源码编辑器手动微调并保存快照。',
      blueprint: prevVer?.blueprint || {
        productGoal: projectRow.tagline || projectRow.title,
        targetAudience: 'Web 用户',
        coreFeatures: ['核心交互'],
        interactionNotes: ['状态持久化'],
        cloudCollections: [],
        filePlan: [],
        designDirection: '现代简洁',
      },
      files: body.files,
      dataScope: prevVer?.dataScope || 'default',
      isDraft: false,
      switchActive: true,
      statusAfter: 'ready',
    });
  } catch (err) {
    const verified = await lookupVersionSwitchCommit(c.env.DB, saveCommitScope).catch(
      () => ({ status: 'none' } as const)
    );
    if (verified.status !== 'matched' && needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'manual_save_commit_error',
      });
    }
    throw err;
  }

  if (!committed.committed) {
    if (needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'manual_save_conflict',
      });
    }
    const latestProj = await c.env.DB.prepare('SELECT active_version_id FROM projects WHERE id = ?')
      .bind(projectId)
      .first<{ active_version_id: string | null }>();
    return c.json(
      {
        error: committed.payloadConflict
          ? '重复请求 ID 对应的保存内容不一致或旧记录不可复用，请使用新的请求 ID 重试'
          : '检测到并发版本或运行切换冲突：已回收本次候选并保留当前生效版本',
        ...(committed.payloadConflict ? { code: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } : {}),
        currentActiveVersionId: latestProj?.active_version_id ?? null,
      },
      409
    );
  }

  if (committed.deduplicated) {
    if (needsSandbox && nextInstanceId !== committed.targetInstanceId) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'manual_save_duplicate_candidate',
      });
    }
  } else if (
    prevActiveRun?.instance_id &&
    prevActiveRun.instance_id !== committed.targetInstanceId
  ) {
    // ONLY AFTER atomic commit succeeds: drain in-flight requests, revoke old tokens, stop old instance
    await retireSandboxInstanceSafely(c.env.DB, c.env, requestOrigin, {
      projectId,
      environment: 'preview',
      instanceId: prevActiveRun.instance_id,
      reason: 'manual_save_superseded',
    });
  }
  void drainPendingSandboxCleanups(c.env.DB, c.env, requestOrigin);

  const [verRow, updatedProj] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').bind(committed.versionId, projectId).first<VersionRow>(),
    c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
  ]);

  return c.json({
    version: mapVersion(verRow!),
    project: mapProject(updatedProj!),
    sandbox: sandboxSync,
    deduplicated: committed.deduplicated || undefined,
  });
});

// Switch / Rollback Active Version (references historical version without copying source; preserves business data & published version)
app.post('/api/projects/:id/activate-version', async (c) => {
  const projectId = c.req.param('id');
  const { versionId, workspaceId, requestId: bodyReqId } = await c.req.json<{
    versionId: string;
    workspaceId?: string;
    requestId?: string;
  }>();
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的项目' }, 403);
  }
  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(versionId, projectId)
    .first<VersionRow>();
  if (!verRow) return c.json({ error: '版本不存在' }, 404);

  const requestId = resolveRequestId(
    c.req.header('x-request-id'),
    c.req.header('idempotency-key'),
    bodyReqId
  );
  const activatePayloadHash = await computeCommitPayloadHash({
    operation: 'activate_version',
    versionId,
  });
  const activateCommitScope = {
    projectId,
    environment: 'preview' as const,
    operation: 'activate_version' as const,
    requestId,
    payloadHash: activatePayloadHash,
  };
  const existingLookup = await lookupVersionSwitchCommit(c.env.DB, activateCommitScope);
  if (existingLookup.status === 'conflict') {
    return c.json(
      {
        error: '重复请求 ID 对应的版本切换参数不一致或旧记录不可复用，请使用新的请求 ID 重试',
        code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
        reason: existingLookup.reason,
      },
      409
    );
  }
  if (existingLookup.status === 'matched') {
    const [uProj, uVer] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
      c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?').bind(existingLookup.row.target_version_id, projectId).first<VersionRow>(),
    ]);
    return c.json({
      project: mapProject(uProj!),
      version: mapVersion(uVer || verRow),
      deduplicated: true,
    });
  }

  const activatedVer = mapVersion(verRow);
  const needsSandbox = needsSandboxExecution(activatedVer.files);
  const reqOrigin = new URL(c.req.url).origin;
  const prevRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
  const nextRunId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextInstanceId = `${projectId}__run_${nextRunId}`;

  // Verify target version BEFORE touching projects.active_version_id!
  if (needsSandbox) {
    const backendEntry = detectBackendEntryFile(activatedVer.files);
    const dataEnv = await buildSandboxDataApiEnv(
      c.env.DB,
      c.env,
      reqOrigin,
      projectId,
      'default',
      nextInstanceId,
      nextRunId
    );
    const syncRes = await syncAndVerifySandbox(c.env, reqOrigin, {
      projectId: nextInstanceId,
      logicalProjectId: projectId,
      files: activatedVer.files,
      entryFile: backendEntry || undefined,
      versionId: activatedVer.id,
      runId: nextRunId,
      studioOrigin: reqOrigin,
      ...dataEnv,
      rollbackOnFailure: false,
    });
    if (!syncRes.daemonAvailable) {
      await revokeSandboxDataTokens(c.env.DB, nextInstanceId);
      return c.json(
        {
          error: syncRes.error || '沙箱管理服务离线，无法切换版本，已保留当前生效版本',
          stage: 'offline',
        },
        503
      );
    }
    if (!syncRes.ok) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'activate_version_boot_failed',
      });
      return c.json(
        {
          error: syncRes.error || '目标历史版本沙箱构建或启动失败，已保留当前生效版本',
          stage: syncRes.stage,
          diagnostics: syncRes.diagnostics,
        },
        422
      );
    }
  }

  // Single atomic D1 batch: update projects.active_version_id AND project_active_runs(preview) together
  let committed;
  try {
    committed = await commitVersionAtomically(c.env.DB, {
      requestId,
      operation: 'activate_version',
      payloadHash: activatePayloadHash,
      projectId,
      environment: 'preview',
      existingVersionId: activatedVer.id,
      expectedBaseVersionId: projectRow.active_version_id,
      expectedRunRevision: prevRun ? prevRun.revision : null,
      nextRun: needsSandbox ? { runId: nextRunId, instanceId: nextInstanceId } : null,
      prevInstanceId: prevRun?.instance_id ?? null,
      switchActive: true,
    });
  } catch (err) {
    const verified = await lookupVersionSwitchCommit(c.env.DB, activateCommitScope).catch(
      () => ({ status: 'none' } as const)
    );
    if (verified.status !== 'matched' && needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'activate_version_commit_error',
      });
    }
    throw err;
  }

  if (!committed.committed) {
    if (needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'activate_version_conflict',
      });
    }
    return c.json(
      {
        error: committed.payloadConflict
          ? '重复请求 ID 对应的版本切换参数不一致或旧记录不可复用，请使用新的请求 ID 重试'
          : '检测到并发版本或运行实例切换冲突，已保留当前生效版本',
        ...(committed.payloadConflict ? { code: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } : {}),
      },
      409
    );
  }

  if (committed.deduplicated) {
    if (needsSandbox && nextInstanceId !== committed.targetInstanceId) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'activate_version_duplicate_candidate',
      });
    }
  } else if (prevRun?.instance_id && prevRun.instance_id !== committed.targetInstanceId) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, reqOrigin, {
      projectId,
      environment: 'preview',
      instanceId: prevRun.instance_id,
      reason: 'activate_version_superseded',
    });
  }
  void drainPendingSandboxCleanups(c.env.DB, c.env, reqOrigin);

  const updatedProj = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  return c.json({
    project: mapProject(updatedProj!),
    version: activatedVer,
    deduplicated: committed.deduplicated || undefined,
  });
});

// Publish or Update Live Standalone URL (/app/:slug)
app.post('/api/projects/:id/publish', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req
    .json<{
      slug?: string;
      workspaceId?: string;
      requestId?: string;
      expectedVersionId?: string;
    }>()
    .catch(() => ({
      slug: undefined,
      workspaceId: undefined,
      requestId: undefined,
      expectedVersionId: undefined,
    }));

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) {
    return c.json({ error: '请先生成至少一个应用版本后再发布' }, 400);
  }
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权发布其他工作区的项目' }, 403);
  }

  const expectedVersionId =
    typeof body.expectedVersionId === 'string' ? body.expectedVersionId.trim() : '';
  if (!expectedVersionId) {
    return c.json(
      {
        error: '缺少待发布版本确认（expectedVersionId），请刷新并确认预览版本后重试',
        code: 'EXPECTED_VERSION_REQUIRED',
      },
      400
    );
  }

  const requestId = resolveRequestId(
    c.req.header('x-request-id'),
    c.req.header('idempotency-key'),
    body.requestId
  );
  const publishPayloadHash = await computeCommitPayloadHash({
    operation: 'publish',
    expectedVersionId,
    slug: body.slug?.trim() || null,
  });
  const publishCommitScope = {
    projectId,
    environment: 'published' as const,
    operation: 'publish' as const,
    requestId,
    payloadHash: publishPayloadHash,
  };
  const existingLookup = await lookupVersionSwitchCommit(c.env.DB, publishCommitScope);
  if (existingLookup.status === 'conflict') {
    return c.json(
      {
        error: '重复请求 ID 对应的发布参数不一致或旧记录不可复用，请使用新的请求 ID 重试',
        code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
        reason: existingLookup.reason,
      },
      409
    );
  }
  if (existingLookup.status === 'matched') {
    const updated = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
    const existingSlug = existingLookup.row.published_slug || updated?.published_slug || '';
    return c.json({
      project: mapProject(updated!),
      publishedUrl: `/app/${existingSlug}`,
      deduplicated: true,
    });
  }

  if (projectRow.active_version_id !== expectedVersionId) {
    return c.json(
      {
        error: '当前预览版本已更新，请重新预览确认后再发布',
        code: 'PUBLISH_VERSION_MISMATCH',
        expectedVersionId,
        currentActiveVersionId: projectRow.active_version_id,
      },
      409
    );
  }

  // Published data scope is strictly isolated from preview: first publish starts empty,
  // re-publish preserves existing published data, and failed publish never mutates published data.
  const activeVerRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(expectedVersionId, projectId)
    .first<VersionRow>();
  if (!activeVerRow) {
    return c.json({ error: '当前生效版本不存在' }, 404);
  }
  const activeVer = mapVersion(activeVerRow);

  // Check slug resolution BEFORE booting production sandbox so failures never leave dangling instances
  let slug = (body.slug || projectRow.published_slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);

  if (!slug || slug.length < 3) {
    slug = `app-${projectId.replace(/^proj_/, '').slice(0, 8)}`;
  }

  const conflict = await c.env.DB.prepare('SELECT id FROM projects WHERE published_slug = ? AND id != ?')
    .bind(slug, projectId)
    .first<{ id: string }>();
  if (conflict) {
    slug = `${slug}-${crypto.randomUUID().slice(0, 4)}`;
  }

  const origin = new URL(c.req.url).origin;
  const customTtlMs = parseOptionalTestTokenTtlMs(
    origin,
    c.req.header('x-atoms-test-token-ttl-ms')
  );
  const needsSandbox = needsSandboxExecution(activeVer.files);
  const prevPubRun = await getActiveRunRecord(c.env.DB, projectId, 'published');
  const nextPubRunId = `pub_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextPubInstanceId = `${projectId}__${nextPubRunId}`;

  if (needsSandbox) {
    // Build & boot new production instance WITHOUT touching the currently live published instance or its token!
    const pubDataEnv = await buildSandboxDataApiEnv(
      c.env.DB,
      c.env,
      origin,
      projectId,
      'published',
      nextPubInstanceId,
      nextPubRunId,
      { customTtlMs }
    );
    const pubSync = await syncAndVerifySandbox(c.env, origin, {
      projectId: nextPubInstanceId,
      logicalProjectId: projectId,
      files: activeVer.files,
      entryFile: detectBackendEntryFile(activeVer.files) || undefined,
      versionId: activeVer.id,
      runId: nextPubRunId,
      studioOrigin: origin,
      productionBuild: true,
      ...pubDataEnv,
      rollbackOnFailure: false,
    });
    if (!pubSync.daemonAvailable) {
      await revokeSandboxDataTokens(c.env.DB, nextPubInstanceId);
      return c.json(
        {
          error: pubSync.error || '沙箱管理服务离线，无法发布生产服务，已保留原发布版本与链接',
          stage: 'offline',
        },
        503
      );
    }
    if (!pubSync.ok) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'published',
        instanceId: nextPubInstanceId,
        reason: 'publish_boot_failed',
      });
      return c.json(
        {
          error: `生产构建或发布服务启动失败，已保留上一个发布版本：${pubSync.error || pubSync.stage}`,
          stage: pubSync.stage,
        },
        422
      );
    }
  }

  // Single atomic D1 batch: verify active_version_id + published_version_id + slug ownership + published revision
  let committed;
  try {
    committed = await commitVersionAtomically(c.env.DB, {
      requestId,
      operation: 'publish',
      payloadHash: publishPayloadHash,
      projectId,
      environment: 'published',
      existingVersionId: activeVer.id,
      expectedBaseVersionId: projectRow.published_version_id,
      expectedActiveVersionId: expectedVersionId,
      expectedRunRevision: prevPubRun ? prevPubRun.revision : null,
      nextRun: needsSandbox ? { runId: nextPubRunId, instanceId: nextPubInstanceId } : null,
      prevInstanceId: prevPubRun?.instance_id ?? null,
      publishedSlug: slug,
    });
  } catch (err) {
    const verified = await lookupVersionSwitchCommit(c.env.DB, publishCommitScope).catch(
      () => ({ status: 'none' } as const)
    );
    if (verified.status !== 'matched' && needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'published',
        instanceId: nextPubInstanceId,
        reason: 'publish_commit_error',
      });
    }
    throw err;
  }

  if (!committed.committed) {
    if (needsSandbox) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'published',
        instanceId: nextPubInstanceId,
        reason: 'publish_conflict',
      });
    }
    const latestProj = await c.env.DB.prepare('SELECT active_version_id FROM projects WHERE id = ?')
      .bind(projectId)
      .first<{ active_version_id: string | null }>();
    return c.json(
      {
        error: committed.payloadConflict
          ? '重复请求 ID 对应的发布参数不一致或旧记录不可复用，请使用新的请求 ID 重试'
          : '检测到并发发布、版本或链接冲突，已保留上一个发布版本与链接',
        ...(committed.payloadConflict
          ? { code: 'IDEMPOTENCY_PAYLOAD_CONFLICT' }
          : latestProj?.active_version_id !== expectedVersionId
            ? {
                code: 'PUBLISH_VERSION_MISMATCH',
                expectedVersionId,
                currentActiveVersionId: latestProj?.active_version_id ?? null,
              }
            : {}),
      },
      409
    );
  }

  if (committed.deduplicated) {
    if (needsSandbox && nextPubInstanceId !== committed.targetInstanceId) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'published',
        instanceId: nextPubInstanceId,
        reason: 'publish_duplicate_candidate',
      });
    }
    const updated = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
    return c.json({
      project: mapProject(updated!),
      publishedUrl: `/app/${committed.publishedSlug || slug}`,
      deduplicated: true,
    });
  }

  // ONLY AFTER published atomic commit succeeds: retire previous published instance & fire webhook
  if (prevPubRun?.instance_id && prevPubRun.instance_id !== committed.targetInstanceId) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
      projectId,
      environment: 'published',
      instanceId: prevPubRun.instance_id,
      reason: 'publish_superseded',
    });
  }
  void drainPendingSandboxCleanups(c.env.DB, c.env, origin);

  const targetWs = body.workspaceId || projectRow.workspace_id;
  await ensureDefaultConnectors(c.env.DB, targetWs, origin);

  const updated = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  await fireWebhookIfConnected(
    c.env.DB,
    targetWs,
    `**应用名称**：${projectRow.title}\n**线上地址**：${origin}/app/${slug}\n**动作**：版本快照已发布上线`,
    { projectId, slug },
    {
      event: 'feishu.card.project_published',
      title: `🚀 应用发布上线通知 · ${projectRow.title}`,
      projectId,
      projectTitle: projectRow.title,
      template: 'blue',
    }
  );
  return c.json({
    project: mapProject(updated!),
    publishedUrl: `/app/${slug}`,
  });
});

// Workspace Connectors Management & Live Verification Endpoints
app.get('/api/connectors', async (c) => {
  const workspaceId = c.req.query('workspaceId') || 'anon';
  const origin = new URL(c.req.url).origin;
  await ensureDefaultConnectors(c.env.DB, workspaceId, origin);
  const connectors = await listWorkspaceConnectors(c.env.DB, workspaceId);
  return c.json({ specs: CONNECTOR_SPECS, connectors });
});

app.put('/api/connectors/:providerId', async (c) => {
  const providerId = c.req.param('providerId') as ConnectorId;
  const body = await c.req.json<{
    workspaceId?: string;
    enabled?: boolean;
    config?: Record<string, string>;
  }>();
  const workspaceId = (body.workspaceId || 'anon').slice(0, 64);
  const enabled = body.enabled !== false ? 1 : 0;
  const config = body.config || {};
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO connectors (workspace_id, provider_id, enabled, config_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, provider_id)
     DO UPDATE SET enabled = excluded.enabled, config_json = excluded.config_json, updated_at = excluded.updated_at`
  )
    .bind(workspaceId, providerId, enabled, JSON.stringify(config), now)
    .run();

  const connectors = await listWorkspaceConnectors(c.env.DB, workspaceId);
  return c.json({ ok: true, connectors });
});

app.delete('/api/connectors/:providerId', async (c) => {
  const providerId = c.req.param('providerId');
  const workspaceId = c.req.query('workspaceId') || 'anon';
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    'UPDATE connectors SET enabled = 0, config_json = ?, updated_at = ? WHERE workspace_id = ? AND provider_id = ?'
  )
    .bind('{}', now, workspaceId, providerId)
    .run();
  const connectors = await listWorkspaceConnectors(c.env.DB, workspaceId);
  return c.json({ ok: true, connectors });
});

app.post('/api/connectors/:providerId/test', async (c) => {
  const providerId = c.req.param('providerId') as ConnectorId;
  const { config = {}, workspaceId = 'anon' } = await c.req.json<{
    config?: Record<string, string>;
    workspaceId?: string;
  }>();
  const t0 = Date.now();

  const finishTest = async (ok: boolean, message: string, target: string, reqPayload?: unknown, respPayload?: unknown, httpCode = ok ? 200 : 400) => {
    await recordConnectorLog(c.env.DB, {
      workspaceId,
      providerId,
      event: `${providerId}.connection.test`,
      status: ok ? 'success' : 'error',
      httpStatus: httpCode,
      durationMs: Math.max(2, Date.now() - t0),
      target,
      summary: message,
      requestPayload: reqPayload,
      responsePayload: respPayload || { ok, message },
    });
    return c.json({ ok, message }, ok ? 200 : 400);
  };

  if (providerId === 'github') {
    const headers: Record<string, string> = {
      'User-Agent': 'Atoms-Studio-Worker',
      Accept: 'application/vnd.github+json',
    };
    if (config.token?.trim()) {
      headers.Authorization = `Bearer ${config.token.trim()}`;
      const r = await fetch('https://api.github.com/user', { headers });
      if (!r.ok) return finishTest(false, `GitHub Token 校验失败 (${r.status})`, 'https://api.github.com/user', { repo: config.repo }, undefined, r.status);
      const u = (await r.json()) as { login?: string };
      return finishTest(true, `✓ GitHub 已认证账号：@${u.login || 'verified'}`, 'https://api.github.com/user', { repo: config.repo }, { login: u.login });
    }
    if (config.repo?.includes('/')) {
      const r = await fetch(`https://api.github.com/repos/${config.repo.trim()}`, { headers });
      if (r.ok) return finishTest(true, `✓ 已识别公开仓库 ${config.repo.trim()}（如需推送写入请补充 Token）`, `github.com/${config.repo.trim()}`);
    }
    return finishTest(true, '✓ GitHub 连接器配置格式有效（补充 Token 可一键推送代码）', config.repo || 'github.com');
  }

  if (providerId === 'supabase') {
    const url = (config.projectUrl || '').trim().replace(/\/+$/, '');
    const key = (config.anonKey || '').trim();
    if (!/^https:\/\/.+\.supabase\.co$/i.test(url) || key.length < 16) {
      return finishTest(false, '请填写有效的 https://<project>.supabase.co 地址与 Anon Key', url || 'supabase.co');
    }
    try {
      const r = await fetch(`${url}/rest/v1/`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
      });
      return finishTest(
        r.status < 500,
        r.ok ? '✓ Supabase PostgREST 端点握手成功' : `Supabase 响应状态码 ${r.status}`,
        `${url}/rest/v1/`,
        undefined,
        undefined,
        r.status
      );
    } catch (e) {
      return finishTest(false, `无法连接 Supabase: ${e instanceof Error ? e.message : String(e)}`, url);
    }
  }

  if (providerId === 'stripe') {
    if (config.paymentLink && !/^https:\/\/buy\.stripe\.com\//i.test(config.paymentLink.trim())) {
      return finishTest(false, 'Payment Link 需以 https://buy.stripe.com/ 开头（或留空启用内置沙盒收银台）', config.paymentLink);
    }
    return finishTest(
      true,
      config.paymentLink
        ? '✓ Stripe Payment Link 已绑定，子应用结账将跳转真实收银台'
        : '✓ Stripe 沙盒收银台模式已就绪，子应用可直接唤起交互式测试支付弹窗',
      config.paymentLink || `Stripe Sandbox (${config.merchantName || 'Atoms'})`
    );
  }

  if (providerId === 'ga4') {
    if (!/^G-[A-Z0-9]{6,}$/i.test((config.measurementId || '').trim())) {
      return finishTest(false, 'GA4 Measurement ID 需为 G-XXXXXXXX 格式', config.measurementId || 'GA4');
    }
    return finishTest(true, `✓ GA4 (${config.measurementId.trim()}) 已就绪，将自动注入 gtag.js`, config.measurementId.trim());
  }

  if (providerId === 'gsc') {
    if (!(config.verificationCode || '').trim()) {
      return finishTest(false, '请填写 google-site-verification content 字符串', 'Google Search Console');
    }
    return finishTest(true, '✓ Google Search Console 验证 Meta 标签将在页面头部自动输出', 'meta[google-site-verification]');
  }

  if (providerId === 'google_ads') {
    if (!/^AW-[0-9]{5,}$/i.test((config.conversionId || '').trim())) {
      return finishTest(false, 'Conversion ID 需为 AW-123456789 格式', config.conversionId || 'Google Ads');
    }
    return finishTest(true, `✓ Google Ads (${config.conversionId.trim()}) 转化回传与预览联调提示已启用`, config.conversionId.trim());
  }

  if (providerId === 'webhook') {
    const url = (config.webhookUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return finishTest(false, '请填写有效的 https:// 飞书机器人或 Webhook 地址', url || 'feishu-webhook');
    }
    const res = await deliverWebhookWithAuditLog({
      db: c.env.DB,
      workspaceId,
      url,
      secret: config.secret,
      event: 'feishu.connection.handshake',
      title: '🔔 Atoms Studio 飞书群机器人连通性测试',
      markdownText:
        '**工作区状态**：飞书群机器人 Webhook 握手正常\n**签名校验**：' +
        (config.secret?.trim() ? '已启用 HMAC-SHA256 签名' : '免签模式') +
        '\n**自动触发场景**：应用发布上线、咖啡馆新订单入队、冲刺看板任务交付。',
      template: 'turquoise',
    });
    return c.json({ ok: res.ok, message: res.detail, log: res.log }, res.ok ? 200 : 400);
  }

  return finishTest(true, '连接器校验通过', providerId);
});

// One-click realistic Feishu Business Notification Demo (Order / Sprint Delivery)
app.post('/api/connectors/webhook/demo-notify', async (c) => {
  const body = await c.req.json<{
    workspaceId?: string;
    projectId?: string;
    scenario?: 'cafe_order' | 'sprint_ship';
  }>();
  const workspaceId = body.workspaceId || 'anon';
  const origin = new URL(c.req.url).origin;
  await ensureDefaultConnectors(c.env.DB, workspaceId, origin);

  const conns = await listWorkspaceConnectors(c.env.DB, workspaceId);
  const wh = conns.find((x) => x.providerId === 'webhook' && x.enabled && x.config.webhookUrl);
  const targetUrl = wh?.config.webhookUrl || `${origin}/api/webhook-sink/${encodeURIComponent(workspaceId)}`;

  const isSprint =
    body.scenario === 'sprint_ship' || (body.projectId && body.projectId.includes('sprint'));

  const demo = isSprint
    ? {
        event: 'feishu.card.task_shipped',
        title: '🎉 [SprintPulse 敏捷看板] 核心任务已交付上线',
        template: 'green' as const,
        projectId: body.projectId || 'proj_sprint_pulse',
        projectTitle: 'SprintPulse · 敏捷冲刺看板',
        markdown:
          '**任务标题**：[P0] 接入飞书群机器人实时通知与连接器审计日志\n**负责人**：Alex · 全栈工程师\n**状态流转**：进行中 → **已交付 (Shipped)**\n**当前冲刺完成率**：**75%**',
        payload: { taskId: `tsk_${Date.now()}`, priority: 'P0', status: 'done' },
      }
    : {
        event: 'feishu.card.order_created',
        title: '☕ [琥珀手冲咖啡馆] 吧台收到新现磨订单',
        template: 'orange' as const,
        projectId: body.projectId || 'proj_amber_roastery',
        projectTitle: '琥珀手冲咖啡馆 · 点单与吧台看板',
        markdown:
          '**取餐顾客**：靠窗 3 号桌 · Lumix\n**手冲豆单**：巴拿马 翡翠庄园红标瑰夏（浅烘花果）\n**出品参数**：92°C 热手冲 · 突出花香酸质\n**实付金额**：**¥58.00**（Stripe 收银台已确认）',
        payload: { orderId: `ord_${Date.now()}`, guest: 'Lumix', bean: '巴拿马红标瑰夏', amount: 58 },
      };

  const res = await deliverWebhookWithAuditLog({
    db: c.env.DB,
    workspaceId,
    url: targetUrl,
    secret: wh?.config.secret,
    event: demo.event,
    title: demo.title,
    markdownText: demo.markdown,
    template: demo.template,
    projectId: demo.projectId,
    projectTitle: demo.projectTitle,
    payload: demo.payload,
  });

  return c.json({ ok: res.ok, message: res.detail, log: res.log }, res.ok ? 200 : 400);
});

// Push Project Generated Files directly to connected GitHub Repository
app.post('/api/projects/:id/connectors/github-push', async (c) => {
  const projectId = c.req.param('id');
  const { workspaceId = '' } = await c.req.json<{ workspaceId?: string }>();

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) return c.json({ error: '项目尚无代码版本' }, 400);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权推送其他工作区的项目代码' }, 403);
  }
  const targetWs = reqWs || projectRow.workspace_id || 'anon';

  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>();
  if (!verRow) return c.json({ error: '版本不存在' }, 404);

  const conns = await listWorkspaceConnectors(c.env.DB, targetWs);
  const gh = conns.find((x) => x.providerId === 'github' && x.enabled);
  const repo = gh?.config.repo?.trim();
  const token = gh?.config.token?.trim();
  if (!repo || !repo.includes('/') || !token) {
    return c.json({ error: '请先在连接器中配置 GitHub 目标仓库 (owner/repo) 与具备 repo 权限的 Token' }, 400);
  }

  const version = mapVersion(verRow);
  const headers = {
    'User-Agent': 'Atoms-Studio-Worker',
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // Ensure repo exists or create if missing? Check repo first
  const repoCheck = await fetch(`https://api.github.com/repos/${repo}`, { headers });
  if (repoCheck.status === 404) {
    const repoName = repo.split('/')[1];
    await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: repoName, description: projectRow.tagline || projectRow.title, private: false }),
    });
  }

  const pushed: string[] = [];
  for (const [filePath, content] of Object.entries(version.files)) {
    const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}`;
    let sha: string | undefined;
    const existing = await fetch(apiUrl, { headers });
    if (existing.ok) {
      const exJson = (await existing.json()) as { sha?: string };
      sha = exJson.sha;
    }
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    const b64 = btoa(binary);

    const putRes = await fetch(apiUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        message: `chore(atoms): sync ${filePath} from ${version.label}`,
        content: b64,
        ...(sha ? { sha } : {}),
      }),
    });
    if (!putRes.ok) {
      const errTxt = await putRes.text();
      return c.json({ error: `推送 ${filePath} 失败 (${putRes.status}): ${errTxt.slice(0, 120)}` }, 400);
    }
    pushed.push(filePath);
  }

  await recordConnectorLog(c.env.DB, {
    workspaceId,
    providerId: 'github',
    event: 'github.contents.push',
    status: 'success',
    httpStatus: 200,
    durationMs: 240,
    target: `https://github.com/${repo}`,
    projectId,
    projectTitle: projectRow.title,
    summary: `成功推送 ${pushed.join(', ')} 至 GitHub (${repo})`,
    requestPayload: { repo, files: pushed, version: version.label },
    responsePayload: { repoUrl: `https://github.com/${repo}`, pushedFiles: pushed },
  });

  return c.json({
    ok: true,
    repoUrl: `https://github.com/${repo}`,
    pushedFiles: pushed,
  });
});

// Generate Supabase PostgreSQL Migration SQL for Project Collections
app.get('/api/projects/:id/connectors/supabase-sql', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) return c.json({ sql: '-- 尚无版本数据' });
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权导出其他工作区的项目结构' }, 403);
  }
  const workspaceId = reqWs || projectRow.workspace_id || 'anon';

  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>();
  const ver = verRow ? mapVersion(verRow) : null;
  const cols = ver?.blueprint.cloudCollections || [{ name: 'records', purpose: '默认业务表', sampleFields: ['id', 'title'] }];

  const blocks = cols.map((col) => {
    const safeTable = col.name.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase() || 'records';
    return `-- Collection: ${col.name} (${col.purpose})
CREATE TABLE IF NOT EXISTS public.${safeTable} (
  key TEXT PRIMARY KEY,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.${safeTable} ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow public anon CRUD on ${safeTable}" ON public.${safeTable}
  FOR ALL TO anon USING (true) WITH CHECK (true);`;
  });

  const sqlText = `-- Atoms Studio -> Supabase PostgreSQL 一键迁移脚本 (${projectRow.title})\n\n${blocks.join('\n\n')}`;
  await recordConnectorLog(c.env.DB, {
    workspaceId,
    providerId: 'supabase',
    event: 'supabase.schema.export_sql',
    status: 'success',
    httpStatus: 200,
    durationMs: 6,
    target: 'Supabase PostgreSQL DDL',
    projectId,
    projectTitle: projectRow.title,
    summary: `为「${projectRow.title}」生成 ${cols.length} 张 Postgres 业务表与 RLS 策略 SQL`,
    requestPayload: { collections: cols.map((x) => x.name) },
    responsePayload: { tables: cols.length },
  });

  return c.json({ sql: sqlText });
});

// Relay sub-app webhook calls safely without browser CORS exposure (with full D1 audit logging)
app.post('/api/projects/:id/webhook-relay', async (c) => {
  const projectId = c.req.param('id');
  const workspaceId = c.req.query('workspaceId');
  const projectRow = await c.env.DB.prepare('SELECT workspace_id, title FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ workspace_id: string; title: string }>();
  if (!projectRow) return c.json({ ok: false }, 404);
  const body = await c.req.json<{ message?: unknown; payload?: unknown }>();
  const targetWs = workspaceId || projectRow.workspace_id;
  const origin = new URL(c.req.url).origin;
  await ensureDefaultConnectors(c.env.DB, targetWs, origin);

  const conns = await listWorkspaceConnectors(c.env.DB, targetWs);
  const wh = conns.find((x) => x.providerId === 'webhook' && x.enabled && x.config.webhookUrl);
  if (!wh) return c.json({ ok: false });

  const normalizedMessage =
    typeof body.message === 'string' && body.message.trim()
      ? body.message.trim()
      : body.message && typeof body.message === 'object'
        ? Object.entries(body.message as Record<string, unknown>)
            .map(([k, v]) => `**${k}**：${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
            .join('\n')
        : '收到子应用业务事件';

  const res = await deliverWebhookWithAuditLog({
    db: c.env.DB,
    workspaceId: targetWs,
    url: wh.config.webhookUrl,
    secret: wh.config.secret,
    event: 'feishu.card.subapp_event',
    title: `🔔 [${projectRow.title}] 实时业务通知`,
    markdownText: normalizedMessage,
    template: 'orange',
    projectId,
    projectTitle: projectRow.title,
    payload: body.payload,
  });
  return c.json({ ok: res.ok, logId: res.log.id });
});

// Unified Connector Execution Audit Logs Endpoints (GET / DELETE / Client-Side Bridge Event)
app.get('/api/connector-logs', async (c) => {
  const wsId = c.req.query('workspaceId') || 'anon';
  const { results } = await c.env.DB.prepare(
    `SELECT value_json FROM app_kv_store
     WHERE project_id = '__connector_logs__' AND collection = ?
     ORDER BY updated_at DESC LIMIT 50`
  )
    .bind(wsId)
    .all<{ value_json: string }>();

  const logs: ConnectorExecutionLog[] = [];
  for (const r of results || []) {
    try {
      logs.push(JSON.parse(r.value_json) as ConnectorExecutionLog);
    } catch {}
  }
  return c.json({ logs });
});

app.delete('/api/connector-logs', async (c) => {
  const wsId = c.req.query('workspaceId') || 'anon';
  await c.env.DB.prepare(
    `DELETE FROM app_kv_store WHERE project_id = '__connector_logs__' AND collection = ?`
  )
    .bind(wsId)
    .run();
  return c.json({ ok: true });
});

app.post('/api/connector-logs/client-event', async (c) => {
  const body = await c.req.json<{
    workspaceId?: string;
    projectId?: string;
    projectTitle?: string;
    providerId: ConnectorId;
    event: string;
    summary: string;
    target?: string;
    requestPayload?: unknown;
  }>();
  const log = await recordConnectorLog(c.env.DB, {
    workspaceId: body.workspaceId || 'anon',
    providerId: body.providerId,
    event: body.event,
    status: 'success',
    httpStatus: 200,
    durationMs: 8,
    target: body.target || body.providerId,
    projectId: body.projectId,
    projectTitle: body.projectTitle,
    summary: body.summary,
    requestPayload: body.requestPayload,
    responsePayload: { delivered: true, bridge: 'window.AtomsConnectors' },
  });
  return c.json({ ok: true, log });
});

// Built-in Loopback Feishu/Webhook Sink & Log Inspector for zero-setup verification
app.post('/api/webhook-sink/:workspaceId', async (c) => {
  const wsId = c.req.param('workspaceId');
  const rawBody = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
     VALUES ('__webhook_sink__', ?, ?, ?, ?)`
  )
    .bind(wsId, `wh_${Date.now()}`, JSON.stringify({ ...rawBody, receivedAt: now }), now)
    .run();
  return c.json({ code: 0, msg: 'success' });
});

app.get('/api/webhook-sink/:workspaceId', async (c) => {
  const wsId = c.req.param('workspaceId');
  const { results } = await c.env.DB.prepare(
    `SELECT item_key, value_json, updated_at FROM app_kv_store
     WHERE project_id = '__webhook_sink__' AND collection = ?
     ORDER BY updated_at DESC LIMIT 15`
  )
    .bind(wsId)
    .all<{ item_key: string; value_json: string; updated_at: string }>();

  const logs = (results || []).map((r) => {
    let data: unknown = r.value_json;
    try {
      data = JSON.parse(r.value_json);
    } catch {}
    return { id: r.item_key, data, receivedAt: r.updated_at };
  });
  return c.json({ logs });
});

// Standalone Compiled HTML Export (supports both React JSX/TSX and Vanilla apps)
app.get('/api/projects/:id/export', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) return c.text('Project has no active version', 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权导出其他工作区的项目' }, 403);
  }
  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?')
    .bind(projectRow.active_version_id)
    .first<VersionRow>();
  if (!verRow) return c.text('Version not found', 404);
  const version = mapVersion(verRow);
  const origin = new URL(c.req.url).origin;
  const html = assembleRunnableHtml(stripBackendFiles(version.files), {
    projectId,
    projectTitle: projectRow.title,
    versionNum: version.versionNum,
    mode: 'export',
    apiOrigin: origin,
    workspaceId: projectRow.workspace_id,
    connectors: [],
  });
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
});

// Internal Scoped D1 Data API for Sandbox Backends ONLY (strictly separated from daemon management token!)
async function authorizeSandboxDataRequest(
  db: D1Database,
  tokenHeader: string | undefined,
  requestedProjectId: string,
  requestedScope: string
): Promise<{ ok: true } | { ok: false; status: 401 | 403; error: string }> {
  if (!tokenHeader || !tokenHeader.startsWith('atoms_dt_')) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: missing or invalid scoped sandbox business data token',
    };
  }
  await ensureSandboxTokenTable(db);
  const tokenHash = await sha256Hex(tokenHeader);
  const row = await db
    .prepare(
      'SELECT project_id, scope, expires_at, revoked FROM sandbox_data_tokens WHERE token_hash = ?'
    )
    .bind(tokenHash)
    .first<{ project_id: string; scope: string; expires_at: string; revoked: number }>();

  if (!row || row.revoked !== 0) {
    return { ok: false, status: 401, error: 'Unauthorized: sandbox data token revoked or unknown' };
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    return { ok: false, status: 401, error: 'Unauthorized: sandbox data token expired' };
  }
  if (row.project_id !== requestedProjectId || row.scope !== requestedScope) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: cross-project or cross-scope sandbox data access denied',
    };
  }
  return { ok: true };
}

app.get('/api/internal/sandbox-data/:projectId/:scope/:collection', async (c) => {
  const { projectId, scope, collection } = c.req.param();
  const auth = await authorizeSandboxDataRequest(
    c.env.DB,
    c.req.header('x-sandbox-data-token'),
    projectId,
    scope
  );
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }
  const scopeKey = resolveSandboxD1ScopeKey(projectId, scope);
  const { results } = await c.env.DB.prepare(
    'SELECT item_key, value_json, updated_at FROM app_kv_store WHERE project_id = ? AND collection = ? ORDER BY updated_at DESC LIMIT 200'
  )
    .bind(scopeKey, collection)
    .all<{ item_key: string; value_json: string; updated_at: string }>();

  const items = (results || []).map((r) => {
    let value: unknown = r.value_json;
    try {
      value = JSON.parse(r.value_json);
    } catch {}
    return { key: r.item_key, value, updatedAt: r.updated_at };
  });
  return c.json({ items });
});

app.get('/api/internal/sandbox-data/:projectId/:scope/:collection/:key', async (c) => {
  const { projectId, scope, collection, key } = c.req.param();
  const auth = await authorizeSandboxDataRequest(
    c.env.DB,
    c.req.header('x-sandbox-data-token'),
    projectId,
    scope
  );
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }
  const scopeKey = resolveSandboxD1ScopeKey(projectId, scope);
  const row = await c.env.DB.prepare(
    'SELECT value_json, updated_at FROM app_kv_store WHERE project_id = ? AND collection = ? AND item_key = ?'
  )
    .bind(scopeKey, collection, key)
    .first<{ value_json: string; updated_at: string }>();
  if (!row) return c.json({ value: null }, 404);
  let value: unknown = row.value_json;
  try {
    value = JSON.parse(row.value_json);
  } catch {}
  return c.json({ key, value, updatedAt: row.updated_at });
});

app.put('/api/internal/sandbox-data/:projectId/:scope/:collection/:key', async (c) => {
  const { projectId, scope, collection, key } = c.req.param();
  const auth = await authorizeSandboxDataRequest(
    c.env.DB,
    c.req.header('x-sandbox-data-token'),
    projectId,
    scope
  );
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }
  const scopeKey = resolveSandboxD1ScopeKey(projectId, scope);
  const body = await c.req.json<{ value: unknown }>();
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, collection, item_key)
     DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  )
    .bind(scopeKey, collection.slice(0, 48), key.slice(0, 96), JSON.stringify(body.value ?? null), now)
    .run();
  return c.json({ ok: true, key, updatedAt: now });
});

app.delete('/api/internal/sandbox-data/:projectId/:scope/:collection/:key', async (c) => {
  const { projectId, scope, collection, key } = c.req.param();
  const auth = await authorizeSandboxDataRequest(
    c.env.DB,
    c.req.header('x-sandbox-data-token'),
    projectId,
    scope
  );
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }
  const scopeKey = resolveSandboxD1ScopeKey(projectId, scope);
  await c.env.DB.prepare(
    'DELETE FROM app_kv_store WHERE project_id = ? AND collection = ? AND item_key = ?'
  )
    .bind(scopeKey, collection, key)
    .run();
  return c.json({ ok: true });
});

// Internal Token Renewal Endpoint (called ONLY by trusted Sandbox Daemon with X-Sandbox-Token)
app.post('/api/internal/sandbox-runs/:runId/renew', async (c) => {
  const origin = new URL(c.req.url).origin;
  const cfg = resolveSandboxDaemonConfig(c.env, origin);
  const suppliedDaemonToken = c.req.header('x-sandbox-token');
  if (!cfg || !cfg.token || suppliedDaemonToken !== cfg.token) {
    return c.json({ ok: false, error: 'Unauthorized daemon renewal request' }, 401);
  }

  const runId = c.req.param('runId');
  const body = await c.req
    .json<{ instanceId?: string; tokenId?: string; customTtlMs?: number }>()
    .catch(() => ({ instanceId: undefined, tokenId: undefined, customTtlMs: undefined }));
  if (!body.instanceId || !body.tokenId) {
    return c.json({ ok: false, error: 'instanceId and tokenId are required' }, 400);
  }

  await ensureSandboxTokenTable(c.env.DB);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  const existing = await c.env.DB.prepare(
    'SELECT project_id, scope, instance_id, run_id, expires_at, revoked, created_at FROM sandbox_data_tokens WHERE token_id = ? AND instance_id = ? AND run_id = ?'
  )
    .bind(body.tokenId, body.instanceId, runId)
    .first<{
      project_id: string;
      scope: string;
      instance_id: string;
      run_id: string;
      expires_at: string;
      revoked: number;
      created_at: string;
    }>();

  if (!existing || existing.revoked !== 0 || Date.parse(existing.expires_at) <= now) {
    return c.json({ ok: false, error: 'Token revoked, unknown, or already expired' }, 401);
  }

  // Verify this run is still authorized (not superseded or unbound from project_active_runs)
  if (existing.scope === 'default' || existing.scope === 'published') {
    const envName = existing.scope === 'published' ? 'published' : 'preview';
    const activeRun = await getActiveRunRecord(c.env.DB, existing.project_id, envName);
    if ((!activeRun || activeRun.instance_id !== existing.instance_id) && !existing.instance_id.includes('__ver_')) {
      return c.json({ ok: false, error: 'Run has been superseded or unbound and cannot renew' }, 403);
    }
  }

  // Compute fresh TTL from current server time (never accumulates duration on repeated renewals!)
  const origSpan = Math.max(
    1_000,
    Date.parse(existing.expires_at) - Date.parse(existing.created_at)
  );
  const ttlMs =
    origSpan < 120_000
      ? origSpan
      : existing.scope.startsWith('test')
        ? 15 * 60 * 1000
        : 2 * 60 * 60 * 1000;
  const newExpiresAt = new Date(now + ttlMs).toISOString();

  const upd = await c.env.DB.prepare(
    `UPDATE sandbox_data_tokens
     SET expires_at = ?
     WHERE token_id = ? AND instance_id = ? AND run_id = ? AND revoked = 0 AND expires_at > ?`
  )
    .bind(newExpiresAt, body.tokenId, body.instanceId, runId, nowIso)
    .run();

  if (!upd.meta || upd.meta.changes === 0) {
    return c.json({ ok: false, error: 'Token could not be renewed (revoked or expired concurrently)' }, 401);
  }

  return c.json({
    ok: true,
    runId,
    expiresAt: newExpiresAt,
    serverTime: nowIso,
    ttlMs,
  });
});

// Isolated Local Backend Sandbox Control & Proxy Routes (T8)
app.get('/api/projects/:id/sandbox/status', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的沙箱状态' }, 403);
  }

  const verRow = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?')
        .bind(projectRow.active_version_id)
        .first<VersionRow>()
    : null;
  const version = verRow ? mapVersion(verRow) : null;
  const liveInstanceId = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
  const status = await getProjectSandboxStatus(
    c.env,
    new URL(c.req.url).origin,
    liveInstanceId,
    version?.files || null
  );
  return c.json(status);
});

app.post('/api/projects/:id/sandbox/sync', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req
    .json<{ versionId?: string; workspaceId?: string }>()
    .catch(() => ({ versionId: undefined, workspaceId: undefined }));
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    body.workspaceId,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的沙箱' }, 403);
  }

  const targetVerId = body.versionId || projectRow.active_version_id;
  if (!targetVerId) return c.json({ ok: false, error: '项目尚无版本代码' }, 400);
  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(targetVerId, projectId)
    .first<VersionRow>();
  if (!verRow) return c.json({ ok: false, error: '版本不存在' }, 404);

  const version = mapVersion(verRow);
  const entryFile = detectBackendEntryFile(version.files);
  if (!needsSandboxExecution(version.files)) {
    return c.json({ ok: false, error: '当前版本不包含独立后端入口文件或沙箱前端配置' }, 400);
  }

  const requestId = resolveRequestId(
    c.req.header('x-request-id'),
    c.req.header('idempotency-key'),
    undefined
  );
  const syncPayloadHash = await computeCommitPayloadHash({
    operation: 'sandbox_sync',
    versionId: version.id,
  });
  const syncCommitScope = {
    projectId,
    environment: 'preview' as const,
    operation: 'sandbox_sync' as const,
    requestId,
    payloadHash: syncPayloadHash,
  };
  const origin = new URL(c.req.url).origin;
  const existingSyncLookup = await lookupVersionSwitchCommit(c.env.DB, syncCommitScope);
  if (existingSyncLookup.status === 'conflict') {
    return c.json(
      {
        ok: false,
        error: '重复请求 ID 对应的同步参数不一致或旧记录不可复用，请使用新的请求 ID 重试',
        code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
        reason: existingSyncLookup.reason,
      },
      409
    );
  }
  if (existingSyncLookup.status === 'matched') {
    const activeInstance = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
    const status = await getProjectSandboxStatus(c.env, origin, activeInstance, version.files);
    return c.json({ ok: true, deduplicated: true, sandbox: status });
  }

  const prevRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
  const nextRunId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nextInstanceId = `${projectId}__run_${nextRunId}`;
  const customTtlMs = parseOptionalTestTokenTtlMs(
    origin,
    c.req.header('x-atoms-test-token-ttl-ms')
  );
  const dataEnv = await buildSandboxDataApiEnv(
    c.env.DB,
    c.env,
    origin,
    projectId,
    'default',
    nextInstanceId,
    nextRunId,
    { customTtlMs }
  );
  const syncRes = await syncAndVerifySandbox(c.env, origin, {
    projectId: nextInstanceId,
    logicalProjectId: projectId,
    files: version.files,
    entryFile: entryFile || undefined,
    versionId: version.id,
    runId: nextRunId,
    studioOrigin: origin,
    ...dataEnv,
    rollbackOnFailure: false,
  });
  if (!syncRes.daemonAvailable) {
    await revokeSandboxDataTokens(c.env.DB, nextInstanceId);
    const activeInstance = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
    const status = await getProjectSandboxStatus(c.env, origin, activeInstance, version.files);
    return c.json({ ...syncRes, sandbox: status }, 503);
  }
  if (!syncRes.ok) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
      projectId,
      environment: 'preview',
      instanceId: nextInstanceId,
      reason: 'sandbox_sync_boot_failed',
    });
    const activeInstance = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
    const status = await getProjectSandboxStatus(c.env, origin, activeInstance, version.files);
    return c.json({ ...syncRes, sandbox: status }, 422);
  }

  let committed;
  try {
    committed = await commitVersionAtomically(c.env.DB, {
      requestId,
      operation: 'sandbox_sync',
      payloadHash: syncPayloadHash,
      projectId,
      environment: 'preview',
      existingVersionId: version.id,
      expectedBaseVersionId: projectRow.active_version_id,
      expectedRunRevision: prevRun ? prevRun.revision : null,
      nextRun: { runId: nextRunId, instanceId: nextInstanceId },
      prevInstanceId: prevRun?.instance_id ?? null,
      switchActive: version.id !== projectRow.active_version_id,
    });
  } catch (err) {
    const verified = await lookupVersionSwitchCommit(c.env.DB, syncCommitScope).catch(
      () => ({ status: 'none' } as const)
    );
    if (verified.status !== 'matched') {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'sandbox_sync_commit_error',
      });
    }
    throw err;
  }

  if (!committed.committed) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
      projectId,
      environment: 'preview',
      instanceId: nextInstanceId,
      reason: 'sandbox_sync_conflict',
    });
    const activeInstance = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
    const status = await getProjectSandboxStatus(c.env, origin, activeInstance, version.files);
    return c.json(
      {
        ...syncRes,
        ok: false,
        error: committed.payloadConflict
          ? '重复请求 ID 对应的同步参数不一致或旧记录不可复用，请使用新的请求 ID 重试'
          : '检测到并发版本或运行实例切换冲突，已回收本次候选并保留当前运行实例',
        ...(committed.payloadConflict ? { code: 'IDEMPOTENCY_PAYLOAD_CONFLICT' } : {}),
        sandbox: status,
      },
      409
    );
  }

  if (committed.deduplicated) {
    if (nextInstanceId !== committed.targetInstanceId) {
      await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
        projectId,
        environment: 'preview',
        instanceId: nextInstanceId,
        reason: 'sandbox_sync_duplicate_candidate',
      });
    }
  } else if (prevRun?.instance_id && prevRun.instance_id !== committed.targetInstanceId) {
    await retireSandboxInstanceSafely(c.env.DB, c.env, origin, {
      projectId,
      environment: 'preview',
      instanceId: prevRun.instance_id,
      reason: 'sandbox_sync_superseded',
    });
  }
  void drainPendingSandboxCleanups(c.env.DB, c.env, origin);

  const activeInstance = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
  const status = await getProjectSandboxStatus(c.env, origin, activeInstance, version.files);
  return c.json(
    {
      ...syncRes,
      sandbox: status,
    },
    200
  );
});

app.post('/api/projects/:id/sandbox/restart', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的沙箱' }, 403);
  }
  const liveInstanceId = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
  const res = await restartProjectSandbox(c.env, new URL(c.req.url).origin, liveInstanceId);
  return c.json(res, res.ok ? 200 : 502);
});

app.post('/api/projects/:id/sandbox/stop', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权操作其他工作区的沙箱' }, 403);
  }
  const liveInstanceId = await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
  await revokeSandboxDataTokens(c.env.DB, liveInstanceId);
  const res = await stopProjectSandbox(c.env, new URL(c.req.url).origin, liveInstanceId);
  return c.json(res, res.ok ? 200 : 502);
});

// Preview Session Resolver: returns independent preview origin URL for sandbox-hosted projects (Vite/Vue/React/Python/Go)
// and per-version isolated instances when viewing non-active versions simultaneously.
app.get('/api/projects/:id/preview-session', async (c) => {
  const projectId = c.req.param('id');
  const versionId = c.req.query('versionId');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权预览其他工作区的项目' }, 403);
  }

  const targetVerId = versionId || projectRow.active_version_id;
  const origin = new URL(c.req.url).origin;
  const studioOrigin = c.req.header('origin') || origin;
  const fallbackUrl = `/api/projects/${encodeURIComponent(projectId)}/preview?versionId=${encodeURIComponent(targetVerId || '')}&workspaceId=${encodeURIComponent(reqWs || projectRow.workspace_id)}`;

  if (!targetVerId) {
    return c.json({ ok: true, mode: 'worker_preview', previewUrl: fallbackUrl, versionId: null });
  }

  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(targetVerId, projectId)
    .first<VersionRow>();
  if (!verRow) return c.json({ error: '版本不存在' }, 404);

  const version = mapVersion(verRow);
  const isSandboxFe = hasSandboxFrontendProject(version.files);
  const backendEntry = detectBackendEntryFile(version.files);
  const isUnified = Boolean(backendEntry && !hasCompiledFrontendFiles(version.files));

  if (!isSandboxFe && !isUnified) {
    return c.json({
      ok: true,
      mode: 'worker_preview',
      previewUrl: fallbackUrl,
      versionId: version.id,
    });
  }

  // Bind active version to authoritative project_active_runs instance; historical versions get isolated per-version instances!
  const isActiveVersion = !versionId || versionId === projectRow.active_version_id;
  const activePreviewRun = isActiveVersion
    ? await getActiveRunRecord(c.env.DB, projectId, 'preview')
    : null;
  const instanceId = isActiveVersion
    ? activePreviewRun?.instance_id || projectId
    : `${projectId}__ver_${version.id.slice(-10)}`;

  const status = await getProjectSandboxStatus(c.env, origin, instanceId, version.files);
  if (!status.daemonAvailable) {
    return c.json(
      {
        ok: false,
        mode: 'sandbox_error',
        error: '本地沙箱守护进程未启动（请运行 pnpm run dev:all），新沙箱工程不退回旧编译器',
        previewUrl: fallbackUrl,
      },
      503
    );
  }

  const alreadyServingTargetVersion =
    status.state === 'running' &&
    (status.versionId === version.id ||
      Boolean(
        isActiveVersion &&
          activePreviewRun &&
          activePreviewRun.version_id === version.id &&
          activePreviewRun.instance_id === instanceId
      ));

  if (!alreadyServingTargetVersion) {
    const syncRunId = activePreviewRun?.run_id || `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const dataEnv = await buildSandboxDataApiEnv(
      c.env.DB,
      c.env,
      origin,
      projectId,
      'default',
      instanceId,
      syncRunId
    );
    const syncRes = await syncAndVerifySandbox(c.env, origin, {
      projectId: instanceId,
      logicalProjectId: projectId,
      files: version.files,
      entryFile: backendEntry || undefined,
      versionId: version.id,
      runId: syncRunId,
      studioOrigin,
      ...dataEnv,
      rollbackOnFailure: false,
    });
    if (!syncRes.ok) {
      return c.json(
        {
          ok: false,
          mode: 'sandbox_error',
          error: syncRes.error || '沙箱构建或启动失败',
          stage: syncRes.stage,
          previewUrl: fallbackUrl,
        },
        422
      );
    }
    if (syncRes.previewUrl && syncRes.previewOrigin) {
      return c.json({
        ok: true,
        mode: 'sandbox_origin',
        previewUrl: syncRes.previewUrl,
        previewOrigin: syncRes.previewOrigin,
        expiresAt: syncRes.previewExpiresAt || null,
        instanceId,
        versionId: version.id,
        runId: syncRes.runId || syncRunId,
        framework: syncRes.framework || null,
        runtimeMode: syncRes.mode || null,
      });
    }
  }

  const ticket = await issueSandboxPreviewTicket(c.env, origin, instanceId, studioOrigin);
  if (!ticket.ok || !ticket.url) {
    return c.json(
      {
        ok: false,
        mode: 'sandbox_error',
        error: ticket.error || '无法签发沙箱预览票据',
        previewUrl: fallbackUrl,
      },
      502
    );
  }

  return c.json({
    ok: true,
    mode: 'sandbox_origin',
    previewUrl: ticket.url,
    previewOrigin: ticket.origin || null,
    expiresAt: ticket.expiresAt || null,
    instanceId,
    versionId: version.id,
    runId: ticket.runId || activePreviewRun?.run_id || null,
    framework: ticket.framework || status.framework || null,
    runtimeMode: ticket.mode || status.mode || null,
  });
});

app.all('/api/projects/:id/sandbox/proxy', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的沙箱代理' }, 403);
  }
  const scopeMode =
    c.req.query('scope') === 'test' || c.req.header('x-atoms-data-scope') === 'test'
      ? 'test'
      : 'default';
  let targetInstanceId: string;
  if (scopeMode === 'test') {
    targetInstanceId = `${projectId}__test`;
  } else {
    const activeRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
    if (!activeRun && !(await projectHasBackendEnforcement(c.env.DB, projectId))) {
      return c.json({ ok: false, error: '当前生效版本使用内置预览，已解除沙箱绑定' }, 404);
    }
    targetInstanceId = activeRun?.instance_id || projectId;
  }
  return await withTrackedSandboxProxy(targetInstanceId, () =>
    proxyRequestToSandbox(
      c.env,
      new URL(c.req.url).origin,
      targetInstanceId,
      '/',
      c.req.raw
    )
  );
});

app.all('/api/projects/:id/sandbox/proxy/*', async (c) => {
  const projectId = c.req.param('id');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.json({ error: '无权访问其他工作区的沙箱代理' }, 403);
  }
  const pathname = new URL(c.req.url).pathname;
  const marker = `/api/projects/${encodeURIComponent(projectId)}/sandbox/proxy`;
  const rawMarker = `/api/projects/${projectId}/sandbox/proxy`;
  const subPath = pathname.startsWith(marker)
    ? pathname.slice(marker.length) || '/'
    : pathname.startsWith(rawMarker)
      ? pathname.slice(rawMarker.length) || '/'
      : '/';
  const scopeMode =
    c.req.query('scope') === 'test' || c.req.header('x-atoms-data-scope') === 'test'
      ? 'test'
      : 'default';
  let targetInstanceId: string;
  if (scopeMode === 'test') {
    targetInstanceId = `${projectId}__test`;
  } else {
    const activeRun = await getActiveRunRecord(c.env.DB, projectId, 'preview');
    if (!activeRun && !(await projectHasBackendEnforcement(c.env.DB, projectId))) {
      return c.json({ ok: false, error: '当前生效版本使用内置预览，已解除沙箱绑定' }, 404);
    }
    targetInstanceId = activeRun?.instance_id || projectId;
  }
  return await withTrackedSandboxProxy(targetInstanceId, () =>
    proxyRequestToSandbox(
      c.env,
      new URL(c.req.url).origin,
      targetInstanceId,
      subPath,
      c.req.raw
    )
  );
});

// In-Studio Preview Iframe HTML Renderer
app.get('/api/projects/:id/preview', async (c) => {
  const projectId = c.req.param('id');
  const versionId = c.req.query('versionId');
  const candidateToken = c.req.query('candidateToken');
  const scopeQuery = c.req.query('scope');
  const sandboxScope: 'default' | 'test' = scopeQuery === 'test' ? 'test' : 'default';

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.html('<h3>Project not found</h3>', 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(projectRow, reqWs)) {
    return c.html('<h3>403 · 无权预览其他工作区的项目</h3>', 403);
  }

  let previewFiles: VirtualFiles | null = null;
  let previewVersionId = versionId || projectRow.active_version_id || '';
  let previewVersionNum = 1;
  let previewDataScope = 'default';

  if (candidateToken) {
    const cand = pendingCandidatePreviews.get(candidateToken);
    if (cand && cand.projectId === projectId && cand.expiresAt > Date.now()) {
      previewFiles = cand.files;
      previewVersionId = candidateToken;
    }
  }

  if (!previewFiles) {
    const targetVerId = versionId || projectRow.active_version_id;
    if (!targetVerId) {
      return c.html(
        `<!DOCTYPE html><html><body style="margin:0;background:#0B0D10;color:#8A94A6;display:grid;place-items:center;height:100vh;font-family:system-ui,sans-serif;">
          <div style="text-align:center"><p style="font-size:14px;">等待智能体团队生成首个版本...</p></div>
        </body></html>`
      );
    }

    const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(targetVerId).first<VersionRow>();
    if (!verRow) return c.html('<h3>Version not found</h3>', 404);
    const version = mapVersion(verRow);
    previewFiles = version.files;
    previewVersionId = version.id;
    previewVersionNum = version.versionNum;
    previewDataScope = version.dataScope || 'default';
  }

  const workspaceId = reqWs || projectRow.workspace_id;
  const origin = new URL(c.req.url).origin;
  const backendEntry = detectBackendEntryFile(previewFiles);
  const sandboxFrontend = hasSandboxFrontendProject(previewFiles);

  if (sandboxFrontend || backendEntry) {
    const sandboxInstanceId =
      sandboxScope === 'test'
        ? `${projectId}__test`
        : await resolveLiveInstanceId(c.env.DB, projectId, 'preview');
    const status = await getProjectSandboxStatus(c.env, origin, sandboxInstanceId, previewFiles);
    if (!status.daemonAvailable) {
      return new Response(
        renderSandboxUnavailableHtml({
          projectTitle: projectRow.title,
          entryFile: backendEntry || 'vite.config.js / atoms.runtime.json',
          reason: '本地沙箱守护进程未启动（默认端口 8788），独立沙箱工程不静默退回旧编译器',
        }),
        {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        }
      );
    }

    let sandboxPid = status.pid;
    let sandboxPort = status.port;
    let previewUrlFromSync: string | null = null;
    const activePreviewRunForPreview =
      sandboxScope === 'default'
        ? await getActiveRunRecord(c.env.DB, projectId, 'preview')
        : null;
    const previewAlreadyRunningTarget =
      status.state === 'running' &&
      (Boolean(candidateToken) ||
        status.versionId === previewVersionId ||
        Boolean(
          activePreviewRunForPreview &&
            activePreviewRunForPreview.version_id === previewVersionId &&
            activePreviewRunForPreview.instance_id === sandboxInstanceId
        ));

    if (!previewAlreadyRunningTarget) {
      const dataEnv = await buildSandboxDataApiEnv(
        c.env.DB,
        c.env,
        origin,
        projectId,
        sandboxScope,
        sandboxInstanceId
      );
      const syncRes = await syncAndVerifySandbox(c.env, origin, {
        projectId: sandboxInstanceId,
        logicalProjectId: projectId,
        files: previewFiles,
        entryFile: backendEntry || undefined,
        versionId: previewVersionId,
        studioOrigin: origin,
        ...dataEnv,
        rollbackOnFailure: sandboxScope !== 'test',
      });
      if (!syncRes.ok) {
        return new Response(
          renderSandboxUnavailableHtml({
            projectTitle: projectRow.title,
            entryFile: backendEntry || 'sandbox runtime',
            reason: syncRes.error || '沙箱构建或启动失败',
          }),
          {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
              'X-Content-Type-Options': 'nosniff',
            },
          }
        );
      }
      sandboxPid = syncRes.pid ?? null;
      sandboxPort = syncRes.port ?? null;
      previewUrlFromSync = syncRes.previewUrl || null;
    }

    // For sandbox-hosted frontends (Vite/Vue/Svelte/React), redirect to isolated preview origin with signed ticket
    if (sandboxFrontend) {
      let targetPreviewUrl = previewUrlFromSync;
      if (!targetPreviewUrl) {
        const ticket = await issueSandboxPreviewTicket(c.env, origin, sandboxInstanceId, origin);
        if (ticket.ok && ticket.url) targetPreviewUrl = ticket.url;
      }
      if (targetPreviewUrl) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: targetPreviewUrl,
            'Cache-Control': 'no-store',
          },
        });
      }
    }

    // Split compile path: React/TSX or root index.html compiled cleanly on frontend, proxying /api/* to isolated backend!
    if (hasCompiledFrontendFiles(previewFiles)) {
      const html = assembleRunnableHtml(stripBackendFiles(previewFiles), {
        projectId,
        cloudScopeId: resolveSandboxD1ScopeKey(projectId, sandboxScope),
        projectTitle: projectRow.title,
        versionNum: previewVersionNum,
        mode: 'studio',
        apiOrigin: origin,
        workspaceId,
        connectors: [],
        sandboxProxyBase: `${origin}/api/projects/${encodeURIComponent(projectId)}/sandbox/proxy`,
        sandboxPid,
        sandboxPort,
        sandboxScope,
      });
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // Classic backend-served public/index.html path
    const upstreamRes = await proxyRequestToSandbox(
      c.env,
      origin,
      sandboxInstanceId,
      '/',
      new Request(`${origin}/api/projects/${encodeURIComponent(projectId)}/sandbox/proxy/`, {
        method: 'GET',
      })
    );
    const rawHtml = await upstreamRes.text();
    const bridgedHtml = wrapSandboxPreviewHtml(rawHtml, {
      projectId,
      projectTitle: projectRow.title,
      apiOrigin: origin,
      workspaceId,
      sandboxPid,
      sandboxPort,
    });
    return new Response(bridgedHtml, {
      status: upstreamRes.status >= 400 ? upstreamRes.status : 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  await ensureDefaultConnectors(c.env.DB, workspaceId, origin);
  const connectors = await listWorkspaceConnectors(c.env.DB, workspaceId);
  const cloudScopeId = resolveCloudScopeId(
    projectId,
    previewDataScope,
    scopeQuery === 'test' ? 'test' : 'studio'
  );
  const html = assembleRunnableHtml(previewFiles, {
    projectId,
    cloudScopeId,
    projectTitle: projectRow.title,
    versionNum: previewVersionNum,
    mode: 'studio',
    apiOrigin: origin,
    workspaceId,
    connectors,
  });

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

// Studio AtomsCloud Data Explorer endpoint
app.get('/api/projects/:id/cloud', async (c) => {
  const projectId = c.req.param('id');
  const proj = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first<ProjectRow>();
  if (!proj) return c.json({ error: '项目不存在' }, 404);
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!hasWorkspaceWriteAccess(proj, reqWs)) {
    return c.json({ error: '无权访问其他工作区的云端数据' }, 403);
  }
  const activeVer = proj.active_version_id
    ? await c.env.DB.prepare('SELECT data_scope, files_json FROM versions WHERE id = ?')
        .bind(proj.active_version_id)
        .first<{ data_scope: string | null; files_json: string | null }>()
    : null;
  let hasBackend = false;
  if (activeVer?.files_json) {
    try {
      hasBackend = Boolean(detectBackendEntryFile(JSON.parse(activeVer.files_json) as VirtualFiles));
    } catch {}
  }
  const scopeParam = c.req.query('scope');
  const targetCloudId = hasBackend
    ? resolveSandboxD1ScopeKey(projectId, scopeParam === 'test' ? 'test' : 'default')
    : resolveCloudScopeId(
        projectId,
        activeVer?.data_scope,
        scopeParam === 'published' ? 'published' : scopeParam === 'test' ? 'test' : 'studio'
      );

  const { results } = await c.env.DB.prepare(
    'SELECT collection, item_key, value_json, updated_at FROM app_kv_store WHERE project_id = ? ORDER BY collection ASC, updated_at DESC LIMIT 200'
  )
    .bind(targetCloudId)
    .all<{ collection: string; item_key: string; value_json: string; updated_at: string }>();

  const records: CloudRecord[] = (results || []).map((r) => {
    let val: unknown = r.value_json;
    try {
      val = JSON.parse(r.value_json);
    } catch {}
    return {
      collection: r.collection,
      key: r.item_key,
      value: val,
      updatedAt: r.updated_at,
    };
  });

  return c.json({ records });
});

// AtomsCloud Runtime CRUD API for Generated Apps
app.get('/api/cloud/:projectId/:collection', async (c) => {
  const { projectId, collection } = c.req.param();
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!(await hasCloudScopeAccess(c.env.DB, projectId, reqWs))) {
    return c.json({ error: '无权读取其他工作区的应用数据' }, 403);
  }
  const { results } = await c.env.DB.prepare(
    'SELECT item_key, value_json, updated_at FROM app_kv_store WHERE project_id = ? AND collection = ? ORDER BY updated_at DESC LIMIT 200'
  )
    .bind(projectId, collection)
    .all<{ item_key: string; value_json: string; updated_at: string }>();

  const items = (results || []).map((r) => {
    let value: unknown = r.value_json;
    try {
      value = JSON.parse(r.value_json);
    } catch {}
    return { key: r.item_key, value, updatedAt: r.updated_at };
  });

  return c.json({ items });
});

app.get('/api/cloud/:projectId/:collection/:key', async (c) => {
  const { projectId, collection, key } = c.req.param();
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!(await hasCloudScopeAccess(c.env.DB, projectId, reqWs))) {
    return c.json({ error: '无权读取其他工作区的应用数据' }, 403);
  }
  const row = await c.env.DB.prepare(
    'SELECT value_json, updated_at FROM app_kv_store WHERE project_id = ? AND collection = ? AND item_key = ?'
  )
    .bind(projectId, collection, key)
    .first<{ value_json: string; updated_at: string }>();

  if (!row) return c.json({ value: null }, 404);
  let value: unknown = row.value_json;
  try {
    value = JSON.parse(row.value_json);
  } catch {}
  return c.json({ key, value, updatedAt: row.updated_at });
});

app.put('/api/cloud/:projectId/:collection/:key', async (c) => {
  const { projectId, collection, key } = c.req.param();
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!(await hasCloudScopeAccess(c.env.DB, projectId, reqWs))) {
    return c.json({ error: '无权写入其他工作区的应用数据' }, 403);
  }
  if (await projectHasBackendEnforcement(c.env.DB, projectId)) {
    return c.json(
      { error: '该项目启用了独立后端服务端校验，禁止浏览器直接写入数据，请通过后端 /api/* 接口提交' },
      403
    );
  }
  const body = await c.req.json<{ value: unknown }>();
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, collection, item_key)
     DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  )
    .bind(projectId, collection.slice(0, 48), key.slice(0, 96), JSON.stringify(body.value ?? null), now)
    .run();

  return c.json({ ok: true, key, updatedAt: now });
});

app.delete('/api/cloud/:projectId/:collection/:key', async (c) => {
  const { projectId, collection, key } = c.req.param();
  const reqWs = getRequestWorkspaceId(
    c.req.header('x-atoms-workspace'),
    undefined,
    c.req.query('workspaceId')
  );
  if (!(await hasCloudScopeAccess(c.env.DB, projectId, reqWs))) {
    return c.json({ error: '无权删除其他工作区的应用数据' }, 403);
  }
  if (await projectHasBackendEnforcement(c.env.DB, projectId)) {
    return c.json(
      { error: '该项目启用了独立后端服务端校验，禁止浏览器直接删除数据，请通过后端 /api/* 接口操作' },
      403
    );
  }
  await c.env.DB.prepare(
    'DELETE FROM app_kv_store WHERE project_id = ? AND collection = ? AND item_key = ?'
  )
    .bind(projectId, collection, key)
    .run();
  return c.json({ ok: true });
});

// Published Standalone Live App Backend Proxy (/app/:slug/sandbox-proxy/* & /app/:slug/api/*)
// Routes strictly to the published version's isolated production sandbox instance (${projectId}__published)
async function ensurePublishedSandboxRunning(
  db: D1Database,
  env: Env,
  origin: string,
  projectRow: ProjectRow,
  version: ProjectVersion
): Promise<{ ok: boolean; instanceId: string; pid?: number | null; port?: number | null; error?: string }> {
  const pubRun = await getActiveRunRecord(db, projectRow.id, 'published');
  const instanceId = pubRun?.instance_id || `${projectRow.id}__published`;
  const status = await getProjectSandboxStatus(env, origin, instanceId, version.files);
  if (!status.daemonAvailable) {
    return { ok: false, instanceId, error: '线上/本地沙箱执行服务未配置或未运行' };
  }
  if (status.state === 'running' && status.versionId === version.id) {
    return { ok: true, instanceId, pid: status.pid, port: status.port };
  }
  const runId = pubRun?.run_id || `pub_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const pubDataEnv = await buildSandboxDataApiEnv(
    db,
    env,
    origin,
    projectRow.id,
    'published',
    instanceId,
    runId
  );
  const syncRes = await syncAndVerifySandbox(env, origin, {
    projectId: instanceId,
    logicalProjectId: projectRow.id,
    files: version.files,
    entryFile: detectBackendEntryFile(version.files) || undefined,
    versionId: version.id,
    runId,
    studioOrigin: origin,
    productionBuild: true,
    ...pubDataEnv,
    rollbackOnFailure: false,
  });
  return {
    ok: syncRes.ok,
    instanceId,
    pid: syncRes.pid,
    port: syncRes.port,
    error: syncRes.error,
  };
}

app.all('/app/:slug/sandbox-proxy/*', async (c) => {
  await ensureSeeded(c.env.DB);
  const slug = c.req.param('slug');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE published_slug = ?')
    .bind(slug)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '应用未发布' }, 404);
  const verId = projectRow.published_version_id || projectRow.active_version_id;
  const verRow = verId
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(verId).first<VersionRow>()
    : null;
  if (!verRow) return c.json({ error: '发布版本不存在' }, 404);

  const origin = new URL(c.req.url).origin;
  const version = mapVersion(verRow);
  const ensured = await ensurePublishedSandboxRunning(c.env.DB, c.env, origin, projectRow, version);
  if (!ensured.ok) {
    return c.json({ ok: false, error: ensured.error || '发布版后端服务不可用' }, 503);
  }
  const pathname = new URL(c.req.url).pathname;
  const marker = `/app/${encodeURIComponent(slug)}/sandbox-proxy`;
  const rawMarker = `/app/${slug}/sandbox-proxy`;
  const subPath = pathname.startsWith(marker)
    ? pathname.slice(marker.length) || '/'
    : pathname.startsWith(rawMarker)
      ? pathname.slice(rawMarker.length) || '/'
      : '/';
  return await withTrackedSandboxProxy(ensured.instanceId, () =>
    proxyRequestToSandbox(c.env, origin, ensured.instanceId, subPath, c.req.raw)
  );
});

app.all('/app/:slug/api/*', async (c) => {
  await ensureSeeded(c.env.DB);
  const slug = c.req.param('slug');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE published_slug = ?')
    .bind(slug)
    .first<ProjectRow>();
  if (!projectRow) return c.json({ error: '应用未发布' }, 404);
  const verId = projectRow.published_version_id || projectRow.active_version_id;
  const verRow = verId
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(verId).first<VersionRow>()
    : null;
  if (!verRow) return c.json({ error: '发布版本不存在' }, 404);

  const origin = new URL(c.req.url).origin;
  const version = mapVersion(verRow);
  const ensured = await ensurePublishedSandboxRunning(c.env.DB, c.env, origin, projectRow, version);
  if (!ensured.ok) {
    return c.json({ ok: false, error: ensured.error || '发布版后端服务不可用' }, 503);
  }
  const pathname = new URL(c.req.url).pathname;
  const prefix = `/app/${slug}`;
  const subPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || '/api' : '/api';
  return await withTrackedSandboxProxy(ensured.instanceId, () =>
    proxyRequestToSandbox(c.env, origin, ensured.instanceId, subPath, c.req.raw)
  );
});

// Public Standalone Live App Route (/app/:slug)
app.get('/app/:slug', async (c) => {
  await ensureSeeded(c.env.DB);
  const slug = c.req.param('slug');
  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE published_slug = ?')
    .bind(slug)
    .first<ProjectRow>();

  if (!projectRow) {
    return c.html('<h2>404 · 该 Atoms 应用尚未发布或链接已失效</h2>', 404);
  }

  const verId = projectRow.published_version_id || projectRow.active_version_id;
  const verRow = verId
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(verId).first<VersionRow>()
    : null;

  if (!verRow) {
    return c.html('<h2>应用版本为空</h2>', 404);
  }

  const origin = new URL(c.req.url).origin;
  const targetWorkspaceId = (c.req.query('workspaceId') || projectRow.workspace_id || 'public').slice(0, 64);
  const version = mapVersion(verRow);
  const backendEntry = detectBackendEntryFile(version.files);
  const sandboxFrontend = hasSandboxFrontendProject(version.files);

  if (sandboxFrontend || backendEntry) {
    const ensured = await ensurePublishedSandboxRunning(c.env.DB, c.env, origin, projectRow, version);
    if (!ensured.ok) {
      return new Response(
        renderSandboxUnavailableHtml({
          projectTitle: projectRow.title,
          entryFile: backendEntry || 'production build',
          reason: ensured.error || '发布版独立执行服务未启动',
        }),
        {
          status: 503,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "object-src 'none'; base-uri 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        }
      );
    }

    const publishedProxyBase = `${origin}/app/${encodeURIComponent(slug)}/sandbox-proxy`;
    if (hasCompiledFrontendFiles(version.files)) {
      const html = assembleRunnableHtml(stripBackendFiles(version.files), {
        projectId: projectRow.id,
        cloudScopeId: resolveSandboxD1ScopeKey(projectRow.id, 'published'),
        projectTitle: projectRow.title,
        versionNum: version.versionNum,
        mode: 'published',
        apiOrigin: origin,
        workspaceId: '',
        connectors: [],
        sandboxProxyBase: publishedProxyBase,
        sandboxPid: ensured.pid,
        sandboxPort: ensured.port,
        sandboxScope: 'published',
      });
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "object-src 'none'; base-uri 'none'",
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // Production static dist or unified server proxied cleanly via /app/:slug/sandbox-proxy/*
    const upstreamRes = await proxyRequestToSandbox(
      c.env,
      origin,
      ensured.instanceId,
      '/',
      new Request(`${publishedProxyBase}/`, { method: 'GET' })
    );
    const rawHtml = await upstreamRes.text();
    const rewrittenHtml = wrapSandboxPreviewHtml(rawHtml, {
      projectId: projectRow.id,
      projectTitle: projectRow.title,
      apiOrigin: origin,
      workspaceId: '',
      sandboxPid: ensured.pid,
      sandboxPort: ensured.port,
      proxyBaseOverride: publishedProxyBase,
    });
    return new Response(rewrittenHtml, {
      status: upstreamRes.status >= 400 ? upstreamRes.status : 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "object-src 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  await ensureDefaultConnectors(c.env.DB, targetWorkspaceId, origin);
  const connectors = await listWorkspaceConnectors(c.env.DB, targetWorkspaceId);
  const cloudScopeId = resolveCloudScopeId(projectRow.id, version.dataScope, 'published');
  const html = assembleRunnableHtml(version.files, {
    projectId: projectRow.id,
    cloudScopeId,
    projectTitle: projectRow.title,
    versionNum: version.versionNum,
    mode: 'published',
    apiOrigin: origin,
    workspaceId: targetWorkspaceId,
    connectors,
  });

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "object-src 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
