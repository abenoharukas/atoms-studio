import type {
  BuildRunRecord,
  ChatMessage,
  CloudRecord,
  ConnectorExecutionLog,
  ConnectorId,
  ConnectorSpec,
  CustomLlmConfig,
  ProjectDetail,
  ProjectSummary,
  ProjectVersion,
  SandboxPreviewSession,
  SandboxStatusSnapshot,
  SelectedElementContext,
  StreamEvent,
  VirtualFiles,
  WorkspaceConnector,
} from './types.ts';

export class ApiError extends Error {
  status: number;
  data?: Record<string, unknown>;
  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

function wsHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'X-Atoms-Workspace': getWorkspaceId(),
    ...(extra || {}),
  };
}

const WORKSPACE_STORAGE_KEY = 'atoms_studio_workspace_id';
const CUSTOM_LLM_STORAGE_KEY = 'atoms_studio_custom_llm';

export function getWorkspaceId(): string {
  try {
    let id = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!id) {
      id = 'ws_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      localStorage.setItem(WORKSPACE_STORAGE_KEY, id);
    }
    return id;
  } catch {
    return 'ws_default';
  }
}

export function loadCustomLlm(): CustomLlmConfig {
  try {
    const raw = localStorage.getItem(CUSTOM_LLM_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as CustomLlmConfig) : {};
  } catch {
    return {};
  }
}

export function saveCustomLlm(cfg: CustomLlmConfig): void {
  try {
    localStorage.setItem(CUSTOM_LLM_STORAGE_KEY, JSON.stringify(cfg));
  } catch {}
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  const ws = getWorkspaceId();
  const res = await fetch(`/api/projects?workspaceId=${encodeURIComponent(ws)}`);
  if (!res.ok) throw new Error('加载项目列表失败');
  const data = (await res.json()) as { projects: ProjectSummary[] };
  return data.projects;
}

export async function createProject(title: string, modelId: string): Promise<ProjectSummary> {
  const res = await fetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: getWorkspaceId(),
      title,
      modelId,
    }),
  });
  if (!res.ok) throw new Error('创建项目失败');
  const data = (await res.json()) as { project: ProjectSummary };
  return data.project;
}

export async function fetchProjectDetail(projectId: string): Promise<ProjectDetail> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    headers: wsHeaders(),
  });
  if (!res.ok) throw new Error('加载项目详情失败');
  return (await res.json()) as ProjectDetail;
}

export async function fetchBuildRun(
  projectId: string,
  runId: string
): Promise<{ run: BuildRunRecord; version: ProjectVersion | null; project: ProjectSummary }> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}`,
    { headers: wsHeaders() }
  );
  if (!res.ok) throw new Error('查询构建任务失败');
  return (await res.json()) as {
    run: BuildRunRecord;
    version: ProjectVersion | null;
    project: ProjectSummary;
  };
}

export async function fetchProjectRuns(projectId: string): Promise<BuildRunRecord[]> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/runs`, {
    headers: wsHeaders(),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { runs: BuildRunRecord[] };
  return data.runs || [];
}

export async function deleteProject(projectId: string): Promise<void> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
    headers: wsHeaders(),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || '删除项目失败');
  }
}

export async function activateVersion(
  projectId: string,
  versionId: string
): Promise<{ project: ProjectSummary; version: ProjectVersion }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/activate-version`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ versionId, workspaceId: getWorkspaceId() }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      typeof err.error === 'string' && err.error ? err.error : '切换版本失败',
      res.status,
      err
    );
  }
  return (await res.json()) as { project: ProjectSummary; version: ProjectVersion };
}

export async function saveManualVersion(
  projectId: string,
  files: VirtualFiles,
  label?: string,
  expectedBaseVersionId?: string | null
): Promise<{ project: ProjectSummary; version: ProjectVersion }> {
  const payload: Record<string, unknown> = {
    files,
    label,
    workspaceId: getWorkspaceId(),
  };
  if (expectedBaseVersionId !== undefined) {
    payload.expectedBaseVersionId = expectedBaseVersionId;
  }
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/versions`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      typeof err.error === 'string' && err.error ? err.error : '保存代码版本失败',
      res.status,
      err
    );
  }
  return (await res.json()) as { project: ProjectSummary; version: ProjectVersion };
}

