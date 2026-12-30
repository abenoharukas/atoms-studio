import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const DEFAULT_BASE_DIR = '/tmp/atoms-sandboxes';
const DEFAULT_MAX_LOG_BYTES = 64 * 1024;
const DEFAULT_MEMORY_LIMIT_MB = 128;
const DEFAULT_BUILD_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_TIMEOUT_MS = 10_000;
const DEFAULT_STOP_GRACE_MS = 2_000;

function sanitizeProjectId(projectId) {
  const cleaned = String(projectId || 'project')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 48);
  return cleaned || 'project';
}

function buildSanitizedEnv(sandbox, port = 0) {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: sandbox.rootDir,
    NODE_ENV: 'production',
    SANDBOX_DATA_DIR: sandbox.dataDir,
    PORT: String(port ?? 0),
  };
}

function appendLog(sandbox, stream, chunk) {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (!text) return;
  const bytes = Buffer.byteLength(text, 'utf8');
  const buf = sandbox._logs;

  buf.entries.push({
    ts: new Date().toISOString(),
    stream,
    text,
    bytes,
  });
  buf.totalBytes += bytes;

  while (buf.totalBytes > buf.maxBytes && buf.entries.length > 1) {
    const removed = buf.entries.shift();
    buf.totalBytes -= removed.bytes;
    buf.droppedEntries += 1;
  }

  // If a single log chunk exceeds maxBytes, keep its tail so memory stays capped.
  if (buf.totalBytes > buf.maxBytes && buf.entries.length === 1) {
    const only = buf.entries[0];
    const sliced = Buffer.from(only.text, 'utf8').subarray(-buf.maxBytes).toString('utf8');
    only.text = sliced;
    only.bytes = Buffer.byteLength(sliced, 'utf8');
    buf.totalBytes = only.bytes;
    buf.truncatedSingleChunks += 1;
  }
}

function resolveInsideRoot(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new Error('File path must be a non-empty string');
  }
  if (relativePath.includes('\0')) {
    throw new Error(`Invalid null byte in path: ${relativePath}`);
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error(`Absolute paths are not allowed inside sandbox: ${relativePath}`);
  }

  const rootReal = fs.realpathSync(rootDir);
  const resolved = path.resolve(rootReal, relativePath);
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
    throw new Error(`Path traversal blocked: "${relativePath}" escapes sandbox root`);
  }

  // Walk existing parent directories to make sure no symlink points outside rootReal.
  let cursor = path.dirname(resolved);
  while (cursor.length >= rootReal.length) {
    if (fs.existsSync(cursor)) {
      const cursorReal = fs.realpathSync(cursor);
      if (cursorReal !== rootReal && !cursorReal.startsWith(rootReal + path.sep)) {
        throw new Error(`Symlink escape blocked for path: ${relativePath}`);
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return resolved;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function signalProcessGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fallback to signaling direct PID if process group is already gone or not detached.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function allocateFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function assertNotDestroyed(sandbox) {
  if (!sandbox || sandbox.state === 'destroyed') {
    throw new Error(`Sandbox ${sandbox?.id ?? '(unknown)'} is already destroyed`);
  }
}

/**
 * Create an isolated local sandbox directory with src/ and data/ subdirectories.
 */
export async function createSandbox(projectId, opts = {}) {
  const baseDir = opts.baseDir || DEFAULT_BASE_DIR;
  const maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const memoryLimitMb = opts.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;

  const safeId = sanitizeProjectId(projectId);
  const nonce = crypto.randomBytes(6).toString('hex');
  const id = `${safeId}-${nonce}`;
  const rootDir = path.join(baseDir, id);
  const srcDir = path.join(rootDir, 'src');
  const dataDir = path.join(rootDir, 'data');

  await fsp.mkdir(srcDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });

  const realRootDir = await fsp.realpath(rootDir);
  const realSrcDir = path.join(realRootDir, 'src');
  const realDataDir = path.join(realRootDir, 'data');
  const createdAt = Date.now();

  return {
    id,
    projectId: String(projectId || 'project'),
    rootDir: realRootDir,
    srcDir: realSrcDir,
    dataDir: realDataDir,
    state: 'created',
    port: null,
    url: null,
    pid: null,
    lastPid: null,
    entryFile: null,
    memoryLimitMb,
    _child: null,
    _logs: {
      entries: [],
      totalBytes: 0,
      maxBytes: maxLogBytes,
      droppedEntries: 0,
      truncatedSingleChunks: 0,
    },
    metrics: {
      createdAt,
      createdAtIso: new Date(createdAt).toISOString(),
      buildDurationMs: null,
      bootDurationMs: null,
      restartDurationMs: null,
      cleanupMs: null,
      buildRuns: 0,
      restartCount: 0,
    },
  };
}

/**
 * Write project files strictly inside sandbox.rootDir with path-traversal protection.
 */
export async function writeProjectFiles(sandbox, files) {
  assertNotDestroyed(sandbox);
  if (!files || typeof files !== 'object') {
    throw new Error('files must be a plain object mapping relative path -> content');
  }

  const written = [];
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = resolveInsideRoot(sandbox.rootDir, relPath);
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, typeof content === 'string' ? content : String(content), 'utf8');
    written.push(path.relative(sandbox.rootDir, absPath));
  }
  return written;
}

