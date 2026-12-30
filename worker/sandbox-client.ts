import type { SandboxStatusSnapshot, VirtualFiles } from '../src/types.ts';

const BACKEND_ENTRY_CANDIDATES = [
  'server/index.mjs',
  'server/index.js',
  'src/server.mjs',
  'server.mjs',
  'src/server.js',
  'server.js',
  'backend/server.mjs',
  'backend/server.js',
];

export function isBackendFilePath(filePath: string): boolean {
  const norm = String(filePath || '').replace(/^\/+/, '').toLowerCase();
  if (!norm) return false;
  if (norm.startsWith('server/') || norm.startsWith('backend/')) return true;
  if (/^(?:src\/)?(?:server|backend)\.(?:mjs|cjs|js|ts)$/i.test(norm)) return true;
  return false;
}

export function stripBackendFiles(files: VirtualFiles | undefined | null): VirtualFiles {
  const out: VirtualFiles = {};
  for (const [rawPath, content] of Object.entries(files || {})) {
    const norm = rawPath.replace(/^\/+/, '');
    if (!norm || isBackendFilePath(norm)) continue;
    out[norm] = content;
  }
  return out;
}

export function hasCompiledFrontendFiles(files: VirtualFiles | undefined | null): boolean {
  const frontend = stripBackendFiles(files);
  return Boolean(
    frontend['index.html'] ||
      frontend['src/App.tsx'] ||
      frontend['src/App.jsx'] ||
      frontend['src/main.tsx'] ||
      frontend['src/main.jsx']
  );
}

const LOCAL_DEFAULT_DAEMON_URL = 'http://127.0.0.1:8788';
const LOCAL_DEFAULT_DAEMON_TOKEN = 'atoms-local-sandbox-dev';

export interface SandboxDaemonConfig {
  url: string;
  token: string;
}

export interface SandboxSyncResult {
  daemonAvailable: boolean;
  ok: boolean;
  stage: 'running' | 'build' | 'boot' | 'smoke' | 'unavailable';
  error?: string;
  rolledBack?: boolean;
  pid?: number | null;
  port?: number | null;
  url?: string | null;
  entryFile?: string | null;
  buildDurationMs?: number | null;
  bootDurationMs?: number | null;
  healthStatus?: number;
  rootStatus?: number;
  stderr?: string;
  stdout?: string;
  sandbox?: Omit<SandboxStatusSnapshot, 'daemonAvailable' | 'hasBackendFiles'>;
}

export function detectBackendEntryFile(files: VirtualFiles | undefined | null): string | null {
  if (!files || typeof files !== 'object') return null;
  const keys = Object.keys(files);
  for (const cand of BACKEND_ENTRY_CANDIDATES) {
    if (Object.prototype.hasOwnProperty.call(files, cand)) {
      return cand;
    }
  }
  const fuzzy = keys.find((k) => /(?:^|\/)(?:server|backend)\.(?:mjs|cjs|js)$/i.test(k));
  return fuzzy || null;
}

export function isSandboxBackendPrompt(prompt: string): boolean {
  return /(?:独立后端|后端沙箱|全栈后端|服务端校验|服务端接口|后端接口|后端服务|node\s*后端|node\s*服务|node\.js\s*后端|server\.mjs|rest\s*api\s*后端|本地沙箱|沙箱运行)/i.test(
    prompt || ''
  );
}

export function resolveSandboxDaemonConfig(
  env: Env,
  requestOrigin?: string
): SandboxDaemonConfig | null {
  const configuredUrl = (env.SANDBOX_DAEMON_URL || '').trim().replace(/\/+$/, '');
  if (configuredUrl) {
    return {
      url: configuredUrl,
      token: (env.SANDBOX_DAEMON_TOKEN || LOCAL_DEFAULT_DAEMON_TOKEN).trim(),
    };
  }

  if (requestOrigin && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(requestOrigin)) {
    return {
      url: LOCAL_DEFAULT_DAEMON_URL,
      token: (env.SANDBOX_DAEMON_TOKEN || LOCAL_DEFAULT_DAEMON_TOKEN).trim(),
    };
  }

  return null;
}

