import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveExecutablePath } from './runtime-config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NET_GUARD_PATH = path.resolve(__dirname, 'net-guard.mjs');
const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const DEFAULT_BASE_DIR = '/tmp/atoms-sandboxes';
const DEFAULT_MAX_LOG_BYTES = 128 * 1024;
const DEFAULT_MEMORY_LIMIT_MB = 128;
const DEFAULT_SERVICE_RSS_LIMIT_MB = 512;
const DEFAULT_DISK_LIMIT_MB = 512;
const DEFAULT_BUILD_TIMEOUT_MS = 60_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_GRACE_MS = 2_000;

function sanitizeProjectId(projectId) {
  const cleaned = String(projectId || 'project')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 48);
  return cleaned || 'project';
}

function extractPortFromUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null;
    const p = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

function escapeSeatbeltString(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveRealIfExists(p) {
  if (!p) return null;
  try {
    if (fs.existsSync(p)) return fs.realpathSync(p);
  } catch {}
  return p;
}

function collectAllowedToolchainReadDirs(extraReadPaths = []) {
  const dirs = new Set();
  const addAncestry = (targetPath, upLevels = 1) => {
    const real = resolveRealIfExists(targetPath);
    if (!real) return;
    let cur = real;
    for (let i = 0; i < upLevels; i += 1) {
      cur = path.dirname(cur);
    }
    if (cur && cur !== '/' && cur !== '/Users' && cur !== os.homedir()) {
      dirs.add(cur);
    }
  };

  // Node installation root (e.g. ~/.local/share/fnm/node-versions/v26.x/installation)
  addAncestry(process.execPath, 2);

  // Common system/homebrew toolchain paths
  for (const sysPath of ['/opt/homebrew', '/usr/local']) {
    if (fs.existsSync(sysPath)) dirs.add(resolveRealIfExists(sysPath));
  }

  // Resolved python3 / go / pnpm / npm roots
  for (const bin of ['pnpm', 'npm', 'python3', 'go']) {
    const exe = resolveExecutablePath(bin);
    if (exe) {
      addAncestry(exe, 2);
    }
  }

  for (const p of extraReadPaths) {
    const real = resolveRealIfExists(p);
    if (real && real !== '/' && real !== '/Users' && real !== os.homedir()) {
      dirs.add(real);
    }
  }

  return Array.from(dirs);
}

export function getHostPackageStoreDirs() {
  const home = os.homedir();
  const candidates = [
    process.env.PNPM_HOME,
    path.join(home, 'Library/pnpm/store'),
    path.join(home, '.local/share/pnpm/store'),
    path.join(home, '.npm'),
  ].filter(Boolean);

  const existing = [];
  for (const dir of candidates) {
    const real = resolveRealIfExists(dir);
    if (real && fs.existsSync(real)) {
      existing.push(real);
    }
  }
  return existing;
}

/**
 * Unified macOS Seatbelt profile generator covering ALL sandbox phases:
 * - 'check' / 'build': zero outbound network, writes limited to sandbox.rootDir & sandbox.tmpDir
 * - 'install': zero direct internet (:80/:443/:53 DENIED!); only optional loopback port to the
 *   daemon's controlled registry proxy; writes limited to sandbox.rootDir & sandbox.tmpDir
 * - 'frontend': bind/inbound only on assigned localhost port; no outbound internet; writes limited to sandbox.rootDir & sandbox.tmpDir
 * - 'backend' / 'unified': bind/inbound only on assigned localhost port; outbound only to allowlisted D1 data API port; writes limited to sandbox.dataDir & sandbox.tmpDir
 */
export function buildMacOsSeatbeltProfile({
  phase = 'backend',
  sandboxRootDir,
  sandboxDataDir,
  sandboxTmpDir,
  baseDir,
  listenPort = null,
  allowedOutboundPorts = [],
  allowedRegistryProxyPort = null,
  extraReadDirs = [],
  extraWriteDirs = [],
  netGuardPath = NET_GUARD_PATH,
}) {
  const realBaseDir = resolveRealIfExists(baseDir) || baseDir;
  const realRootDir = resolveRealIfExists(sandboxRootDir) || sandboxRootDir;
  const realDataDir = resolveRealIfExists(sandboxDataDir) || sandboxDataDir;
  const realTmpDir = resolveRealIfExists(sandboxTmpDir) || sandboxTmpDir;
  const realNetGuard = resolveRealIfExists(netGuardPath) || netGuardPath;

  const toolchainReadDirs = collectAllowedToolchainReadDirs(extraReadDirs);

  const lines = [
    '(version 1)',
    '(allow default)',
    // Deny all writes globally, then selectively allow only sandbox-scoped paths
    '(deny file-write*)',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (literal "/dev/tty"))',
    '(allow file-write* (literal "/dev/dtracehelper"))',
    `(allow file-write* (subpath "${escapeSeatbeltString(realDataDir)}"))`,
    `(allow file-write* (subpath "${escapeSeatbeltString(realTmpDir)}"))`,
  ];

  if (phase === 'install' || phase === 'build' || phase === 'check' || phase === 'frontend') {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(realRootDir)}"))`);
  }

  for (const wDir of extraWriteDirs) {
    const realW = resolveRealIfExists(wDir);
    if (realW) {
      lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(realW)}"))`);
    }
  }

  // Deny reading host user directories (secrets, .dev.vars, ssh keys, workbench source)
  lines.push('(deny file-read* (subpath "/Users"))');
  // Allow metadata traversal only so realpath/stat on parent dirs works without exposing file contents
  lines.push('(allow file-read-metadata (subpath "/Users"))');

  // Allow read-only access to resolved toolchain binaries and optional package caches
  for (const rDir of toolchainReadDirs) {
    lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(rDir)}"))`);
  }
  if (fs.existsSync(realNetGuard)) {
    lines.push(`(allow file-read* (literal "${escapeSeatbeltString(realNetGuard)}"))`);
  }

  // Deny reading sibling projects under baseDir; allow metadata lstat on baseDir and full read inside this sandbox & its scoped dataDir
  lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(realBaseDir)}"))`);
  lines.push(`(allow file-read-metadata (literal "${escapeSeatbeltString(realBaseDir)}"))`);
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(realRootDir)}"))`);
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(realDataDir)}"))`);
  lines.push(`(allow file-read* (subpath "${escapeSeatbeltString(realTmpDir)}"))`);

  // Network confinement: default deny ALL outbound, inbound, and bind!
  // Install NEVER gets arbitrary :80/:443/:53 internet access — ONLY the dedicated local registry proxy port!
  lines.push('(deny network-outbound)');
  lines.push('(allow network-outbound (remote unix-socket))');
  lines.push('(deny network-inbound)');
  lines.push('(deny network-bind)');

  if (
    phase === 'install' &&
    Number.isInteger(allowedRegistryProxyPort) &&
    allowedRegistryProxyPort > 0 &&
    allowedRegistryProxyPort <= 65535
  ) {
    lines.push(`(allow network-outbound (remote ip "localhost:${allowedRegistryProxyPort}"))`);
  }

  if (Number.isInteger(listenPort) && listenPort > 0 && listenPort <= 65535) {
    lines.push(`(allow network-bind (local ip "localhost:${listenPort}"))`);
    lines.push(`(allow network-inbound (local ip "localhost:${listenPort}"))`);
    // Allow Vite/dev servers or local self-probes on their own assigned port only
    if (phase === 'frontend') {
      lines.push(`(allow network-outbound (remote ip "localhost:${listenPort}"))`);
    }
  }

  if (phase === 'backend' || phase === 'unified') {
    for (const outPort of allowedOutboundPorts) {
      if (Number.isInteger(outPort) && outPort > 0 && outPort <= 65535) {
        lines.push(`(allow network-outbound (remote ip "localhost:${outPort}"))`);
      }
    }
  }

  return lines.join('\n');
}

