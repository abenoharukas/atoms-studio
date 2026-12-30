import * as acorn from 'acorn';
import { transform } from 'sucrase';
import type { VirtualFiles } from '../src/types.ts';

export interface CompileDiagnostic {
  level: 'error' | 'warning';
  file?: string;
  message: string;
}

export interface ProjectCompileResult {
  ok: boolean;
  mode: 'module' | 'classic';
  usesReact: boolean;
  entryPath: string | null;
  modules: Record<string, string>;
  combinedCss: string;
  externalPackages: string[];
  errors: string[];
  warnings: string[];
  diagnostics: CompileDiagnostic[];
  bundledScript: string;
}

export const BUILTIN_VENDOR_PACKAGE_LIST = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  'lucide-react',
  'clsx',
  'classnames',
] as const;

export const COMPILER_CAPABILITIES = {
  jsx: true,
  tsxTranspile: true,
  typeChecking: false,
  typeCheckingNote:
    'TypeScript syntax is transpiled via Sucrase without full tsc type-checking.',
  relativeImports: true,
  cssBundling: true,
  builtinVendorPackages: [...BUILTIN_VENDOR_PACKAGE_LIST],
  externalEsmFallback: true,
  externalEsmCdn: 'https://esm.sh/',
} as const;

const BUILTIN_VENDOR_PACKAGES = new Set<string>(BUILTIN_VENDOR_PACKAGE_LIST);

const NODE_BUILTIN_PACKAGES = new Set<string>([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

const VALID_NPM_SPECIFIER_RE =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/[a-zA-Z0-9-._~@]+)*$/;

function isValidNpmPackageSpecifier(spec: string): boolean {
  if (!spec || spec.length > 214) return false;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(spec) || spec.includes('//')) return false;
  return VALID_NPM_SPECIFIER_RE.test(spec);
}

function isNodeBuiltinSpecifier(spec: string): boolean {
  if (spec.startsWith('node:')) return true;
  const rootPkg = spec.split('/')[0];
  return NODE_BUILTIN_PACKAGES.has(rootPkg);
}

const IGNORED_CONFIG_FILES =
  /(?:^|\/)(?:vite\.config|tailwind\.config|postcss\.config|eslint\.config|tsconfig[^/]*)\.[a-z]+$/i;

const ENTRY_CANDIDATES = [
  'src/main.tsx',
  'src/main.jsx',
  'src/main.ts',
  'src/main.js',
  'src/index.tsx',
  'src/index.jsx',
  'src/index.ts',
  'src/index.js',
  'main.tsx',
  'main.jsx',
  'main.ts',
  'main.js',
  'index.tsx',
  'index.jsx',
  'app.tsx',
  'app.jsx',
  'src/App.tsx',
  'src/App.jsx',
  'App.tsx',
  'App.jsx',
  'app.ts',
  'app.js',
];

export function normalizeVirtualPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  const parts = cleaned.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function dirnameVirtual(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? '' : filePath.slice(0, idx);
}

function joinVirtual(baseDir: string, rel: string): string {
  if (rel.startsWith('@/')) {
    return normalizeVirtualPath('src/' + rel.slice(2));
  }
  if (rel.startsWith('/')) {
    return normalizeVirtualPath(rel.slice(1));
  }
  const combined = baseDir ? `${baseDir}/${rel}` : rel;
  return normalizeVirtualPath(combined);
}

export function resolveVirtualImport(
  fromFile: string,
  specifier: string,
  availablePaths: Set<string>
): string | null {
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  const baseDir = dirnameVirtual(fromFile);
  const targetBase = joinVirtual(baseDir, cleanSpec);

  const strippedExt = targetBase.replace(/\.(?:tsx|ts|jsx|js|mjs)$/i, '');
  const candidates = [
    targetBase,
    `${targetBase}.tsx`,
    `${targetBase}.ts`,
    `${targetBase}.jsx`,
    `${targetBase}.js`,
    `${targetBase}.mjs`,
    `${targetBase}.json`,
    `${targetBase}.css`,
    `${targetBase}.svg`,
    `${targetBase}/index.tsx`,
    `${targetBase}/index.ts`,
    `${targetBase}/index.jsx`,
    `${targetBase}/index.js`,
    `${strippedExt}.tsx`,
    `${strippedExt}.ts`,
    `${strippedExt}.jsx`,
    `${strippedExt}.js`,
  ];

  for (const cand of candidates) {
    if (availablePaths.has(cand)) return cand;
  }
  return null;
}