export async function publishProject(
  projectId: string,
  slug?: string,
  expectedVersionId?: string | null
): Promise<{ project: ProjectSummary; publishedUrl: string }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/publish`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      slug,
      expectedVersionId: expectedVersionId || undefined,
      workspaceId: getWorkspaceId(),
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      typeof err.error === 'string' ? err.error : '发布失败',
      res.status,
      err
    );
  }
  return (await res.json()) as { project: ProjectSummary; publishedUrl: string };
}

export async function fetchCloudRecords(projectId: string): Promise<CloudRecord[]> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/cloud`, {
    headers: wsHeaders(),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { records: CloudRecord[] };
  return data.records || [];
}

export async function fetchSandboxStatus(projectId: string): Promise<SandboxStatusSnapshot> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/sandbox/status`, {
    headers: wsHeaders(),
  });
  if (!res.ok) {
    throw new Error('获取沙箱状态失败');
  }
  return (await res.json()) as SandboxStatusSnapshot;
}

export async function syncProjectSandbox(
  projectId: string,
  versionId?: string
): Promise<{ ok: boolean; error?: string; sandbox?: SandboxStatusSnapshot }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/sandbox/sync`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ versionId, workspaceId: getWorkspaceId() }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    sandbox?: SandboxStatusSnapshot;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    error: data.error,
    sandbox: data.sandbox,
  };
}

export async function restartProjectSandboxApi(
  projectId: string
): Promise<{ ok: boolean; error?: string; pid?: number; port?: number }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/sandbox/restart`, {
    method: 'POST',
    headers: wsHeaders(),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    pid?: number;
    port?: number;
  };
  return {
    ok: Boolean(res.ok && data.ok),
    error: data.error,
    pid: data.pid,
    port: data.port,
  };
}

export async function stopProjectSandboxApi(
  projectId: string
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/sandbox/stop`, {
    method: 'POST',
    headers: wsHeaders(),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  return { ok: Boolean(res.ok && data.ok), error: data.error };
}

export async function fetchPreviewSession(
  projectId: string,
  versionId?: string | null
): Promise<SandboxPreviewSession & { ok: boolean; error?: string }> {
  const qs = new URLSearchParams({ workspaceId: getWorkspaceId() });
  if (versionId) qs.set('versionId', versionId);
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/preview-session?${qs.toString()}`,
    { headers: wsHeaders() }
  );
  const data = (await res.json().catch(() => ({}))) as Partial<SandboxPreviewSession> & {
    ok?: boolean;
    error?: string;
  };
  return {
    ok: Boolean(res.ok && data.ok !== false),
    mode: data.mode === 'sandbox_origin' ? 'sandbox_origin' : 'worker_preview',
    previewUrl:
      data.previewUrl ||
      `/api/projects/${encodeURIComponent(projectId)}/preview?versionId=${encodeURIComponent(versionId || '')}&workspaceId=${encodeURIComponent(getWorkspaceId())}`,
    previewOrigin: data.previewOrigin ?? null,
    expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : null,
    instanceId: data.instanceId ?? null,
    versionId: data.versionId ?? versionId ?? null,
    runId: data.runId ?? null,
    framework: data.framework ?? null,
    runtimeMode: data.runtimeMode ?? null,
    error: data.error,
  };
}

export async function fetchConnectors(): Promise<{
  specs: ConnectorSpec[];
  connectors: WorkspaceConnector[];
}> {
  const ws = getWorkspaceId();
  const res = await fetch(`/api/connectors?workspaceId=${encodeURIComponent(ws)}`);
  if (!res.ok) throw new Error('加载连接器失败');
  return (await res.json()) as { specs: ConnectorSpec[]; connectors: WorkspaceConnector[] };
}

export async function saveConnector(
  providerId: ConnectorId,
  config: Record<string, string>,
  enabled = true
): Promise<WorkspaceConnector[]> {
  const res = await fetch(`/api/connectors/${encodeURIComponent(providerId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: getWorkspaceId(),
      enabled,
      config,
    }),
  });
  if (!res.ok) throw new Error('保存连接器配置失败');
  const data = (await res.json()) as { connectors: WorkspaceConnector[] };
  return data.connectors;
}