function buildSanitizedEnv(sandbox, opts = {}) {
  const {
    phase = 'backend',
    port = 0,
    extraEnv = {},
    allowScripts = false,
    runtime = 'node',
  } = opts;

  const nodeBinDir = path.dirname(process.execPath);
  const localBinDir = path.join(sandbox.rootDir, 'node_modules', '.bin');
  const basePath = [
    phase === 'build' || phase === 'frontend' || phase === 'install' ? localBinDir : null,
    nodeBinDir,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]
    .filter(Boolean)
    .join(':');

  // Minimal baseline env for Node backend services (strict credential & env surface minimization)
  // IMPORTANT: install/frontend MUST use NODE_ENV=development so npm does NOT skip devDependencies (vite, vue/react plugins)!
  const env = {
    PATH: basePath,
    HOME: sandbox.homeDir,
    NODE_ENV: phase === 'frontend' || phase === 'install' ? 'development' : 'production',
    SANDBOX_DATA_DIR: sandbox.dataDir,
    PORT: String(port ?? 0),
  };

  if (phase === 'install' || phase === 'build' || phase === 'check' || phase === 'frontend') {
    env.TMPDIR = sandbox.tmpDir;
    env.TEMP = sandbox.tmpDir;
    env.TMP = sandbox.tmpDir;
    env.XDG_CACHE_HOME = path.join(sandbox.cacheDir, 'xdg');
    env.XDG_CONFIG_HOME = path.join(sandbox.homeDir, '.config');
    env.XDG_DATA_HOME = path.join(sandbox.cacheDir, 'xdg-data');
    env.npm_config_cache = path.join(sandbox.cacheDir, 'npm');
    env.npm_config_update_notifier = 'false';
    env.npm_config_audit = 'false';
    env.npm_config_fund = 'false';
    env.npm_config_ignore_scripts = allowScripts ? 'false' : 'true';
  }

  if (runtime === 'go' || phase === 'build' || phase === 'install') {
    const goBase = phase === 'backend' || phase === 'unified' ? sandbox.tmpDir : sandbox.cacheDir;
    env.GOCACHE = path.join(goBase, 'go-build');
    env.GOPATH = path.join(goBase, 'go-path');
    env.GOMODCACHE = path.join(goBase, 'go-mod');
    env.GOTMPDIR = sandbox.tmpDir;
    env.TMPDIR = sandbox.tmpDir;
  }

  if (runtime === 'python') {
    env.PYTHONDONTWRITEBYTECODE = '1';
    env.PYTHONUNBUFFERED = '1';
    env.TMPDIR = sandbox.tmpDir;
  }

  // Never propagate host proxy env vars (HTTP_PROXY/HTTPS_PROXY) or private registry credentials into sandbox!
  // Platform policy enforces ignore-scripts=true by default; project manifests cannot elevate privileges.
  const allowedPorts = [];
  if ((phase === 'backend' || phase === 'unified') && extraEnv && typeof extraEnv === 'object') {
    if (typeof extraEnv.ATOMS_DATA_API_URL === 'string' && extraEnv.ATOMS_DATA_API_URL.trim()) {
      env.ATOMS_DATA_API_URL = extraEnv.ATOMS_DATA_API_URL.trim();
      const apiPort = extractPortFromUrl(env.ATOMS_DATA_API_URL);
      if (apiPort) allowedPorts.push(apiPort);
    }
    if (typeof extraEnv.ATOMS_DATA_API_TOKEN === 'string' && extraEnv.ATOMS_DATA_API_TOKEN.trim()) {
      env.ATOMS_DATA_API_TOKEN = extraEnv.ATOMS_DATA_API_TOKEN.trim();
    }
    if (typeof extraEnv.ATOMS_PROJECT_ID === 'string' && extraEnv.ATOMS_PROJECT_ID.trim()) {
      env.ATOMS_PROJECT_ID = extraEnv.ATOMS_PROJECT_ID.trim();
    }
    if (typeof extraEnv.ATOMS_DATA_SCOPE === 'string' && extraEnv.ATOMS_DATA_SCOPE.trim()) {
      env.ATOMS_DATA_SCOPE = extraEnv.ATOMS_DATA_SCOPE.trim();
    }
  }

  if (allowedPorts.length > 0) {
    env.ATOMS_ALLOWED_OUTBOUND_PORTS = allowedPorts.join(',');
  }
  return env;
}

