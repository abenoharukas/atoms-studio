import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyPreviewInBrowser } from './browser-verifier.mjs';
import {
  createSandbox,
  destroySandbox,
  getSandboxLogs,
  getSandboxMetrics,
  resolveInsideRoot,
  runSandboxedCommand,
  startBackendServer,
  startSandboxedService,
  stopAllSandboxedServices,
  stopSandboxedService,
  writeProjectFiles,
} from './local-runner.mjs';
import { createInstancePreviewGateway } from './preview-gateway.mjs';
import { createControlledRegistryProxy } from './registry-proxy.mjs';
import {
  detectBackendEntryFile,
  getHostToolchainSnapshot,
  resolveProjectRuntimeConfig,
} from './runtime-config.mjs';

export { detectBackendEntryFile };

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.SANDBOX_DAEMON_PORT || 8788);
const DEFAULT_TOKEN = process.env.SANDBOX_DAEMON_TOKEN || 'atoms-local-sandbox-dev';
const DEFAULT_BASE_DIR = '/tmp/atoms-sandboxes';
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 8 * 1024 * 1024;

const PRESERVED_TOP_ENTRIES = new Set([
  'data',
  'node_modules',
  '.atoms-tmp',
  '.atoms-home',
  '.atoms-cache',
  '.vite',
]);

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

function normalizeProjectFiles(files) {
  const out = {};
  for (const [rawPath, content] of Object.entries(files || {})) {
    const p = String(rawPath || '').replace(/^\/+/, '').replace(/\\/g, '/');
    if (!p || p.startsWith('node_modules/') || p.includes('/node_modules/') || p.startsWith('.atoms-')) {
      continue;
    }
    out[p] = typeof content === 'string' ? content : String(content);
  }
  return out;
}

function filterLegacyBackendFiles(files, entryFile) {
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
      p === 'atoms.runtime.json' ||
      (normEntry.startsWith('src/') && /^src\/.*\.(?:mjs|cjs|js|json)$/i.test(p))
    ) {
      out[p] = content;
    }
  }
  if (
    !Object.prototype.hasOwnProperty.call(out, normEntry) &&
    Object.prototype.hasOwnProperty.call(files, entryFile)
  ) {
    out[normEntry] = files[entryFile];
  }
  return out;
}

function getBackendNodeCheckFiles(files, entryFile, workdir) {
  const prefix = workdir && workdir !== '.' ? `${workdir}/` : '';
  const fullEntry = `${prefix}${entryFile}`;
  const result = new Set([entryFile]);
  for (const filePath of Object.keys(files)) {
    const normalized = filePath.replace(/^\/+/, '');
    if (prefix && !normalized.startsWith(prefix)) continue;
    const rel = prefix ? normalized.slice(prefix.length) : normalized;
    if (!/\.(?:mjs|cjs|js)$/i.test(rel)) continue;
    if (rel.startsWith('public/')) continue;
    if (rel.startsWith('src/components/') || rel.startsWith('src/hooks/')) continue;
    if (rel === 'app.js' || rel.startsWith('vite.config.')) continue;
    if (
      normalized === fullEntry ||
      rel.startsWith('server/') ||
      rel.startsWith('backend/')
    ) {
      result.add(rel);
    }
  }
  return Array.from(result);
}

function workdirFileKey(workdir, rel) {
  const clean = String(rel || '').replace(/^\/+/, '');
  return !workdir || workdir === '.' ? clean : `${workdir}/${clean}`;
}

function computeDependencyFingerprint(files, runtime) {
  if (!runtime.install) return null;
  const pkgKey = workdirFileKey(runtime.workdir, 'package.json');
  const lockKey = runtime.lockfile ? workdirFileKey(runtime.workdir, runtime.lockfile) : null;
  const pkgJson = files[pkgKey] || '';
  const lockContent = lockKey ? files[lockKey] || '' : '';
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        node: process.version,
        arch: `${process.platform}-${process.arch}`,
        pm: runtime.packageManager,
        pmVersion: runtime.toolVersions?.[runtime.packageManager] || '',
        workdir: runtime.workdir,
        ignoreScripts: true, // Platform policy enforces ignore-scripts
        pkgJson,
        lockContent,
      })
    )
    .digest('hex')
    .slice(0, 24);
}

async function syncSourceFilesIncrementally(sandbox, nextFiles, prevFiles) {
  const prevMap = prevFiles || {};
  const removed = [];
  const changed = {};

  for (const oldPath of Object.keys(prevMap)) {
    if (!Object.prototype.hasOwnProperty.call(nextFiles, oldPath)) {
      removed.push(oldPath);
    }
  }

  if (!prevFiles) {
    const entries = await fsp.readdir(sandbox.rootDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (PRESERVED_TOP_ENTRIES.has(entry.name)) continue;
      await fsp.rm(path.join(sandbox.rootDir, entry.name), { recursive: true, force: true });
    }
    await fsp.mkdir(sandbox.srcDir, { recursive: true, mode: 0o700 });
  } else {
    for (const rel of removed) {
      try {
        const abs = resolveInsideRoot(sandbox.rootDir, rel);
        await fsp.rm(abs, { force: true });
      } catch {}
    }
  }

  for (const [rel, content] of Object.entries(nextFiles)) {
    if (!prevFiles || prevMap[rel] !== content) {
      changed[rel] = content;
    }
  }

  if (Object.keys(changed).length > 0) {
    await writeProjectFiles(sandbox, changed);
  }

  return {
    writtenCount: Object.keys(changed).length,
    removedCount: removed.length,
    changedPaths: Object.keys(changed),
  };
}

function getDepCacheDir(baseDir, fingerprint) {
  const root = baseDir || DEFAULT_BASE_DIR;
  return path.join(root, '.atoms-dep-cache', fingerprint);
}

