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
  createOrGetBuildRun,
  getBuildRun,
  listProjectRuns,
  redactForLog,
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
      'Authorization',
      'Accept',
    ],
  })
);

const pendingCandidatePreviews = new Map<
  string,
  { projectId: string; files: VirtualFiles; workspaceId: string; title: string; expiresAt: number }
>();

function buildSandboxDataApiEnv(
  env: Env,
  origin: string,
  projectId: string,
  scope: 'default' | 'test' = 'default'
): { dataApiUrl?: string; dataApiToken?: string; dataScope: string } {
  const cfg = resolveSandboxDaemonConfig(env, origin);
  if (!cfg) return { dataScope: scope };
  const cleanOrigin = origin.replace(/\/+$/, '');
  return {
    dataApiUrl: `${cleanOrigin}/api/internal/sandbox-data/${encodeURIComponent(projectId)}/${scope}`,
    dataApiToken: cfg.token,
    dataScope: scope,
  };
}

function resolveSandboxD1ScopeKey(projectId: string, scope: string): string {
  const safeScope = scope === 'test' ? 'test' : 'default';
  return `${projectId}__scope_sandbox_${safeScope}`;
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

  await destroyProjectSandbox(c.env, new URL(c.req.url).origin, id);
  await destroyProjectSandbox(c.env, new URL(c.req.url).origin, `${id}__test`);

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
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?')
        .bind(run.resultVersionId)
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
    return c.json({ error: '无权操作其他工作区的项目' }, 403);
  }
  const ctrl = activeRunControllers.get(projectId);
  if (ctrl) {
    ctrl.abort(new Error('生成已由用户手动停止'));
    activeRunControllers.delete(projectId);
  }
  await destroyProjectSandbox(c.env, new URL(c.req.url).origin, `${projectId}__test`);
  return c.json({ ok: true, stopped: Boolean(ctrl) });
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
          if (buildRun.resultVersionId) {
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
  activeRunControllers.set(projectId, abortController);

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

            const committedA = await commitVersionAtomically(c.env.DB, {
              projectId,
              expectedBaseVersionId: buildRun.baseVersionId,
              label: `[方案 A] ${activePlan.versionLabel}`,
              summary: resA.value.out.summary,
              blueprint: activePlan.blueprint,
              files: resA.value.out.files,
              dataScope: 'default',
              isDraft: false,
              nextTitle,
              nextTagline,
              modelId: preferredModel,
              switchActive: true,
              statusAfter: 'building',
            });

            const committedB = await commitVersionAtomically(c.env.DB, {
              runId: buildRun.id,
              projectId,
              expectedBaseVersionId: committedA.versionId,
              label: `[方案 B] ${activePlan.versionLabel}`,
              summary: resB.value.out.summary,
              blueprint: activePlan.blueprint,
              files: resB.value.out.files,
              dataScope: 'race_b',
              isDraft: false,
              nextTitle,
              nextTagline,
              modelId: preferredModel,
              switchActive: false,
              statusAfter: 'ready',
            });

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
          const committedSurvivor = await commitVersionAtomically(c.env.DB, {
            runId: buildRun.id,
            projectId,
            expectedBaseVersionId: buildRun.baseVersionId,
            label: activePlan.versionLabel,
            summary: survivor.summary,
            blueprint: activePlan.blueprint,
            files: survivor.files,
            dataScope: 'default',
            isDraft: !survivor.passedVerification,
            modelId: preferredModel,
            switchActive: survivor.passedVerification,
            statusAfter: 'ready',
          });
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

        const requestOrigin = new URL(c.req.url).origin;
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
            await sendEvent({
              type: 'agent_stage',
              agentId: 'alex',
              statusText: `🐳 正在独立后端沙箱中执行语法检查与健康启动 (${entryFile})...`,
              toolCard: {
                id: crypto.randomUUID(),
                tool: 'sandbox_boot',
                label: 'Build & Boot Isolated Backend Sandbox',
                target: entryFile,
                status: 'running',
              },
            });
            const dataEnv = buildSandboxDataApiEnv(c.env, requestOrigin, projectId, 'default');
            return await syncAndVerifySandbox(c.env, requestOrigin, {
              projectId,
              files: candidateFiles,
              entryFile,
              runId: buildRun.id,
              ...dataEnv,
              rollbackOnFailure: true,
            });
          },
          onBrowserVerify: async (candidateFiles, entryFile) => {
            if (!entryFile) {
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
              statusText: '🧪 正在无头浏览器中基于隔离测试数据验证页面交互与后端接口...',
            });

            const testInstanceId = `${projectId}__test`;
            const candidateToken = `cand_${crypto.randomUUID().replace(/-/g, '')}`;
            const testDataEnv = buildSandboxDataApiEnv(c.env, requestOrigin, projectId, 'test');

            try {
              const testSync = await syncAndVerifySandbox(c.env, requestOrigin, {
                projectId: testInstanceId,
                files: candidateFiles,
                entryFile,
                runId: buildRun.id,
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
              await destroyProjectSandbox(c.env, requestOrigin, testInstanceId);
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

        // Atomic Version Commit (T2 + T3: version row + project active switch + build_runs completed in one D1 batch)
        const nextTitle = !isIteration ? activePlan.projectTitle : projectRow.title;
        const nextTagline = activePlan.tagline || projectRow.tagline;
        const committed = await commitVersionAtomically(c.env.DB, {
          runId: buildRun.id,
          projectId,
          expectedBaseVersionId: buildRun.baseVersionId,
          label: activePlan.versionLabel,
          summary: eng.summary,
          blueprint: activePlan.blueprint,
          files: eng.files,
          dataScope: 'default',
          isDraft: false,
          nextTitle,
          nextTagline,
          modelId: preferredModel,
          switchActive: true,
          statusAfter: 'ready',
        });

        const versionId = committed.versionId;
        const nextVerNum = committed.versionNum;
        const versionFullLabel = committed.label;

        const committedBackendEntry = detectBackendEntryFile(eng.files);
        if (committedBackendEntry) {
          const dataEnv = buildSandboxDataApiEnv(c.env, requestOrigin, projectId, 'default');
          await syncAndVerifySandbox(c.env, requestOrigin, {
            projectId,
            files: eng.files,
            entryFile: committedBackendEntry,
            versionId,
            runId: buildRun.id,
            ...dataEnv,
            rollbackOnFailure: false,
          }).catch(() => {});
        }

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
              switchActive: !existingVersion,
              statusAfter: 'ready',
            });
            await updateBuildRun(c.env.DB, buildRun.id, {
              stage: 'stopped',
              status: 'stopped',
              resultVersionId: draftCommitted.versionId,
              draftFiles: safeFiles,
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
        if (activeRunControllers.get(projectId) === abortController) {
          activeRunControllers.delete(projectId);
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

  const now = new Date().toISOString();
  await c.env.DB.prepare('UPDATE projects SET active_version_id = ?, updated_at = ? WHERE id = ?')
    .bind(body.versionId, now, projectId)
    .run();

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
      await c.env.DB.prepare('UPDATE messages SET meta_json = ? WHERE id = ?')
        .bind(JSON.stringify(meta), body.messageId)
        .run();
    }
  }

  const [updatedProj, updatedMsg] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
    body.messageId
      ? c.env.DB.prepare('SELECT * FROM messages WHERE id = ?').bind(body.messageId).first<MessageRow>()
      : Promise.resolve(null),
  ]);

  return c.json({
    ok: true,
    project: mapProject(updatedProj!),
    version: mapVersion(verRow),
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

  const prevVerRow = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>()
    : null;
  const prevVer = prevVerRow ? mapVersion(prevVerRow) : null;

  const requestOrigin = new URL(c.req.url).origin;
  const backendEntry = detectBackendEntryFile(body.files);
  let sandboxSync = null;
  if (backendEntry) {
    const dataEnv = buildSandboxDataApiEnv(c.env, requestOrigin, projectId, 'default');
    const syncRes = await syncAndVerifySandbox(c.env, requestOrigin, {
      projectId,
      files: body.files,
      entryFile: backendEntry,
      ...dataEnv,
      rollbackOnFailure: true,
    });
    if (syncRes.daemonAvailable && !syncRes.ok) {
      return c.json(
        {
          error: syncRes.error || '独立后端沙箱构建或启动失败，已保留原运行版本',
          stage: syncRes.stage,
          rolledBack: syncRes.rolledBack,
        },
        422
      );
    }
    sandboxSync = syncRes;
  }

  const committed = await commitVersionAtomically(c.env.DB, {
    projectId,
    expectedBaseVersionId: projectRow.active_version_id,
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

  if (backendEntry && sandboxSync?.daemonAvailable && sandboxSync.ok) {
    const dataEnv = buildSandboxDataApiEnv(c.env, requestOrigin, projectId, 'default');
    await syncAndVerifySandbox(c.env, requestOrigin, {
      projectId,
      files: body.files,
      entryFile: backendEntry,
      versionId: committed.versionId,
      ...dataEnv,
      rollbackOnFailure: false,
    });
  }

  const [verRow, updatedProj] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(committed.versionId).first<VersionRow>(),
    c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
  ]);

  return c.json({
    version: mapVersion(verRow!),
    project: mapProject(updatedProj!),
    sandbox: sandboxSync,
  });
});