function assertSeatbeltReady(enforcePermissions) {
  if (!enforcePermissions) return false;
  if (process.platform === 'darwin') {
    if (!fs.existsSync(MACOS_SANDBOX_EXEC)) {
      throw new Error(
        `OS 级沙箱引擎不可用：未找到 ${MACOS_SANDBOX_EXEC}，已拒绝在宿主机裸跑。`
      );
    }
    return true;
  }
  return false;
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

  if (buf.totalBytes > buf.maxBytes && buf.entries.length === 1) {
    const only = buf.entries[0];
    const sliced = Buffer.from(only.text, 'utf8').subarray(-buf.maxBytes).toString('utf8');
    only.text = sliced;
    only.bytes = Buffer.byteLength(sliced, 'utf8');
    buf.totalBytes = only.bytes;
    buf.truncatedSingleChunks += 1;
  }
}

export function resolveInsideRoot(rootDir, relativePath) {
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

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

export function signalProcessGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fallback to direct PID
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function allocateFreePort(host = '127.0.0.1') {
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

function measureProcessGroupRssKb(pgid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pgid) || pgid <= 0) {
      resolve(0);
      return;
    }
    execFile('/bin/ps', ['-o', 'pgid=,rss=', '-ax'], { timeout: 1_500 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(0);
        return;
      }
      let totalKb = 0;
      for (const line of stdout.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && Number(parts[0]) === pgid) {
          totalKb += Number(parts[1]) || 0;
        }
      }
      resolve(totalKb);
    });
  });
}