function extractRequireSpecifiersFromAst(ast: acorn.Node): string[] {
  const specs = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (n.type === 'CallExpression') {
      const callee = n.callee as Record<string, unknown> | undefined;
      const args = n.arguments as Array<Record<string, unknown>> | undefined;
      if (
        callee?.type === 'Identifier' &&
        callee.name === 'require' &&
        Array.isArray(args) &&
        args.length >= 1 &&
        args[0]?.type === 'Literal' &&
        typeof args[0].value === 'string'
      ) {
        specs.add(args[0].value);
      }
    }
    for (const val of Object.values(n)) {
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === 'object' && 'type' in (val as Record<string, unknown>)) {
        visit(val);
      }
    }
  };
  visit(ast);
  return Array.from(specs);
}

function hasEsmSyntaxInJs(jsCode: string): boolean {
  try {
    const ast = acorn.parse(jsCode, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    }) as unknown as { body?: Array<{ type?: string }> };
    return Boolean(
      ast.body?.some(
        (stmt) =>
          stmt.type === 'ImportDeclaration' ||
          stmt.type === 'ExportNamedDeclaration' ||
          stmt.type === 'ExportDefaultDeclaration' ||
          stmt.type === 'ExportAllDeclaration'
      )
    );
  } catch {
    return false;
  }
}

function formatSyntaxError(filePath: string, code: string, err: unknown): string {
  const e = err as Error & { loc?: { line: number; column: number } };
  const lineNum = e.loc?.line;
  const colNum = e.loc?.column;
  let snippet = '';
  if (lineNum && lineNum >= 1) {
    const offending = (code.split('\n')[lineNum - 1] || '').trim().slice(0, 96);
    if (offending) snippet = ` -> \`${offending}\``;
  }
  const loc = lineNum ? ` (第 ${lineNum} 行:${colNum ?? 0})` : '';
  return `${filePath} 存在语法错误${loc}: ${e.message}${snippet}`;
}

function collectOrderedCss(normalizedFiles: Map<string, string>): string {
  const cssEntries: Array<[string, string]> = [];
  for (const [p, content] of normalizedFiles.entries()) {
    if (p.toLowerCase().endsWith('.css')) {
      cssEntries.push([p, content]);
    }
  }
  const priority = (p: string): number => {
    const low = p.toLowerCase();
    if (low === 'styles.css' || low === 'index.css') return 0;
    if (low === 'src/index.css' || low === 'src/styles.css' || low === 'src/globals.css') return 1;
    if (low.includes('module.css')) return 3;
    return 2;
  };
  cssEntries.sort((a, b) => priority(a[0]) - priority(b[0]) || a[0].localeCompare(b[0]));
  return cssEntries.map(([, css]) => css).join('\n\n');
}

