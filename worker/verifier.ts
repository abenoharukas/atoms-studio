import { parse as parseJsAst } from 'acorn';
import type { DomContractItem, VerificationTierStatus, VirtualFiles } from '../src/types.ts';
import { compileVirtualProject, normalizeVirtualPath } from './compiler.ts';
import {
  detectBackendEntryFile,
  hasCompiledFrontendFiles,
  hasSandboxFrontendProject,
  isBackendFilePath,
  parseProjectRuntimeConfig,
  stripBackendFiles,
} from './sandbox-client.ts';

export interface VerificationMetrics {
  jsSyntaxOk: boolean;
  cssBalanced: boolean;
  interactiveControls: number;
  declaredDomIds: number;
  matchedDomIds: number;
  totalQueriedDomIds: number;
  unguardedMissingIds: string[];
  missingContractIds: string[];
  unwiredButtons: string[];
  atomsCloudBound: boolean;
  usesReact?: boolean;
  moduleCount?: number;
}

export interface VerificationReport {
  passed: boolean;
  blockingErrors: string[];
  warnings: string[];
  summaryBadges: string[];
  sanitizedFiles: VirtualFiles;
  metrics: VerificationMetrics;
  tiers: VerificationTierStatus;
}

export interface VerifyOptions {
  requirePersistence?: boolean;
  domContracts?: DomContractItem[];
}

const TRUNCATION_PATTERNS: RegExp[] = [
  /\/\/\s*\.\.\.\s*(?:其余|剩余|省略|rest of|remaining|omitted)/i,
  /\/\*\s*\.\.\.\s*(?:其余|剩余|省略|rest of|remaining|omitted)[\s\S]*?\*\//i,
  /<!--\s*\.\.\.\s*(?:其余|剩余|省略|rest of|remaining|omitted)[\s\S]*?-->/i,
];

export function sanitizeHtmlAttributes(html: string): string {
  let out = html
    .replace(/\bclass="([^"]*?)\s+id=([a-zA-Z0-9_-]+)"/gi, 'class="$1" id="$2"')
    .replace(/\bid="([^"]*?)\s+class=([a-zA-Z0-9_-\s]+)"/gi, 'id="$1" class="$2"');
  for (let i = 0; i < 3; i++) {
    const next = out.replace(
      /\b(width|height|x|y|rx|ry|cx|cy|r|stroke-width)="([0-9.%]+)\s+(width|height|x|y|rx|ry|viewBox|fill|stroke)=([^"]+)"/gi,
      '$1="$2" $3="$4"'
    );
    if (next === out) break;
    out = next;
  }
  return out;
}

function checkCssBalance(css: string): { ok: boolean; delta: number } {
  const stripped = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth < 0) return { ok: false, delta: depth };
  }
  return { ok: depth === 0, delta: depth };
}

