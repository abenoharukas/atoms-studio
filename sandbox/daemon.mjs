import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyPreviewInBrowser } from './browser-verifier.mjs';
import {
  createSandbox,
  destroySandbox,
  getSandboxLogs,
  getSandboxMetrics,
  restartBackendServer,
  runBuildCommand,
  startBackendServer,
  stopBackendServer,
  writeProjectFiles,
} from './local-runner.mjs';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.SANDBOX_DAEMON_PORT || 8788);
const DEFAULT_TOKEN = process.env.SANDBOX_DAEMON_TOKEN || 'atoms-local-sandbox-dev';
const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 4 * 1024 * 1024;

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

export function detectBackendEntryFile(files) {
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRequestBuffer(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeds limit (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req) {
  const raw = await readRequestBuffer(req, MAX_JSON_BODY_BYTES);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('Invalid JSON request body');
  }
}

async function cleanNonDataFiles(sandbox) {
  const entries = await fsp.readdir(sandbox.rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(sandbox.rootDir, entry.name);
    if (fullPath === sandbox.dataDir) continue;
    await fsp.rm(fullPath, { recursive: true, force: true });
  }
  await fsp.mkdir(sandbox.srcDir, { recursive: true, mode: 0o700 });
}

function filterSandboxBackendFiles(files, entryFile) {
  const normEntry = String(entryFile || '').replace(/^\/+/, '');
  const out = {};
  for (const [rawPath, content] of Object.entries(files || {})) {
    const p = rawPath.replace(/^\/+/, '');
    if (
      p === normEntry ||
      p.startsWith('server/') ||
      p.startsWith('backend/') ||
      p.startsWith('public/') ||
      p === 'package.json' ||
      (normEntry.startsWith('src/') && /^src\/.*\.(?:mjs|cjs|js|json)$/i.test(p))
    ) {
      out[p] = content;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(out, normEntry) && Object.prototype.hasOwnProperty.call(files, entryFile)) {
    out[normEntry] = files[entryFile];
  }
  return out;
}

function getBackendCheckFiles(files, entryFile) {
  const result = new Set([entryFile]);
  for (const filePath of Object.keys(files)) {
    const normalized = filePath.replace(/^\/+/, '');
    if (!/\.(?:mjs|cjs|js)$/i.test(normalized)) continue;
    if (normalized.startsWith('public/')) continue;
    if (normalized.startsWith('src/components/') || normalized.startsWith('src/hooks/')) continue;
    if (normalized === 'app.js') continue;
    if (
      normalized === entryFile ||
      normalized.startsWith('server/') ||
      normalized.startsWith('backend/')
    ) {
      result.add(normalized);
    }
  }
  return Array.from(result);
}

function serializeSandboxRecord(projectId, record) {
  if (!record || !record.sandbox) {
    return {
      exists: false,
      projectId,
      state: 'not_created',
      pid: null,
      port: null,
      url: null,
      entryFile: null,
      versionId: null,
      runId: null,
      lastSyncedAt: null,
      lastBuild: null,
      lastError: null,
      metrics: null,
      logs: { entries: [], totalBytes: 0, maxBytes: 0, droppedEntries: 0, truncatedSingleChunks: 0 },
    };
  }
  const sb = record.sandbox;
  return {
    exists: true,
    projectId,
    sandboxId: sb.id,
    state: sb.state,
    pid: sb.pid,
    port: sb.port,
    url: sb.url,
    entryFile: record.entryFile || sb.entryFile,
    versionId: record.versionId || null,
    runId: record.runId || null,
    lastSyncedAt: record.lastSyncedAt || null,
    lastBuild: record.lastBuild || null,
    lastError: record.lastError || null,
    metrics: getSandboxMetrics(sb),
    logs: getSandboxLogs(sb, 80),
  };
}

export function createSandboxDaemonServer(opts = {}) {
  const host = opts.host || DEFAULT_HOST;
  const port = opts.port ?? DEFAULT_PORT;
  const token = opts.token ?? DEFAULT_TOKEN;
  const baseDir = opts.baseDir;
  const memoryLimitMb = opts.memoryLimitMb ?? 128;
  const startedAt = Date.now();

  /** @type {Map<string, any>} */
  const registry = new Map();
  /** @type {Map<string, string>} */
  const runIdIndex = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const projectLocks = new Map();
  /** @type {Map<string, { remaining: number; error: string; stderr: string }>} */
  const injectedBootFaults = new Map();

  function withProjectLock(projectId, fn) {
    const prev = projectLocks.get(projectId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.finally(() => {
      if (projectLocks.get(projectId) === cleanup) {
        projectLocks.delete(projectId);
      }
    });
    projectLocks.set(projectId, cleanup);
    return next;
  }

  async function runSyntaxCheckAndBoot(
    sandbox,
    files,
    entryFile,
    { buildTimeoutMs, bootTimeoutMs, extraEnv }
  ) {
    const backendOnlyFiles = filterSandboxBackendFiles(files, entryFile);
    await cleanNonDataFiles(sandbox);
    await writeProjectFiles(sandbox, backendOnlyFiles);

    const checkTargets = getBackendCheckFiles(backendOnlyFiles, entryFile);
    let totalBuildDurationMs = 0;
    let combinedStdout = '';
    let combinedStderr = '';

    for (const target of checkTargets) {
      const checkRes = await runBuildCommand(sandbox, process.execPath, ['--check', target], {
        timeoutMs: buildTimeoutMs,
      });
      totalBuildDurationMs += checkRes.durationMs;
      if (checkRes.stdout) combinedStdout += checkRes.stdout;
      if (checkRes.stderr) combinedStderr += checkRes.stderr;
      if (!checkRes.ok) {
        return {
          ok: false,
          stage: 'build',
          error: checkRes.timedOut
            ? `后端语法构建超时 (${buildTimeoutMs}ms): ${target}`
            : `后端语法检查失败 (${target}): ${(checkRes.stderr || checkRes.stdout || `exitCode=${checkRes.exitCode}`).trim().slice(0, 800)}`,
          buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
          bootDurationMs: null,
          stdout: combinedStdout.slice(-4000),
          stderr: combinedStderr.slice(-4000),
        };
      }
    }

    if (sandbox.state === 'running' || sandbox.pid) {
      await stopBackendServer(sandbox);
    }

    let bootInfo;
    try {
      bootInfo = await startBackendServer(sandbox, entryFile, {
        timeoutMs: bootTimeoutMs,
        healthPath: '/health',
        memoryLimitMb,
        extraEnv,
      });
    } catch (err) {
      return {
        ok: false,
        stage: 'boot',
        error: err instanceof Error ? err.message : String(err),
        buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
        bootDurationMs: null,
        stdout: combinedStdout.slice(-4000),
        stderr: combinedStderr.slice(-4000),
      };
    }

    // Post-boot HTTP smoke verification: /health + / must not 5xx
    let healthStatus = 200;
    let rootStatus = null;
    try {
      const healthRes = await fetch(`${bootInfo.url}/health`);
      healthStatus = healthRes.status;
      const rootRes = await fetch(`${bootInfo.url}/`);
      rootStatus = rootRes.status;
      if (rootStatus >= 500) {
        const errBody = (await rootRes.text().catch(() => '')).slice(0, 400);
        await stopBackendServer(sandbox);
        return {
          ok: false,
          stage: 'smoke',
          error: `后端首页 GET / 返回 HTTP ${rootStatus}: ${errBody || 'Internal Server Error'}`,
          buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
          bootDurationMs: bootInfo.bootDurationMs,
          stdout: combinedStdout.slice(-4000),
          stderr: combinedStderr.slice(-4000),
        };
      }
    } catch (err) {
      await stopBackendServer(sandbox);
      return {
        ok: false,
        stage: 'smoke',
        error: `后端启动后冒烟探测失败: ${err instanceof Error ? err.message : String(err)}`,
        buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
        bootDurationMs: bootInfo.bootDurationMs,
        stdout: combinedStdout.slice(-4000),
        stderr: combinedStderr.slice(-4000),
      };
    }

    return {
      ok: true,
      stage: 'running',
      pid: bootInfo.pid,
      port: bootInfo.port,
      url: bootInfo.url,
      buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
      bootDurationMs: bootInfo.bootDurationMs,
      healthStatus,
      rootStatus,
      stdout: combinedStdout.slice(-4000),
      stderr: combinedStderr.slice(-4000),
    };
  }

  async function handleSync(projectId, body) {
    return withProjectLock(projectId, async () => {
      const files = body?.files;
      if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
        return { status: 400, payload: { ok: false, error: 'files 不能为空' } };
      }

      const entryFile = (body.entryFile || detectBackendEntryFile(files) || '').trim();
      if (!entryFile || !Object.prototype.hasOwnProperty.call(files, entryFile)) {
        return {
          status: 400,
          payload: { ok: false, error: '未找到有效的后端入口文件（如 src/server.mjs）' },
        };
      }

      const buildTimeoutMs = Math.min(30_000, Math.max(500, Number(body.buildTimeoutMs || 12_000)));
      const bootTimeoutMs = Math.min(20_000, Math.max(1_000, Number(body.bootTimeoutMs || 8_000)));
      const rollbackOnFailure = body.rollbackOnFailure !== false;

      let record = registry.get(projectId);
      if (!record || !record.sandbox || record.sandbox.state === 'destroyed') {
        const sandbox = await createSandbox(projectId, {
          baseDir,
          memoryLimitMb,
        });
        record = {
          sandbox,
          entryFile,
          versionId: null,
          runId: null,
          lastSyncedAt: null,
          lastBuild: null,
          lastError: null,
          lastGoodFiles: null,
          lastGoodEntryFile: null,
          lastGoodVersionId: null,
          lastGoodExtraEnv: null,
        };
        registry.set(projectId, record);
      }

      const extraEnv = {};
      if (typeof body.dataApiUrl === 'string' && body.dataApiUrl.trim()) {
        extraEnv.ATOMS_DATA_API_URL = body.dataApiUrl.trim();
      }
      if (typeof body.dataApiToken === 'string' && body.dataApiToken.trim()) {
        extraEnv.ATOMS_DATA_API_TOKEN = body.dataApiToken.trim();
      }
      if (typeof body.dataScope === 'string' && body.dataScope.trim()) {
        extraEnv.ATOMS_DATA_SCOPE = body.dataScope.trim();
      }
      extraEnv.ATOMS_PROJECT_ID = projectId;

      if (typeof body.runId === 'string' && body.runId.trim()) {
        record.runId = body.runId.trim();
        runIdIndex.set(record.runId, projectId);
      }

      const injectedFault = injectedBootFaults.get(projectId);
      if (injectedFault && injectedFault.remaining > 0) {
        injectedFault.remaining -= 1;
        if (injectedFault.remaining <= 0) {
          injectedBootFaults.delete(projectId);
        }
        record.lastError = injectedFault.error;
        record.lastBuild = {
          ok: false,
          stage: 'boot',
          buildDurationMs: 12,
          bootDurationMs: null,
          at: new Date().toISOString(),
        };
        return {
          status: 422,
          payload: {
            ok: false,
            stage: 'boot',
            error: injectedFault.error,
            rolledBack: Boolean(record.lastGoodFiles && record.sandbox.state === 'running'),
            buildDurationMs: 12,
            bootDurationMs: null,
            stdout: '',
            stderr: injectedFault.stderr,
            logs: getSandboxLogs(record.sandbox, 40),
            sandbox: serializeSandboxRecord(projectId, record),
          },
        };
      }

      const result = await runSyntaxCheckAndBoot(record.sandbox, files, entryFile, {
        buildTimeoutMs,
        bootTimeoutMs,
        extraEnv,
      });

      if (!result.ok) {
        const failureLogs = getSandboxLogs(record.sandbox, 40);
        let rolledBack = false;
        if (rollbackOnFailure && record.lastGoodFiles && record.lastGoodEntryFile) {
          const restoreRes = await runSyntaxCheckAndBoot(
            record.sandbox,
            record.lastGoodFiles,
            record.lastGoodEntryFile,
            {
              buildTimeoutMs: 10_000,
              bootTimeoutMs: 6_000,
              extraEnv: record.lastGoodExtraEnv || extraEnv,
            }
          ).catch(() => null);
          rolledBack = Boolean(restoreRes?.ok);
        }
        record.lastError = result.error;
        record.lastBuild = {
          ok: false,
          stage: result.stage,
          buildDurationMs: result.buildDurationMs,
          bootDurationMs: result.bootDurationMs,
          at: new Date().toISOString(),
        };
        return {
          status: 422,
          payload: {
            ok: false,
            stage: result.stage,
            error: result.error,
            rolledBack,
            buildDurationMs: result.buildDurationMs,
            bootDurationMs: result.bootDurationMs,
            stdout: result.stdout,
            stderr: result.stderr,
            logs: failureLogs,
            sandbox: serializeSandboxRecord(projectId, record),
          },
        };
      }

      record.entryFile = entryFile;
      record.versionId = body.versionId || record.versionId;
      record.lastSyncedAt = new Date().toISOString();
      record.lastError = null;
      record.lastGoodFiles = { ...files };
      record.lastGoodEntryFile = entryFile;
      record.lastGoodVersionId = record.versionId;
      record.lastGoodExtraEnv = { ...extraEnv };
      record.lastBuild = {
        ok: true,
        stage: 'running',
        buildDurationMs: result.buildDurationMs,
        bootDurationMs: result.bootDurationMs,
        healthStatus: result.healthStatus,
        rootStatus: result.rootStatus,
        at: record.lastSyncedAt,
      };

      return {
        status: 200,
        payload: {
          ok: true,
          stage: 'running',
          pid: result.pid,
          port: result.port,
          url: result.url,
          entryFile,
          versionId: record.versionId,
          buildDurationMs: result.buildDurationMs,
          bootDurationMs: result.bootDurationMs,
          healthStatus: result.healthStatus,
          rootStatus: result.rootStatus,
          sandbox: serializeSandboxRecord(projectId, record),
        },
      };
    });
  }

  async function handleProxy(req, res, projectId, proxySuffix, search) {
    const record = registry.get(projectId);
    if (!record?.sandbox || record.sandbox.state !== 'running' || !record.sandbox.url) {
      return sendJson(res, 503, {
        ok: false,
        error: '项目独立后端沙箱未运行，请先同步启动沙箱',
      });
    }

    const cleanSuffix = proxySuffix.startsWith('/') ? proxySuffix : `/${proxySuffix}`;
    const targetUrl = `${record.sandbox.url}${cleanSuffix}${search || ''}`;

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding' ||
        lower === 'x-sandbox-token'
      ) {
        continue;
      }
      if (Array.isArray(v)) {
        forwardHeaders[k] = v.join(', ');
      } else if (typeof v === 'string') {
        forwardHeaders[k] = v;
      }
    }

    const method = (req.method || 'GET').toUpperCase();
    let bodyBuf;
    if (method !== 'GET' && method !== 'HEAD') {
      bodyBuf = await readRequestBuffer(req, MAX_PROXY_BODY_BYTES);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const upstream = await fetch(targetUrl, {
        method,
        headers: forwardHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });

      const outHeaders = {
        'x-atoms-sandbox-pid': String(record.sandbox.pid || ''),
        'x-atoms-sandbox-port': String(record.sandbox.port || ''),
      };
      upstream.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') {
          return;
        }
        outHeaders[key] = val;
      });

      const respBuf = Buffer.from(await upstream.arrayBuffer());
      outHeaders['content-length'] = String(respBuf.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: `沙箱后端代理请求失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${host}:${port}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
          activeSandboxes: Array.from(registry.values()).filter(
            (r) => r.sandbox?.state === 'running'
          ).length,
          totalSandboxes: registry.size,
        });
      }

      if (token) {
        const supplied = req.headers['x-sandbox-token'];
        if (supplied !== token) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized sandbox daemon request' });
        }
      }

      if (pathname === '/sandboxes' && method === 'GET') {
        const items = [];
        for (const [projectId, record] of registry.entries()) {
          items.push(serializeSandboxRecord(projectId, record));
        }
        return sendJson(res, 200, { ok: true, sandboxes: items });
      }

      const byRunMatch = pathname.match(/^\/sandboxes\/by-run\/([^/]+)$/);
      if (byRunMatch && method === 'GET') {
        const runId = decodeURIComponent(byRunMatch[1]);
        const projectId = runIdIndex.get(runId);
        if (!projectId || !registry.has(projectId)) {
          return sendJson(res, 404, { ok: false, error: '未找到该任务对应的沙箱实例' });
        }
        return sendJson(res, 200, {
          ok: true,
          sandbox: serializeSandboxRecord(projectId, registry.get(projectId)),
        });
      }

      const proxyMatch = pathname.match(/^\/sandboxes\/([^/]+)\/proxy(\/.*)?$/);
      if (proxyMatch) {
        const projectId = decodeURIComponent(proxyMatch[1]);
        const proxySuffix = proxyMatch[2] || '/';
        return await handleProxy(req, res, projectId, proxySuffix, parsedUrl.search);
      }

      const actionMatch = pathname.match(
        /^\/sandboxes\/([^/]+)(?:\/(sync|restart|stop|logs|verify-browser))?$/
      );
      if (!actionMatch) {
        return sendJson(res, 404, { ok: false, error: 'Not Found' });
      }

      const projectId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2] || '';

      if (!action && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          sandbox: serializeSandboxRecord(projectId, registry.get(projectId)),
        });
      }

      if (action === 'logs' && method === 'GET') {
        const record = registry.get(projectId);
        return sendJson(res, 200, {
          ok: true,
          logs: record?.sandbox ? getSandboxLogs(record.sandbox, 120) : { entries: [] },
          metrics: record?.sandbox ? getSandboxMetrics(record.sandbox) : null,
        });
      }

      if (action === 'verify-browser' && method === 'POST') {
        const body = await readJsonBody(req);
        const previewUrl = typeof body.previewUrl === 'string' ? body.previewUrl.trim() : '';
        if (!previewUrl || !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(previewUrl)) {
          return sendJson(res, 400, {
            ok: false,
            error: 'previewUrl 必须为本机 127.0.0.1/localhost 预览地址',
          });
        }
        const report = await verifyPreviewInBrowser({
          previewUrl,
          timeoutMs: Math.min(25_000, Math.max(3_000, Number(body.timeoutMs || 15_000))),
          probeText: typeof body.probeText === 'string' ? body.probeText : '沙箱自动校验任务',
        });
        return sendJson(res, 200, report);
      }

      if (action === 'sync' && method === 'POST') {
        const body = await readJsonBody(req);
        const { status, payload } = await handleSync(projectId, body);
        return sendJson(res, status, payload);
      }

      if (action === 'restart' && method === 'POST') {
        return await withProjectLock(projectId, async () => {
          const record = registry.get(projectId);
          if (!record?.sandbox || !record.entryFile) {
            return sendJson(res, 404, { ok: false, error: '沙箱尚未初始化' });
          }
          try {
            const info = await restartBackendServer(record.sandbox, record.entryFile, {
              healthPath: '/health',
              memoryLimitMb,
            });
            record.lastError = null;
            return sendJson(res, 200, {
              ok: true,
              ...info,
              sandbox: serializeSandboxRecord(projectId, record),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            record.lastError = msg;
            return sendJson(res, 500, { ok: false, error: msg });
          }
        });
      }

      if (action === 'stop' && method === 'POST') {
        return await withProjectLock(projectId, async () => {
          const record = registry.get(projectId);
          if (!record?.sandbox) {
            return sendJson(res, 200, { ok: true, stopped: true });
          }
          const stopRes = await stopBackendServer(record.sandbox);
          return sendJson(res, 200, {
            ok: true,
            ...stopRes,
            sandbox: serializeSandboxRecord(projectId, record),
          });
        });
      }

      if (!action && method === 'DELETE') {
        return await withProjectLock(projectId, async () => {
          const record = registry.get(projectId);
          if (!record?.sandbox) {
            return sendJson(res, 200, { ok: true, destroyed: true });
          }
          const destroyRes = await destroySandbox(record.sandbox);
          registry.delete(projectId);
          return sendJson(res, 200, { ok: true, ...destroyRes });
        });
      }

      return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: msg });
    }
  });

  async function destroyAll() {
    const entries = Array.from(registry.entries());
    await Promise.allSettled(
      entries.map(async ([projectId, record]) => {
        if (record?.sandbox && record.sandbox.state !== 'destroyed') {
          await destroySandbox(record.sandbox);
        }
        registry.delete(projectId);
      })
    );
  }

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve({
          host,
          port: boundPort,
          url: `http://${host}:${boundPort}`,
          token,
        });
      });
    });
  }

  async function close() {
    await destroyAll();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    registry,
    start,
    close,
    destroyAll,
    injectBootFault(projectId, { count = 1, error, stderr }) {
      injectedBootFaults.set(projectId, {
        remaining: count,
        error: error || 'Simulated backend boot crash: process exited with code 1',
        stderr: stderr || 'Error: Simulated startup crash in server/index.mjs (E_BOOT_FAIL)',
      });
    },
    clearBootFault(projectId) {
      injectedBootFaults.delete(projectId);
    },
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const daemon = createSandboxDaemonServer();
  const info = await daemon.start();
  console.log(
    `[sandbox-daemon] Listening on ${info.url} (pid=${process.pid}, token=${info.token ? 'enabled' : 'disabled'})`
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[sandbox-daemon] Received ${signal}, cleaning up all sandboxes...`);
    await daemon.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