async function computeDirectoryBytes(dirPath, maxEntries = 20_000) {
  let total = 0;
  let seen = 0;
  const stack = [dirPath];
  while (stack.length > 0 && seen < maxEntries) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      seen += 1;
      if (seen >= maxEntries) break;
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = await fsp.lstat(full);
          total += st.size;
        } catch {}
      }
    }
  }
  return total;
}

/**
 * Create an isolated local sandbox directory with src/, data/, .atoms-tmp/, .atoms-home/, .atoms-cache/.
 */
export async function createSandbox(projectId, opts = {}) {
  const baseDir = opts.baseDir || DEFAULT_BASE_DIR;
  const maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const memoryLimitMb = opts.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const rssLimitMb = opts.rssLimitMb ?? DEFAULT_SERVICE_RSS_LIMIT_MB;
  const diskLimitMb = opts.diskLimitMb ?? DEFAULT_DISK_LIMIT_MB;

  const safeId = sanitizeProjectId(projectId);
  const nonce = crypto.randomBytes(6).toString('hex');
  const id = `${safeId}-${nonce}`;
  const rootDir = path.join(baseDir, id);
  const srcDir = path.join(rootDir, 'src');
  // Allow logical-project persistent dataDir for live default/published runs while keeping candidate/test sandboxes 100% isolated!
  const persistentDataDir =
    typeof opts.persistentDataDir === 'string' && opts.persistentDataDir.trim()
      ? opts.persistentDataDir
      : null;
  const dataDir = persistentDataDir || path.join(rootDir, 'data');
  const tmpDir = path.join(rootDir, '.atoms-tmp');
  const homeDir = path.join(rootDir, '.atoms-home');
  const cacheDir = path.join(rootDir, '.atoms-cache');

  await Promise.all([
    fsp.mkdir(srcDir, { recursive: true, mode: 0o700 }),
    fsp.mkdir(dataDir, { recursive: true, mode: 0o700 }),
    fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 }),
    fsp.mkdir(homeDir, { recursive: true, mode: 0o700 }),
    fsp.mkdir(cacheDir, { recursive: true, mode: 0o700 }),
  ]);

  const realRootDir = await fsp.realpath(rootDir);
  const realDataDir = await fsp.realpath(dataDir);
  const createdAt = Date.now();

  return {
    id,
    projectId: String(projectId || 'project'),
    baseDir,
    rootDir: realRootDir,
    srcDir: path.join(realRootDir, 'src'),
    dataDir: realDataDir,
    tmpDir: path.join(realRootDir, '.atoms-tmp'),
    homeDir: path.join(realRootDir, '.atoms-home'),
    cacheDir: path.join(realRootDir, '.atoms-cache'),
    state: 'created',
    port: null,
    url: null,
    pid: null,
    lastPid: null,
    frontendPort: null,
    frontendUrl: null,
    frontendPid: null,
    entryFile: null,
    extraEnv: {},
    memoryLimitMb,
    rssLimitMb,
    diskLimitMb,
    isolationMode: process.platform === 'darwin' ? 'macos-seatbelt' : 'process-isolated',
    limitsInfo: {
      enforcedByKernel: [
        'filesystem read isolation (blocks /Users secrets & sibling sandboxes)',
        'filesystem write isolation (scoped to sandbox root/data/tmp only)',
        'network bind/inbound restricted to assigned localhost port',
        'network outbound blocked during build/check/frontend and allowlist-scoped for backend',
      ],
      monitoredAndTerminatedByDaemon: [
        `process-group RSS memory watchdog (<= ${rssLimitMb}MB)`,
        `sandbox disk usage check (<= ${diskLimitMb}MB)`,
        `wall-clock command timeout & process-group SIGTERM/SIGKILL`,
        `stdout/stderr ring-buffer byte cap (${maxLogBytes} bytes)`,
      ],
    },
    _child: null,
    _services: new Map(), // serviceKey -> { child, pid, port, url, monitorTimer, phase, command }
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
      installDurationMs: null,
      buildDurationMs: null,
      bootDurationMs: null,
      frontendBootDurationMs: null,
      restartDurationMs: null,
      cleanupMs: null,
      buildRuns: 0,
      restartCount: 0,
      lastRssMb: null,
      lastDiskMb: null,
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
 * Unified sandboxed one-shot command execution (install, build, syntax check, test).
 * Runs inside macOS Seatbelt with zero business data credentials and process-group kill on timeout.
 */
export async function runSandboxedCommand(
  sandbox,
  cmd,
  args = [],
  {
    phase = 'build',
    cwd = sandbox.rootDir,
    timeoutMs,
    maxOutputBytes = DEFAULT_MAX_LOG_BYTES,
    enforcePermissions = true,
    allowScripts = false,
    allowedRegistryProxyPort = null,
    extraReadDirs = [],
    extraWriteDirs = [],
    extraEnv = {},
  } = {}
) {
  assertNotDestroyed(sandbox);

  const effectiveTimeout =
    timeoutMs ?? (phase === 'install' ? DEFAULT_INSTALL_TIMEOUT_MS : DEFAULT_BUILD_TIMEOUT_MS);
  const startedAt = performance.now();
  const useMacOsSeatbelt = assertSeatbeltReady(enforcePermissions);

  const env = buildSanitizedEnv(sandbox, {
    phase,
    port: 0,
    extraEnv,
    allowScripts,
  });

  // Resolve command binary cleanly so Seatbelt child finds it without relying on /Users shell wrappers
  const resolvedCmd = path.isAbsolute(cmd) ? cmd : resolveExecutablePath(cmd) || cmd;

  let spawnCmd = resolvedCmd;
  let spawnArgs = args;
  if (useMacOsSeatbelt) {
    const profile = buildMacOsSeatbeltProfile({
      phase,
      sandboxRootDir: sandbox.rootDir,
      sandboxDataDir: sandbox.dataDir,
      sandboxTmpDir: sandbox.tmpDir,
      baseDir: sandbox.baseDir || DEFAULT_BASE_DIR,
      allowedRegistryProxyPort,
      extraReadDirs,
      extraWriteDirs,
    });
    spawnCmd = MACOS_SANDBOX_EXEC;
    spawnArgs = ['-p', profile, resolvedCmd, ...args];
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let capturedBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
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

    child.stdout?.on('data', (chunk) => appendCaptured(stdoutChunks, `${phase}:stdout`, chunk));
    child.stderr?.on('data', (chunk) => appendCaptured(stderrChunks, `${phase}:stderr`, chunk));

    let killEscalationTimer = null;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child.pid, 'SIGTERM');
      killEscalationTimer = setTimeout(() => {
        signalProcessGroup(child.pid, 'SIGKILL');
      }, 1_000);
      killEscalationTimer.unref();
    }, effectiveTimeout);
    timeoutTimer.unref();

    const finish = async (err, exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);

      const durationMs = Number((performance.now() - startedAt).toFixed(2));
      if (phase === 'install') {
        sandbox.metrics.installDurationMs = durationMs;
      } else {
        sandbox.metrics.buildDurationMs = durationMs;
        sandbox.metrics.buildRuns += 1;
      }

      // Monitor sandbox disk usage after install/build
      if (phase === 'install' || phase === 'build') {
        const bytes = await computeDirectoryBytes(sandbox.rootDir).catch(() => 0);
        sandbox.metrics.lastDiskMb = Number((bytes / (1024 * 1024)).toFixed(2));
      }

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

    child.on('error', (err) => void finish(err, null, null));
    child.on('close', (code, signal) => void finish(null, code, signal));
  });
}