async function tryRestoreDepsFromCache(workdirAbs, baseDir, fingerprint, lockfileName) {
  if (!fingerprint) return { hit: false };
  const cacheDir = getDepCacheDir(baseDir, fingerprint);
  const cachedModules = path.join(cacheDir, 'node_modules');
  const marker = path.join(cacheDir, '.verified-ok');
  if (!fs.existsSync(cachedModules) || !fs.existsSync(marker)) return { hit: false };

  const targetModules = path.join(workdirAbs, 'node_modules');
  await fsp.mkdir(workdirAbs, { recursive: true, mode: 0o700 });
  await fsp.rm(targetModules, { recursive: true, force: true });
  await fsp.cp(cachedModules, targetModules, { recursive: true, verbatimSymlinks: true });

  let restoredLockfile = null;
  if (lockfileName) {
    const cachedLock = path.join(cacheDir, lockfileName);
    if (fs.existsSync(cachedLock)) {
      restoredLockfile = await fsp.readFile(cachedLock, 'utf8');
      const targetLock = path.join(workdirAbs, lockfileName);
      if (!fs.existsSync(targetLock)) {
        await fsp.writeFile(targetLock, restoredLockfile, 'utf8');
      }
    }
  }
  return { hit: true, lockfile: restoredLockfile };
}