function extractDeclaredIds(allSources: string[]): Set<string> {
  const ids = new Set<string>();
  const attrRegex = /\bid\s*=\s*(?:["']([a-zA-Z0-9_-]+)["']|\{\s*["']([a-zA-Z0-9_-]+)["']\s*\})/gi;
  const propIdRegex = /\.id\s*=\s*["']([a-zA-Z0-9_-]+)["']/g;
  const setAttrRegex = /\.setAttribute\(\s*["']id["']\s*,\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g;

  for (const src of allSources) {
    let m: RegExpExecArray | null;
    attrRegex.lastIndex = 0;
    while ((m = attrRegex.exec(src)) !== null) {
      const id = m[1] || m[2];
      if (id) ids.add(id);
    }
    propIdRegex.lastIndex = 0;
    while ((m = propIdRegex.exec(src)) !== null) {
      ids.add(m[1]);
    }
    setAttrRegex.lastIndex = 0;
    while ((m = setAttrRegex.exec(src)) !== null) {
      ids.add(m[1]);
    }
  }
  return ids;
}

function analyzeDomIdBindings(
  jsSources: string[],
  declaredIds: Set<string>,
  isReactMode: boolean
): {
  queriedIds: string[];
  matchedCount: number;
  missingIds: string[];
  unguardedMissingIds: string[];
} {
  const queriedSet = new Set<string>();
  const unguardedMissing = new Set<string>();
  const autoMountIds = new Set(['root', 'app', 'app-root']);

  for (const js of jsSources) {
    const unguardedGetById =
      /document\.getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)\s*(?:!|\s)*\.(?!\?)/g;
    let m: RegExpExecArray | null;
    while ((m = unguardedGetById.exec(js)) !== null) {
      const id = m[1];
      if (id.startsWith('__') || (isReactMode && autoMountIds.has(id))) continue;
      queriedSet.add(id);
      if (!declaredIds.has(id)) unguardedMissing.add(id);
    }

    const unguardedQuerySel =
      /document\.querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\)\s*(?:!|\s)*\.(?!\?)/g;
    while ((m = unguardedQuerySel.exec(js)) !== null) {
      const id = m[1];
      if (id.startsWith('__') || (isReactMode && autoMountIds.has(id))) continue;
      queriedSet.add(id);
      if (!declaredIds.has(id)) unguardedMissing.add(id);
    }

    const varAssignRegex =
      /(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*document\.(?:getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)|querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\))/g;
    while ((m = varAssignRegex.exec(js)) !== null) {
      const varName = m[1];
      const id = m[2] || m[3];
      if (id && !id.startsWith('__') && !(isReactMode && autoMountIds.has(id))) {
        queriedSet.add(id);
        if (!declaredIds.has(id)) {
          const directDotUse = new RegExp(`\\b${varName}\\s*\\.(?!\\?)`);
          if (directDotUse.test(js)) {
            unguardedMissing.add(id);
          }
        }
      }
    }

    const allGetById = /getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g;
    while ((m = allGetById.exec(js)) !== null) {
      const id = m[1];
      if (!id.startsWith('__') && !(isReactMode && autoMountIds.has(id))) {
        queriedSet.add(id);
      }
    }
    const allQueryId = /querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\)/g;
    while ((m = allQueryId.exec(js)) !== null) {
      const id = m[1];
      if (!id.startsWith('__') && !(isReactMode && autoMountIds.has(id))) {
        queriedSet.add(id);
      }
    }
  }

  const queriedIds = Array.from(queriedSet);
  const missingIds = queriedIds.filter((id) => !declaredIds.has(id));
  const matchedCount = queriedIds.length - missingIds.length;

  return {
    queriedIds,
    matchedCount,
    missingIds,
    unguardedMissingIds: Array.from(unguardedMissing),
  };
}

function extractButtonOpeningTags(source: string): string[] {
  const tags: string[] = [];
  const lower = source.toLowerCase();
  let pos = 0;
  while (pos < source.length) {
    const idx = lower.indexOf('<button', pos);
    if (idx === -1) break;
    const after = source[idx + 7];
    if (after && !/[\s>/]/.test(after)) {
      pos = idx + 7;
      continue;
    }
    let i = idx + 7;
    let braceDepth = 0;
    let quote: string | null = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth > 0) braceDepth--;
        } else if (ch === '>' && braceDepth === 0) {
          tags.push(source.slice(idx + 7, i));
          i++;
          break;
        }
      }
      i++;
    }
    pos = i;
  }
  return tags;
}

