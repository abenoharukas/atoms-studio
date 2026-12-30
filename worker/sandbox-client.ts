import {
  parseProjectRuntimeConfig,
  type ResolvedRuntimeConfig,
  type RuntimeConfigDiagnostic,
} from '../shared/runtime-config.ts';
import type { SandboxStatusSnapshot, VirtualFiles } from '../src/types.ts';

export { parseProjectRuntimeConfig, type ResolvedRuntimeConfig, type RuntimeConfigDiagnostic };

export function isBackendFilePath(filePath: string): boolean {
  const norm = String(filePath || '').replace(/^\/+/, '').toLowerCase();
  if (!norm) return false;
  if (norm.startsWith('server/') || norm.startsWith('backend/')) return true;
  if (/^(?:src\/)?(?:server|backend)\.(?:mjs|cjs|js|ts|py|go)$/i.test(norm)) return true;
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

export function hasSandboxFrontendProject(files: VirtualFiles | undefined | null): boolean {
  const parsed = parseProjectRuntimeConfig(files);
  if (parsed.hasExplicitConfig && !parsed.ok) return true;
  return parsed.needsSandboxFrontend;
}

export function hasCompiledFrontendFiles(files: VirtualFiles | undefined | null): boolean {
  if (hasSandboxFrontendProject(files)) return false;
  const frontend = stripBackendFiles(files);
  return Boolean(
    frontend['index.html'] ||
      frontend['src/App.tsx'] ||
      frontend['src/App.jsx'] ||
      frontend['src/main.tsx'] ||
      frontend['src/main.jsx']
  );
}

export function needsSandboxExecution(files: VirtualFiles | undefined | null): boolean {
  const parsed = parseProjectRuntimeConfig(files);
  return parsed.needsSandboxExecution;
}

export function detectBackendEntryFile(files: VirtualFiles | undefined | null): string | null {
  const parsed = parseProjectRuntimeConfig(files);
  if (!parsed.backend?.entry) return null;
  return parsed.workdir === '.'
    ? parsed.backend.entry
    : `${parsed.workdir}/${parsed.backend.entry}`;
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
  stage: 'running' | 'install' | 'build' | 'boot' | 'smoke' | 'config' | 'toolchain' | 'unavailable';
  error?: string;
  diagnostics?: RuntimeConfigDiagnostic[];
  rolledBack?: boolean;
  pid?: number | null;
  port?: number | null;
  url?: string | null;
  frontendPid?: number | null;
  frontendPort?: number | null;
  frontendUrl?: string | null;
  previewOrigin?: string | null;
  previewPort?: number | null;
  previewUrl?: string | null;
  previewExpiresAt?: number | null;
  mode?: string | null;
  framework?: string | null;
  workdir?: string | null;
  backendRuntime?: string | null;
  entryFile?: string | null;
  runId?: string | null;
  installDurationMs?: number | null;
  installCacheHit?: boolean;
  lockfile?: string | null;
  buildDurationMs?: number | null;
  bootDurationMs?: number | null;
  healthStatus?: number;
  rootStatus?: number;
  stderr?: string;
  stdout?: string;
  sandbox?: Omit<SandboxStatusSnapshot, 'daemonAvailable' | 'hasBackendFiles'>;
}

export interface SandboxPreviewTicketResult {
  ok: boolean;
  daemonAvailable: boolean;
  ticket?: string;
  origin?: string;
  url?: string;
  expiresAt?: number;
  instanceId?: string;
  versionId?: string | null;
  runId?: string | null;
  mode?: string | null;
  framework?: string | null;
  error?: string;
}

export function isSandboxBackendPrompt(prompt: string): boolean {
  return /(?:独立后端|后端沙箱|全栈后端|服务端校验|服务端接口|后端接口|后端服务|node\s*后端|node\s*服务|node\.js\s*后端|python\s*后端|python\s*服务|go\s*后端|golang\s*后端|server\.mjs|main\.py|main\.go|rest\s*api\s*后端|本地沙箱|沙箱运行)/i.test(
    prompt || ''
  );
}

export function isPolyglotFrontendPrompt(prompt: string): boolean {
  return /\b(?:vue\s*3?|svelte|vite)\b/i.test(prompt || '');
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
    logicalProjectId?: string;
    files: VirtualFiles;
    entryFile?: string | null;
    versionId?: string | null;
    runId?: string | null;
    dataApiUrl?: string;
    dataApiToken?: string;
    dataTokenId?: string;
    dataTokenExpiresAt?: string;
    dataTokenRenewUrl?: string;
    dataScope?: string;
    studioOrigin?: string;
    productionBuild?: boolean;
    rollbackOnFailure?: boolean;
    installTimeoutMs?: number;
    buildTimeoutMs?: number;
    bootTimeoutMs?: number;
  }
): Promise<SandboxSyncResult> {
  const parsedCfg = parseProjectRuntimeConfig(opts.files, {
    legacyEntryHint: opts.entryFile || null,
  });
  if (!parsedCfg.ok) {
    return {
      daemonAvailable: true,
      ok: false,
      stage: 'config',
      error: parsedCfg.errors[0]?.message || '运行配置校验失败',
      diagnostics: parsedCfg.errors,
    };
  }

  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  const entryFile = parsedCfg.backend?.entry || opts.entryFile || null;
  if (!cfg || !parsedCfg.needsSandboxExecution) {
    return {
      daemonAvailable: false,
      ok: false,
      stage: 'unavailable',
      entryFile,
      error: !parsedCfg.needsSandboxExecution
        ? '项目中未检测到后端入口或沙箱工程配置'
        : '本地沙箱服务未启用',
    };
  }

  const isHeavyInstall = Boolean(parsedCfg.install || parsedCfg.needsSandboxFrontend);
  const httpTimeoutMs = isHeavyInstall ? 150_000 : 35_000;

  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(opts.projectId)}/sync`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          files: opts.files,
          entryFile: entryFile || undefined,
          logicalProjectId: opts.logicalProjectId || undefined,
          versionId: opts.versionId || undefined,
          runId: opts.runId || undefined,
          dataApiUrl: opts.dataApiUrl || undefined,
          dataApiToken: opts.dataApiToken || undefined,
          dataTokenId: opts.dataTokenId || undefined,
          dataTokenExpiresAt: opts.dataTokenExpiresAt || undefined,
          dataTokenRenewUrl: opts.dataTokenRenewUrl || undefined,
          dataScope: opts.dataScope || 'default',
          studioOrigin: opts.studioOrigin || requestOrigin || undefined,
          productionBuild: Boolean(opts.productionBuild),
          rollbackOnFailure: opts.rollbackOnFailure !== false,
          installTimeoutMs: opts.installTimeoutMs,
          buildTimeoutMs: opts.buildTimeoutMs,
          bootTimeoutMs: opts.bootTimeoutMs,
        }),
      },
      httpTimeoutMs
    );

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.ok) {
      return {
        daemonAvailable: true,
        ok: false,
        stage: (data.stage as SandboxSyncResult['stage']) || 'build',
        error: String(data.error || `沙箱同步失败 (HTTP ${res.status})`),
        diagnostics: Array.isArray(data.diagnostics)
          ? (data.diagnostics as RuntimeConfigDiagnostic[])
          : undefined,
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
      frontendPid: typeof data.frontendPid === 'number' ? data.frontendPid : null,
      frontendPort: typeof data.frontendPort === 'number' ? data.frontendPort : null,
      frontendUrl: typeof data.frontendUrl === 'string' ? data.frontendUrl : null,
      previewOrigin: typeof data.previewOrigin === 'string' ? data.previewOrigin : null,
      previewPort: typeof data.previewPort === 'number' ? data.previewPort : null,
      previewUrl: typeof data.previewUrl === 'string' ? data.previewUrl : null,
      previewExpiresAt: typeof data.previewExpiresAt === 'number' ? data.previewExpiresAt : null,
      mode: typeof data.mode === 'string' ? data.mode : null,
      framework: typeof data.framework === 'string' ? data.framework : null,
      workdir: typeof data.workdir === 'string' ? data.workdir : null,
      backendRuntime: typeof data.backendRuntime === 'string' ? data.backendRuntime : null,
      entryFile: typeof data.entryFile === 'string' ? data.entryFile : entryFile,
      runId: typeof data.runId === 'string' ? data.runId : opts.runId || null,
      installDurationMs: typeof data.installDurationMs === 'number' ? data.installDurationMs : null,
      installCacheHit: Boolean(data.installCacheHit),
      lockfile: typeof data.lockfile === 'string' ? data.lockfile : null,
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

export async function issueSandboxPreviewTicket(
  env: Env,
  requestOrigin: string | undefined,
  instanceId: string,
  studioOrigin?: string,
  sessionTtlMs?: number
): Promise<SandboxPreviewTicketResult> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) {
    return { ok: false, daemonAvailable: false, error: '本地沙箱服务未启用' };
  }
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}/preview-ticket`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          studioOrigin: studioOrigin || requestOrigin,
          sessionTtlMs,
        }),
      },
      4_000
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        daemonAvailable: true,
        error: String(data.error || `签发预览票据失败 (HTTP ${res.status})`),
      };
    }
    return {
      ok: true,
      daemonAvailable: true,
      ticket: typeof data.ticket === 'string' ? data.ticket : undefined,
      origin: typeof data.origin === 'string' ? data.origin : undefined,
      url: typeof data.url === 'string' ? data.url : undefined,
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined,
      instanceId: typeof data.instanceId === 'string' ? data.instanceId : instanceId,
      versionId: typeof data.versionId === 'string' ? data.versionId : null,
      runId: typeof data.runId === 'string' ? data.runId : null,
      mode: typeof data.mode === 'string' ? data.mode : null,
      framework: typeof data.framework === 'string' ? data.framework : null,
    };
  } catch (err) {
    return {
      ok: false,
      daemonAvailable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function getProjectSandboxStatus(
  env: Env,
  requestOrigin: string | undefined,
  instanceId: string,
  files?: VirtualFiles | null
): Promise<SandboxStatusSnapshot> {
  const entryFile = detectBackendEntryFile(files);
  const hasSandboxProject = needsSandboxExecution(files);
  const baseEmpty: SandboxStatusSnapshot = {
    daemonAvailable: false,
    hasBackendFiles: Boolean(entryFile),
    hasSandboxProject,
    entryFile,
    exists: false,
    projectId: instanceId,
    state: 'unavailable',
    pid: null,
    port: null,
    url: null,
    frontendPid: null,
    frontendPort: null,
    frontendUrl: null,
    previewOrigin: null,
    previewPort: null,
    mode: null,
    framework: null,
    backendRuntime: null,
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
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}`,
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
      hasSandboxProject,
      entryFile: data.sandbox.entryFile || entryFile,
    };
  } catch {
    return baseEmpty;
  }
}

export async function restartProjectSandbox(
  env: Env,
  requestOrigin: string | undefined,
  instanceId: string
): Promise<{ ok: boolean; error?: string; pid?: number; port?: number; sandbox?: unknown }> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return { ok: false, error: '本地沙箱服务未启用' };
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}/restart`,
      {
        method: 'POST',
        headers: daemonHeaders(cfg),
      },
      30_000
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
  instanceId: string
): Promise<{ ok: boolean; error?: string }> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return { ok: false, error: '本地沙箱服务未启用' };
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}/stop`,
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
  instanceId: string,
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
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}/verify-browser`,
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
  instanceId: string
): Promise<{ ok: boolean; error?: string }> {
  const cfg = resolveSandboxDaemonConfig(env, requestOrigin);
  if (!cfg) return { ok: true };
  try {
    const res = await fetchWithTimeout(
      `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}`,
      {
        method: 'DELETE',
        headers: daemonHeaders(cfg),
      },
      5_000
    );
    if (!res.ok && res.status !== 404) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function proxyRequestToSandbox(
  env: Env,
  requestOrigin: string | undefined,
  instanceId: string,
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
  const forwardParams = new URLSearchParams(incomingUrl.search);
  forwardParams.delete('workspaceId');
  const qs = forwardParams.toString();
  const targetUrl = `${cfg.url}/sandboxes/${encodeURIComponent(instanceId)}/proxy${cleanSub}${qs ? `?${qs}` : ''}`;

  const headers = new Headers();
  req.headers.forEach((val, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'x-atoms-workspace' ||
      lower === 'cookie'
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
    respHeaders.delete('set-cookie');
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