export async function disconnectConnector(providerId: ConnectorId): Promise<WorkspaceConnector[]> {
  const ws = getWorkspaceId();
  const res = await fetch(
    `/api/connectors/${encodeURIComponent(providerId)}?workspaceId=${encodeURIComponent(ws)}`,
    { method: 'DELETE' }
  );
  if (!res.ok) throw new Error('断开连接器失败');
  const data = (await res.json()) as { connectors: WorkspaceConnector[] };
  return data.connectors;
}

export async function testConnector(
  providerId: ConnectorId,
  config: Record<string, string>
): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`/api/connectors/${encodeURIComponent(providerId)}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ config, workspaceId: getWorkspaceId() }),
  });
  const data = (await res.json().catch(() => ({ ok: false, message: '请求异常' }))) as {
    ok?: boolean;
    message?: string;
  };
  return { ok: Boolean(data.ok && res.ok), message: data.message || '校验完成' };
}

export async function pushProjectToGithub(
  projectId: string
): Promise<{ ok: boolean; repoUrl?: string; pushedFiles?: string[]; error?: string }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/connectors/github-push`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ workspaceId: getWorkspaceId() }),
  });
  return (await res.json()) as {
    ok: boolean;
    repoUrl?: string;
    pushedFiles?: string[];
    error?: string;
  };
}

export async function fetchSupabaseMigrationSql(projectId: string): Promise<string> {
  const ws = getWorkspaceId();
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/connectors/supabase-sql?workspaceId=${encodeURIComponent(ws)}`,
    { headers: wsHeaders() }
  );
  if (!res.ok) return '-- 获取 SQL 失败';
  const data = (await res.json()) as { sql: string };
  return data.sql;
}

export async function fetchConnectorLogs(): Promise<ConnectorExecutionLog[]> {
  const ws = getWorkspaceId();
  const res = await fetch(`/api/connector-logs?workspaceId=${encodeURIComponent(ws)}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { logs: ConnectorExecutionLog[] };
  return data.logs || [];
}

export async function clearConnectorLogs(): Promise<void> {
  const ws = getWorkspaceId();
  await fetch(`/api/connector-logs?workspaceId=${encodeURIComponent(ws)}`, {
    method: 'DELETE',
  });
}

export async function triggerFeishuDemoNotify(params: {
  projectId?: string | null;
  scenario?: 'cafe_order' | 'sprint_ship';
}): Promise<{ ok: boolean; message: string; log?: ConnectorExecutionLog }> {
  const res = await fetch('/api/connectors/webhook/demo-notify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: getWorkspaceId(),
      projectId: params.projectId || undefined,
      scenario: params.scenario || 'cafe_order',
    }),
  });
  return (await res.json()) as { ok: boolean; message: string; log?: ConnectorExecutionLog };
}

export interface WebhookLogItem {
  id: string;
  data: Record<string, unknown>;
  receivedAt: string;
}

export async function fetchWebhookLogs(): Promise<WebhookLogItem[]> {
  const ws = getWorkspaceId();
  const res = await fetch(`/api/webhook-sink/${encodeURIComponent(ws)}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { logs: WebhookLogItem[] };
  return data.logs || [];
}

export async function adoptRaceWinner(
  projectId: string,
  params: { messageId: string; winnerSlot: 'A' | 'B'; versionId: string }
): Promise<{
  ok: boolean;
  project: ProjectSummary;
  version: ProjectVersion;
  message: ChatMessage | null;
}> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/race-adopt`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...params, workspaceId: getWorkspaceId() }),
  });
  if (!res.ok) throw new Error('采纳胜出方案失败');
  return (await res.json()) as {
    ok: boolean;
    project: ProjectSummary;
    version: ProjectVersion;
    message: ChatMessage | null;
  };
}