/**
 * Execute a build or validation command inside the sandbox with a sanitized environment,
 * hard timeout (process-group kill), and output truncation guard.
 */
export async function runBuildCommand(
  sandbox,
  cmd,
  args = [],
  { timeoutMs = DEFAULT_BUILD_TIMEOUT_MS, maxOutputBytes = DEFAULT_MAX_LOG_BYTES } = {}
) {
  assertNotDestroyed(sandbox);

  const startedAt = performance.now();
  const env = buildSanitizedEnv(sandbox, 0);

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let capturedBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const child = spawn(cmd, args, {
      cwd: sandbox.rootDir,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const appendCaptured = (targetList, streamName, chunk) => {
      appendLog(sandbox, streamName, chunk);
      if (capturedBytes >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = maxOutputBytes - capturedBytes;
      if (chunk.length <= remaining) {
        targetList.push(chunk);
        capturedBytes += chunk.length;
      } else {
        targetList.push(chunk.subarray(0, remaining));
        capturedBytes += remaining;
        truncated = true;
      }
    };

    child.stdout?.on('data', (chunk) => appendCaptured(stdoutChunks, 'build:stdout', chunk));
    child.stderr?.on('data', (chunk) => appendCaptured(stderrChunks, 'build:stderr', chunk));

    let killEscalationTimer = null;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child.pid, 'SIGTERM');
      killEscalationTimer = setTimeout(() => {
        signalProcessGroup(child.pid, 'SIGKILL');
      }, 1_000);
      killEscalationTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    const finish = (err, exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);

      const durationMs = Number((performance.now() - startedAt).toFixed(2));
      sandbox.metrics.buildDurationMs = durationMs;
      sandbox.metrics.buildRuns += 1;

      if (err) {
        reject(err);
        return;
      }

      const ok = !timedOut && exitCode === 0;
      if (ok && (sandbox.state === 'created' || sandbox.state === 'stopped')) {
        sandbox.state = 'built';
      }

      resolve({
        ok,
        exitCode,
        signal,
        timedOut,
        durationMs,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
      });
    };

    child.on('error', (err) => finish(err, null, null));
    child.on('close', (code, signal) => finish(null, code, signal));
  });
}

/**
 * Spawn an isolated Node backend server on an ephemeral 127.0.0.1 port,
 * enforce --max-old-space-size, and wait for GET /health readiness.
 */