// Switch / Rollback Active Version
app.post('/api/projects/:id/activate-version', async (c) => {
  const projectId = c.req.param('id');
  const { versionId, workspaceId } = await c.req.json<{ versionId: string; workspaceId?: string }>();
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

  const now = new Date().toISOString();
  await c.env.DB.prepare('UPDATE projects SET active_version_id = ?, updated_at = ? WHERE id = ?')
    .bind(versionId, now, projectId)
    .run();

  const activatedVer = mapVersion(verRow);
  const backendEntry = detectBackendEntryFile(activatedVer.files);
  if (backendEntry) {
    const reqOrigin = new URL(c.req.url).origin;
    const dataEnv = buildSandboxDataApiEnv(c.env, reqOrigin, projectId, 'default');
    await syncAndVerifySandbox(c.env, reqOrigin, {
      projectId,
      files: activatedVer.files,
      entryFile: backendEntry,
      versionId: activatedVer.id,
      ...dataEnv,
      rollbackOnFailure: false,
    });
  }

  const updatedProj = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  return c.json({ project: mapProject(updatedProj!), version: activatedVer });
});

// Publish or Update Live Standalone URL (/app/:slug)
app.post('/api/projects/:id/publish', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req
    .json<{ slug?: string; workspaceId?: string }>()
    .catch(() => ({ slug: undefined, workspaceId: undefined }));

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

  // Isolate published data scope from preview edits: seed published scope once from active version's scope if empty
  const activeVerMeta = await c.env.DB.prepare('SELECT data_scope FROM versions WHERE id = ?')
    .bind(projectRow.active_version_id)
    .first<{ data_scope: string | null }>();
  const sourceScopeId = resolveCloudScopeId(projectId, activeVerMeta?.data_scope, 'studio');
  const publishedScopeId = resolveCloudScopeId(projectId, activeVerMeta?.data_scope, 'published');
  const pubCount = await c.env.DB.prepare(
    'SELECT COUNT(*) AS cnt FROM app_kv_store WHERE project_id = ?'
  )
    .bind(publishedScopeId)
    .first<{ cnt: number }>();
  if ((pubCount?.cnt ?? 0) === 0 && sourceScopeId !== publishedScopeId) {
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
       SELECT ?, collection, item_key, value_json, updated_at FROM app_kv_store WHERE project_id = ?`
    )
      .bind(publishedScopeId, sourceScopeId)
      .run();
  }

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

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    'UPDATE projects SET published_slug = ?, published_version_id = ?, updated_at = ? WHERE id = ?'
  )
    .bind(slug, projectRow.active_version_id, now, projectId)
    .run();

  const origin = new URL(c.req.url).origin;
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

// Internal Scoped D1 Data API for Sandbox Backends ONLY (never callable directly by browsers)
function isAuthorizedSandboxDataRequest(env: Env, origin: string, tokenHeader: string | undefined): boolean {
  const cfg = resolveSandboxDaemonConfig(env, origin);
  if (!cfg || !cfg.token) return false;
  return Boolean(tokenHeader && tokenHeader === cfg.token);
}

app.get('/api/internal/sandbox-data/:projectId/:scope/:collection', async (c) => {
  const origin = new URL(c.req.url).origin;
  if (!isAuthorizedSandboxDataRequest(c.env, origin, c.req.header('x-sandbox-data-token'))) {
    return c.json({ error: 'Unauthorized sandbox data API request' }, 401);
  }
  const { projectId, scope, collection } = c.req.param();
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
  const origin = new URL(c.req.url).origin;
  if (!isAuthorizedSandboxDataRequest(c.env, origin, c.req.header('x-sandbox-data-token'))) {
    return c.json({ error: 'Unauthorized sandbox data API request' }, 401);
  }
  const { projectId, scope, collection, key } = c.req.param();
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
  const origin = new URL(c.req.url).origin;
  if (!isAuthorizedSandboxDataRequest(c.env, origin, c.req.header('x-sandbox-data-token'))) {
    return c.json({ error: 'Unauthorized sandbox data API request' }, 401);
  }
  const { projectId, scope, collection, key } = c.req.param();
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
  const origin = new URL(c.req.url).origin;
  if (!isAuthorizedSandboxDataRequest(c.env, origin, c.req.header('x-sandbox-data-token'))) {
    return c.json({ error: 'Unauthorized sandbox data API request' }, 401);
  }
  const { projectId, scope, collection, key } = c.req.param();
  const scopeKey = resolveSandboxD1ScopeKey(projectId, scope);
  await c.env.DB.prepare(
    'DELETE FROM app_kv_store WHERE project_id = ? AND collection = ? AND item_key = ?'
  )
    .bind(scopeKey, collection, key)
    .run();
  return c.json({ ok: true });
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
  const status = await getProjectSandboxStatus(
    c.env,
    new URL(c.req.url).origin,
    projectId,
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
  if (!entryFile) {
    return c.json({ ok: false, error: '当前版本不包含独立后端入口文件（如 src/server.mjs）' }, 400);
  }

  const origin = new URL(c.req.url).origin;
  const dataEnv = buildSandboxDataApiEnv(c.env, origin, projectId, 'default');
  const syncRes = await syncAndVerifySandbox(c.env, origin, {
    projectId,
    files: version.files,
    entryFile,
    versionId: version.id,
    ...dataEnv,
    rollbackOnFailure: true,
  });
  const status = await getProjectSandboxStatus(c.env, origin, projectId, version.files);
  return c.json(
    {
      ...syncRes,
      sandbox: status,
    },
    syncRes.ok ? 200 : syncRes.daemonAvailable ? 422 : 503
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
  const res = await restartProjectSandbox(c.env, new URL(c.req.url).origin, projectId);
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
  const res = await stopProjectSandbox(c.env, new URL(c.req.url).origin, projectId);
  return c.json(res, res.ok ? 200 : 502);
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
  const targetInstanceId = scopeMode === 'test' ? `${projectId}__test` : projectId;
  return await proxyRequestToSandbox(
    c.env,
    new URL(c.req.url).origin,
    targetInstanceId,
    '/',
    c.req.raw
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
  const targetInstanceId = scopeMode === 'test' ? `${projectId}__test` : projectId;
  return await proxyRequestToSandbox(
    c.env,
    new URL(c.req.url).origin,
    targetInstanceId,
    subPath,
    c.req.raw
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

  if (backendEntry) {
    const sandboxInstanceId = sandboxScope === 'test' ? `${projectId}__test` : projectId;
    const status = await getProjectSandboxStatus(c.env, origin, sandboxInstanceId, previewFiles);
    if (!status.daemonAvailable) {
      return new Response(
        renderSandboxUnavailableHtml({
          projectTitle: projectRow.title,
          entryFile: backendEntry,
          reason: '本地沙箱守护进程未启动（默认端口 8788）',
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
    if (status.state !== 'running' || (!candidateToken && status.versionId !== previewVersionId)) {
      const dataEnv = buildSandboxDataApiEnv(c.env, origin, projectId, sandboxScope);
      const syncRes = await syncAndVerifySandbox(c.env, origin, {
        projectId: sandboxInstanceId,
        files: previewFiles,
        entryFile: backendEntry,
        versionId: previewVersionId,
        ...dataEnv,
        rollbackOnFailure: sandboxScope !== 'test',
      });
      if (!syncRes.ok) {
        return new Response(
          renderSandboxUnavailableHtml({
            projectTitle: projectRow.title,
            entryFile: backendEntry,
            reason: syncRes.error || '沙箱后端启动失败',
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
  await ensureDefaultConnectors(c.env.DB, targetWorkspaceId, origin);
  const connectors = await listWorkspaceConnectors(c.env.DB, targetWorkspaceId);
  const version = mapVersion(verRow);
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