export interface StopProjectRunResponse {
  ok: boolean;
  stopped: boolean;
  alreadyCompleted?: boolean;
  alreadyStopped?: boolean;
  runId?: string | null;
  status?: string | null;
  resultVersionId?: string | null;
}

export async function stopProjectRun(
  projectId: string,
  runId?: string | null
): Promise<StopProjectRunResponse | null> {
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/stop`, {
      method: 'POST',
      headers: wsHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        runId: runId || undefined,
        workspaceId: getWorkspaceId(),
      }),
    });
    if (!res.ok) return null;
    return (await res.json()) as StopProjectRunResponse;
  } catch {
    return null;
  }
}

export interface StreamRunSummary {
  sawTerminal: boolean;
  sawVersionOrRace: boolean;
  terminalType: string | null;
  runId: string | null;
  parseErrors: number;
  handlerErrors: string[];
}

export async function streamAgentRun(params: {
  projectId: string;
  prompt: string;
  modelId: string;
  teamMode?: boolean;
  raceMode?: boolean;
  sandboxMode?: boolean;
  idempotencyKey?: string;
  baseVersionId?: string | null;
  selectedElement?: SelectedElementContext | null;
  autoHealError?: string;
  customLlm?: CustomLlmConfig;
  signal?: AbortSignal;
  onEvent: (ev: StreamEvent) => void;
}): Promise<StreamRunSummary> {
  const res = await fetch(`/api/projects/${encodeURIComponent(params.projectId)}/runs`, {
    method: 'POST',
    headers: wsHeaders({ 'Content-Type': 'application/json' }),
    signal: params.signal,
    body: JSON.stringify({
      workspaceId: getWorkspaceId(),
      prompt: params.prompt,
      modelId: params.modelId,
      teamMode: params.teamMode,
      raceMode: params.raceMode,
      sandboxMode: params.sandboxMode,
      idempotencyKey: params.idempotencyKey,
      baseVersionId: params.baseVersionId,
      selectedElement: params.selectedElement || undefined,
      autoHealError: params.autoHealError,
      customLlm: params.customLlm?.apiKey ? params.customLlm : undefined,
    }),
  });

  if (!res.ok || !res.body) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `启动构建失败 (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawTerminal = false;
  let sawVersionOrRace = false;
  let terminalType: string | null = null;
  let runId: string | null = null;
  let parseErrors = 0;
  const handlerErrors: string[] = [];

  const dispatchEvent = (parsed: StreamEvent) => {
    if (parsed.type === 'run_started' && parsed.runId) {
      runId = parsed.runId;
    }
    if (parsed.type === 'version_created' || parsed.type === 'race_ready') {
      sawTerminal = true;
      sawVersionOrRace = true;
      terminalType = parsed.type;
    } else if (
      parsed.type === 'run_completed' ||
      parsed.type === 'run_error' ||
      parsed.type === 'run_no_change' ||
      parsed.type === 'draft_saved'
    ) {
      sawTerminal = true;
      terminalType = parsed.type;
      if ('runId' in parsed && parsed.runId) runId = parsed.runId;
    }
    try {
      params.onEvent(parsed);
    } catch (err) {
      handlerErrors.push(err instanceof Error ? err.message : String(err));
    }
  };

  try {
    while (true) {
      if (params.signal?.aborted) {
        await reader.cancel().catch(() => {});
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';
      for (const part of parts) {
        const line = part
          .split('\n')
          .find((l) => l.startsWith('data: '));
        if (!line) continue;
        try {
          const parsed = JSON.parse(line.slice(6)) as StreamEvent;
          dispatchEvent(parsed);
        } catch {
          parseErrors++;
        }
      }
    }
    const tailLine = buffer
      .split('\n')
      .find((l) => l.startsWith('data: '));
    if (tailLine) {
      try {
        const parsed = JSON.parse(tailLine.slice(6)) as StreamEvent;
        dispatchEvent(parsed);
      } catch {
        parseErrors++;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return {
    sawTerminal,
    sawVersionOrRace,
    terminalType,
    runId,
    parseErrors,
    handlerErrors,
  };
}

export function buildStandaloneExportHtml(title: string, files: VirtualFiles): string {
  const rawHtml = files['index.html'] || '';
  const css = files['styles.css'] || '';
  const js = files['app.js'] || '';

  const cleanedHtml = rawHtml
    .replace(/<link[^>]+href=["']\.?\/?styles\.css["'][^>]*>/gi, '')
    .replace(/<script[^>]+src=["']\.?\/?app\.js["'][^>]*><\/script>/gi, '')
    .replace(/\bclass="([^"]*?)\s+id=([a-zA-Z0-9_-]+)"/gi, 'class="$1" id="$2"');

  const localPolyfill = `<script>
window.AtomsConnectors = window.AtomsConnectors || { active: [] };
window.AtomsAnalytics = window.AtomsAnalytics || { track: function(){} };
window.AtomsAds = window.AtomsAds || { trackConversion: function(){} };
window.AtomsWebhook = window.AtomsWebhook || {
  async notify() { return { ok: true, offline: true }; }
};
window.AtomsStripe = window.AtomsStripe || {
  checkout(opts) {
    const item = (opts && (opts.name || opts.itemName)) || '订单支付';
    const amt = (opts && opts.amount) || '';
    const ok = window.confirm('离线演示收银台：确认支付 ' + item + (amt ? ' (¥' + amt + ')' : '') + '？');
    return Promise.resolve({ paid: ok, mode: 'offline' });
  }
};
window.AtomsCloud = window.AtomsCloud || {
  async list(c){ const m=JSON.parse(localStorage.getItem('atoms_'+c)||'{}'); return Object.keys(m).map(k=>({key:k,value:m[k]})); },
  async get(c,k){ const m=JSON.parse(localStorage.getItem('atoms_'+c)||'{}'); return m[k]??null; },
  async set(c,k,v){ const m=JSON.parse(localStorage.getItem('atoms_'+c)||'{}'); m[k]=v; localStorage.setItem('atoms_'+c,JSON.stringify(m)); return v; },
  async remove(c,k){ const m=JSON.parse(localStorage.getItem('atoms_'+c)||'{}'); delete m[k]; localStorage.setItem('atoms_'+c,JSON.stringify(m)); return true; }
};
</script>`;

  const safeExportCss = css.replace(/<\/?style[^>]*>/gi, '');
  const styleBlock = `<style>${safeExportCss}\n[hidden] { display: none !important; }</style>`;
  const scriptBlock = `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>`;

  if (/<html[\s>]/i.test(cleanedHtml)) {
    let out = cleanedHtml;
    if (/<\/head>/i.test(out)) {
      out = out.replace(/<\/head>/i, () => `${styleBlock}\n${localPolyfill}\n</head>`);
    } else {
      out = `${styleBlock}\n${localPolyfill}\n${out}`;
    }
    if (/<\/body>/i.test(out)) {
      out = out.replace(/<\/body>/i, () => `${scriptBlock}\n</body>`);
    } else {
      out = `${out}\n${scriptBlock}`;
    }
    return out;
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
${styleBlock}
${localPolyfill}
</head>
<body>
${cleanedHtml}
${scriptBlock}
</body>
</html>`;
}

export async function exportStandaloneHtml(
  title: string,
  files: VirtualFiles,
  projectId?: string
): Promise<void> {
  let doc = '';
  if (projectId) {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/export`, {
        headers: wsHeaders(),
      });
      if (res.ok) {
        doc = await res.text();
      }
    } catch {}
  }
  if (!doc) {
    doc = buildStandaloneExportHtml(title, files);
  }
  const blob = new Blob([doc], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/\s+/g, '-').toLowerCase() || 'atoms-app'}.html`;
  a.click();
  URL.revokeObjectURL(url);
}