async function saveDepsToCache(workdirAbs, baseDir, fingerprint, lockfileName) {
  if (!fingerprint) return;
  const srcModules = path.join(workdirAbs, 'node_modules');
  if (!fs.existsSync(srcModules)) return;

  const cacheDir = getDepCacheDir(baseDir, fingerprint);
  const tempCacheDir = `${cacheDir}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.mkdir(path.dirname(cacheDir), { recursive: true, mode: 0o700 });
    await fsp.mkdir(tempCacheDir, { recursive: true, mode: 0o700 });
    await fsp.cp(srcModules, path.join(tempCacheDir, 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
    });
    if (lockfileName) {
      const lockSrc = path.join(workdirAbs, lockfileName);
      if (fs.existsSync(lockSrc)) {
        await fsp.copyFile(lockSrc, path.join(tempCacheDir, lockfileName));
      }
    }
    await fsp.writeFile(path.join(tempCacheDir, '.verified-ok'), new Date().toISOString(), 'utf8');
    await fsp.rm(cacheDir, { recursive: true, force: true });
    await fsp.rename(tempCacheDir, cacheDir);
  } catch {
    await fsp.rm(tempCacheDir, { recursive: true, force: true }).catch(() => {});
  }
}

function serializeSandboxRecord(instanceId, record) {
  if (!record || !record.sandbox) {
    return {
      exists: false,
      projectId: instanceId,
      state: 'not_created',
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
      workdir: null,
      entryFile: null,
      versionId: null,
      runId: null,
      renewalCount: 0,
      lastRenewedAt: null,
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
    projectId: record.logicalProjectId || instanceId,
    instanceId,
    sandboxId: sb.id,
    state: sb.state,
    pid: sb.pid,
    port: sb.port,
    url: sb.url,
    frontendPid: sb.frontendPid ?? null,
    frontendPort: sb.frontendPort ?? null,
    frontendUrl: sb.frontendUrl ?? null,
    previewOrigin: record.gateway?.origin ?? null,
    previewPort: record.gateway?.port ?? null,
    mode: record.runtime?.mode ?? null,
    framework: record.runtime?.framework ?? null,
    workdir: record.runtime?.workdir ?? '.',
    backendRuntime: record.runtime?.backend?.runtime ?? null,
    entryFile: record.entryFile || sb.entryFile || record.runtime?.backend?.entry || null,
    versionId: record.versionId || null,
    runId: record.runId || null,
    renewalCount: record.renewalCount || 0,
    lastRenewedAt: record.lastRenewedAt || null,
    tokenExpiresAt: record.tokenExpiresAt || null,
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
  const baseDir = opts.baseDir || DEFAULT_BASE_DIR;
  const memoryLimitMb = opts.memoryLimitMb ?? 128;
  const startedAt = Date.now();

  const registryProxy = createControlledRegistryProxy({
    upstreamRegistry: opts.upstreamRegistry,
    allowLocalUpstream: opts.allowLocalUpstream,
  });

  /** @type {Map<string, any>} */
  const registry = new Map();
  /** @type {Map<string, string>} */
  const runIdIndex = new Map();
  /** @type {Map<string, Promise<unknown>>} */
  const projectLocks = new Map();
  /** @type {Map<string, { remaining: number; error: string; stderr: string }>} */
  const injectedBootFaults = new Map();

  let registryProxyEnabled = true;

  function withInstanceLock(instanceId, fn) {
    const prev = projectLocks.get(instanceId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.finally(() => {
      if (projectLocks.get(instanceId) === cleanup) {
        projectLocks.delete(instanceId);
      }
    });
    projectLocks.set(instanceId, cleanup);
    return next;
  }

  function clearRenewalTimer(record) {
    if (!record) return;
    if (record.renewalTimer) {
      clearTimeout(record.renewalTimer);
      record.renewalTimer = null;
    }
    record.renewalInFlight = false;
  }

  /**
   * Automatic short-lived business data token renewal (TODO Section 3).
   * Runs inside the trusted daemon — generated code NEVER sees the daemon management credential.
   * Extends the active token's expiry in place without restarting the running backend process!
   */
  function scheduleTokenRenewal(instanceId, record) {
    clearRenewalTimer(record);
    if (!record?.renewalConfig || !record.sandbox || record.sandbox.state !== 'running') {
      return;
    }
    const { renewUrl, tokenId, runId, expiresAt } = record.renewalConfig;
    if (!renewUrl || !tokenId || !runId || !expiresAt) return;

    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const remainingMs = expiresMs - Date.now();
    if (remainingMs <= 0) return;

    // Trigger when remaining TTL drops below 25% (wait 75% of remaining TTL)
    const delayMs = Math.max(150, Math.floor(remainingMs * 0.72));

    record.renewalTimer = setTimeout(async () => {
      if (!registry.has(instanceId) || record.sandbox?.state !== 'running') return;
      if (record.renewalInFlight) return;
      record.renewalInFlight = true;

      const backoffs = [1_000, 2_000, 4_000];
      try {
        for (let attempt = 0; attempt <= backoffs.length; attempt += 1) {
          if (!registry.has(instanceId) || record.sandbox?.state !== 'running') return;
          if (Date.now() >= Date.parse(record.renewalConfig.expiresAt)) return;
          try {
            const controller = new AbortController();
            const reqTimer = setTimeout(() => controller.abort(), 5_000);
            let res;
            try {
              res = await fetch(renewUrl, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(token ? { 'x-sandbox-token': token } : {}),
                },
                body: JSON.stringify({
                  instanceId,
                  tokenId,
                  runId,
                }),
                signal: controller.signal,
              });
            } finally {
              clearTimeout(reqTimer);
            }

            if (res.status === 401 || res.status === 403 || res.status === 404) {
              // Revoked or unauthorized — stop immediately, never retry
              return;
            }
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              if (data.ok && typeof data.expiresAt === 'string') {
                record.renewalConfig.expiresAt = data.expiresAt;
                record.tokenExpiresAt = data.expiresAt;
                record.renewalCount = (record.renewalCount || 0) + 1;
                record.lastRenewedAt = new Date().toISOString();
                record.renewalInFlight = false;
                scheduleTokenRenewal(instanceId, record);
                return;
              }
            }
          } catch {
            // Transient network error -> retry with bounded backoff
          }
          if (attempt < backoffs.length) {
            await new Promise((r) => setTimeout(r, backoffs[attempt]));
          }
        }
      } finally {
        record.renewalInFlight = false;
      }
    }, delayMs);
    record.renewalTimer.unref();
  }

  async function ensurePreviewGateway(instanceId, record, targetInfo) {
    if (!record.gateway) {
      const gw = createInstancePreviewGateway({
        projectId: record.logicalProjectId || instanceId,
        instanceId,
        ...targetInfo,
      });
      await gw.start();
      record.gateway = gw;
    } else {
      record.gateway.updateTarget(targetInfo);
    }
    return record.gateway;
  }

  async function installProjectDependencies(
    sandbox,
    workdirAbs,
    runtime,
    { depFingerprint, record, installTimeoutMs }
  ) {
    if (!runtime.install) {
      return { ok: true, skipped: true, cacheHit: false, durationMs: 0, stdout: '', stderr: '' };
    }

    const nodeModulesPath = path.join(workdirAbs, 'node_modules');
    if (
      depFingerprint &&
      record.depFingerprint === depFingerprint &&
      fs.existsSync(nodeModulesPath)
    ) {
      return { ok: true, skipped: true, cacheHit: true, durationMs: 0, stdout: '', stderr: '' };
    }

    const restored = await tryRestoreDepsFromCache(
      workdirAbs,
      baseDir,
      depFingerprint,
      runtime.lockfile
    );
    if (restored.hit) {
      record.depFingerprint = depFingerprint;
      return {
        ok: true,
        skipped: false,
        cacheHit: true,
        durationMs: 0,
        lockfile: restored.lockfile,
        stdout: '[deps] Restored verified node_modules from isolated fingerprint cache\n',
        stderr: '',
      };
    }

    // Platform policy: ignore-scripts is enforced by default; project manifests cannot weaken isolation!
    const pm = runtime.packageManager;
    const baseArgs = [...runtime.install.args];
    if (!baseArgs.includes('--ignore-scripts')) {
      baseArgs.push('--ignore-scripts');
    }

    // 1) Try strictly offline install first (ZERO network!)
    let installRes = null;
    if (pm === 'npm') {
      installRes = await runSandboxedCommand(
        sandbox,
        'npm',
        [...baseArgs, '--offline', '--prefer-offline'],
        {
          phase: 'install',
          cwd: workdirAbs,
          timeoutMs: Math.min(installTimeoutMs, 20_000),
          allowScripts: false,
          allowedRegistryProxyPort: null,
        }
      );
    }

    // 2) On cache miss: download ONLY through the daemon's controlled local registry proxy!
    // Seatbelt blocks direct :80/:443/:53 internet AND blocks :8787/:8788 — ONLY registryProxy.port is reachable!
    if (!installRes || !installRes.ok) {
      if (!registryProxyEnabled || !registryProxy.port) {
        return {
          ok: false,
          cacheHit: false,
          durationMs: installRes?.durationMs || 0,
          error: '依赖缓存未命中且受控下载服务已关闭（离线模式下无法下载缺失依赖）',
          stdout: installRes?.stdout || '',
          stderr: installRes?.stderr || '',
        };
      }

      const grant = registryProxy.grantInstallToken(sandbox.id);
      try {
        const proxyArgs =
          pm === 'npm'
            ? [...baseArgs, `--registry=${grant.registryUrl}`, '--prefer-offline']
            : [...baseArgs, `--registry=${grant.registryUrl}`];

        installRes = await runSandboxedCommand(sandbox, runtime.install.bin, proxyArgs, {
          phase: 'install',
          cwd: workdirAbs,
          timeoutMs: installTimeoutMs,
          allowScripts: false,
          allowedRegistryProxyPort: grant.port,
        });
      } finally {
        // Immediately revoke install download token before build phase starts!
        registryProxy.revokeInstallToken(grant.token);
      }
    }

    if (!installRes.ok) {
      return {
        ok: false,
        cacheHit: false,
        durationMs: installRes.durationMs,
        error: installRes.timedOut
          ? `依赖安装超时 (${installTimeoutMs}ms)`
          : `依赖安装失败 (${runtime.install.command}): ${(installRes.stderr || installRes.stdout || `exitCode=${installRes.exitCode}`).trim().slice(0, 1000)}`,
        stdout: installRes.stdout,
        stderr: installRes.stderr,
      };
    }

    record.depFingerprint = depFingerprint;
    await saveDepsToCache(workdirAbs, baseDir, depFingerprint, runtime.lockfile);

    let generatedLockfile = null;
    if (runtime.lockfile) {
      const lockAbs = path.join(workdirAbs, runtime.lockfile);
      if (fs.existsSync(lockAbs)) {
        generatedLockfile = await fsp.readFile(lockAbs, 'utf8').catch(() => null);
      }
    }

    return {
      ok: true,
      cacheHit: false,
      durationMs: installRes.durationMs,
      lockfile: generatedLockfile,
      stdout: installRes.stdout,
      stderr: installRes.stderr,
    };
  }

  async function buildAndBootRuntime(
    instanceId,
    record,
    files,
    runtime,
    {
      buildTimeoutMs,
      installTimeoutMs,
      bootTimeoutMs,
      extraEnv,
      productionBuild = false,
      studioOrigin,
      versionId,
      runId,
    }
  ) {
    const sandbox = record.sandbox;
    if (runtime.missingTools.length > 0) {
      return {
        ok: false,
        stage: 'toolchain',
        error: `本地沙箱缺少必需工具链：${runtime.missingTools.join(', ')}`,
        buildDurationMs: 0,
        bootDurationMs: null,
        stdout: '',
        stderr: '',
      };
    }

    const normalizedFiles =
      runtime.mode === 'legacy_backend' && runtime.backend
        ? filterLegacyBackendFiles(files, runtime.backend.entry)
        : normalizeProjectFiles(files);

    const prevFiles = record._syncedFiles || null;
    const syncDiff = await syncSourceFilesIncrementally(sandbox, normalizedFiles, prevFiles);
    record._syncedFiles = normalizedFiles;

    const workdirAbs =
      runtime.workdir === '.'
        ? sandbox.rootDir
        : resolveInsideRoot(sandbox.rootDir, runtime.workdir);
    await fsp.mkdir(workdirAbs, { recursive: true, mode: 0o700 });

    let totalBuildDurationMs = 0;
    let combinedStdout = '';
    let combinedStderr = '';

    // 1. Install dependencies inside workdir (cached by fingerprint, controlled registry proxy only!)
    const depFingerprint = computeDependencyFingerprint(normalizedFiles, runtime);
    const installResult = await installProjectDependencies(sandbox, workdirAbs, runtime, {
      depFingerprint,
      record,
      installTimeoutMs,
    });
    if (installResult.stdout) combinedStdout += installResult.stdout;
    if (installResult.stderr) combinedStderr += installResult.stderr;
    if (!installResult.ok) {
      return {
        ok: false,
        stage: 'install',
        error: installResult.error,
        buildDurationMs: Number(installResult.durationMs.toFixed(2)),
        bootDurationMs: null,
        stdout: combinedStdout.slice(-4000),
        stderr: combinedStderr.slice(-4000),
      };
    }

    // 2. Backend static/syntax check inside Seatbelt (ZERO network, ZERO business credentials!)
    if (runtime.backend) {
      if (runtime.backend.runtime === 'node' && runtime.backend.entry && !runtime.backend.check) {
        const checkTargets = getBackendNodeCheckFiles(
          normalizedFiles,
          runtime.backend.entry,
          runtime.workdir
        );
        for (const target of checkTargets) {
          const checkRes = await runSandboxedCommand(sandbox, process.execPath, ['--check', target], {
            phase: 'check',
            cwd: workdirAbs,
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
      } else if (runtime.backend.check) {
        const checkRes = await runSandboxedCommand(
          sandbox,
          runtime.backend.check.bin,
          runtime.backend.check.args,
          {
            phase: 'check',
            cwd: workdirAbs,
            timeoutMs: buildTimeoutMs,
          }
        );
        totalBuildDurationMs += checkRes.durationMs;
        if (checkRes.stdout) combinedStdout += checkRes.stdout;
        if (checkRes.stderr) combinedStderr += checkRes.stderr;
        if (!checkRes.ok) {
          return {
            ok: false,
            stage: 'build',
            error: checkRes.timedOut
              ? `后端校验超时 (${buildTimeoutMs}ms)`
              : `后端校验失败 (${runtime.backend.check.command}): ${(checkRes.stderr || checkRes.stdout || `exitCode=${checkRes.exitCode}`).trim().slice(0, 800)}`,
            buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
            bootDurationMs: null,
            stdout: combinedStdout.slice(-4000),
            stderr: combinedStderr.slice(-4000),
          };
        }
      }
    }

    // 3. Frontend / project build step inside Seatbelt (strictly offline!)
    let staticDistDir = null;
    if (runtime.build && (runtime.needsSandboxFrontend || productionBuild)) {
      const buildRes = await runSandboxedCommand(sandbox, runtime.build.bin, runtime.build.args, {
        phase: 'build',
        cwd: workdirAbs,
        timeoutMs: buildTimeoutMs,
      });
      totalBuildDurationMs += buildRes.durationMs;
      if (buildRes.stdout) combinedStdout += buildRes.stdout;
      if (buildRes.stderr) combinedStderr += buildRes.stderr;
      if (!buildRes.ok) {
        return {
          ok: false,
          stage: 'build',
          error: buildRes.timedOut
            ? `前端构建超时 (${buildTimeoutMs}ms)`
            : `前端编译构建失败 (${runtime.build.command}): ${(buildRes.stderr || buildRes.stdout || `exitCode=${buildRes.exitCode}`).trim().slice(0, 1200)}`,
          buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
          bootDurationMs: null,
          stdout: combinedStdout.slice(-4000),
          stderr: combinedStderr.slice(-4000),
        };
      }
      if (productionBuild) {
        const distCandidate = resolveInsideRoot(workdirAbs, runtime.build.outDir || 'dist');
        if (!fs.existsSync(distCandidate)) {
          return {
            ok: false,
            stage: 'build',
            error: `生产构建未生成预期输出目录: ${runtime.build.outDir || 'dist'}`,
            buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
            bootDurationMs: null,
            stdout: combinedStdout.slice(-4000),
            stderr: combinedStderr.slice(-4000),
          };
        }
        staticDistDir = distCandidate;
      }
    } else if (productionBuild && runtime.mode === 'frontend') {
      return {
        ok: false,
        stage: 'build',
        error: '纯前端沙箱工程缺少 build.command / 静态构建产物，禁止将开发服务器直接发布上线',
        buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
        bootDurationMs: null,
        stdout: combinedStdout.slice(-4000),
        stderr: combinedStderr.slice(-4000),
      };
    }

    // 4. Determine whether services must restart (any Go/Python/backend/config/env change triggers full backend restart!)
    const backendEnvChanged =
      (extraEnv?.ATOMS_DATA_API_TOKEN || '') !== (record.lastGoodExtraEnv?.ATOMS_DATA_API_TOKEN || '') ||
      (extraEnv?.ATOMS_DATA_API_URL || '') !== (record.lastGoodExtraEnv?.ATOMS_DATA_API_URL || '') ||
      (extraEnv?.ATOMS_DATA_SCOPE || '') !== (record.lastGoodExtraEnv?.ATOMS_DATA_SCOPE || '');

    const configOrManifestChanged = syncDiff.changedPaths.some(
      (p) =>
        p === 'atoms.runtime.json' ||
        p.endsWith('/package.json') ||
        p === 'package.json' ||
        /(?:^|\/)vite\.config\./i.test(p)
    );

    const canKeepFrontendHot =
      !productionBuild &&
      runtime.frontend &&
      sandbox.frontendPid &&
      record.runtime?.mode === runtime.mode &&
      record.runtime?.workdir === runtime.workdir &&
      record.runtime?.frontend?.command === runtime.frontend.command &&
      !configOrManifestChanged;

    // For Go/Python/Node backends, rebuild/restart whenever any backend/package file or env changes (covers multi-file Go packages!)
    const backendFileChanged =
      !prevFiles ||
      !sandbox.pid ||
      backendEnvChanged ||
      configOrManifestChanged ||
      syncDiff.removedCount > 0 ||
      syncDiff.changedPaths.some((p) => {
        if (runtime.backend?.runtime === 'go') {
          return p.endsWith('.go') || p.endsWith('go.mod') || p.endsWith('go.sum');
        }
        if (runtime.backend?.runtime === 'python') {
          return p.endsWith('.py') || p.endsWith('requirements.txt');
        }
        const entryFull = runtime.backend?.entry
          ? workdirFileKey(runtime.workdir, runtime.backend.entry)
          : '';
        return (
          p === entryFull ||
          p.includes('server/') ||
          p.includes('backend/') ||
          runtime.mode === 'unified'
        );
      });

    if (!canKeepFrontendHot) {
      await stopAllSandboxedServices(sandbox);
    } else if (backendFileChanged && runtime.backend) {
      await stopSandboxedService(sandbox, runtime.mode === 'unified' ? 'unified' : 'backend');
    }

    let backendBoot = null;
    let frontendBoot = null;

    // 4a. Start backend (or unified server)
    if (runtime.backend && (backendFileChanged || !sandbox.pid)) {
      const cmdToRun = productionBuild && runtime.backend.prod ? runtime.backend.prod : runtime.backend;
      try {
        if (runtime.backend.useNodePermissionLayer && !productionBuild && runtime.workdir === '.') {
          backendBoot = await startBackendServer(sandbox, runtime.backend.entry, {
            timeoutMs: bootTimeoutMs,
            healthPath: runtime.backend.healthPath,
            memoryLimitMb,
            extraEnv,
          });
        } else {
          const svcKey = runtime.mode === 'unified' ? 'unified' : 'backend';
          backendBoot = await startSandboxedService(sandbox, svcKey, {
            phase: runtime.mode === 'unified' ? 'unified' : 'backend',
            bin: cmdToRun.bin,
            args: cmdToRun.args,
            cwd: workdirAbs,
            healthPath: runtime.backend.healthPath,
            timeoutMs: Math.max(
              bootTimeoutMs,
              runtime.backend.runtime === 'go' ? 20_000 : bootTimeoutMs
            ),
            memoryLimitMb,
            extraEnv,
            useNodePermissionLayer: false,
          });
        }
      } catch (err) {
        await stopAllSandboxedServices(sandbox);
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
    } else if (runtime.backend && sandbox.pid && sandbox.url) {
      backendBoot = {
        pid: sandbox.pid,
        port: sandbox.port,
        url: sandbox.url,
        bootDurationMs: 0,
      };
    }

    // 4b. Start frontend dev server (ONLY when not productionBuild!)
    if (runtime.frontend && !productionBuild) {
      if (!canKeepFrontendHot || !sandbox.frontendPid) {
        try {
          frontendBoot = await startSandboxedService(sandbox, 'frontend', {
            phase: 'frontend',
            bin: runtime.frontend.bin,
            args: runtime.frontend.args,
            cwd: workdirAbs,
            healthPath: runtime.frontend.healthPath,
            timeoutMs: Math.max(bootTimeoutMs, 15_000),
            memoryLimitMb: Math.max(memoryLimitMb, 384),
            extraEnv: {}, // NEVER pass business data credentials to frontend!
            useNodePermissionLayer: false,
          });
        } catch (err) {
          await stopAllSandboxedServices(sandbox);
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
      } else {
        frontendBoot = {
          pid: sandbox.frontendPid,
          port: sandbox.frontendPort,
          url: sandbox.frontendUrl,
          bootDurationMs: 0,
        };
      }
    }

    // 5. Post-boot read-only HTTP smoke checks (home page 404/5xx must fail for frontend/unified apps!)
    let healthStatus = 200;
    let rootStatus = 200;
    try {
      if (backendBoot?.url) {
        const healthRes = await fetch(`${backendBoot.url}${runtime.backend.healthPath}`);
        healthStatus = healthRes.status;
        if (!healthRes.ok) {
          throw new Error(
            `后端健康检查 ${runtime.backend.healthPath} 返回 HTTP ${healthRes.status}`
          );
        }
        if (!frontendBoot && !staticDistDir) {
          const rootRes = await fetch(`${backendBoot.url}/`);
          rootStatus = rootRes.status;
          if (rootStatus >= 500) {
            const errBody = (await rootRes.text().catch(() => '')).slice(0, 400);
            throw new Error(
              `后端首页 GET / 返回 HTTP ${rootStatus}: ${errBody || 'Internal Server Error'}`
            );
          }
        }
      }

      if (frontendBoot?.url) {
        const feRes = await fetch(`${frontendBoot.url}${runtime.frontend.healthPath}`);
        rootStatus = feRes.status;
        if (rootStatus >= 400) {
          const errBody = (await feRes.text().catch(() => '')).slice(0, 400);
          throw new Error(`前端服务 ${runtime.frontend.healthPath} 返回 HTTP ${rootStatus}: ${errBody}`);
        }
      }
    } catch (err) {
      await stopAllSandboxedServices(sandbox);
      return {
        ok: false,
        stage: 'smoke',
        error: err instanceof Error ? err.message : String(err),
        buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
        bootDurationMs: (backendBoot?.bootDurationMs ?? 0) + (frontendBoot?.bootDurationMs ?? 0),
        stdout: combinedStdout.slice(-4000),
        stderr: combinedStderr.slice(-4000),
      };
    }

    // 6. Start or update isolated per-instance Preview Gateway
    record.productionStatic = Boolean(productionBuild && staticDistDir);
    const gateway = await ensurePreviewGateway(instanceId, record, {
      projectId: extraEnv?.ATOMS_PROJECT_ID || record.logicalProjectId || instanceId,
      instanceId,
      versionId: versionId || record.versionId || null,
      runId: runId || record.runId || null,
      framework: runtime.framework,
      mode: runtime.mode,
      apiPrefix: runtime.backend?.apiPrefix || '/api',
      frontendUrl: productionBuild ? null : frontendBoot?.url || null,
      frontendPort: productionBuild ? null : frontendBoot?.port || null,
      backendUrl: backendBoot?.url || null,
      backendPort: backendBoot?.port || null,
      staticDistDir: productionBuild ? staticDistDir : null,
      isPublic: Boolean(productionBuild),
      studioOrigin: studioOrigin || 'http://127.0.0.1:8787',
    });

    const totalBootMs = Number(
      ((backendBoot?.bootDurationMs ?? 0) + (frontendBoot?.bootDurationMs ?? 0)).toFixed(2)
    );

    return {
      ok: true,
      stage: 'running',
      pid: backendBoot?.pid ?? frontendBoot?.pid ?? null,
      port: backendBoot?.port ?? frontendBoot?.port ?? null,
      url: backendBoot?.url ?? frontendBoot?.url ?? null,
      frontendPid: frontendBoot?.pid ?? null,
      frontendPort: frontendBoot?.port ?? null,
      frontendUrl: frontendBoot?.url ?? null,
      previewOrigin: gateway.origin,
      previewPort: gateway.port,
      mode: runtime.mode,
      framework: runtime.framework,
      workdir: runtime.workdir,
      backendRuntime: runtime.backend?.runtime ?? null,
      installDurationMs: installResult.durationMs,
      installCacheHit: installResult.cacheHit,
      lockfile: installResult.lockfile || null,
      buildDurationMs: Number(totalBuildDurationMs.toFixed(2)),
      bootDurationMs: totalBootMs,
      healthStatus,
      rootStatus,
      stdout: combinedStdout.slice(-4000),
      stderr: combinedStderr.slice(-4000),
    };
  }

  async function handleSync(instanceId, body) {
    return withInstanceLock(instanceId, async () => {
      const files = body?.files;
      if (!files || typeof files !== 'object' || Object.keys(files).length === 0) {
        return { status: 400, payload: { ok: false, error: 'files 不能为空' } };
      }

      let runtime;
      try {
        runtime = resolveProjectRuntimeConfig(files, body.entryFile || null);
      } catch (err) {
        return {
          status: 400,
          payload: {
            ok: false,
            stage: 'config',
            error: err instanceof Error ? err.message : String(err),
            diagnostics: err?.diagnostics || [],
          },
        };
      }

      if (runtime.mode === 'static_worker') {
        return {
          status: 400,
          payload: {
            ok: false,
            error:
              '未找到有效的后端入口文件或沙箱前端工程配置（如 atoms.runtime.json、server/index.mjs 或 vite.config.js）',
          },
        };
      }

      const installTimeoutMs = Math.min(180_000, Math.max(5_000, Number(body.installTimeoutMs || 90_000)));
      const buildTimeoutMs = Math.min(90_000, Math.max(500, Number(body.buildTimeoutMs || 45_000)));
      const bootTimeoutMs = Math.min(30_000, Math.max(1_000, Number(body.bootTimeoutMs || 12_000)));
      const rollbackOnFailure = body.rollbackOnFailure !== false;
      const productionBuild = Boolean(body.productionBuild);
      const logicalProjectId =
        typeof body.logicalProjectId === 'string' && body.logicalProjectId.trim()
          ? body.logicalProjectId.trim()
          : instanceId;

      const dataScopeStr =
        typeof body.dataScope === 'string' && body.dataScope.trim()
          ? body.dataScope.trim()
          : 'default';
      const isIsolatedTestScope =
        dataScopeStr.startsWith('test') ||
        instanceId.includes('__test') ||
        instanceId.includes('__cand_');
      const safeLogical = logicalProjectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const safeScope = dataScopeStr === 'published' ? 'published' : 'default';
      const persistentDataDir = isIsolatedTestScope
        ? undefined
        : path.join(baseDir, '.atoms-data', `${safeLogical}__${safeScope}`);

      let record = registry.get(instanceId);
      if (!record || !record.sandbox || record.sandbox.state === 'destroyed') {
        const sandbox = await createSandbox(instanceId, {
          baseDir,
          memoryLimitMb,
          persistentDataDir,
        });
        record = {
          sandbox,
          logicalProjectId,
          gateway: null,
          runtime,
          entryFile: runtime.backend?.entry || null,
          versionId: null,
          runId: null,
          depFingerprint: null,
          _syncedFiles: null,
          renewalConfig: null,
          renewalTimer: null,
          renewalInFlight: false,
          renewalCount: 0,
          lastRenewedAt: null,
          tokenExpiresAt: null,
          lastSyncedAt: null,
          lastBuild: null,
          lastError: null,
          lastGoodFiles: null,
          lastGoodRuntime: null,
          lastGoodEntryFile: null,
          lastGoodVersionId: null,
          lastGoodExtraEnv: null,
        };
        registry.set(instanceId, record);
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
      extraEnv.ATOMS_PROJECT_ID = logicalProjectId;

      if (typeof body.runId === 'string' && body.runId.trim()) {
        record.runId = body.runId.trim();
        runIdIndex.set(record.runId, instanceId);
      }

      const injectedFault =
        injectedBootFaults.get(instanceId) || injectedBootFaults.get(logicalProjectId);
      if (injectedFault && injectedFault.remaining > 0) {
        injectedFault.remaining -= 1;
        if (injectedFault.remaining <= 0) {
          injectedBootFaults.delete(instanceId);
          injectedBootFaults.delete(logicalProjectId);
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
            sandbox: serializeSandboxRecord(instanceId, record),
          },
        };
      }

      const result = await buildAndBootRuntime(instanceId, record, files, runtime, {
        buildTimeoutMs,
        installTimeoutMs,
        bootTimeoutMs,
        extraEnv,
        productionBuild,
        studioOrigin: body.studioOrigin,
        versionId: body.versionId || record.versionId,
        runId: record.runId,
      });

      if (!result.ok) {
        const failureLogs = getSandboxLogs(record.sandbox, 40);
        let rolledBack = false;
        if (rollbackOnFailure && record.lastGoodFiles && record.lastGoodRuntime) {
          const rollbackEnv = {
            ...(record.lastGoodExtraEnv || {}),
            ...(extraEnv || {}),
          };
          const restoreRes = await buildAndBootRuntime(
            instanceId,
            record,
            record.lastGoodFiles,
            record.lastGoodRuntime,
            {
              buildTimeoutMs: 30_000,
              installTimeoutMs: 30_000,
              bootTimeoutMs: 12_000,
              extraEnv: rollbackEnv,
              productionBuild,
              studioOrigin: body.studioOrigin,
              versionId: record.lastGoodVersionId,
              runId: record.runId,
            }
          ).catch(() => null);
          rolledBack = Boolean(restoreRes?.ok);
          if (rolledBack) {
            record.lastGoodExtraEnv = rollbackEnv;
          }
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
            sandbox: serializeSandboxRecord(instanceId, record),
          },
        };
      }

      record.runtime = runtime;
      record.entryFile = runtime.backend?.entry || null;
      record.versionId = body.versionId || record.versionId;
      record.lastSyncedAt = new Date().toISOString();
      record.lastError = null;
      record.lastGoodFiles = { ...files };
      record.lastGoodRuntime = runtime;
      record.lastGoodEntryFile = record.entryFile;
      record.lastGoodVersionId = record.versionId;
      record.lastGoodExtraEnv = { ...extraEnv };
      record.lastBuild = {
        ok: true,
        stage: 'running',
        mode: runtime.mode,
        framework: runtime.framework,
        workdir: runtime.workdir,
        installDurationMs: result.installDurationMs,
        installCacheHit: result.installCacheHit,
        buildDurationMs: result.buildDurationMs,
        bootDurationMs: result.bootDurationMs,
        healthStatus: result.healthStatus,
        rootStatus: result.rootStatus,
        at: record.lastSyncedAt,
      };

      // Configure automatic background token renewal when Worker supplies tokenId + renewUrl
      if (
        typeof body.dataTokenId === 'string' &&
        typeof body.dataTokenExpiresAt === 'string' &&
        typeof body.dataTokenRenewUrl === 'string'
      ) {
        record.renewalConfig = {
          tokenId: body.dataTokenId,
          expiresAt: body.dataTokenExpiresAt,
          renewUrl: body.dataTokenRenewUrl,
          runId: record.runId || instanceId,
        };
        record.tokenExpiresAt = body.dataTokenExpiresAt;
        scheduleTokenRenewal(instanceId, record);
      } else {
        clearRenewalTimer(record);
      }

      const previewTicket = record.gateway
        ? record.gateway.issueTicket({ studioOrigin: body.studioOrigin })
        : null;

      return {
        status: 200,
        payload: {
          ok: true,
          stage: 'running',
          pid: result.pid,
          port: result.port,
          url: result.url,
          frontendPid: result.frontendPid,
          frontendPort: result.frontendPort,
          frontendUrl: result.frontendUrl,
          previewOrigin: result.previewOrigin,
          previewPort: result.previewPort,
          previewUrl: previewTicket?.url || null,
          previewExpiresAt: previewTicket?.expiresAt || null,
          mode: result.mode,
          framework: result.framework,
          workdir: result.workdir,
          backendRuntime: result.backendRuntime,
          entryFile: record.entryFile,
          versionId: record.versionId,
          runId: record.runId,
          installDurationMs: result.installDurationMs,
          installCacheHit: result.installCacheHit,
          lockfile: result.lockfile,
          buildDurationMs: result.buildDurationMs,
          bootDurationMs: result.bootDurationMs,
          healthStatus: result.healthStatus,
          rootStatus: result.rootStatus,
          sandbox: serializeSandboxRecord(instanceId, record),
        },
      };
    });
  }

  async function handleProxy(req, res, instanceId, proxySuffix, search) {
    const record = registry.get(instanceId);
    if (!record?.sandbox || record.sandbox.state !== 'running') {
      return sendJson(res, 503, {
        ok: false,
        error: '项目独立沙箱未运行，请先同步启动沙箱',
      });
    }

    const cleanSuffix = proxySuffix.startsWith('/') ? proxySuffix : `/${proxySuffix}`;
    const apiPrefix = record.runtime?.backend?.apiPrefix || '/api';
    const isApi =
      cleanSuffix === apiPrefix ||
      cleanSuffix.startsWith(`${apiPrefix}/`) ||
      cleanSuffix === '/health';

    let targetBase = null;
    if (isApi && record.sandbox.url) {
      targetBase = record.sandbox.url;
    } else if (record.productionStatic && record.gateway?.origin) {
      targetBase = record.gateway.origin;
    } else if (record.sandbox.frontendUrl) {
      targetBase = record.sandbox.frontendUrl;
    } else if (record.sandbox.url) {
      targetBase = record.sandbox.url;
    } else if (record.gateway?.origin) {
      targetBase = record.gateway.origin;
    }

    if (!targetBase) {
      return sendJson(res, 503, {
        ok: false,
        error: '沙箱目标服务未就绪',
      });
    }

    const targetUrl = `${targetBase}${cleanSuffix}${search || ''}`;

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding' ||
        lower === 'x-sandbox-token' ||
        lower === 'x-sandbox-data-token' ||
        lower === 'x-atoms-workspace' ||
        lower === 'cookie'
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
        'x-atoms-sandbox-pid': String(record.sandbox.pid || record.sandbox.frontendPid || ''),
        'x-atoms-sandbox-port': String(record.sandbox.port || record.sandbox.frontendPort || ''),
      };
      upstream.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (
          lower === 'transfer-encoding' ||
          lower === 'connection' ||
          lower === 'keep-alive' ||
          lower === 'set-cookie'
        ) {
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
          isolationMode: process.platform === 'darwin' ? 'macos-seatbelt' : 'process-isolated',
          registryProxyPort: registryProxy.port,
          toolchains: getHostToolchainSnapshot(),
        });
      }

      if (token) {
        const supplied = req.headers['x-sandbox-token'];
        if (supplied !== token) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized sandbox daemon request' });
        }
      }

      if (pathname === '/toolchains' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          seatbeltAvailable: process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec'),
          toolchains: getHostToolchainSnapshot(),
        });
      }

      if (pathname === '/sandboxes' && method === 'GET') {
        const items = [];
        for (const [instanceId, record] of registry.entries()) {
          items.push(serializeSandboxRecord(instanceId, record));
        }
        return sendJson(res, 200, { ok: true, sandboxes: items });
      }

      const byRunMatch = pathname.match(/^\/sandboxes\/by-run\/([^/]+)$/);
      if (byRunMatch && method === 'GET') {
        const runId = decodeURIComponent(byRunMatch[1]);
        const instanceId = runIdIndex.get(runId);
        if (!instanceId || !registry.has(instanceId)) {
          return sendJson(res, 404, { ok: false, error: '未找到该任务对应的沙箱实例' });
        }
        return sendJson(res, 200, {
          ok: true,
          sandbox: serializeSandboxRecord(instanceId, registry.get(instanceId)),
        });
      }

      const proxyMatch = pathname.match(/^\/sandboxes\/([^/]+)\/proxy(\/.*)?$/);
      if (proxyMatch) {
        const instanceId = decodeURIComponent(proxyMatch[1]);
        const proxySuffix = proxyMatch[2] || '/';
        return await handleProxy(req, res, instanceId, proxySuffix, parsedUrl.search);
      }

      const actionMatch = pathname.match(
        /^\/sandboxes\/([^/]+)(?:\/(sync|restart|stop|logs|verify-browser|preview-ticket))?$/
      );
      if (!actionMatch) {
        return sendJson(res, 404, { ok: false, error: 'Not Found' });
      }

      const instanceId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2] || '';

      if (!action && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          sandbox: serializeSandboxRecord(instanceId, registry.get(instanceId)),
        });
      }

      if (action === 'logs' && method === 'GET') {
        const record = registry.get(instanceId);
        return sendJson(res, 200, {
          ok: true,
          logs: record?.sandbox ? getSandboxLogs(record.sandbox, 120) : { entries: [] },
          metrics: record?.sandbox ? getSandboxMetrics(record.sandbox) : null,
        });
      }

      if (action === 'preview-ticket' && method === 'POST') {
        const record = registry.get(instanceId);
        if (!record?.gateway || record.sandbox?.state !== 'running') {
          return sendJson(res, 404, { ok: false, error: '沙箱预览网关未运行' });
        }
        const body = await readJsonBody(req);
        const ticketInfo = record.gateway.issueTicket({
          studioOrigin: typeof body.studioOrigin === 'string' ? body.studioOrigin : undefined,
          sessionTtlMs:
            typeof body.sessionTtlMs === 'number' && body.sessionTtlMs > 0
              ? body.sessionTtlMs
              : undefined,
        });
        return sendJson(res, 200, {
          ok: true,
          ...ticketInfo,
          instanceId,
          versionId: record.versionId || null,
          runId: record.runId || null,
          mode: record.runtime?.mode || null,
          framework: record.runtime?.framework || null,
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
        const { status, payload } = await handleSync(instanceId, body);
        return sendJson(res, status, payload);
      }

      if (action === 'restart' && method === 'POST') {
        return await withInstanceLock(instanceId, async () => {
          const record = registry.get(instanceId);
          if (!record?.sandbox || !record.lastGoodFiles || !record.lastGoodRuntime) {
            return sendJson(res, 404, { ok: false, error: '沙箱尚未初始化' });
          }
          try {
            const previousPid = record.sandbox.pid ?? record.sandbox.frontendPid ?? null;
            await stopAllSandboxedServices(record.sandbox);
            record._syncedFiles = null;
            const resBoot = await buildAndBootRuntime(
              instanceId,
              record,
              record.lastGoodFiles,
              record.lastGoodRuntime,
              {
                buildTimeoutMs: 45_000,
                installTimeoutMs: 60_000,
                bootTimeoutMs: 15_000,
                extraEnv: record.lastGoodExtraEnv || {},
                versionId: record.lastGoodVersionId,
                runId: record.runId,
              }
            );
            if (!resBoot.ok) {
              record.lastError = resBoot.error;
              return sendJson(res, 500, { ok: false, error: resBoot.error });
            }
            record.sandbox.metrics.restartCount += 1;
            record.lastError = null;
            if (record.renewalConfig) scheduleTokenRenewal(instanceId, record);
            return sendJson(res, 200, {
              ok: true,
              previousPid,
              pid: resBoot.pid,
              port: resBoot.port,
              url: resBoot.url,
              frontendPid: resBoot.frontendPid,
              frontendPort: resBoot.frontendPort,
              previewOrigin: resBoot.previewOrigin,
              sandbox: serializeSandboxRecord(instanceId, record),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            record.lastError = msg;
            return sendJson(res, 500, { ok: false, error: msg });
          }
        });
      }

      if (action === 'stop' && method === 'POST') {
        return await withInstanceLock(instanceId, async () => {
          const record = registry.get(instanceId);
          if (!record?.sandbox) {
            return sendJson(res, 200, { ok: true, stopped: true });
          }
          clearRenewalTimer(record);
          record.gateway?.invalidateSessions();
          const stopRes = await stopAllSandboxedServices(record.sandbox);
          return sendJson(res, 200, {
            ok: true,
            ...stopRes,
            sandbox: serializeSandboxRecord(instanceId, record),
          });
        });
      }

      if (!action && method === 'DELETE') {
        return await withInstanceLock(instanceId, async () => {
          const record = registry.get(instanceId);
          if (!record) {
            return sendJson(res, 200, { ok: true, destroyed: true });
          }
          clearRenewalTimer(record);
          if (record.gateway) {
            await record.gateway.close().catch(() => {});
            record.gateway = null;
          }
          const destroyRes = record.sandbox
            ? await destroySandbox(record.sandbox)
            : { destroyed: true };
          registry.delete(instanceId);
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
      entries.map(async ([instanceId, record]) => {
        clearRenewalTimer(record);
        if (record?.gateway) {
          await record.gateway.close().catch(() => {});
          record.gateway = null;
        }
        if (record?.sandbox && record.sandbox.state !== 'destroyed') {
          await destroySandbox(record.sandbox);
        }
        registry.delete(instanceId);
      })
    );
  }

  async function start() {
    await registryProxy.start();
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
          registryProxyPort: registryProxy.port,
        });
      });
    });
  }

  async function close() {
    await destroyAll();
    await registryProxy.close().catch(() => {});
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    registry,
    registryProxy,
    start,
    close,
    destroyAll,
    setRegistryProxyEnabled(enabled) {
      registryProxyEnabled = Boolean(enabled);
    },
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
    `[sandbox-daemon] Listening on ${info.url} (pid=${process.pid}, token=${info.token ? 'enabled' : 'disabled'}, registryProxy=:${info.registryProxyPort})`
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