function daemonHeaders(cfg: SandboxDaemonConfig, extra?: Record<string, string>): Record<string, string> {
  return {
    ...(cfg.token ? { 'x-sandbox-token': cfg.token } : {}),
    ...(extra || {}),
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function isSandboxDaemonHealthy(
  env: Env,
  requestOrigin?: string
): Promise<boolean> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return false;
  try {
    const res = await fetchWithTimeout(`${cfg.url}/health`, { method: 'GET' }, 1_200);
    return res.ok;
  } catch {
    return false;
  }
}

export interface BrowserVerifyResult {
  daemonAvailable: boolean;
  ok: boolean;
  executed: boolean;
  reason?: string;
  failedStep?: string;
  expected?: string;
  actual?: string;
  steps?: Array<{ name: string; ok: boolean; detail: string }>;
  consoleErrors?: string[];
  pageErrors?: string[];
  apiErrors?: string[];
  interactiveCount?: number;
}

export async function syncAndVerifySandbox(
  env: Env,
  requestOrigin: string | undefined,
  opts: {
    projectId: string;
    files: VirtualFiles;
    entryFile?: string;
    versionId?: string | null;
    runId?: string | null;
    dataApiUrl?: string;
    dataApiToken?: string;
    dataScope?: string;
    rollbackOnFailure?: boolean;
  }
): Promise<SandboxSyncResult> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  const entryFile = opts.entryFile || detectBackendEntryFile(opts.files);
  if (!cfg || !entryFile) {
    return {
      daemonAvailable: false,
      ok: false,
      stage: 'unavailable',
      entryFile,
      error: !entryFile ? '项目中未检测到后端入口文件' : '本地沙箱服务未启用',
    };
  }

  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(opts.projectId)}/sync`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          files: opts.files,
          entryFile,
          versionId: opts.versionId || undefined,
          runId: opts.runId || undefined,
          dataApiUrl: opts.dataApiUrl || undefined,
          dataApiToken: opts.dataApiToken || undefined,
          dataScope: opts.dataScope || 'default',
          rollbackOnFailure: opts.rollbackOnFailure !== false,
        }),
      },
      25_000
    );

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.ok) {
      return {
        daemonAvailable: true,
        ok: false,
        stage: (data.stage as SandboxSyncResult['stage']) || 'build',
        error: String(data.error || `沙箱同步失败 (HTTP ${res.status})`),
        rolledBack: Boolean(data.rolledBack),
        entryFile,
        buildDurationMs: typeof data.buildDurationMs === 'number' ? data.buildDurationMs : null,
        bootDurationMs: typeof data.bootDurationMs === 'number' ? data.bootDurationMs : null,
        stdout: typeof data.stdout === 'string' ? data.stdout : undefined,
        stderr: typeof data.stderr === 'string' ? data.stderr : undefined,
        sandbox: data.sandbox as SandboxSyncResult['sandbox'],
      };
    }

    return {
      daemonAvailable: true,
      ok: true,
      stage: 'running',
      pid: typeof data.pid === 'number' ? data.pid : null,
      port: typeof data.port === 'number' ? data.port : null,
      url: typeof data.url === 'string' ? data.url : null,
      entryFile: String(data.entryFile || entryFile),
      buildDurationMs: typeof data.buildDurationMs === 'number' ? data.buildDurationMs : null,
      bootDurationMs: typeof data.bootDurationMs === 'number' ? data.bootDurationMs : null,
      healthStatus: typeof data.healthStatus === 'number' ? data.healthStatus : 200,
      rootStatus: typeof data.rootStatus === 'number' ? data.rootStatus : 200,
      sandbox: data.sandbox as SandboxSyncResult['sandbox'],
    };
  } catch (err) {
    return {
      daemonAvailable: false,
      ok: false,
      stage: 'unavailable',
      entryFile,
      error: `无法连接本地沙箱守护进程 (${cfg.url}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function getProjectSandboxStatus(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string,
  files?: VirtualFiles | null
): Promise<SandboxStatusSnapshot> {
  const entryFile = detectBackendEntryFile(files);
  const baseEmpty: SandboxStatusSnapshot = {
    daemonAvailable: false,
    hasBackendFiles: Boolean(entryFile),
    entryFile,
    exists: false,
    projectId,
    state: 'unavailable',
    pid: null,
    port: null,
    url: null,
    versionId: null,
    lastSyncedAt: null,
    lastBuild: null,
    lastError: null,
    metrics: null,
    logs: { entries: [] },
  };

  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return baseEmpty;

  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}`,
      {
        method: 'GET',
        headers: daemonHeaders(cfg),
      },
      2_500
    );
    if (!res.ok) return { ...baseEmpty, daemonAvailable: true, state: 'error' };
    const data = (await res.json()) as {
      ok?: boolean;
      sandbox?: Omit<SandboxStatusSnapshot, 'daemonAvailable' | 'hasBackendFiles'>;
    };
    if (!data.sandbox) return { ...baseEmpty, daemonAvailable: true };
    return {
      ...data.sandbox,
      daemonAvailable: true,
      hasBackendFiles: Boolean(entryFile),
      entryFile: data.sandbox.entryFile || entryFile,
    };
  } catch {
    return baseEmpty;
  }
}

export async function restartProjectSandbox(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string
): Promise<{ ok: boolean; error?: string; pid?: number; port?: number; sandbox?: unknown }> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return { ok: false, error: '本地沙箱服务未启用' };
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}/restart`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg),
      },
      12_000
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.ok) {
      return { ok: false, error: String(data.error || `重启失败 (HTTP ${res.status})`) };
    }
    return {
      ok: true,
      pid: typeof data.pid === 'number' ? data.pid : undefined,
      port: typeof data.port === 'number' ? data.port : undefined,
      sandbox: data.sandbox,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function stopProjectSandbox(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string
): Promise<{ ok: boolean; error?: string }> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return { ok: false, error: '本地沙箱服务未启用' };
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}/stop`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg),
      },
      8_000
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: Boolean(res.ok && data.ok), error: data.error ? String(data.error) : undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function verifySandboxInBrowser(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string,
  opts: { previewUrl: string; timeoutMs?: number; probeText?: string }
): Promise<BrowserVerifyResult> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) {
    return {
      daemonAvailable: false,
      ok: true,
      executed: false,
      reason: '本地沙箱服务未启用',
    };
  }

  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}/verify-browser`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(opts),
      },
      Math.max(20_000, (opts.timeoutMs || 15_000) + 5_000)
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return {
        daemonAvailable: true,
        ok: false,
        executed: true,
        failedStep: 'browser_endpoint',
        actual: String(data.error || `HTTP ${res.status}`),
      };
    }
    return {
      daemonAvailable: true,
      ok: Boolean(data.ok),
      executed: Boolean(data.executed),
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      failedStep: typeof data.failedStep === 'string' ? data.failedStep : undefined,
      expected: typeof data.expected === 'string' ? data.expected : undefined,
      actual: typeof data.actual === 'string' ? data.actual : undefined,
      steps: Array.isArray(data.steps)
        ? (data.steps as Array<{ name: string; ok: boolean; detail: string }>)
        : [],
      consoleErrors: Array.isArray(data.consoleErrors) ? (data.consoleErrors as string[]) : [],
      pageErrors: Array.isArray(data.pageErrors) ? (data.pageErrors as string[]) : [],
      apiErrors: Array.isArray(data.apiErrors) ? (data.apiErrors as string[]) : [],
      interactiveCount: typeof data.interactiveCount === 'number' ? data.interactiveCount : 0,
    };
  } catch (err) {
    return {
      daemonAvailable: false,
      ok: true,
      executed: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function destroyProjectSandbox(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string
): Promise<void> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return;
  try {
    await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}`,
      {
        method: 'DELETE',
        headers: daemonHeaders(cfg),
      },
      5_000
    );
  } catch {
    // Best-effort cleanup when daemon is not running
  }
}

export async function proxyRequestToSandbox(
  env: Env,
  requestOrigin: string | undefined,
  projectId: string,
  subPath: string,
  req: Request
): Promise<Response> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) {
    return new Response(
      JSON.stringify({ ok: false, error: '本地沙箱服务未配置或未运行' }),
      { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }

  const incomingUrl = new URL(req.url);
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  // Strip workspaceId query param before forwarding to user backend
  const forwardParams = new URLSearchParams(incomingUrl.search);
  forwardParams.delete('workspaceId');
  const qs = forwardParams.toString();
  const targetUrl = `${cfg.url}/sandboxes/${encodeURIComponent(projectId)}/proxy${cleanSub}${qs ? `?${qs}` : ''}`;

  const headers = new Headers();
  req.headers.forEach((val, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'x-atoms-workspace'
    ) {
      return;
    }
    headers.set(key, val);
  });
  if (cfg.token) {
    headers.set('x-sandbox-token', cfg.token);
  }

  const method = req.method.toUpperCase();
  let body: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await req.arrayBuffer();
  }

  try {
    const upstream = await fetchWithTimeout(
      targetUrl,
      {
        method,
        headers,
        body: body && body.byteLength > 0 ? body : undefined,
        redirect: 'manual',
      },
      15_000
    );

    const respHeaders = new Headers(upstream.headers);
    respHeaders.set('Cache-Control', 'no-store');
    return new Response(upstream.body, {
      status: upstream.status,
      headers: respHeaders,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: `沙箱后端连接失败: ${err instanceof Error ? err.message : String(err)}`,
      }),
      { status: 502, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }
}