function analyzeButtonHandlers(
  rawHtml: string,
  codeSources: string[],
  combinedCode: string,
  isReactMode: boolean
): {
  totalButtons: number;
  hasClickOrSubmitHandler: boolean;
  unwiredButtons: string[];
} {
  const fullSource = combinedCode + '\n' + rawHtml;
  const hasClickOrSubmitHandler =
    /addEventListener\s*\(\s*["'](?:click|submit|pointerdown|mousedown|touchstart|dblclick)["']|\.on(?:click|submit|mousedown|pointerdown)\s*=|\bon(?:click|submit|mousedown|pointerdown)\s*=\s*["']|\bon(?:Click|Submit|MouseDown|PointerDown|TouchStart|DoubleClick)\s*=\s*\{/i.test(
      fullSource
    );
  const hasSubmitHandler =
    /addEventListener\s*\(\s*["']submit["']|\.onsubmit\s*=|\bonsubmit\s*=\s*["']|\bonSubmit\s*=\s*\{/i.test(
      fullSource
    );
  const hasGlobalButtonDelegation =
    /closest\(\s*["'][^"']*button|querySelectorAll\(\s*["'][^"']*button|matches\(\s*["'][^"']*button|tagName\s*===?\s*["']BUTTON["']/i.test(
      combinedCode
    );

  const unwiredButtons: string[] = [];
  let totalButtons = 0;

  // 1. Inspect HTML <button> elements
  const htmlButtons = extractButtonOpeningTags(rawHtml);
  for (let i = 0; i < htmlButtons.length; i++) {
    const attrs = htmlButtons[i];
    totalButtons++;
    const hasInlineHandler = /\bon(?:click|mousedown|pointerdown|touchstart)\s*=/i.test(attrs);
    const isSubmitButton =
      /\btype\s*=\s*["']submit["']/i.test(attrs) ||
      (!/\btype\s*=\s*["'](?:button|reset)["']/i.test(attrs) && /<form\b/i.test(rawHtml));
    if (hasInlineHandler || (isSubmitButton && hasSubmitHandler)) continue;

    const idMatch = attrs.match(/\bid\s*=\s*["']([a-zA-Z0-9_-]+)["']/i);
    const id = idMatch ? idMatch[1] : null;
    if (!hasClickOrSubmitHandler) {
      unwiredButtons.push(id ? `#${id}` : `html-button#${i + 1}`);
      continue;
    }

    if (hasGlobalButtonDelegation) continue;

    const classMatch = attrs.match(/\bclass\s*=\s*["']([^"']+)["']/i);
    const classes = classMatch ? classMatch[1].trim().split(/\s+/).filter(Boolean) : [];
    const dataAttrs = Array.from(attrs.matchAll(/\bdata-([a-zA-Z0-9_-]+)/gi)).map((m) => m[1]);

    const referencedById = id
      ? new RegExp(`["'#]${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'\\s)\\]]`).test(combinedCode)
      : false;
    const referencedByClass = classes.some((cls) => combinedCode.includes(cls));
    const referencedByData = dataAttrs.some(
      (d) =>
        combinedCode.includes(`data-${d}`) ||
        combinedCode.includes(`dataset.${d.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}`)
    );

    if (!referencedById && !referencedByClass && !referencedByData) {
      unwiredButtons.push(id ? `#${id}` : `html-button#${i + 1}`);
    }
  }

  // 2. Inspect JSX/TSX <button> elements in React / module sources
  if (isReactMode) {
    for (const src of codeSources) {
      const fileHasSubmit = /\bonSubmit\s*=\s*\{/i.test(src);
      const jsxButtons = extractButtonOpeningTags(src);
      for (let i = 0; i < jsxButtons.length; i++) {
        const attrs = jsxButtons[i];
        totalButtons++;
        const hasJsxHandler =
          /\bon(?:Click|MouseDown|PointerDown|TouchStart|DoubleClick)\s*=\s*\{/i.test(attrs) ||
          /\{\s*\.\.\./.test(attrs);
        const isJsxSubmit =
          (/\btype\s*=\s*["']submit["']/i.test(attrs) ||
            (!/\btype\s*=\s*["'](?:button|reset)["']/i.test(attrs) && /<form\b/i.test(src))) &&
          fileHasSubmit;
        if (hasJsxHandler || isJsxSubmit) continue;
        const idMatch = attrs.match(/\bid\s*=\s*["']([a-zA-Z0-9_-]+)["']/i);
        unwiredButtons.push(idMatch ? `#${idMatch[1]}` : `jsx-button#${i + 1}`);
      }
    }
  }

  return {
    totalButtons,
    hasClickOrSubmitHandler,
    unwiredButtons,
  };
}

function countInteractiveControls(html: string, codeCombined: string): number {
  const htmlControls =
    html.match(/<(?:button|input|select|textarea|form)\b|role=["']button["']|onclick=/gi) || [];
  const codeControls =
    codeCombined.match(
      /<(?:button|input|select|textarea|form)\b|createElement\(\s*["'](?:button|input|select|textarea|form)["']\s*\)|role\s*=\s*["']button["']/gi
    ) || [];
  const windowKeyControls =
    /addEventListener\(\s*["'](?:keydown|keyup|pointerdown|touchstart)["']/i.test(codeCombined)
      ? 1
      : 0;
  return htmlControls.length + codeControls.length + windowKeyControls;
}

export function verifyGeneratedApp(
  files: VirtualFiles,
  opts: VerifyOptions = {}
): VerificationReport {
  const sanitizedFiles: VirtualFiles = {};
  for (const [rawPath, content] of Object.entries(files)) {
    const normPath = normalizeVirtualPath(rawPath);
    if (!normPath) continue;
    sanitizedFiles[normPath] =
      normPath === 'index.html' || normPath === 'public/index.html'
        ? sanitizeHtmlAttributes(content || '')
        : (content ?? '');
  }

  const parsedRuntime = parseProjectRuntimeConfig(sanitizedFiles);
  const backendEntry = detectBackendEntryFile(sanitizedFiles);
  const sandboxFrontend = hasSandboxFrontendProject(sanitizedFiles);

  if (!parsedRuntime.ok || sandboxFrontend || backendEntry) {
    const blockingErrors: string[] = [];
    const warnings: string[] = [];
    if (!parsedRuntime.ok) {
      for (const diag of parsedRuntime.errors) {
        blockingErrors.push(`[${diag.field}] ${diag.message}`);
      }
    }
    const serverCode = backendEntry ? sanitizedFiles[backendEntry] || '' : '';
    const rawHtml =
      sanitizedFiles['public/index.html'] ||
      sanitizedFiles['index.html'] ||
      (parsedRuntime.workdir !== '.' ? sanitizedFiles[`${parsedRuntime.workdir}/index.html`] : '') ||
      '';

    for (const [name, content] of Object.entries(sanitizedFiles)) {
      for (const pat of TRUNCATION_PATTERNS) {
        if (pat.test(content)) {
          blockingErrors.push(`${name} 检测到未完成的省略占位符注释，禁止省略任何代码片段。`);
          break;
        }
      }
    }

    if (sanitizedFiles['package.json']) {
      try {
        JSON.parse(sanitizedFiles['package.json']);
      } catch (err) {
        blockingErrors.push(
          `package.json JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (sanitizedFiles['atoms.runtime.json']) {
      try {
        JSON.parse(sanitizedFiles['atoms.runtime.json']);
      } catch (err) {
        blockingErrors.push(
          `atoms.runtime.json JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    let jsSyntaxOk = true;
    const isNodeBackend = Boolean(backendEntry && /\.(?:mjs|cjs|js)$/i.test(backendEntry));
    const isPythonBackend = Boolean(backendEntry && /\.py$/i.test(backendEntry));
    const isGoBackend = Boolean(backendEntry && /\.go$/i.test(backendEntry));

    if (backendEntry) {
      if (isNodeBackend) {
        try {
          parseJsAst(serverCode, { ecmaVersion: 'latest', sourceType: 'module' });
        } catch (err) {
          jsSyntaxOk = false;
          blockingErrors.push(
            `后端入口 ${backendEntry} 语法错误: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      if (!/\bPORT\b/.test(serverCode)) {
        blockingErrors.push(`${backendEntry} 必须读取环境变量 PORT 启动 HTTP 服务监听。`);
      }
      if (!/\/health/.test(serverCode)) {
        blockingErrors.push(`${backendEntry} 必须提供 GET /health 健康检查接口返回 HTTP 200。`);
      }

      // Syntax check any additional Node server/*.mjs files
      for (const [name, content] of Object.entries(sanitizedFiles)) {
        if (name === backendEntry) continue;
        if (isBackendFilePath(name) && /\.(?:mjs|cjs|js)$/i.test(name)) {
          try {
            parseJsAst(content, { ecmaVersion: 'latest', sourceType: 'module' });
          } catch (err) {
            jsSyntaxOk = false;
            blockingErrors.push(
              `后端模块 ${name} 语法错误: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }
    }

    // Generic polyglot / Vite / custom runtime-config sandbox path
    // Real build/compile verification runs inside the isolated sandbox daemon — NEVER silently fall back to legacy compiler!
    if (!parsedRuntime.ok || sandboxFrontend || isPythonBackend || isGoBackend || parsedRuntime.mode === 'unified') {
      let allCssBalanced = true;
      for (const [name, content] of Object.entries(sanitizedFiles)) {
        if (!name.toLowerCase().endsWith('.css')) continue;
        const cssCheck = checkCssBalance(content);
        if (!cssCheck.ok) {
          allCssBalanced = false;
          blockingErrors.push(`${name} 花括号未闭合 (差值 ${cssCheck.delta})。`);
        }
      }

      const combinedAll = Object.values(sanitizedFiles).join('\n');
      const interactiveControls = countInteractiveControls(rawHtml, combinedAll);
      const passed = blockingErrors.length === 0;
      const fwLabel = Object.keys(sanitizedFiles).some((k) => /\.vue$/i.test(k))
        ? 'Vue 3 + Vite'
        : Object.keys(sanitizedFiles).some((k) => /\.svelte$/i.test(k))
          ? 'Svelte + Vite'
          : sandboxFrontend
            ? 'Vite Sandbox'
            : isPythonBackend
              ? 'Python Backend'
              : 'Go Backend';

      const tiers: VerificationTierStatus = {
        compile: passed ? 'pass' : 'fail',
        boot: 'unverified',
        interactive: 'unverified',
        backend: backendEntry ? 'unverified' : undefined,
        details: [
          `compile: ${passed ? 'pass' : 'fail'} (${fwLabel}${backendEntry ? ` + ${backendEntry}` : ''})`,
          'sandbox: pending real isolated install/build/boot verification',
        ],
      };

      return {
        passed,
        blockingErrors,
        warnings,
        summaryBadges: [
          fwLabel,
          backendEntry ? `Backend (${backendEntry})` : 'Sandbox Frontend',
          allCssBalanced ? 'CSS OK' : 'CSS FAIL',
        ],
        sanitizedFiles,
        metrics: {
          jsSyntaxOk: jsSyntaxOk && passed,
          cssBalanced: allCssBalanced,
          interactiveControls,
          declaredDomIds: extractDeclaredIds([rawHtml]).size,
          matchedDomIds: 0,
          totalQueriedDomIds: 0,
          unguardedMissingIds: [],
          missingContractIds: [],
          unwiredButtons: [],
          atomsCloudBound: false,
          usesReact: Object.keys(sanitizedFiles).some((k) => /\.(?:tsx|jsx)$/i.test(k)),
          moduleCount: Object.keys(sanitizedFiles).length,
        },
        tiers,
      };
    }

    // Legacy split compile: React/TSX or root index.html compiled in-Worker + Node server/index.mjs in sandbox!
    if (hasCompiledFrontendFiles(sanitizedFiles)) {
      const frontendOnly = stripBackendFiles(sanitizedFiles);
      const feCompile = compileVirtualProject(frontendOnly);
      if (!feCompile.ok) {
        jsSyntaxOk = false;
        for (const err of feCompile.errors) {
          blockingErrors.push(err);
        }
      }
      for (const w of feCompile.warnings) {
        warnings.push(w);
      }

      let allCssBalanced = true;
      for (const [name, content] of Object.entries(frontendOnly)) {
        if (!name.toLowerCase().endsWith('.css')) continue;
        const cssCheck = checkCssBalance(content);
        if (!cssCheck.ok) {
          allCssBalanced = false;
          blockingErrors.push(`${name} 花括号未闭合 (差值 ${cssCheck.delta})。`);
        }
      }

      const feHtml = frontendOnly['index.html'] || '';
      const feCodeSources = Object.entries(frontendOnly)
        .filter(([n]) => /\.(?:tsx|ts|jsx|mjs|js)$/i.test(n) && !n.endsWith('.d.ts'))
        .map(([, c]) => c);
      const combinedFe = feCodeSources.join('\n');
      const interactiveControls = countInteractiveControls(feHtml, combinedFe);
      const hasEventBinding =
        /addEventListener\s*\(|\.onclick\s*=|\.onsubmit\s*=|onclick=["']|\bon(?:Click|Change|Submit|Input|KeyDown|KeyUp)\s*=\s*\{/i.test(
          combinedFe + '\n' + feHtml
        );
      if (interactiveControls === 0 || !hasEventBinding) {
        blockingErrors.push('全栈前端页面缺少可交互控件或事件绑定逻辑。');
      }

      const passed = blockingErrors.length === 0;
      const compilePassed = jsSyntaxOk && feCompile.ok && allCssBalanced;
      const tiers: VerificationTierStatus = {
        compile: compilePassed ? 'pass' : 'fail',
        boot: 'unverified',
        interactive: 'unverified',
        backend: 'unverified',
        details: [
          `compile: ${compilePassed ? 'pass' : 'fail'} (${feCompile.usesReact ? 'React/TSX frontend' : feCompile.mode} + Node backend ${backendEntry})`,
          'backend: pending sandbox node --check + /health boot check',
          'boot: unverified',
          'interactive: unverified',
        ],
      };

      return {
        passed,
        blockingErrors,
        warnings,
        summaryBadges: [
          feCompile.usesReact ? 'React + Node Backend' : 'Frontend + Node Backend',
          jsSyntaxOk ? 'AST OK' : 'SYNTAX FAIL',
          allCssBalanced ? 'CSS OK' : 'CSS FAIL',
          `${interactiveControls} controls`,
        ],
        sanitizedFiles,
        metrics: {
          jsSyntaxOk: jsSyntaxOk && feCompile.ok,
          cssBalanced: allCssBalanced,
          interactiveControls,
          declaredDomIds: extractDeclaredIds([feHtml, ...feCodeSources]).size,
          matchedDomIds: 0,
          totalQueriedDomIds: 0,
          unguardedMissingIds: [],
          missingContractIds: [],
          unwiredButtons: [],
          atomsCloudBound: false,
          usesReact: feCompile.usesReact,
          moduleCount: Object.keys(sanitizedFiles).length,
        },
        tiers,
      };
    }

    if (rawHtml.trim().length < 45) {
      blockingErrors.push('全栈项目缺少有效前端页面（public/index.html 或 index.html）。');
    }

    let allCssBalanced = true;
    for (const [name, content] of Object.entries(sanitizedFiles)) {
      if (!name.toLowerCase().endsWith('.css')) continue;
      const cssCheck = checkCssBalance(content);
      if (!cssCheck.ok) {
        allCssBalanced = false;
        blockingErrors.push(`${name} 花括号未闭合 (差值 ${cssCheck.delta})。`);
      }
    }

    // Syntax check any public/*.js frontend scripts too
    const frontendScripts: string[] = [];
    for (const [name, content] of Object.entries(sanitizedFiles)) {
      if (name === backendEntry) continue;
      if (/^public\/.*\.(?:mjs|js)$/i.test(name) || name === 'app.js') {
        frontendScripts.push(content);
        try {
          parseJsAst(content, {
            ecmaVersion: 'latest',
            sourceType: /\b(?:import|export)\b/.test(content) ? 'module' : 'script',
          });
        } catch (err) {
          jsSyntaxOk = false;
          blockingErrors.push(
            `前端脚本 ${name} 语法错误: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    // Also parse inline <script> inside public/index.html if present
    const inlineScriptMatches = Array.from(
      rawHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)
    );
    for (const m of inlineScriptMatches) {
      const code = (m[1] || '').trim();
      if (!code) continue;
      frontendScripts.push(code);
      try {
        parseJsAst(code, {
          ecmaVersion: 'latest',
          sourceType: /\b(?:import|export)\b/.test(code) ? 'module' : 'script',
        });
      } catch (err) {
        jsSyntaxOk = false;
        blockingErrors.push(
          `前端内联脚本语法错误: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const combinedFrontend = frontendScripts.join('\n');
    const interactiveControls = countInteractiveControls(rawHtml, combinedFrontend);
    const hasEventBinding =
      /addEventListener\s*\(|\.onclick\s*=|\.onsubmit\s*=|onclick=["']|onsubmit=["']/i.test(
        combinedFrontend + '\n' + rawHtml
      );
    if (interactiveControls === 0 || !hasEventBinding) {
      blockingErrors.push('全栈前端页面缺少可交互控件或事件绑定逻辑。');
    }

    const passed = blockingErrors.length === 0;
    const compilePassed = jsSyntaxOk && allCssBalanced;
    const tiers: VerificationTierStatus = {
      compile: compilePassed ? 'pass' : 'fail',
      boot: 'unverified',
      interactive: 'unverified',
      backend: 'unverified',
      details: [
        `compile: ${compilePassed ? 'pass' : 'fail'} (Node ESM backend: ${backendEntry})`,
        'backend: pending sandbox node --check + /health boot check',
        'boot: unverified',
        'interactive: unverified',
      ],
    };

    return {
      passed,
      blockingErrors,
      warnings,
      summaryBadges: [
        jsSyntaxOk ? 'Node Backend OK' : 'BACKEND FAIL',
        allCssBalanced ? 'CSS OK' : 'CSS FAIL',
        `${interactiveControls} controls`,
        'Sandbox API',
      ],
      sanitizedFiles,
      metrics: {
        jsSyntaxOk,
        cssBalanced: allCssBalanced,
        interactiveControls,
        declaredDomIds: extractDeclaredIds([rawHtml]).size,
        matchedDomIds: 0,
        totalQueriedDomIds: 0,
        unguardedMissingIds: [],
        missingContractIds: [],
        unwiredButtons: [],
        atomsCloudBound: false,
        usesReact: false,
        moduleCount: Object.keys(sanitizedFiles).length,
      },
      tiers,
    };
  }

  const compileRes = compileVirtualProject(sanitizedFiles);

  if (!sanitizedFiles['index.html'] && compileRes.usesReact) {
    sanitizedFiles['index.html'] = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Atoms React App</title>
</head>
<body>
  <div id="root"></div>
</body>
</html>`;
  }

  const rawHtml = sanitizedFiles['index.html'] || '';
  const blockingErrors: string[] = [];
  const warnings: string[] = [...compileRes.warnings];

  // 1. Non-empty & truncation checks
  if (!compileRes.usesReact) {
    if (rawHtml.trim().length < 45 || rawHtml.includes('<h1>App Generated</h1>')) {
      blockingErrors.push(
        'index.html 页面骨架过短或退化为空白默认占位符，必须输出完整界面 DOM 结构。'
      );
    }
  } else if (rawHtml.includes('<h1>App Generated</h1>')) {
    blockingErrors.push('代码解析退化为空白默认占位符，请输出完整的 React 组件与入口代码。');
  }

  for (const [name, content] of Object.entries(sanitizedFiles)) {
    for (const pat of TRUNCATION_PATTERNS) {
      if (pat.test(content)) {
        blockingErrors.push(`${name} 检测到未完成的省略占位符注释，禁止省略任何代码片段。`);
        break;
      }
    }
  }

  // 2. Real JSX / TypeScript / ES6 Module / Classic AST Compile Check
  if (!compileRes.ok) {
    for (const err of compileRes.errors) {
      blockingErrors.push(err);
    }
  }

  // 3. CSS Brace Balance Check across all stylesheets
  let allCssBalanced = true;
  for (const [name, content] of Object.entries(sanitizedFiles)) {
    if (!name.toLowerCase().endsWith('.css')) continue;
    const cssCheck = checkCssBalance(content);
    if (!cssCheck.ok) {
      allCssBalanced = false;
      blockingErrors.push(
        `${name} 花括号未闭合或数量不匹配 (差值 ${cssCheck.delta})，疑似样式输出截断。`
      );
    }
  }

  // 4. HTML / JSX <-> JS DOM ID Cross-Contract Check
  const codeSources: string[] = [];
  for (const [name, content] of Object.entries(sanitizedFiles)) {
    if (/\.(?:tsx|ts|jsx|mjs|js)$/i.test(name) && !name.endsWith('.d.ts')) {
      codeSources.push(content);
    }
  }
  const combinedCode = codeSources.join('\n');
  const declaredIds = extractDeclaredIds([rawHtml, ...codeSources]);
  if (compileRes.usesReact) {
    declaredIds.add('root');
  }
  const domAnalysis = analyzeDomIdBindings(codeSources, declaredIds, compileRes.usesReact);

  if (domAnalysis.unguardedMissingIds.length > 0) {
    blockingErrors.push(
      `源码对不存在的 DOM ID 进行了非可选链属性读写（运行时必抛 null TypeError）：${domAnalysis.unguardedMissingIds
        .map((id) => `#${id}`)
        .join(', ')}。请补齐对应 id 元素或改用 React 状态/Ref 及 ?. 防护。`
    );
  } else if (!compileRes.usesReact && domAnalysis.missingIds.length > 0) {
    blockingErrors.push(
      `JS 查询的 DOM ID (${domAnalysis.missingIds
        .slice(0, 5)
        .map((id) => `#${id}`)
        .join(', ')}) 在 index.html 与动态模板中均不存在，会导致对应交互或状态更新失效，请统一 HTML 与 JS 的 id 命名。`
    );
  }

  // 5. Bob's Architectural DOM Contract Check
  const missingContractIds: string[] = [];
  if (!compileRes.usesReact && opts.domContracts && opts.domContracts.length > 0) {
    for (const item of opts.domContracts) {
      const cleanId = item.id.replace(/^#/, '').trim();
      if (cleanId && !declaredIds.has(cleanId)) {
        missingContractIds.push(cleanId);
      }
    }
    if (
      missingContractIds.length > 0 &&
      missingContractIds.length === opts.domContracts.length
    ) {
      warnings.push(
        `未完全沿用架构约定 ID (${missingContractIds.slice(0, 3).map((x) => `#${x}`).join(', ')})，已按实际 DOM 契约校验`
      );
    }
  }

  // 6. Interactive Controls & Event Binding Check (DOM + React JSX Synthetic Events)
  const interactiveControls = countInteractiveControls(rawHtml, combinedCode);
  const hasEventBinding =
    /addEventListener\s*\(|\.onclick\s*=|\.onsubmit\s*=|onclick=["']|\bon(?:Click|Change|Submit|Input|KeyDown|KeyUp|PointerDown|MouseDown|TouchStart|TouchEnd|DoubleClick)\s*=\s*\{/i.test(
      combinedCode + '\n' + rawHtml
    );
  if (interactiveControls === 0 || !hasEventBinding) {
    blockingErrors.push(
      '应用缺少可点击/可输入的交互控件或事件处理器（如 React onClick/onChange/onSubmit 或 addEventListener），无法完成真实交互。'
    );
  }

  // 6b. Static Trap Check: Buttons declared without click/submit handlers
  const buttonAudit = analyzeButtonHandlers(rawHtml, codeSources, combinedCode, compileRes.usesReact);
  if (buttonAudit.totalButtons > 0 && !buttonAudit.hasClickOrSubmitHandler) {
    blockingErrors.push(
      `检测到 ${buttonAudit.totalButtons} 个按钮（${buttonAudit.unwiredButtons
        .slice(0, 4)
        .join(', ')}），但整个项目缺少任何 click/submit/onClick/onSubmit 事件处理器，按钮点击无效。`
    );
  } else if (buttonAudit.unwiredButtons.length > 0) {
    warnings.push(
      `检测到可能未绑定点击或提交事件的按钮：${buttonAudit.unwiredButtons
        .slice(0, 5)
        .join(', ')}，请确认其交互逻辑已绑定。`
    );
  }

  // 7. Cloud Persistence Contract Check across all modules
  const atomsCloudBound = /\bAtomsCloud\s*(?:\?\.|\.)\s*(?:list|get|set|remove)\b/.test(
    combinedCode
  );
  if (opts.requirePersistence !== false && !atomsCloudBound) {
    warnings.push('源码未检测到 window.AtomsCloud 持久化调用，刷新后状态可能无法写回 D1。');
  }

  const passed = blockingErrors.length === 0;
  const moduleCount = Object.keys(compileRes.modules).length;
  const compilePassed = compileRes.ok && allCssBalanced;

  const tierDetails: string[] = [
    `compile: ${compilePassed ? 'pass' : 'fail'} (${compileRes.usesReact ? 'React/TSX' : compileRes.mode}, ${moduleCount} module(s))`,
    'boot: unverified (static verifier cannot execute browser runtime)',
    'interactive: unverified (requires browser interaction verification)',
  ];
  if (buttonAudit.unwiredButtons.length > 0) {
    tierDetails.push(
      `static-trap: ${buttonAudit.unwiredButtons.length} button(s) without detected click/submit handler (${buttonAudit.unwiredButtons.slice(0, 4).join(', ')})`
    );
  }
  const tiers: VerificationTierStatus = {
    compile: compilePassed ? 'pass' : 'fail',
    boot: 'unverified',
    interactive: 'unverified',
    details: tierDetails,
  };

  const summaryBadges: string[] = [
    compileRes.ok
      ? compileRes.usesReact
        ? `React · ${moduleCount} mod`
        : compileRes.mode === 'module'
          ? `ESM · ${moduleCount} mod`
          : 'AST OK'
      : 'COMPILE FAIL',
    allCssBalanced ? 'CSS OK' : 'CSS FAIL',
    compileRes.usesReact
      ? 'JSX Mounted'
      : domAnalysis.queriedIds.length > 0
        ? `DOM ${domAnalysis.matchedCount}/${domAnalysis.queriedIds.length}`
        : `${declaredIds.size} anchors`,
    `${interactiveControls} controls`,
  ];
  if (atomsCloudBound) {
    summaryBadges.push('D1 bound');
  }

  return {
    passed,
    blockingErrors,
    warnings,
    summaryBadges,
    sanitizedFiles,
    metrics: {
      jsSyntaxOk: compileRes.ok,
      cssBalanced: allCssBalanced,
      interactiveControls,
      declaredDomIds: declaredIds.size,
      matchedDomIds: domAnalysis.matchedCount,
      totalQueriedDomIds: domAnalysis.queriedIds.length,
      unguardedMissingIds: domAnalysis.unguardedMissingIds,
      missingContractIds,
      unwiredButtons: buttonAudit.unwiredButtons,
      atomsCloudBound,
      usesReact: compileRes.usesReact,
      moduleCount,
    },
    tiers,
  };
}