export function isReactOrModuleFiles(files: VirtualFiles): boolean {
  const norm = new Map<string, string>();
  for (const [rawPath, content] of Object.entries(files)) {
    const p = normalizeVirtualPath(rawPath);
    if (p && !IGNORED_CONFIG_FILES.test(p)) norm.set(p, content || '');
  }
  const codePaths = Array.from(norm.keys()).filter(
    (p) => /\.(?:tsx|ts|jsx|mjs|js)$/i.test(p) && !p.endsWith('.d.ts')
  );
  if (codePaths.some((p) => /\.(?:tsx|ts|jsx|mjs)$/i.test(p) || p.startsWith('src/'))) {
    return true;
  }
  if (codePaths.length > 1) return true;
  if (codePaths.length === 1) {
    const only = norm.get(codePaths[0]) || '';
    if (hasEsmSyntaxInJs(only)) return true;
    // Detect JSX or TS in a single .js file when classic acorn script parse fails
    try {
      acorn.parse(only, { ecmaVersion: 'latest', sourceType: 'script' });
    } catch {
      try {
        transform(only, {
          transforms: ['typescript', 'jsx', 'imports'],
          jsxRuntime: 'automatic',
          production: true,
        });
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

export function compileVirtualProject(files: VirtualFiles): ProjectCompileResult {
  const normalized = new Map<string, string>();
  for (const [rawPath, content] of Object.entries(files)) {
    const p = normalizeVirtualPath(rawPath);
    if (p) normalized.set(p, content ?? '');
  }

  const combinedCss = collectOrderedCss(normalized);
  const availablePaths = new Set<string>(normalized.keys());
  const codePaths = Array.from(normalized.keys()).filter(
    (p) =>
      /\.(?:tsx|ts|jsx|mjs|js)$/i.test(p) &&
      !p.endsWith('.d.ts') &&
      !IGNORED_CONFIG_FILES.test(p)
  );

  // Classic single-script project (e.g. index.html + styles.css + app.js without ESM/JSX)
  if (!isReactOrModuleFiles(files)) {
    const jsPath = codePaths[0] || 'app.js';
    const rawJs = (normalized.get(jsPath) || '').trim();
    const errors: string[] = [];
    const warnings: string[] = [];
    const diagnostics: CompileDiagnostic[] = [];
    const pushErr = (message: string, file?: string): void => {
      errors.push(message);
      diagnostics.push({ level: 'error', file, message });
    };
    const pushWarn = (message: string, file?: string): void => {
      warnings.push(message);
      diagnostics.push({ level: 'warning', file, message });
    };
    if (!rawJs) {
      pushErr(`${jsPath} 为空，缺少前端交互逻辑。`, jsPath);
    } else {
      try {
        const ast = acorn.parse(rawJs, {
          ecmaVersion: 'latest',
          sourceType: 'script',
          locations: true,
        });
        const reqSpecs = extractRequireSpecifiersFromAst(ast);
        for (const spec of reqSpecs) {
          if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) continue;
          if (isNodeBuiltinSpecifier(spec)) {
            pushErr(
              `${jsPath} 调用了浏览器沙盒不支持的 Node 内置模块 \`${spec}\`，请改用浏览器原生 API。`,
              jsPath
            );
          } else if (!isValidNpmPackageSpecifier(spec)) {
            pushErr(
              `${jsPath} 调用了无效的 require(\`${spec}\`)，不符合 npm 包命名规范。`,
              jsPath
            );
          } else if (!BUILTIN_VENDOR_PACKAGES.has(spec)) {
            pushWarn(
              `${jsPath} 在经典脚本模式下调用了 require(\`${spec}\`)，浏览器经典脚本不支持 CommonJS require。`,
              jsPath
            );
          }
        }
      } catch (err) {
        pushErr(formatSyntaxError(jsPath, rawJs, err), jsPath);
      }
    }
    return {
      ok: errors.length === 0,
      mode: 'classic',
      usesReact: false,
      entryPath: jsPath,
      modules: { [jsPath]: rawJs },
      combinedCss,
      externalPackages: [],
      errors,
      warnings,
      diagnostics,
      bundledScript: rawJs,
    };
  }

  // Modern Multi-File ES6 / TypeScript / React JSX Project
  const errors: string[] = [];
  const warnings: string[] = [];
  const diagnostics: CompileDiagnostic[] = [];
  const pushErr = (message: string, file?: string): void => {
    errors.push(message);
    diagnostics.push({ level: 'error', file, message });
  };
  const pushWarn = (message: string, file?: string): void => {
    warnings.push(message);
    diagnostics.push({ level: 'warning', file, message });
  };
  const compiledModules: Record<string, string> = {};
  const externalPkgSet = new Set<string>();
  let usesReact = false;

  if (codePaths.length === 0) {
    pushErr('工程缺少可执行的 JS/JSX/TS/TSX 源码模块（如 src/App.tsx 或 app.js）。');
  }

  for (const [p, content] of normalized.entries()) {
    if (p === 'package.json' || /^tsconfig/i.test(p) || IGNORED_CONFIG_FILES.test(p)) {
      if (p === 'package.json') {
        try {
          const pkg = JSON.parse(content) as { dependencies?: Record<string, string> };
          if (pkg?.dependencies?.react) usesReact = true;
        } catch {
          pushWarn('package.json 格式非严格 JSON，已忽略。', p);
        }
      }
      continue;
    }

    if (p.endsWith('.json')) {
      try {
        JSON.parse(content);
        compiledModules[p] = `module.exports = ${content.trim() || '{}'};`;
      } catch (err) {
        pushErr(formatSyntaxError(p, content, err), p);
      }
      continue;
    }

    if (p.endsWith('.svg')) {
      const encoded = encodeURIComponent(content);
      compiledModules[p] = `module.exports = "data:image/svg+xml;utf8,${encoded}";`;
      continue;
    }

    if (!codePaths.includes(p)) continue;

    const rawCode = content.trim();
    if (!rawCode) {
      compiledModules[p] = '"use strict";';
      continue;
    }

    if (/\.(?:jsx|tsx)$/i.test(p)) {
      usesReact = true;
    }

    try {
      const transformed = transform(rawCode, {
        transforms: ['typescript', 'jsx', 'imports'],
        jsxRuntime: 'automatic',
        production: true,
        filePath: p,
      });

      const ast = acorn.parse(transformed.code, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        locations: true,
      });

      compiledModules[p] = transformed.code;

      const reqSpecs = extractRequireSpecifiersFromAst(ast);
      for (const spec of reqSpecs) {
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) {
          const resolved = resolveVirtualImport(p, spec, availablePaths);
          if (!resolved) {
            if (!/\.(?:css|scss|less|png|jpg|jpeg|gif|webp|svg)$/i.test(spec)) {
              pushErr(
                `模块 \`${p}\` 导入了不存在的本地文件 \`${spec}\`，请补齐对应文件或修正 import 路径。`,
                p
              );
            }
          }
        } else {
          if (isNodeBuiltinSpecifier(spec)) {
            pushErr(
              `模块 \`${p}\` 导入了浏览器沙盒不支持的 Node 内置模块 \`${spec}\`，请改用浏览器原生 API 或前端库。`,
              p
            );
            continue;
          }
          if (!isValidNpmPackageSpecifier(spec)) {
            pushErr(
              `模块 \`${p}\` 导入了无效的包名 \`${spec}\`（不符合 npm 包命名规范），无法加载。`,
              p
            );
            continue;
          }
          if (
            spec === 'react' ||
            spec.startsWith('react/') ||
            spec === 'react-dom' ||
            spec.startsWith('react-dom/') ||
            spec === 'lucide-react'
          ) {
            usesReact = true;
          }
          if (!BUILTIN_VENDOR_PACKAGES.has(spec)) {
            if (!externalPkgSet.has(spec)) {
              pushWarn(
                `模块 \`${p}\` 依赖外部 npm 包 \`${spec}\`，运行时将尝试从 esm.sh 加载（离线环境可能不可用）。`,
                p
              );
            }
            externalPkgSet.add(spec);
          }
        }
      }
    } catch (err) {
      pushErr(formatSyntaxError(p, rawCode, err), p);
    }
  }

  // Determine entry module
  let entryPath: string | null = null;
  const htmlContent = normalized.get('index.html') || '';
  const scriptSrcMatches = Array.from(
    htmlContent.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)
  );
  for (const m of scriptSrcMatches) {
    const src = m[1];
    if (/^https?:\/\//i.test(src) || src.includes('atoms-react-runtime')) continue;
    const resolved = resolveVirtualImport('index.html', src, availablePaths);
    if (resolved && compiledModules[resolved] !== undefined) {
      entryPath = resolved;
      break;
    }
  }

  if (!entryPath) {
    for (const cand of ENTRY_CANDIDATES) {
      if (compiledModules[cand] !== undefined) {
        entryPath = cand;
        break;
      }
    }
  }
  if (!entryPath && codePaths.length > 0) {
    entryPath = codePaths[0];
  }

  const externalPackages = Array.from(externalPkgSet);
  const bundledScript = buildVirtualModuleRuntimeScript({
    modules: compiledModules,
    entryPath: entryPath || '',
    usesReact,
    externalPackages,
  });

  return {
    ok: errors.length === 0,
    mode: 'module',
    usesReact,
    entryPath,
    modules: compiledModules,
    combinedCss,
    externalPackages,
    errors,
    warnings,
    diagnostics,
    bundledScript,
  };
}

function buildVirtualModuleRuntimeScript(opts: {
  modules: Record<string, string>;
  entryPath: string;
  usesReact: boolean;
  externalPackages: string[];
}): string {
  const moduleEntries = Object.entries(opts.modules).map(
    ([filePath, code]) =>
      `${JSON.stringify(filePath)}: function(require, module, exports) {\n${code}\n}`
  );

  return `(function() {
  var __modules = {
${moduleEntries.join(',\n')}
  };
  var __cache = Object.create(null);
  var __ext = Object.create(null);
  var __cssProxy = typeof Proxy === 'function'
    ? new Proxy({}, { get: function(_, k) { return typeof k === 'string' ? k : ''; } })
    : {};

  function __norm(p) {
    var parts = String(p || '').replace(/\\\\/g, '/').replace(/^(?:\\.\\/|\\/)+/, '').split('/');
    var st = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') st.pop();
      else st.push(seg);
    }
    return st.join('/');
  }

  function __dir(p) {
    var idx = p.lastIndexOf('/');
    return idx === -1 ? '' : p.slice(0, idx);
  }

  function __resolveLocal(fromFile, spec) {
    var clean = spec.split('?')[0].split('#')[0];
    var target;
    if (clean.indexOf('@/') === 0) target = __norm('src/' + clean.slice(2));
    else if (clean.indexOf('/') === 0) target = __norm(clean.slice(1));
    else {
      var d = __dir(fromFile);
      target = __norm(d ? (d + '/' + clean) : clean);
    }
    var stripped = target.replace(/\\.(?:tsx|ts|jsx|js|mjs)$/i, '');
    var cands = [
      target,
      target + '.tsx', target + '.ts', target + '.jsx', target + '.js', target + '.mjs', target + '.json',
      target + '/index.tsx', target + '/index.ts', target + '/index.jsx', target + '/index.js',
      stripped + '.tsx', stripped + '.ts', stripped + '.jsx', stripped + '.js'
    ];
    for (var i = 0; i < cands.length; i++) {
      if (Object.prototype.hasOwnProperty.call(__modules, cands[i])) return cands[i];
    }
    return null;
  }

  function __makeRequire(fromFile) {
    return function require(spec) {
      if (!spec) return {};
      if (/\\.css(?:\\?.*)?$/i.test(spec)) return __cssProxy;
      if (spec.indexOf('.') === 0 || spec.indexOf('/') === 0 || spec.indexOf('@/') === 0) {
        var key = __resolveLocal(fromFile, spec);
        if (!key) {
          if (/\\.(?:svg|png|jpg|jpeg|gif|webp)$/i.test(spec)) return '';
          throw new Error('Cannot find local module "' + spec + '" from "' + fromFile + '"');
        }
        if (__cache[key]) return __cache[key].exports;
        var mod = { exports: {} };
        __cache[key] = mod;
        __modules[key](__makeRequire(key), mod, mod.exports);
        return mod.exports;
      }
      var vendor = window.__ATOMS_VENDOR__ || {};
      if (vendor[spec]) return vendor[spec];
      if (Object.prototype.hasOwnProperty.call(__ext, spec)) return __ext[spec];
      throw new Error('Module "' + spec + '" is not available in sandbox runtime');
    };
  }

  function __renderRuntimeErrorBanner(title, details) {
    try {
      var container =
        document.getElementById('root') ||
        document.getElementById('app') ||
        document.getElementById('app-root') ||
        document.body;
      if (!container) return;
      var existing = document.getElementById('__atoms_pkg_error__');
      if (existing) existing.remove();
      var box = document.createElement('div');
      box.id = '__atoms_pkg_error__';
      box.setAttribute('role', 'alert');
      box.style.cssText =
        'margin:24px auto;max-width:640px;padding:18px 20px;border-radius:12px;border:1px solid #ef4444;background:#fef2f2;color:#7f1d1d;font-family:system-ui,-apple-system,sans-serif;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,0.12);';
      var h = document.createElement('div');
      h.style.cssText = 'font-weight:700;font-size:15px;margin-bottom:6px;';
      h.textContent = title;
      var p = document.createElement('div');
      p.style.cssText = 'font-size:13px;white-space:pre-wrap;word-break:break-word;';
      p.textContent = details;
      box.appendChild(h);
      box.appendChild(p);
      if (container === document.body) {
        document.body.insertBefore(box, document.body.firstChild);
      } else {
        container.innerHTML = '';
        container.appendChild(box);
      }
    } catch (_) {}
  }

  function __dispatchRuntimeError(msg) {
    try {
      if (typeof ErrorEvent === 'function') {
        window.dispatchEvent(new ErrorEvent('error', { message: msg }));
      } else if (typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('error', { detail: { message: msg } }));
      }
    } catch (_) {}
  }

  function __boot() {
    if (${JSON.stringify(opts.usesReact)} && (!window.__ATOMS_VENDOR__ || !window.__ATOMS_VENDOR__['react'])) {
      var missingMsg = 'React runtime (__ATOMS_VENDOR__) failed to load.';
      __renderRuntimeErrorBanner(
        'React 运行时加载失败',
        '未能加载内置 React 运行时，无法渲染当前应用。请检查网络连接或重新打开预览/发布链接。'
      );
      __dispatchRuntimeError(missingMsg);
      return;
    }
    var rootRequire = __makeRequire(${JSON.stringify(opts.entryPath)});
    var entryKey = ${JSON.stringify(opts.entryPath)};
    if (!entryKey || !__modules[entryKey]) return;
    var exported = rootRequire('/' + entryKey);
    if (${JSON.stringify(opts.usesReact)} && !window.__ATOMS_REACT_MOUNTED__ && window.__ATOMS_VENDOR__) {
      var Comp = (exported && (exported.default || exported.App)) || null;
      if (!Comp) {
        var appFallbacks = ['src/App.tsx', 'src/App.jsx', 'App.tsx', 'App.jsx'];
        for (var i = 0; i < appFallbacks.length; i++) {
          if (__modules[appFallbacks[i]]) {
            var appMod = rootRequire('/' + appFallbacks[i]);
            Comp = appMod && (appMod.default || appMod.App);
            if (Comp) break;
          }
        }
      }
      if (typeof Comp === 'function') {
        var mountEl = document.getElementById('root') || document.getElementById('app') || document.getElementById('app-root');
        if (!mountEl) {
          mountEl = document.createElement('div');
          mountEl.id = 'root';
          document.body.appendChild(mountEl);
        }
        var ReactLib = window.__ATOMS_VENDOR__['react'];
        var ClientLib = window.__ATOMS_VENDOR__['react-dom/client'];
        if (ReactLib && ClientLib && ClientLib.createRoot) {
          ClientLib.createRoot(mountEl).render(ReactLib.createElement(Comp));
        }
      }
    }
  }

  var extPkgs = ${JSON.stringify(opts.externalPackages)};
  if (extPkgs.length === 0) {
    __boot();
  } else {
    var failedPkgs = [];
    Promise.all(extPkgs.map(function(pkg) {
      return import('https://esm.sh/' + pkg)
        .then(function(ns) {
          var wrapped = Object.assign({ __esModule: true, default: ns.default || ns }, ns);
          __ext[pkg] = wrapped;
        })
        .catch(function(err) {
          var reason = (err && err.message) ? err.message : String(err || 'Network or module error');
          console.error('[Atoms Sandbox] External package load failed:', pkg, err);
          failedPkgs.push({ pkg: pkg, reason: reason });
        });
    })).then(function() {
      if (failedPkgs.length > 0) {
        var names = failedPkgs.map(function(f) { return f.pkg; }).join(', ');
        var lines = failedPkgs.map(function(f) { return '- ' + f.pkg + ': ' + f.reason; }).join('\\n');
        var msg = 'Failed to load external package(s): ' + names;
        __renderRuntimeErrorBanner(
          '外部依赖包加载失败（暂不支持或离线不可达）',
          '以下外部包无法从 esm.sh 加载：\\n' + lines + '\\n\\n请改用内置依赖（react / react-dom / lucide-react / clsx）或检查网络连接。'
        );
        __dispatchRuntimeError(msg);
        return;
      }
      __boot();
    });
  }
})();`;
}
