/**
 * Pure-data Universal Project Runtime Config Parser (Single Source of Truth)
 *
 * Shared verbatim between Cloudflare Worker (TypeScript/Vite/Wrangler) and
 * Node Sandbox Daemon (Node v26 native TypeScript strip-types).
 *
 * Zero disk, env, or subprocess access — strictly deterministic from project files.
 */

export const RUNTIME_CONFIG_FILE = 'atoms.runtime.json';
export const RUNTIME_CONFIG_RULE_VERSION = 2;

export type RuntimeMode =
  | 'frontend'
  | 'fullstack'
  | 'unified'
  | 'legacy_backend'
  | 'static_worker';

export type PackageManagerId = 'npm' | 'pnpm' | 'none';
export type BackendRuntimeId = 'node' | 'python' | 'go' | 'custom' | 'none';
export type FieldSource = 'explicit' | 'manifest' | 'inferred' | 'default';

export interface RuntimeConfigDiagnostic {
  stage: 'config';
  field: string;
  expected: string;
  actual: string;
  message: string;
}

export interface ParsedCommandSpec {
  bin: string;
  args: string[];
  tokens: string[];
  command: string;
}

export interface ResolvedInstallSpec extends ParsedCommandSpec {
  lockfile: string | null;
  allowScriptsRequested: boolean;
  frozen: boolean;
}

export interface ResolvedBuildSpec extends ParsedCommandSpec {
  outDir: string;
}

export interface ResolvedFrontendSpec extends ParsedCommandSpec {
  type: 'vite' | 'static' | 'server';
  healthPath: string;
  hmr: boolean;
}

export interface ResolvedBackendSpec extends ParsedCommandSpec {
  entry: string | null;
  runtime: BackendRuntimeId;
  check: ParsedCommandSpec | null;
  prod: ParsedCommandSpec | null;
  healthPath: string;
  apiPrefix: string;
  useNodePermissionLayer: boolean;
  goPackagePath?: string | null;
}

export interface ResolvedRuntimeConfig {
  version: number;
  ruleVersion: number;
  ok: boolean;
  errors: RuntimeConfigDiagnostic[];
  sources: Record<string, FieldSource>;
  mode: RuntimeMode;
  framework: string;
  workdir: string;
  packageManager: PackageManagerId;
  lockfile: string | null;
  viteBased: boolean;
  hasExplicitConfig: boolean;
  needsSandboxFrontend: boolean;
  needsSandboxExecution: boolean;
  install: ResolvedInstallSpec | null;
  build: ResolvedBuildSpec | null;
  frontend: ResolvedFrontendSpec | null;
  backend: ResolvedBackendSpec | null;
  requiredBins: string[];
}

export const ALLOWED_COMMAND_BINARIES = new Set([
  'node',
  'npm',
  'pnpm',
  'npx',
  'python3',
  'python',
  'go',
  'vite',
]);

const BACKEND_ENTRY_CANDIDATES = [
  'server/index.mjs',
  'server/index.js',
  'server/main.py',
  'server/app.py',
  'server/main.go',
  'cmd/api/main.go',
  'main.go',
  'src/server.mjs',
  'server.mjs',
  'src/server.js',
  'server.js',
  'backend/server.mjs',
  'backend/server.js',
  'backend/main.py',
  'backend/main.go',
];

function normalizeSlashes(p: string): string {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

function normalizePosixRelative(raw: string): string | null {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s || s.includes('\0') || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) {
    return null;
  }
  const parts = s.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return out.length === 0 ? '.' : out.join('/');
}