export async function startBackendServer(
  sandbox,
  entryFile,
  {
    timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
    healthPath = '/health',
    memoryLimitMb = sandbox?.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
  } = {}
) {
  assertNotDestroyed(sandbox);
  if (sandbox.state === 'running' && sandbox.pid && isProcessAlive(sandbox.pid)) {
    throw new Error(`Sandbox ${sandbox.id} backend is already running on PID ${sandbox.pid}`);
  }

  const resolvedEntry = resolveInsideRoot(sandbox.rootDir, entryFile);
  if (!fs.existsSync(resolvedEntry)) {
    throw new Error(`Backend entry file does not exist inside sandbox: ${entryFile}`);
  }

  const startedAt = performance.now();
  const port = await allocateFreePort('127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const env = buildSanitizedEnv(sandbox, port);

  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${memoryLimitMb}`, resolvedEntry],
    {
      cwd: sandbox.rootDir,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let exitedEarly = false;
  let earlyExitDetail = '';

  child.stdout?.on('data', (chunk) => appendLog(sandbox, 'stdout', chunk));
  child.stderr?.on('data', (chunk) => appendLog(sandbox, 'stderr', chunk));
  child.on('exit', (code, signal) => {
    exitedEarly = true;
    earlyExitDetail = `exitCode=${code} signal=${signal}`;
    if (sandbox._child === child) {
      sandbox._child = null;
      sandbox.pid = null;
      sandbox.port = null;
      sandbox.url = null;
      if (sandbox.state === 'running') {
        sandbox.state = 'stopped';
      }
    }
  });

  sandbox._child = child;
  sandbox.pid = child.pid;
  sandbox.lastPid = child.pid;
  sandbox.port = port;
  sandbox.url = url;
  sandbox.entryFile = entryFile;

  const deadline = performance.now() + timeoutMs;
  let lastProbeError = null;

  while (performance.now() < deadline) {
    if (exitedEarly) {
      const recentLogs = sandbox._logs.entries
        .slice(-10)
        .map((e) => `[${e.stream}] ${e.text}`)
        .join('');
      throw new Error(
        `Backend exited before becoming healthy (${earlyExitDetail}). Logs:\n${recentLogs}`
      );
    }

    try {
      const controller = new AbortController();
      const reqTimer = setTimeout(() => controller.abort(), 500);
      try {
        const res = await fetch(`${url}${healthPath}`, { signal: controller.signal });
        if (res.ok) {
          const bootDurationMs = Number((performance.now() - startedAt).toFixed(2));
          sandbox.state = 'running';
          sandbox.metrics.bootDurationMs = bootDurationMs;
          return {
            pid: child.pid,
            port,
            url,
            bootDurationMs,
          };
        }
        lastProbeError = `HTTP ${res.status}`;
      } finally {
        clearTimeout(reqTimer);
      }
    } catch (err) {
      lastProbeError = err instanceof Error ? err.message : String(err);
    }

    await sleep(25);
  }

  // Timed out waiting for readiness — clean up the child process.
  await stopBackendServer(sandbox);
  throw new Error(
    `Backend server failed /health readiness within ${timeoutMs}ms (last error: ${lastProbeError})`
  );
}

/**
 * Gracefully stop the sandbox backend process (SIGTERM -> SIGKILL fallback)
 * while preserving sandbox.dataDir for restart persistence.
 */
export async function stopBackendServer(sandbox, { graceMs = DEFAULT_STOP_GRACE_MS } = {}) {
  if (!sandbox) {
    return { stopped: true, previousPid: null, durationMs: 0 };
  }

  const startedAt = performance.now();
  const child = sandbox._child;
  const pid = sandbox.pid ?? child?.pid ?? null;

  if (!pid || !isProcessAlive(pid)) {
    sandbox._child = null;
    sandbox.pid = null;
    sandbox.port = null;
    sandbox.url = null;
    if (sandbox.state !== 'destroyed') {
      sandbox.state = 'stopped';
    }
    return {
      stopped: true,
      previousPid: pid,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  const exitPromise = new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    if (child) {
      child.once('close', finish);
      child.once('exit', finish);
    }
    // Safety poll in case exit already fired right before attaching listener.
    const poll = setInterval(() => {
      if (!isProcessAlive(pid)) {
        clearInterval(poll);
        finish();
      }
    }, 20);
    poll.unref();
  });

  signalProcessGroup(pid, 'SIGTERM');

  const deadline = performance.now() + graceMs;
  while (performance.now() < deadline && isProcessAlive(pid)) {
    await Promise.race([exitPromise, sleep(25)]);
  }

  if (isProcessAlive(pid)) {
    signalProcessGroup(pid, 'SIGKILL');
    const killDeadline = performance.now() + 2_000;
    while (performance.now() < killDeadline && isProcessAlive(pid)) {
      await Promise.race([exitPromise, sleep(25)]);
    }
  }

  sandbox._child = null;
  sandbox.pid = null;
  sandbox.port = null;
  sandbox.url = null;
  if (sandbox.state !== 'destroyed') {
    sandbox.state = 'stopped';
  }

  return {
    stopped: !isProcessAlive(pid),
    previousPid: pid,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

/**
 * Stop and restart the backend server while preserving sandbox.dataDir.
 */
export async function restartBackendServer(sandbox, entryFile, opts = {}) {
  assertNotDestroyed(sandbox);
  const targetEntry = entryFile || sandbox.entryFile;
  if (!targetEntry) {
    throw new Error('restartBackendServer requires an entryFile');
  }

  const startedAt = performance.now();
  const previousPid = sandbox.pid ?? sandbox.lastPid;
  await stopBackendServer(sandbox);
  const boot = await startBackendServer(sandbox, targetEntry, opts);
  const restartDurationMs = Number((performance.now() - startedAt).toFixed(2));

  sandbox.metrics.restartCount += 1;
  sandbox.metrics.restartDurationMs = restartDurationMs;

  return {
    previousPid,
    pid: boot.pid,
    port: boot.port,
    url: boot.url,
    bootDurationMs: boot.bootDurationMs,
    restartDurationMs,
  };
}

/**
 * Terminate any running process and recursively delete the sandbox directory.
 */
export async function destroySandbox(sandbox) {
  if (!sandbox) {
    return { destroyed: true, processExited: true, dirRemoved: true, cleanupMs: 0 };
  }

  const startedAt = performance.now();
  const prevPid = sandbox.pid ?? sandbox.lastPid;
  await stopBackendServer(sandbox);

  if (sandbox.rootDir && fs.existsSync(sandbox.rootDir)) {
    await fsp.rm(sandbox.rootDir, { recursive: true, force: true });
  }

  const processExited = !isProcessAlive(prevPid);
  const dirRemoved = !fs.existsSync(sandbox.rootDir);
  const cleanupMs = Number((performance.now() - startedAt).toFixed(2));

  sandbox.state = 'destroyed';
  sandbox.metrics.cleanupMs = cleanupMs;

  return {
    destroyed: processExited && dirRemoved,
    processExited,
    dirRemoved,
    cleanupMs,
  };
}

/**
 * Return a copy of the sandbox's capped stdout/stderr ring buffer.
 */
export function getSandboxLogs(sandbox) {
  return {
    entries: sandbox._logs.entries.map((e) => ({
      ts: e.ts,
      stream: e.stream,
      text: e.text,
    })),
    totalBytes: sandbox._logs.totalBytes,
    maxBytes: sandbox._logs.maxBytes,
    droppedEntries: sandbox._logs.droppedEntries,
    truncatedSingleChunks: sandbox._logs.truncatedSingleChunks,
  };
}

/**
 * Return current lifecycle state and timing metrics for the sandbox.
 */
export function getSandboxMetrics(sandbox) {
  return {
    id: sandbox.id,
    projectId: sandbox.projectId,
    state: sandbox.state,
    rootDir: sandbox.rootDir,
    dataDir: sandbox.dataDir,
    pid: sandbox.pid,
    port: sandbox.port,
    url: sandbox.url,
    memoryLimitMb: sandbox.memoryLimitMb,
    ...sandbox.metrics,
  };
}
