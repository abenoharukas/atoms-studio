import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type {
  AgentId,
  ChatMessage,
  CloudRecord,
  ConnectorId,
  CustomLlmConfig,
  MessageMeta,
  ProjectBlueprint,
  ProjectDetail,
  ProjectSummary,
  ProjectVersion,
  SelectedElementContext,
  StreamEvent,
  VirtualFiles,
  WorkspaceConnector,
} from '../src/types.ts';
import { AVAILABLE_MODELS, CONNECTOR_SPECS } from '../src/types.ts';
import { runAlexEngineer, runPlanningAgents } from './agents.ts';
import { assembleRunnableHtml } from './runtime-bridge.ts';
import { ensureSeeded } from './seed.ts';

const app = new Hono<{ Bindings: Env }>();

app.use('/api/*', cors());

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
    createdAt: row.created_at,
  };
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
  if (!workspaceId || workspaceId === 'public') return;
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

async function computeFeishuSign(timestampSec: string, secret: string): Promise<string> {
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

async function sendFeishuOrGenericWebhook(
  url: string,
  secret: string | undefined,
  title: string,
  markdownText: string,
  payload?: unknown
): Promise<{ ok: boolean; detail: string }> {
  const cleanUrl = url.trim();
  const isFeishu = /feishu\.cn|larksuite\.com|\/api\/webhook-sink\//i.test(cleanUrl);

  const bodyObj: Record<string, unknown> = isFeishu
    ? {
        msg_type: 'interactive',
        card: {
          header: {
            template: 'orange',
            title: { tag: 'plain_text', content: title },
          },
          elements: [
            {
              tag: 'div',
              text: {
                tag: 'lark_md',
                content: `${markdownText}\n**时间**：${new Date().toISOString()}`,
              },
            },
          ],
        },
      }
    : {
        event: 'atoms.notification',
        title,
        text: markdownText,
        payload,
        timestamp: new Date().toISOString(),
      };

  if (isFeishu && secret && secret.trim()) {
    const ts = String(Math.floor(Date.now() / 1000));
    bodyObj.timestamp = ts;
    bodyObj.sign = await computeFeishuSign(ts, secret.trim());
  }

  const resp = await fetch(cleanUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj),
  });

  const respText = await resp.text();
  if (!resp.ok) {
    return { ok: false, detail: `HTTP ${resp.status}: ${respText.slice(0, 120)}` };
  }

  try {
    const parsed = JSON.parse(respText) as { code?: number; StatusCode?: number; msg?: string };
    if (typeof parsed.code === 'number' && parsed.code !== 0) {
      return { ok: false, detail: `飞书返回错误码 ${parsed.code}: ${parsed.msg || '校验未通过'}` };
    }
  } catch {}

  return { ok: true, detail: '✓ 飞书交互卡片已成功送达 (code: 0)' };
}

async function fireWebhookIfConnected(
  db: D1Database,
  workspaceId: string,
  text: string,
  payload?: unknown
): Promise<boolean> {
  const conns = await listWorkspaceConnectors(db, workspaceId);
  const wh = conns.find((c) => c.providerId === 'webhook' && c.enabled && c.config.webhookUrl);
  if (!wh) return false;
  try {
    const res = await sendFeishuOrGenericWebhook(
      wh.config.webhookUrl,
      wh.config.secret,
      '🔔 Atoms Studio 实时自动化通知',
      text,
      payload
    );
    return res.ok;
  } catch {
    return false;
  }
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
  const row = await c.env.DB.prepare('SELECT is_featured FROM projects WHERE id = ?').bind(id).first<{ is_featured: number }>();
  if (!row) return c.json({ error: '项目不存在' }, 404);
  if (row.is_featured) {
    return c.json({ error: '官方预置示例项目不可删除，您可以直接新建自己的项目' }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM app_kv_store WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM messages WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM versions WHERE project_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(id),
  ]);

  return c.json({ ok: true });
});