/**
 * Backward-compatible alias that always executes inside the unified sandboxed runner.
 */
export async function runBuildCommand(sandbox, cmd, args = [], opts = {}) {
  return runSandboxedCommand(sandbox, cmd, args, {
    phase: opts.phase || 'check',
    ...opts,
  });
}

/**
 * Generic sandboxed long-running service launcher (frontend dev server, Node/Python/Go backend, or unified server).
 * Enforces macOS Seatbelt, optional Node --permission layer, ephemeral localhost port, readiness probe, and RSS watchdog.
 */
export async function startSandboxedService(
  sandbox,
  serviceKey,
  {
    phase = 'backend',
    bin,
    args = [],
    cwd = sandbox.rootDir,
    healthPath = '/health',
    timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
    memoryLimitMb = sandbox?.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
    rssLimitMb = sandbox?.rssLimitMb ?? DEFAULT_SERVICE_RSS_LIMIT_MB,
    extraEnv = {},
    enforcePermissions = true,
    useNodePermissionLayer = false,
    extraReadDirs = [],
  }
) {
  assertNotDestroyed(sandbox);

  const existing = sandbox._services.get(serviceKey);
  if (existing && existing.pid && isProcessAlive(existing.pid)) {
    await stopSandboxedService(sandbox, serviceKey);
  }

  const useMacOsSeatbelt = assertSeatbeltReady(enforcePermissions);
  const startedAt = performance.now();
  const port = await allocateFreePort('127.0.0.1');
  const url = `http://127.0.0.1:${port}`;

  const env = buildSanitizedEnv(sandbox, {
    phase,
    port,
    extraEnv,
    runtime: bin === 'python3' || bin === 'python' ? 'python' : bin === 'go' ? 'go' : 'node',
  });

  const resolvedBin = path.isAbsolute(bin) ? bin : resolveExecutablePath(bin) || bin;
  const substitutedArgs = args.map((arg) =>
    String(arg).replace(/\$PORT\b/g, String(port))
  );

  let finalCmd = resolvedBin;
  let finalArgs = substitutedArgs;

  if (useNodePermissionLayer && path.basename(resolvedBin).startsWith('node')) {
    const permArgs = [`--max-old-space-size=${memoryLimitMb}`];
    if (enforcePermissions) {
      permArgs.push(
        '--permission',
        `--allow-fs-read=${sandbox.rootDir}`,
        `--allow-fs-read=${sandbox.dataDir}`,
        `--allow-fs-read=${NET_GUARD_PATH}`,
        `--allow-fs-write=${sandbox.dataDir}`,
        `--allow-fs-write=${sandbox.tmpDir}`,
        '--allow-net',
        `--import=${pathToFileURL(NET_GUARD_PATH).href}`
      );
    }
    finalArgs = [...permArgs, ...substitutedArgs];
  } else if (path.basename(resolvedBin).startsWith('node') && !finalArgs.some((a) => a.startsWith('--max-old-space-size'))) {
    finalArgs = [`--max-old-space-size=${Math.max(memoryLimitMb, phase === 'frontend' ? 384 : memoryLimitMb)}`, ...finalArgs];
  }

  const allowedOutboundPorts = String(env.ATOMS_ALLOWED_OUTBOUND_PORTS || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);

  let spawnCmd = finalCmd;
  let spawnArgs = finalArgs;
  if (useMacOsSeatbelt) {
    const profile = buildMacOsSeatbeltProfile({
      phase,
      sandboxRootDir: sandbox.rootDir,
      sandboxDataDir: sandbox.dataDir,
      sandboxTmpDir: sandbox.tmpDir,
      baseDir: sandbox.baseDir || DEFAULT_BASE_DIR,
      listenPort: port,
      allowedOutboundPorts,
      extraReadDirs,
    });
    spawnCmd = MACOS_SANDBOX_EXEC;
    spawnArgs = ['-p', profile, finalCmd, ...finalArgs];
  }

  const child = spawn(spawnCmd, spawnArgs, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let exitedEarly = false;
  let earlyExitDetail = '';

  const svcRecord = {
    serviceKey,
    phase,
    command: `${bin} ${substitutedArgs.join(' ')}`,
    child,
    pid: child.pid,
    port,
    url,
    monitorTimer: null,
  };
  sandbox._services.set(serviceKey, svcRecord);

  if (serviceKey === 'backend' || serviceKey === 'unified') {
    sandbox._child = child;
    sandbox.pid = child.pid;
    sandbox.lastPid = child.pid;
    sandbox.port = port;
    sandbox.url = url;
  } else if (serviceKey === 'frontend') {
    sandbox.frontendPid = child.pid;
    sandbox.frontendPort = port;
    sandbox.frontendUrl = url;
  }

  const logPrefix = serviceKey === 'backend' ? '' : `${serviceKey}:`;
  child.stdout?.on('data', (chunk) => appendLog(sandbox, `${logPrefix}stdout`, chunk));
  child.stderr?.on('data', (chunk) => appendLog(sandbox, `${logPrefix}stderr`, chunk));

  child.on('exit', (code, signal) => {
    exitedEarly = true;
    earlyExitDetail = `exitCode=${code} signal=${signal}`;
    if (svcRecord.monitorTimer) {
      clearInterval(svcRecord.monitorTimer);
      svcRecord.monitorTimer = null;
    }
    if (sandbox._services.get(serviceKey) === svcRecord) {
      sandbox._services.delete(serviceKey);
    }
    if (serviceKey === 'backend' || serviceKey === 'unified') {
      if (sandbox._child === child) {
        sandbox._child = null;
        sandbox.pid = null;
        sandbox.port = null;
        sandbox.url = null;
        if (sandbox.state === 'running' && !sandbox.frontendPid) {
          sandbox.state = 'stopped';
        }
      }
    } else if (serviceKey === 'frontend') {
      if (sandbox.frontendPid === child.pid) {
        sandbox.frontendPid = null;
        sandbox.frontendPort = null;
        sandbox.frontendUrl = null;
        if (sandbox.state === 'running' && !sandbox.pid) {
          sandbox.state = 'stopped';
        }
      }
    }
  });

  // Periodic RSS memory watchdog (daemon-monitored safeguard beyond V8 heap cap)
  if (rssLimitMb > 0) {
    svcRecord.monitorTimer = setInterval(async () => {
      if (!svcRecord.pid || !isProcessAlive(svcRecord.pid)) return;
      const rssKb = await measureProcessGroupRssKb(svcRecord.pid);
      const rssMb = Number((rssKb / 1024).toFixed(1));
      sandbox.metrics.lastRssMb = rssMb;
      if (rssMb > rssLimitMb) {
        appendLog(
          sandbox,
          'stderr',
          `[atoms-sandbox-watchdog] Process group ${svcRecord.pid} exceeded RSS limit (${rssMb}MB > ${rssLimitMb}MB); terminating.\n`
        );
        signalProcessGroup(svcRecord.pid, 'SIGTERM');
        setTimeout(() => signalProcessGroup(svcRecord.pid, 'SIGKILL'), 1_000).unref();
      }
    }, 3_000);
    svcRecord.monitorTimer.unref();
  }

  const deadline = performance.now() + timeoutMs;
  let lastProbeError = null;

  while (performance.now() < deadline) {
    if (exitedEarly) {
      const recentLogs = sandbox._logs.entries
        .slice(-15)
        .map((e) => `[${e.stream}] ${e.text}`)
        .join('');
      throw new Error(
        `Service "${serviceKey}" exited before becoming healthy (${earlyExitDetail}). Logs:\n${recentLogs}`
      );
    }

    try {
      const controller = new AbortController();
      const reqTimer = setTimeout(() => controller.abort(), 800);
      try {
        const res = await fetch(`${url}${healthPath}`, { signal: controller.signal });
        // For frontend dev servers, any non-5xx HTTP response proves the server is listening & serving.
        // For backend /health, require 2xx.
        const healthy = phase === 'frontend' ? res.status < 500 : res.ok;
        if (healthy) {
          const bootDurationMs = Number((performance.now() - startedAt).toFixed(2));
          sandbox.state = 'running';
          if (serviceKey === 'frontend') {
            sandbox.metrics.frontendBootDurationMs = bootDurationMs;
          } else {
            sandbox.metrics.bootDurationMs = bootDurationMs;
          }
          return {
            serviceKey,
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

    await sleep(40);
  }

  await stopSandboxedService(sandbox, serviceKey);
  const recentLogs = sandbox._logs.entries
    .slice(-12)
    .map((e) => `[${e.stream}] ${e.text}`)
    .join('');
  throw new Error(
    `Service "${serviceKey}" failed ${healthPath} readiness within ${timeoutMs}ms (last error: ${lastProbeError}). Logs:\n${recentLogs}`
  );
}

export async function stopSandboxedService(
  sandbox,
  serviceKey,
  { graceMs = DEFAULT_STOP_GRACE_MS } = {}
) {
  if (!sandbox) return { stopped: true, previousPid: null, durationMs: 0 };
  const startedAt = performance.now();
  const svc = sandbox._services?.get(serviceKey);
  const child = svc?.child || (serviceKey === 'backend' ? sandbox._child : null);
  const pid = svc?.pid || (serviceKey === 'backend' ? sandbox.pid : null);

  if (svc?.monitorTimer) {
    clearInterval(svc.monitorTimer);
    svc.monitorTimer = null;
  }

  if (!pid || !isProcessAlive(pid)) {
    sandbox._services?.delete(serviceKey);
    if (serviceKey === 'backend' || serviceKey === 'unified') {
      sandbox._child = null;
      sandbox.pid = null;
      sandbox.port = null;
      sandbox.url = null;
    } else if (serviceKey === 'frontend') {
      sandbox.frontendPid = null;
      sandbox.frontendPort = null;
      sandbox.frontendUrl = null;
    }
    if (sandbox.state !== 'destroyed' && (!sandbox._services || sandbox._services.size === 0)) {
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

  sandbox._services?.delete(serviceKey);
  if (serviceKey === 'backend' || serviceKey === 'unified') {
    sandbox._child = null;
    sandbox.pid = null;
    sandbox.port = null;
    sandbox.url = null;
  } else if (serviceKey === 'frontend') {
    sandbox.frontendPid = null;
    sandbox.frontendPort = null;
    sandbox.frontendUrl = null;
  }
  if (sandbox.state !== 'destroyed' && (!sandbox._services || sandbox._services.size === 0)) {
    sandbox.state = 'stopped';
  }

  return {
    stopped: !isProcessAlive(pid),
    previousPid: pid,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

export async function stopAllSandboxedServices(sandbox, opts = {}) {
  if (!sandbox) return { stopped: true, previousPids: [] };
  const keys = Array.from(sandbox._services?.keys() || []);
  if (sandbox.pid && !keys.includes('backend') && !keys.includes('unified')) {
    keys.push('backend');
  }
  const previousPids = [];
  for (const key of keys) {
    const res = await stopSandboxedService(sandbox, key, opts);
    if (res.previousPid) previousPids.push(res.previousPid);
  }
  if (sandbox.state !== 'destroyed') {
    sandbox.state = 'stopped';
  }
  return { stopped: true, previousPids };
}

/**
 * Backward-compatible single-file Node backend starter (layered Seatbelt + Node --permission + net-guard).
 */
export async function startBackendServer(
  sandbox,
  entryFile,
  {
    timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
    healthPath = '/health',
    memoryLimitMb = sandbox?.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
    extraEnv,
    enforcePermissions = true,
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

  const effectiveExtraEnv = extraEnv !== undefined ? { ...extraEnv } : { ...(sandbox.extraEnv || {}) };
  sandbox.extraEnv = effectiveExtraEnv;
  sandbox.entryFile = entryFile;

  return startSandboxedService(sandbox, 'backend', {
    phase: 'backend',
    bin: process.execPath,
    args: [resolvedEntry],
    cwd: sandbox.rootDir,
    healthPath,
    timeoutMs,
    memoryLimitMb,
    extraEnv: effectiveExtraEnv,
    enforcePermissions,
    useNodePermissionLayer: true,
  });
}

/**
 * Stop backend (and any other running services in the sandbox) while preserving sandbox.dataDir.
 */
export async function stopBackendServer(sandbox, opts = {}) {
  if (!sandbox) {
    return { stopped: true, previousPid: null, durationMs: 0 };
  }
  const startedAt = performance.now();
  const prevPid = sandbox.pid ?? sandbox._child?.pid ?? null;
  await stopAllSandboxedServices(sandbox, opts);
  return {
    stopped: !isProcessAlive(prevPid),
    previousPid: prevPid,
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
 * Terminate all running processes and recursively delete the sandbox directory.
 */
export async function destroySandbox(sandbox) {
  if (!sandbox) {
    return { destroyed: true, processExited: true, dirRemoved: true, cleanupMs: 0 };
  }

  const startedAt = performance.now();
  const prevPids = [
    sandbox.pid,
    sandbox.lastPid,
    sandbox.frontendPid,
    ...Array.from(sandbox._services?.values() || []).map((s) => s.pid),
  ].filter((p) => Number.isInteger(p) && p > 0);

  await stopAllSandboxedServices(sandbox);

  if (sandbox.rootDir && fs.existsSync(sandbox.rootDir)) {
    await fsp.rm(sandbox.rootDir, { recursive: true, force: true });
  }

  const processExited = prevPids.every((p) => !isProcessAlive(p));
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
export function getSandboxLogs(sandbox, limit = 120) {
  const entries = sandbox._logs.entries.slice(-limit).map((e) => ({
    ts: e.ts,
    stream: e.stream,
    text: e.text,
  }));
  return {
    entries,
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
    frontendPid: sandbox.frontendPid,
    frontendPort: sandbox.frontendPort,
    frontendUrl: sandbox.frontendUrl,
    memoryLimitMb: sandbox.memoryLimitMb,
    rssLimitMb: sandbox.rssLimitMb,
    diskLimitMb: sandbox.diskLimitMb,
    isolationMode: sandbox.isolationMode,
    limitsInfo: sandbox.limitsInfo,
    ...sandbox.metrics,
  };
}