function joinWorkdir(workdir: string, rel: string): string {
  const cleanRel = normalizeSlashes(rel).replace(/^\.\//, '');
  if (!workdir || workdir === '.') return cleanRel;
  return `${workdir}/${cleanRel}`;
}

function stripWorkdirPrefix(workdir: string, filePath: string): string | null {
  const norm = normalizeSlashes(filePath);
  if (!workdir || workdir === '.') return norm;
  if (norm === workdir) return '.';
  if (norm.startsWith(`${workdir}/`)) return norm.slice(workdir.length + 1);
  return null;
}

function dirnamePosix(relPath: string): string {
  const norm = normalizePosixRelative(relPath) || '.';
  if (norm === '.' || !norm.includes('/')) return '.';
  return norm.slice(0, norm.lastIndexOf('/')) || '.';
}

export function tokenizeCommand(command: string | string[]): string[] {
  if (Array.isArray(command)) {
    return command.map((s) => String(s)).filter(Boolean);
  }
  if (typeof command !== 'string' || !command.trim()) return [];
  const tokens: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseCommandSpec(
  command: string | string[],
  field: string,
  errors: RuntimeConfigDiagnostic[]
): ParsedCommandSpec | null {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) {
    errors.push({
      stage: 'config',
      field,
      expected: 'non-empty command string or argv array',
      actual: String(command ?? ''),
      message: `运行配置字段 ${field} 不能为空`,
    });
    return null;
  }
  const joined = tokens.join(' ');
  // Disallow shell chaining/redirection metacharacters (allow $PORT placeholder)
  if (/[;&|`$<>]/.test(joined.replace(/\$PORT\b/g, ''))) {
    errors.push({
      stage: 'config',
      field,
      expected: 'direct executable argv without shell metacharacters',
      actual: joined,
      message: `运行配置命令 ${field} 禁止包含 shell 元字符: ${joined}`,
    });
    return null;
  }
  const bin = tokens[0];
  if (!ALLOWED_COMMAND_BINARIES.has(bin)) {
    errors.push({
      stage: 'config',
      field,
      expected: `one of: ${Array.from(ALLOWED_COMMAND_BINARIES).join(', ')}`,
      actual: bin,
      message: `运行配置命令 ${field} 使用了未批准的工具 "${bin}"（允许: ${Array.from(ALLOWED_COMMAND_BINARIES).join(', ')}）`,
    });
    return null;
  }
  return {
    bin,
    args: tokens.slice(1),
    tokens,
    command: joined,
  };
}

function safeJsonParse(raw: string | undefined): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'empty' };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'JSON root must be an object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function detectBackendEntryInWorkdir(workdirFiles: Record<string, string>): string | null {
  const keys = Object.keys(workdirFiles || {});
  for (const cand of BACKEND_ENTRY_CANDIDATES) {
    if (Object.prototype.hasOwnProperty.call(workdirFiles, cand)) {
      return cand;
    }
  }
  const fuzzy = keys.find((k) =>
    /(?:^|\/)(?:server|backend)\.(?:mjs|cjs|js|py|go)$/i.test(k)
  );
  if (fuzzy) return fuzzy;
  const cmdGo = keys.find((k) => /^cmd\/[^/]+\/main\.go$/i.test(k));
  return cmdGo || null;
}

export function detectBackendRuntimeFromEntryOrBin(
  entry: string | null,
  bin?: string | null
): BackendRuntimeId {
  if (entry) {
    if (/\.py$/i.test(entry)) return 'python';
    if (/\.go$/i.test(entry)) return 'go';
    if (/\.(?:mjs|cjs|js)$/i.test(entry)) return 'node';
  }
  if (bin === 'python3' || bin === 'python') return 'python';
  if (bin === 'go') return 'go';
  if (bin === 'node' || bin === 'npm' || bin === 'pnpm' || bin === 'npx') return 'node';
  return entry || bin ? 'custom' : 'none';
}

function isViteManifest(workdirFiles: Record<string, string>, pkg: Record<string, unknown> | null): boolean {
  const keys = Object.keys(workdirFiles);
  if (keys.some((k) => /^vite\.config\.(?:js|mjs|cjs|ts)$/i.test(k))) return true;
  if (keys.some((k) => /\.(?:vue|svelte)$/i.test(k))) return true;
  const deps = {
    ...((pkg?.dependencies as Record<string, string> | undefined) || {}),
    ...((pkg?.devDependencies as Record<string, string> | undefined) || {}),
  };
  const scripts = (pkg?.scripts as Record<string, string> | undefined) || {};
  if (deps.vue || deps['@vitejs/plugin-vue'] || deps.svelte || deps['@sveltejs/vite-plugin-svelte']) {
    return true;
  }
  if (deps.vite && (typeof scripts.dev === 'string' && /\bvite\b/i.test(scripts.dev) || Boolean(workdirFiles['index.html']))) {
    return true;
  }
  return false;
}

function detectFrameworkFromWorkdir(
  workdirFiles: Record<string, string>,
  pkg: Record<string, unknown> | null
): string {
  const keys = Object.keys(workdirFiles);
  const deps = {
    ...((pkg?.dependencies as Record<string, string> | undefined) || {}),
    ...((pkg?.devDependencies as Record<string, string> | undefined) || {}),
  };
  if (keys.some((k) => /\.vue$/i.test(k)) || deps.vue || deps['@vitejs/plugin-vue']) return 'vue';
  if (keys.some((k) => /\.svelte$/i.test(k)) || deps.svelte || deps['@sveltejs/vite-plugin-svelte']) {
    return 'svelte';
  }
  if (keys.some((k) => /\.(?:tsx|jsx)$/i.test(k)) || deps.react || deps['@vitejs/plugin-react']) {
    return 'react';
  }
  if (keys.some((k) => /(?:^|\/)(?:server\/)?(?:main|app)\.py$/i.test(k))) return 'python';
  if (keys.some((k) => /(?:^|\/)main\.go$/i.test(k))) return 'go';
  if (keys.includes('index.html')) return 'vanilla';
  return 'custom';
}

function hasNpmDependencies(pkg: Record<string, unknown> | null): boolean {
  if (!pkg) return false;
  const deps = (pkg.dependencies as Record<string, unknown> | undefined) || {};
  const devDeps = (pkg.devDependencies as Record<string, unknown> | undefined) || {};
  return Object.keys(deps).length > 0 || Object.keys(devDeps).length > 0;
}

function parsePackageManagerField(raw: unknown): PackageManagerId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'none') return 'none';
  if (trimmed === 'pnpm' || trimmed.startsWith('pnpm@')) return 'pnpm';
  if (trimmed === 'npm' || trimmed.startsWith('npm@')) return 'npm';
  return null;
}

/**
 * Pure-data parser for project runtime configuration.
 * Identical results on Cloudflare Worker and local Node Sandbox Daemon.
 */
export function parseProjectRuntimeConfig(
  rawFiles: Record<string, string> | undefined | null,
  opts: { legacyEntryHint?: string | null } = {}
): ResolvedRuntimeConfig {
  const errors: RuntimeConfigDiagnostic[] = [];
  const sources: Record<string, FieldSource> = {};

  // Normalize all file paths cleanly
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFiles || {})) {
    const norm = normalizeSlashes(k);
    if (norm) files[norm] = typeof v === 'string' ? v : String(v ?? '');
  }

  // 1. Parse explicit atoms.runtime.json at project root (strictly validated!)
  const hasExplicitConfig = Object.prototype.hasOwnProperty.call(files, RUNTIME_CONFIG_FILE);
  let rawCfg: Record<string, unknown> | null = null;
  if (hasExplicitConfig) {
    const parsed = safeJsonParse(files[RUNTIME_CONFIG_FILE]);
    if (!parsed.ok) {
      errors.push({
        stage: 'config',
        field: RUNTIME_CONFIG_FILE,
        expected: 'valid JSON object',
        actual: parsed.error,
        message: `${RUNTIME_CONFIG_FILE} JSON 格式损坏: ${parsed.error}`,
      });
    } else {
      rawCfg = parsed.value;
      const cfgVersion = rawCfg.version;
      if (cfgVersion !== undefined && cfgVersion !== 1) {
        errors.push({
          stage: 'config',
          field: 'version',
          expected: '1',
          actual: String(cfgVersion),
          message: `${RUNTIME_CONFIG_FILE} 不支持的配置版本: ${String(cfgVersion)}（当前仅支持 version: 1）`,
        });
      }
    }
  }

  // 2. Resolve workdir relative to project root
  let workdir = '.';
  if (rawCfg?.workdir !== undefined) {
    const normWd = typeof rawCfg.workdir === 'string' ? normalizePosixRelative(rawCfg.workdir) : null;
    if (!normWd) {
      errors.push({
        stage: 'config',
        field: 'workdir',
        expected: 'safe relative path inside project root (e.g. "." or "app")',
        actual: String(rawCfg.workdir),
        message: `运行配置字段 workdir 路径非法或越界: ${String(rawCfg.workdir)}`,
      });
    } else {
      workdir = normWd;
      sources.workdir = 'explicit';
    }
  } else {
    sources.workdir = 'default';
  }

  // Build workdir-scoped view of project files
  const workdirFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    const rel = stripWorkdirPrefix(workdir, k);
    if (rel && rel !== '.') {
      workdirFiles[rel] = v;
    }
  }

  // 3. Parse <workdir>/package.json if present
  let pkg: Record<string, unknown> | null = null;
  if (Object.prototype.hasOwnProperty.call(workdirFiles, 'package.json')) {
    const parsedPkg = safeJsonParse(workdirFiles['package.json']);
    if (!parsedPkg.ok) {
      errors.push({
        stage: 'config',
        field: joinWorkdir(workdir, 'package.json'),
        expected: 'valid package.json JSON object',
        actual: parsedPkg.error,
        message: `${joinWorkdir(workdir, 'package.json')} JSON 格式损坏: ${parsedPkg.error}`,
      });
    } else {
      pkg = parsedPkg.value;
    }
  }

  const rawToolchain = (rawCfg?.toolchain as Record<string, unknown> | undefined) || undefined;
  const rawInstall = (rawCfg?.install as Record<string, unknown> | undefined) || undefined;
  const rawBuild = (rawCfg?.build as Record<string, unknown> | undefined) || undefined;
  const rawFrontend = (rawCfg?.frontend as Record<string, unknown> | undefined) || undefined;
  const rawBackend = (rawCfg?.backend as Record<string, unknown> | undefined) || undefined;

  // 4. Determine backend entry (explicit config NEVER overridden by legacyEntryHint!)
  let backendEntry: string | null = null;
  if (rawBackend?.entry !== undefined && rawBackend.entry !== null && rawBackend.entry !== '') {
    const normEntry = typeof rawBackend.entry === 'string' ? normalizePosixRelative(rawBackend.entry) : null;
    if (!normEntry || normEntry === '.') {
      errors.push({
        stage: 'config',
        field: 'backend.entry',
        expected: 'safe relative file path inside workdir',
        actual: String(rawBackend.entry),
        message: `运行配置字段 backend.entry 路径非法: ${String(rawBackend.entry)}`,
      });
    } else {
      backendEntry = normEntry;
      sources['backend.entry'] = 'explicit';
    }
  } else if (!hasExplicitConfig && opts.legacyEntryHint) {
    const normHint = normalizePosixRelative(opts.legacyEntryHint);
    if (normHint && Object.prototype.hasOwnProperty.call(workdirFiles, normHint)) {
      backendEntry = normHint;
      sources['backend.entry'] = 'inferred';
    }
  }
  if (!backendEntry && !rawBackend?.command) {
    const inferred = detectBackendEntryInWorkdir(workdirFiles);
    if (inferred) {
      backendEntry = inferred;
      sources['backend.entry'] = 'inferred';
    }
  }

  const explicitFrontendCmd = Boolean(rawFrontend?.command);
  const viteBased = explicitFrontendCmd
    ? /\bvite\b/i.test(String(rawFrontend?.command || ''))
    : isViteManifest(workdirFiles, pkg);
  const hasFrontendFiles = Boolean(
    workdirFiles['index.html'] ||
      workdirFiles['public/index.html'] ||
      Object.keys(workdirFiles).some((k) => /\.(?:vue|svelte|tsx|jsx)$/i.test(k))
  );

  // 5. Resolve mode & framework
  const validModes = new Set<RuntimeMode>([
    'frontend',
    'fullstack',
    'unified',
    'legacy_backend',
    'static_worker',
  ]);
  let mode: RuntimeMode;
  if (rawCfg?.mode !== undefined) {
    if (typeof rawCfg.mode !== 'string' || !validModes.has(rawCfg.mode as RuntimeMode)) {
      errors.push({
        stage: 'config',
        field: 'mode',
        expected: Array.from(validModes).join(' | '),
        actual: String(rawCfg.mode),
        message: `运行配置字段 mode 无效: ${String(rawCfg.mode)}`,
      });
      mode = 'static_worker';
    } else {
      mode = rawCfg.mode as RuntimeMode;
      sources.mode = 'explicit';
    }
  } else {
    const needsFe = explicitFrontendCmd || viteBased;
    const hasBe = Boolean(backendEntry || rawBackend?.command);
    if (hasBe && !needsFe && !hasFrontendFiles) {
      mode = 'unified';
    } else if (needsFe && hasBe) {
      mode = 'fullstack';
    } else if (needsFe) {
      mode = 'frontend';
    } else if (hasBe) {
      mode = 'legacy_backend';
    } else {
      mode = 'static_worker';
    }
    sources.mode = 'inferred';
  }

  const framework =
    typeof rawCfg?.framework === 'string' && rawCfg.framework.trim()
      ? ((sources.framework = 'explicit'), rawCfg.framework.trim())
      : ((sources.framework = 'inferred'), detectFrameworkFromWorkdir(workdirFiles, pkg));

  const needsSandboxFrontend =
    mode === 'frontend' ||
    (mode === 'fullstack' && (explicitFrontendCmd || viteBased || hasExplicitConfig)) ||
    explicitFrontendCmd ||
    viteBased;

  // 6. Deterministic package manager & lockfile resolution (strict conflict detection!)
  const hasPnpmLock = Object.prototype.hasOwnProperty.call(workdirFiles, 'pnpm-lock.yaml');
  const hasNpmLock = Object.prototype.hasOwnProperty.call(workdirFiles, 'package-lock.json');
  const explicitPm = rawToolchain?.packageManager !== undefined
    ? parsePackageManagerField(rawToolchain.packageManager)
    : null;
  if (rawToolchain?.packageManager !== undefined && explicitPm === null) {
    errors.push({
      stage: 'config',
      field: 'toolchain.packageManager',
      expected: 'npm | pnpm | none',
      actual: String(rawToolchain.packageManager),
      message: `不支持的包管理器: ${String(rawToolchain.packageManager)}`,
    });
  }
  const manifestPm = parsePackageManagerField(pkg?.packageManager);

  const needsNpmInstall =
    Boolean(rawInstall?.command) ||
    (needsSandboxFrontend && hasNpmDependencies(pkg)) ||
    (mode === 'unified' &&
      detectBackendRuntimeFromEntryOrBin(backendEntry, rawBackend?.command ? tokenizeCommand(String(rawBackend.command))[0] : null) === 'node' &&
      hasNpmDependencies(pkg));

  let packageManager: PackageManagerId = 'none';
  let lockfile: string | null = null;

  if (needsNpmInstall || explicitPm || hasPnpmLock || hasNpmLock) {
    if (explicitPm) {
      packageManager = explicitPm;
      sources.packageManager = 'explicit';
    } else if (manifestPm) {
      packageManager = manifestPm;
      sources.packageManager = 'manifest';
    } else if (hasPnpmLock && hasNpmLock) {
      errors.push({
        stage: 'config',
        field: 'toolchain.packageManager',
        expected: 'unique lockfile or explicit toolchain.packageManager',
        actual: 'both pnpm-lock.yaml and package-lock.json present',
        message: '检测到同时存在 pnpm-lock.yaml 与 package-lock.json 且未声明 toolchain.packageManager，请移除冲突锁文件或显式指定包管理器',
      });
      packageManager = 'npm';
    } else if (hasPnpmLock) {
      packageManager = 'pnpm';
      sources.packageManager = 'manifest';
    } else if (hasNpmLock) {
      packageManager = 'npm';
      sources.packageManager = 'manifest';
    } else if (needsNpmInstall) {
      packageManager = 'npm';
      sources.packageManager = 'default';
    }

    // Check explicit PM vs lockfile conflict
    if (explicitPm === 'pnpm' && hasNpmLock && !hasPnpmLock) {
      errors.push({
        stage: 'config',
        field: 'toolchain.packageManager',
        expected: 'pnpm-lock.yaml (or remove package-lock.json)',
        actual: 'toolchain.packageManager=pnpm with package-lock.json',
        message: '包管理器声明为 pnpm，但工作目录仅存在 package-lock.json',
      });
    } else if (explicitPm === 'npm' && hasPnpmLock && !hasNpmLock) {
      errors.push({
        stage: 'config',
        field: 'toolchain.packageManager',
        expected: 'package-lock.json (or remove pnpm-lock.yaml)',
        actual: 'toolchain.packageManager=npm with pnpm-lock.yaml',
        message: '包管理器声明为 npm，但工作目录仅存在 pnpm-lock.yaml',
      });
    }

    if (rawInstall?.lockfile !== undefined && rawInstall.lockfile !== null) {
      const normLock = typeof rawInstall.lockfile === 'string' ? normalizePosixRelative(rawInstall.lockfile) : null;
      if (!normLock || normLock === '.') {
        errors.push({
          stage: 'config',
          field: 'install.lockfile',
          expected: 'safe relative lockfile path',
          actual: String(rawInstall.lockfile),
          message: `install.lockfile 路径非法: ${String(rawInstall.lockfile)}`,
        });
      } else {
        lockfile = normLock;
      }
    } else if (packageManager === 'pnpm') {
      lockfile = 'pnpm-lock.yaml';
    } else if (packageManager === 'npm') {
      lockfile = 'package-lock.json';
    }
  }

  // 7. Install spec
  let install: ResolvedInstallSpec | null = null;
  if (needsNpmInstall && packageManager !== 'none') {
    const hasExistingLock = Boolean(lockfile && Object.prototype.hasOwnProperty.call(workdirFiles, lockfile));
    const defaultInstallCmd =
      packageManager === 'pnpm'
        ? hasExistingLock
          ? 'pnpm install --frozen-lockfile --ignore-scripts'
          : 'pnpm install --ignore-scripts'
        : 'npm install --include=dev --ignore-scripts --no-audit --no-fund';
    const cmdRaw = rawInstall?.command ? String(rawInstall.command) : defaultInstallCmd;
    const parsed = parseCommandSpec(cmdRaw, 'install.command', errors);
    if (parsed) {
      install = {
        ...parsed,
        lockfile,
        allowScriptsRequested: Boolean(rawInstall?.allowScripts),
        frozen: hasExistingLock,
      };
      sources.install = rawInstall?.command ? 'explicit' : 'default';
    }
  }

  // 8. Build spec
  let build: ResolvedBuildSpec | null = null;
  const pkgScripts = (pkg?.scripts as Record<string, string> | undefined) || {};
  if (rawBuild?.command) {
    const parsed = parseCommandSpec(String(rawBuild.command), 'build.command', errors);
    let outDir = 'dist';
    if (rawBuild.outDir !== undefined) {
      const normOut = typeof rawBuild.outDir === 'string' ? normalizePosixRelative(rawBuild.outDir) : null;
      if (!normOut) {
        errors.push({
          stage: 'config',
          field: 'build.outDir',
          expected: 'safe relative directory path inside workdir',
          actual: String(rawBuild.outDir),
          message: `build.outDir 路径非法: ${String(rawBuild.outDir)}`,
        });
      } else {
        outDir = normOut;
      }
    }
    if (parsed) {
      build = { ...parsed, outDir };
      sources.build = 'explicit';
    }
  } else if (needsSandboxFrontend && (viteBased || typeof pkgScripts.build === 'string')) {
    const cmdStr =
      typeof pkgScripts.build === 'string' && packageManager !== 'none'
        ? `${packageManager} run build`
        : viteBased
          ? packageManager === 'pnpm'
            ? 'pnpm exec vite build'
            : 'npx vite build'
          : null;
    if (cmdStr) {
      const parsed = parseCommandSpec(cmdStr, 'build.command', errors);
      if (parsed) {
        build = { ...parsed, outDir: 'dist' };
        sources.build = typeof pkgScripts.build === 'string' ? 'manifest' : 'inferred';
      }
    }
  }

  // 9. Frontend spec (NEVER force npx vite when explicit custom command is provided!)
  let frontend: ResolvedFrontendSpec | null = null;
  if (mode === 'frontend' || (mode === 'fullstack' && needsSandboxFrontend)) {
    let cmdStr: string | null = null;
    if (rawFrontend?.command) {
      cmdStr = String(rawFrontend.command);
      sources.frontend = 'explicit';
    } else if (viteBased) {
      cmdStr =
        packageManager === 'pnpm'
          ? 'pnpm exec vite --host 127.0.0.1 --port $PORT --strictPort'
          : 'npx vite --host 127.0.0.1 --port $PORT --strictPort';
      sources.frontend = 'inferred';
    } else if (typeof pkgScripts.dev === 'string' && packageManager !== 'none') {
      cmdStr = `${packageManager} run dev`;
      sources.frontend = 'manifest';
    }

    if (cmdStr) {
      const parsed = parseCommandSpec(cmdStr, 'frontend.command', errors);
      if (parsed) {
        const healthPath =
          typeof rawFrontend?.healthPath === 'string' && rawFrontend.healthPath.startsWith('/')
            ? rawFrontend.healthPath
            : '/';
        frontend = {
          ...parsed,
          type:
            rawFrontend?.type === 'static' || rawFrontend?.type === 'server' || rawFrontend?.type === 'vite'
              ? rawFrontend.type
              : viteBased
                ? 'vite'
                : 'server',
          healthPath,
          hmr: rawFrontend?.hmr !== undefined ? Boolean(rawFrontend.hmr) : viteBased,
        };
      }
    }
  }

  // 10. Backend spec (with multi-file Go package support!)
  let backend: ResolvedBackendSpec | null = null;
  if (
    (backendEntry || rawBackend?.command) &&
    (mode === 'fullstack' || mode === 'unified' || mode === 'legacy_backend')
  ) {
    const explicitCmdBin = rawBackend?.command ? tokenizeCommand(String(rawBackend.command))[0] : null;
    const runtime = detectBackendRuntimeFromEntryOrBin(backendEntry, explicitCmdBin);

    // Go multi-file package resolution (Section 5.1)
    let goPackagePath: string | null = null;
    if (runtime === 'go' && backendEntry) {
      const hasGoMod = Object.prototype.hasOwnProperty.call(workdirFiles, 'go.mod');
      const entryDir = dirnamePosix(backendEntry);
      const goFilesInDir = Object.keys(workdirFiles).filter(
        (k) => k.endsWith('.go') && dirnamePosix(k) === entryDir
      );
      if (hasGoMod || goFilesInDir.length > 1) {
        goPackagePath = entryDir === '.' ? '.' : `./${entryDir}`;
      }
    }

    let defaultBackendCmd: string | null = null;
    let defaultCheckCmd: string | null = null;

    if (runtime === 'python' && backendEntry) {
      defaultBackendCmd = `python3 ${backendEntry}`;
      defaultCheckCmd = `python3 -m py_compile ${backendEntry}`;
    } else if (runtime === 'go' && backendEntry) {
      const target = goPackagePath || backendEntry;
      defaultBackendCmd = `go run ${target}`;
      defaultCheckCmd = `go vet ${target}`;
    } else if (runtime === 'node' && backendEntry) {
      defaultBackendCmd = `node ${backendEntry}`;
      defaultCheckCmd = `node --check ${backendEntry}`;
    }

    const cmdRaw = rawBackend?.command ? String(rawBackend.command) : defaultBackendCmd;
    const parsedCmd = cmdRaw ? parseCommandSpec(cmdRaw, 'backend.command', errors) : null;

    let parsedCheck: ParsedCommandSpec | null = null;
    if (rawBackend?.checkCommand === false) {
      parsedCheck = null;
    } else if (typeof rawBackend?.checkCommand === 'string' && rawBackend.checkCommand.trim()) {
      parsedCheck = parseCommandSpec(rawBackend.checkCommand, 'backend.checkCommand', errors);
    } else if (defaultCheckCmd) {
      parsedCheck = parseCommandSpec(defaultCheckCmd, 'backend.checkCommand', errors);
    }

    let parsedProd: ParsedCommandSpec | null = null;
    if (typeof rawBackend?.prodCommand === 'string' && rawBackend.prodCommand.trim()) {
      parsedProd = parseCommandSpec(rawBackend.prodCommand, 'backend.prodCommand', errors);
    } else if (parsedCmd) {
      parsedProd = parsedCmd;
    }

    const apiPrefix =
      typeof rawBackend?.apiPrefix === 'string' && rawBackend.apiPrefix.startsWith('/')
        ? rawBackend.apiPrefix.replace(/\/+$/, '') || '/api'
        : '/api';

    const healthPath =
      typeof rawBackend?.healthPath === 'string' && rawBackend.healthPath.startsWith('/')
        ? rawBackend.healthPath
        : '/health';

    if (parsedCmd) {
      // Only enable Node --permission fast-path when running single-file zero-dep Node without custom extra flags
      const isSimpleNodeEntry =
        runtime === 'node' &&
        !hasNpmDependencies(pkg) &&
        parsedCmd.bin === 'node' &&
        parsedCmd.args.length === 1 &&
        Boolean(backendEntry);

      backend = {
        ...parsedCmd,
        entry: backendEntry,
        runtime,
        check: parsedCheck,
        prod: parsedProd,
        healthPath,
        apiPrefix,
        useNodePermissionLayer: isSimpleNodeEntry,
        goPackagePath,
      };
      sources.backend = rawBackend?.command ? 'explicit' : 'inferred';
    }
  }

  // Validate required services per mode
  if (mode === 'frontend' && !frontend && errors.length === 0) {
    errors.push({
      stage: 'config',
      field: 'frontend.command',
      expected: 'valid frontend start command or Vite manifest',
      actual: 'missing',
      message: 'mode="frontend" 缺少前端启动命令或 Vite 工程配置',
    });
  }
  if (mode === 'unified' && !backend && errors.length === 0) {
    errors.push({
      stage: 'config',
      field: 'backend.command',
      expected: 'valid unified server entry or start command',
      actual: 'missing',
      message: 'mode="unified" 缺少服务入口或启动命令',
    });
  }

  const requiredBinsSet = new Set<string>();
  if (install) requiredBinsSet.add(install.bin);
  if (build) requiredBinsSet.add(build.bin);
  if (frontend) requiredBinsSet.add(frontend.bin);
  if (backend) {
    requiredBinsSet.add(backend.bin);
    if (backend.check) requiredBinsSet.add(backend.check.bin);
    if (backend.prod) requiredBinsSet.add(backend.prod.bin);
  }

  const needsSandboxExecution = mode !== 'static_worker' || hasExplicitConfig;

  return {
    version: 1,
    ruleVersion: RUNTIME_CONFIG_RULE_VERSION,
    ok: errors.length === 0,
    errors,
    sources,
    mode,
    framework,
    workdir,
    packageManager,
    lockfile,
    viteBased,
    hasExplicitConfig,
    needsSandboxFrontend,
    needsSandboxExecution,
    install,
    build,
    frontend,
    backend,
    requiredBins: Array.from(requiredBinsSet),
  };
}