// Streaming Multi-Agent Build Endpoint (SSE)
app.post('/api/projects/:id/runs', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{
    prompt: string;
    modelId?: string;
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

  const preferredModel = body.modelId || projectRow.model_id || AVAILABLE_MODELS[0].id;
  const activeVersionRow = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>()
    : null;
  const existingVersion = activeVersionRow ? mapVersion(activeVersionRow) : null;
  const isIteration = Boolean(existingVersion);
  const activeConnectors = await listWorkspaceConnectors(c.env.DB, projectRow.workspace_id);

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  const sendEvent = async (event: StreamEvent) => {
    await writer.write(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };

  c.executionCtx.waitUntil(
    (async () => {
      const startedAt = Date.now();
      try {
        await c.env.DB.prepare('UPDATE projects SET status = ?, model_id = ?, updated_at = ? WHERE id = ?')
          .bind('building', preferredModel, new Date().toISOString(), projectId)
          .run();

        let seq = await getNextSeq(c.env.DB, projectId);
        const userMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'user',
          content: prompt,
          meta: {
            selectedElement: body.selectedElement,
            autoHealError: body.autoHealError,
          },
        });

        await sendEvent({ type: 'run_started', runId: crypto.randomUUID(), userMessage: userMsg });

        // Stage 1: Mike + Emma + Bob Planning
        await sendEvent({
          type: 'agent_stage',
          agentId: 'mike',
          statusText: isIteration
            ? 'Mike 正在分析增量修改范围与现有文件依赖...'
            : 'Mike 正在拆解产品需求并协调专家团队...',
          steps: ['读取用户意图与上下文约束', '制定多智能体交付简报'],
        });

        const plan = await runPlanningAgents({
          env: c.env,
          prompt,
          isIteration,
          currentTitle: projectRow.title,
          existingFiles: existingVersion?.files,
          selectedElement: body.selectedElement,
          autoHealError: body.autoHealError,
          preferredModel,
          customLlm: body.customLlm,
          activeConnectors,
        });

        const mikeMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'agent',
          agentId: 'mike',
          content: plan.mikeBrief,
          meta: {
            steps: [
              isIteration ? `锁定现有版本 v${existingVersion!.versionNum} 基线` : '初始化新应用工程空间',
              body.selectedElement ? `定向绑定 DOM 元素 ${body.selectedElement.selector}` : '拆解核心交互与数据持久化边界',
              '向 @Emma @Bob @Alex 派发协同开发任务',
            ],
            briefTo: ['emma', 'bob', 'alex'],
          },
        });
        await sendEvent({ type: 'message_committed', message: mikeMsg });

        await sendEvent({
          type: 'agent_stage',
          agentId: 'emma',
          statusText: 'Emma 正在收敛 PRD 功能清单与交互验收标准...',
        });

        const emmaMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'agent',
          agentId: 'emma',
          content: plan.emmaSummary,
          meta: {
            blueprint: plan.blueprint,
            toolCards: [
              {
                id: crypto.randomUUID(),
                tool: 'plan_prd',
                label: 'Generate Product Spec',
                detail: `${plan.blueprint.coreFeatures.length} core features`,
                status: 'done',
              },
            ],
          },
        });
        await sendEvent({ type: 'message_committed', message: emmaMsg });

        await sendEvent({
          type: 'agent_stage',
          agentId: 'bob',
          statusText: 'Bob 正在设计三层文件结构与 AtomsCloud D1 数据集合...',
        });

        const bobMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'agent',
          agentId: 'bob',
          content: plan.bobSummary,
          meta: {
            toolCards: [
              {
                id: crypto.randomUUID(),
                tool: 'design_schema',
                label: 'Configure AtomsCloud Collections',
                target: plan.blueprint.cloudCollections.map((col) => col.name).join(', '),
                detail: plan.blueprint.designDirection.slice(0, 48),
                status: 'done',
              },
            ],
          },
        });
        await sendEvent({ type: 'message_committed', message: bobMsg });

        // Stage 2: Alex Full-Stack Code Generation
        await sendEvent({
          type: 'agent_stage',
          agentId: 'alex',
          statusText: 'Alex 正在编写 index.html / styles.css / app.js 并绑定云端存储...',
          toolCard: {
            id: crypto.randomUUID(),
            tool: 'write_file',
            label: 'Synthesizing multi-file web app',
            target: 'index.html, styles.css, app.js',
            status: 'running',
          },
        });

        const eng = await runAlexEngineer({
          env: c.env,
          prompt,
          plan,
          isIteration,
          existingFiles: existingVersion?.files,
          selectedElement: body.selectedElement,
          autoHealError: body.autoHealError,
          preferredModel,
          customLlm: body.customLlm,
          activeConnectors,
        });

        for (const [path, code] of Object.entries(eng.files)) {
          await sendEvent({
            type: 'file_progress',
            path,
            bytes: new TextEncoder().encode(code).length,
          });
        }

        // Persist Version Snapshot
        const maxVerRow = await c.env.DB.prepare(
          'SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM versions WHERE project_id = ?'
        )
          .bind(projectId)
          .first<{ max_ver: number }>();
        const nextVerNum = (maxVerRow?.max_ver ?? 0) + 1;
        const versionId = `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const versionFullLabel = `Version ${nextVerNum} · ${plan.versionLabel}`;
        const now = new Date().toISOString();

        const nextTitle = !isIteration ? plan.projectTitle : projectRow.title;
        const nextTagline = plan.tagline || projectRow.tagline;

        await c.env.DB.batch([
          c.env.DB.prepare(
            `INSERT INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            versionId,
            projectId,
            nextVerNum,
            versionFullLabel,
            eng.summary,
            JSON.stringify(plan.blueprint),
            JSON.stringify(eng.files),
            now
          ),
          c.env.DB.prepare(
            `UPDATE projects
             SET title = ?, tagline = ?, status = 'ready', active_version_id = ?, model_id = ?, updated_at = ?
             WHERE id = ?`
          ).bind(nextTitle, nextTagline, versionId, preferredModel, now, projectId),
        ]);

        const alexMsg = await insertMessage(c.env.DB, {
          projectId,
          seq: seq++,
          role: 'agent',
          agentId: 'alex',
          content: eng.summary,
          meta: {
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
        });
        await sendEvent({ type: 'run_completed', projectId, versionId });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ message: 'multi_agent_run_failed', projectId, error: errMsg }));
        await c.env.DB.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ?')
          .bind('ready', new Date().toISOString(), projectId)
          .run();
        await sendEvent({ type: 'run_error', error: errMsg });
      } finally {
        await writer.close();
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

// Save manual source code edits from Studio Code Editor as a new version
app.post('/api/projects/:id/versions', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{
    files: VirtualFiles;
    label?: string;
  }>();

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.json({ error: '项目不存在' }, 404);

  const prevVer = projectRow.active_version_id
    ? await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>()
    : null;

  const maxVerRow = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM versions WHERE project_id = ?'
  )
    .bind(projectId)
    .first<{ max_ver: number }>();
  const nextVerNum = (maxVerRow?.max_ver ?? 0) + 1;
  const versionId = `ver_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const label = `Version ${nextVerNum} · ${body.label || '代码编辑器手动保存'}`;
  const now = new Date().toISOString();

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      versionId,
      projectId,
      nextVerNum,
      label,
      '通过内置多文件源码编辑器手动微调并保存快照。',
      prevVer?.blueprint_json || '{}',
      JSON.stringify(body.files),
      now
    ),
    c.env.DB.prepare('UPDATE projects SET active_version_id = ?, updated_at = ? WHERE id = ?').bind(
      versionId,
      now,
      projectId
    ),
  ]);

  const [verRow, updatedProj] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(versionId).first<VersionRow>(),
    c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>(),
  ]);

  return c.json({
    version: mapVersion(verRow!),
    project: mapProject(updatedProj!),
  });
});

// Switch / Rollback Active Version
app.post('/api/projects/:id/activate-version', async (c) => {
  const projectId = c.req.param('id');
  const { versionId } = await c.req.json<{ versionId: string }>();
  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ? AND project_id = ?')
    .bind(versionId, projectId)
    .first<VersionRow>();
  if (!verRow) return c.json({ error: '版本不存在' }, 404);

  const now = new Date().toISOString();
  await c.env.DB.prepare('UPDATE projects SET active_version_id = ?, updated_at = ? WHERE id = ?')
    .bind(versionId, now, projectId)
    .run();

  const updatedProj = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  return c.json({ project: mapProject(updatedProj!), version: mapVersion(verRow) });
});

// Publish or Update Live Standalone URL (/app/:slug)
app.post('/api/projects/:id/publish', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json<{ slug?: string }>().catch(() => ({ slug: undefined }));

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) {
    return c.json({ error: '请先生成至少一个应用版本后再发布' }, 400);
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

  const updated = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  c.executionCtx.waitUntil(
    fireWebhookIfConnected(
      c.env.DB,
      projectRow.workspace_id,
      `🚀 Atoms Studio 应用「${projectRow.title}」已发布更新：/app/${slug}`,
      { projectId, slug }
    )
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
  const { config = {} } = await c.req.json<{ config?: Record<string, string> }>();

  if (providerId === 'github') {
    const headers: Record<string, string> = {
      'User-Agent': 'Atoms-Studio-Worker',
      Accept: 'application/vnd.github+json',
    };
    if (config.token?.trim()) {
      headers.Authorization = `Bearer ${config.token.trim()}`;
      const r = await fetch('https://api.github.com/user', { headers });
      if (!r.ok) return c.json({ ok: false, message: `GitHub Token 校验失败 (${r.status})` }, 400);
      const u = (await r.json()) as { login?: string };
      return c.json({ ok: true, message: `✓ GitHub 已认证账号：@${u.login || 'verified'}` });
    }
    if (config.repo?.includes('/')) {
      const r = await fetch(`https://api.github.com/repos/${config.repo.trim()}`, { headers });
      if (r.ok) return c.json({ ok: true, message: `✓ 已识别公开仓库 ${config.repo.trim()}（如需推送写入请补充 Token）` });
    }
    return c.json({ ok: true, message: '✓ GitHub 连接器配置格式有效（补充 Token 可一键推送代码）' });
  }

  if (providerId === 'supabase') {
    const url = (config.projectUrl || '').trim().replace(/\/+$/, '');
    const key = (config.anonKey || '').trim();
    if (!/^https:\/\/.+\.supabase\.co$/i.test(url) || key.length < 16) {
      return c.json({ ok: false, message: '请填写有效的 https://<project>.supabase.co 地址与 Anon Key' }, 400);
    }
    try {
      const r = await fetch(`${url}/rest/v1/`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
      });
      return c.json({
        ok: r.status < 500,
        message: r.ok ? '✓ Supabase PostgREST 端点握手成功' : `Supabase 响应状态码 ${r.status}`,
      });
    } catch (e) {
      return c.json({ ok: false, message: `无法连接 Supabase: ${e instanceof Error ? e.message : String(e)}` }, 400);
    }
  }

  if (providerId === 'stripe') {
    if (config.paymentLink && !/^https:\/\/buy\.stripe\.com\//i.test(config.paymentLink.trim())) {
      return c.json({ ok: false, message: 'Payment Link 需以 https://buy.stripe.com/ 开头（或留空启用内置沙盒收银台）' }, 400);
    }
    return c.json({
      ok: true,
      message: config.paymentLink
        ? '✓ Stripe Payment Link 已绑定，子应用结账将跳转真实收银台'
        : '✓ Stripe 沙盒收银台模式已就绪，子应用可直接唤起交互式测试支付弹窗',
    });
  }

  if (providerId === 'ga4') {
    if (!/^G-[A-Z0-9]{6,}$/i.test((config.measurementId || '').trim())) {
      return c.json({ ok: false, message: 'GA4 Measurement ID 需为 G-XXXXXXXX 格式' }, 400);
    }
    return c.json({ ok: true, message: `✓ GA4 (${config.measurementId.trim()}) 已就绪，将自动注入 gtag.js` });
  }

  if (providerId === 'gsc') {
    if (!(config.verificationCode || '').trim()) {
      return c.json({ ok: false, message: '请填写 google-site-verification content 字符串' }, 400);
    }
    return c.json({ ok: true, message: '✓ Google Search Console 验证 Meta 标签将在页面头部自动输出' });
  }

  if (providerId === 'google_ads') {
    if (!/^AW-[0-9]{5,}$/i.test((config.conversionId || '').trim())) {
      return c.json({ ok: false, message: 'Conversion ID 需为 AW-123456789 格式' }, 400);
    }
    return c.json({ ok: true, message: `✓ Google Ads (${config.conversionId.trim()}) 转化回传与预览联调提示已启用` });
  }

  if (providerId === 'webhook') {
    const url = (config.webhookUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return c.json({ ok: false, message: '请填写有效的 https:// 飞书机器人或 Webhook 地址' }, 400);
    }
    try {
      // If testing built-in loopback sink on same Worker, write directly so local workerd single-thread doesn't self-deadlock
      const parsedUrl = new URL(url);
      const sinkMatch = parsedUrl.pathname.match(/^\/api\/webhook-sink\/([^/]+)$/);
      if (sinkMatch) {
        const wsId = decodeURIComponent(sinkMatch[1]);
        const key = `wh_${Date.now()}`;
        const cardSample = {
          title: '🔔 Atoms Studio 飞书机器人连通性测试',
          markdown: '**状态**：连接器握手成功\n**来源**：Atoms Studio 本地/线上工作台',
          signed: Boolean(config.secret?.trim()),
          receivedAt: new Date().toISOString(),
        };
        await c.env.DB.prepare(
          `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
           VALUES ('__webhook_sink__', ?, ?, ?, ?)`
        )
          .bind(wsId, key, JSON.stringify(cardSample), cardSample.receivedAt)
          .run();
        return c.json({ ok: true, message: '✓ 已成功投递飞书卡片至内置联调接收器（见下方实时回调日志）' });
      }

      const res = await sendFeishuOrGenericWebhook(
        url,
        config.secret,
        '🔔 Atoms Studio 飞书连接器测试成功',
        '**工作区状态**：飞书群机器人 Webhook 握手正常\n**触发能力**：应用发布上线与子应用新订单将自动推送到此群。'
      );
      return c.json({ ok: res.ok, message: res.detail }, res.ok ? 200 : 400);
    } catch (e) {
      return c.json({ ok: false, message: `Webhook 发送失败: ${e instanceof Error ? e.message : String(e)}` }, 400);
    }
  }

  return c.json({ ok: true, message: '连接器校验通过' });
});

