import { execFileSync } from 'node:child_process';
import {
  ALLOWED_COMMAND_BINARIES,
  RUNTIME_CONFIG_FILE,
  RUNTIME_CONFIG_RULE_VERSION,
  detectBackendEntryInWorkdir,
  parseProjectRuntimeConfig,
  tokenizeCommand,
} from '../shared/runtime-config.ts';

export {
  ALLOWED_COMMAND_BINARIES,
  RUNTIME_CONFIG_FILE,
  RUNTIME_CONFIG_RULE_VERSION,
  parseProjectRuntimeConfig,
  tokenizeCommand,
};

const binaryAvailabilityCache = new Map();
const binaryVersionCache = new Map();

export function resolveExecutablePath(bin) {
  if (!bin || typeof bin !== 'string') return null;
  if (bin === 'node') return process.execPath;
  if (binaryAvailabilityCache.has(bin)) {
    return binaryAvailabilityCache.get(bin);
  }
  try {
    const resolved = execFileSync('/usr/bin/which', [bin], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim();
    const result = resolved || null;
    binaryAvailabilityCache.set(bin, result);
    return result;
  } catch {
    binaryAvailabilityCache.set(bin, null);
    return null;
  }
}

export function resolveExecutableVersion(bin) {
  if (binaryVersionCache.has(bin)) return binaryVersionCache.get(bin);
  const exe = resolveExecutablePath(bin);
  if (!exe) return null;
  try {
    const args = bin === 'go' ? ['version'] : ['--version'];
    const raw = execFileSync(exe, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 2_000,
    }).trim();
    const firstLine = raw.split('\n')[0] || raw;
    binaryVersionCache.set(bin, firstLine);
    return firstLine;
  } catch {
    binaryVersionCache.set(bin, null);
    return null;
  }
}

export function getHostToolchainSnapshot() {
  return {
    node: resolveExecutablePath('node'),
    npm: resolveExecutablePath('npm'),
    pnpm: resolveExecutablePath('pnpm'),
    python3: resolveExecutablePath('python3'),
    go: resolveExecutablePath('go'),
    versions: {
      node: process.version,
      npm: resolveExecutableVersion('npm'),
      pnpm: resolveExecutableVersion('pnpm'),
      python3: resolveExecutableVersion('python3'),
      go: resolveExecutableVersion('go'),
    },
  };
}

export function detectBackendEntryFile(files) {
  const parsed = parseProjectRuntimeConfig(files);
  if (parsed.backend?.entry) {
    return parsed.workdir === '.'
      ? parsed.backend.entry
      : `${parsed.workdir}/${parsed.backend.entry}`;
  }
  return detectBackendEntryInWorkdir(files || {});
}

/**
 * Host-side capability resolution layered cleanly on top of the shared pure-data parser.
 * Never mutates project config silently (e.g. if pnpm is required and missing, reports missingTools).
 */
export function resolveProjectRuntimeConfig(files, explicitEntryFile = null) {
  const parsed = parseProjectRuntimeConfig(files, {
    legacyEntryHint: explicitEntryFile,
  });

  if (!parsed.ok) {
    const first = parsed.errors[0];
    const err = new Error(first ? first.message : '运行配置校验失败');
    err.diagnostics = parsed.errors;
    throw err;
  }

  const missingTools = [];
  const resolvedTools = {};
  const toolVersions = {};
  for (const bin of parsed.requiredBins) {
    const exe = resolveExecutablePath(bin);
    if (!exe) {
      missingTools.push(bin);
    } else {
      resolvedTools[bin] = exe;
      toolVersions[bin] = resolveExecutableVersion(bin);
    }
  }

  return {
    ...parsed,
    missingTools,
    resolvedTools,
    toolVersions,
  };
}