// Push Project Generated Files directly to connected GitHub Repository
app.post('/api/projects/:id/connectors/github-push', async (c) => {
  const projectId = c.req.param('id');
  const { workspaceId = 'anon' } = await c.req.json<{ workspaceId?: string }>();

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow || !projectRow.active_version_id) return c.json({ error: '项目尚无代码版本' }, 400);

  const verRow = await c.env.DB.prepare('SELECT * FROM versions WHERE id = ?').bind(projectRow.active_version_id).first<VersionRow>();
  if (!verRow) return c.json({ error: '版本不存在' }, 404);

  const conns = await listWorkspaceConnectors(c.env.DB, workspaceId);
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

  return c.json({
    sql: `-- Atoms Studio -> Supabase PostgreSQL 一键迁移脚本 (${projectRow.title})\n\n${blocks.join('\n\n')}`,
  });
});

// Relay sub-app webhook calls safely without browser CORS exposure
app.post('/api/projects/:id/webhook-relay', async (c) => {
  const projectId = c.req.param('id');
  const workspaceId = c.req.query('workspaceId');
  const projectRow = await c.env.DB.prepare('SELECT workspace_id, title FROM projects WHERE id = ?').bind(projectId).first<{ workspace_id: string; title: string }>();
  if (!projectRow) return c.json({ ok: false }, 404);
  const body = await c.req.json<{ message?: string; payload?: unknown }>();
  const targetWs = workspaceId || projectRow.workspace_id;

  const conns = await listWorkspaceConnectors(c.env.DB, targetWs);
  const wh = conns.find((x) => x.providerId === 'webhook' && x.enabled && x.config.webhookUrl);
  if (!wh) return c.json({ ok: false });

  try {
    const parsedUrl = new URL(wh.config.webhookUrl.trim());
    const sinkMatch = parsedUrl.pathname.match(/^\/api\/webhook-sink\/([^/]+)$/);
    if (sinkMatch) {
      const sinkWs = decodeURIComponent(sinkMatch[1]);
      const now = new Date().toISOString();
      await c.env.DB.prepare(
        `INSERT INTO app_kv_store (project_id, collection, item_key, value_json, updated_at)
         VALUES ('__webhook_sink__', ?, ?, ?, ?)`
      )
        .bind(
          sinkWs,
          `wh_${Date.now()}`,
          JSON.stringify({
            title: `🔔 [${projectRow.title}] 业务事件推送`,
            markdown: body.message || '收到新业务事件',
            payload: body.payload,
            receivedAt: now,
          }),
          now
        )
        .run();
      return c.json({ ok: true });
    }
  } catch {}

  const sent = await fireWebhookIfConnected(
    c.env.DB,
    targetWs,
    `**应用**：${projectRow.title}\n**事件**：${body.message || '收到新业务事件'}`,
    body.payload
  );
  return c.json({ ok: sent });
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

// In-Studio Preview Iframe HTML Renderer
app.get('/api/projects/:id/preview', async (c) => {
  const projectId = c.req.param('id');
  const versionId = c.req.query('versionId');

  const projectRow = await c.env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  if (!projectRow) return c.html('<h3>Project not found</h3>', 404);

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

  const workspaceId = c.req.query('workspaceId') || projectRow.workspace_id;
  const origin = new URL(c.req.url).origin;
  await ensureDefaultConnectors(c.env.DB, workspaceId, origin);
  const connectors = await listWorkspaceConnectors(c.env.DB, workspaceId);
  const version = mapVersion(verRow);
  const html = assembleRunnableHtml(version.files, {
    projectId,
    projectTitle: projectRow.title,
    versionNum: version.versionNum,
    mode: 'studio',
    workspaceId,
    connectors,
  });

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
});

// Studio AtomsCloud Data Explorer endpoint
app.get('/api/projects/:id/cloud', async (c) => {
  const projectId = c.req.param('id');
  const { results } = await c.env.DB.prepare(
    'SELECT collection, item_key, value_json, updated_at FROM app_kv_store WHERE project_id = ? ORDER BY collection ASC, updated_at DESC LIMIT 200'
  )
    .bind(projectId)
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

  const connectors = await listWorkspaceConnectors(c.env.DB, projectRow.workspace_id);
  const version = mapVersion(verRow);
  const html = assembleRunnableHtml(version.files, {
    projectId: projectRow.id,
    projectTitle: projectRow.title,
    versionNum: version.versionNum,
    mode: 'published',
    workspaceId: projectRow.workspace_id,
    connectors,
  });

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
    },
  });
});

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
