import * as acorn from 'acorn';
import type { DomContractItem, VirtualFiles } from '../src/types.ts';

export interface VerificationMetrics {
  jsSyntaxOk: boolean;
  cssBalanced: boolean;
  interactiveControls: number;
  declaredDomIds: number;
  matchedDomIds: number;
  totalQueriedDomIds: number;
  unguardedMissingIds: string[];
  missingContractIds: string[];
  atomsCloudBound: boolean;
}

export interface VerificationReport {
  passed: boolean;
  blockingErrors: string[];
  warnings: string[];
  summaryBadges: string[];
  sanitizedFiles: VirtualFiles;
  metrics: VerificationMetrics;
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

function checkJsSyntax(js: string): { ok: boolean; error?: string } {
  const trimmed = js.trim();
  if (!trimmed) {
    return { ok: false, error: 'app.js 为空，缺少前端交互逻辑' };
  }

  try {
    acorn.parse(trimmed, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true,
    });
    return { ok: true };
  } catch (scriptErr) {
    // Check if model accidentally emitted ESM import/export syntax in classic script
    try {
      acorn.parse(trimmed, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
      });
      return {
        ok: false,
        error:
          'app.js 使用了 ES Module 的 import/export 语法，但在普通 <script> 环境运行会抛 SyntaxError，请改用标准浏览器全局脚本或 IIFE。',
      };
    } catch {
      const err = scriptErr as Error & { loc?: { line: number; column: number } };
      const lineNum = err.loc?.line;
      const colNum = err.loc?.column;
      let snippet = '';
      if (lineNum && lineNum >= 1) {
        const lines = trimmed.split('\n');
        const offending = (lines[lineNum - 1] || '').trim().slice(0, 90);
        if (offending) snippet = ` -> \`${offending}\``;
      }
      const locLabel = lineNum ? ` (第 ${lineNum} 行:${colNum ?? 0})` : '';
      return {
        ok: false,
        error: `app.js 存在 JavaScript 语法错误${locLabel}: ${err.message}${snippet}`,
      };
    }
  }
}

function checkCssBalance(css: string): { ok: boolean; delta: number } {
  // Strip CSS comments and quoted strings before counting braces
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

function extractDeclaredIds(html: string, js: string): Set<string> {
  const ids = new Set<string>();
  const attrRegex = /\bid\s*=\s*["']([a-zA-Z0-9_-]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(html)) !== null) {
    ids.add(m[1]);
  }
  // Also collect IDs dynamically rendered via template literals or DOM creation in app.js
  while ((m = attrRegex.exec(js)) !== null) {
    ids.add(m[1]);
  }
  const propIdRegex = /\.id\s*=\s*["']([a-zA-Z0-9_-]+)["']/g;
  while ((m = propIdRegex.exec(js)) !== null) {
    ids.add(m[1]);
  }
  const setAttrRegex = /\.setAttribute\(\s*["']id["']\s*,\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g;
  while ((m = setAttrRegex.exec(js)) !== null) {
    ids.add(m[1]);
  }
  return ids;
}

function analyzeDomIdBindings(
  js: string,
  declaredIds: Set<string>
): {
  queriedIds: string[];
  matchedCount: number;
  missingIds: string[];
  unguardedMissingIds: string[];
} {
  const queriedSet = new Set<string>();
  const unguardedMissing = new Set<string>();

  // 1. Direct chained access WITHOUT optional chaining, e.g. document.getElementById('foo').addEventListener(...)
  const unguardedGetById =
    /document\.getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)\s*\.(?!\?)/g;
  let m: RegExpExecArray | null;
  while ((m = unguardedGetById.exec(js)) !== null) {
    const id = m[1];
    if (!id.startsWith('__')) {
      queriedSet.add(id);
      if (!declaredIds.has(id)) unguardedMissing.add(id);
    }
  }

  const unguardedQuerySel =
    /document\.querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\)\s*\.(?!\?)/g;
  while ((m = unguardedQuerySel.exec(js)) !== null) {
    const id = m[1];
    if (!id.startsWith('__')) {
      queriedSet.add(id);
      if (!declaredIds.has(id)) unguardedMissing.add(id);
    }
  }

  // 2. Variable-assigned DOM lookups (e.g., const bar = document.getElementById('progress-fill'); bar.style.width = ...)
  const varAssignRegex =
    /(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*document\.(?:getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)|querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\))/g;
  while ((m = varAssignRegex.exec(js)) !== null) {
    const varName = m[1];
    const id = m[2] || m[3];
    if (id && !id.startsWith('__')) {
      queriedSet.add(id);
      if (!declaredIds.has(id)) {
        const directDotUse = new RegExp(`\\b${varName}\\s*\\.(?!\\?)`);
        if (directDotUse.test(js)) {
          unguardedMissing.add(id);
        }
      }
    }
  }

  // 3. All static ID queries (including optional-chained ones)
  const allGetById = /getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g;
  while ((m = allGetById.exec(js)) !== null) {
    if (!m[1].startsWith('__')) queriedSet.add(m[1]);
  }
  const allQueryId = /querySelector\(\s*["']#([a-zA-Z0-9_-]+)["']\s*\)/g;
  while ((m = allQueryId.exec(js)) !== null) {
    if (!m[1].startsWith('__')) queriedSet.add(m[1]);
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

function countInteractiveControls(html: string, js: string): number {
  const htmlControls =
    html.match(/<(?:button|input|select|textarea|form)\b|role=["']button["']|onclick=/gi) || [];
  const jsControls =
    js.match(/<(?:button|input|select|textarea)\b|createElement\(\s*["'](?:button|input|select|textarea)["']\s*\)/gi) ||
    [];
  return htmlControls.length + jsControls.length;
}

export function verifyGeneratedApp(
  files: VirtualFiles,
  opts: VerifyOptions = {}
): VerificationReport {
  const rawHtml = sanitizeHtmlAttributes(files['index.html'] || '');
  const rawCss = files['styles.css'] || '';
  const rawJs = files['app.js'] || '';

  const sanitizedFiles: VirtualFiles = {
    ...files,
    'index.html': rawHtml,
    'styles.css': rawCss,
    'app.js': rawJs,
  };

  const blockingErrors: string[] = [];
  const warnings: string[] = [];

  // 1. Non-empty & truncation checks
  if (rawHtml.trim().length < 45 || rawHtml.includes('<h1>App Generated</h1>')) {
    blockingErrors.push('index.html 页面骨架过短或退化为空白默认占位符，必须输出完整界面 DOM 结构。');
  }

  for (const [name, content] of [
    ['index.html', rawHtml],
    ['styles.css', rawCss],
    ['app.js', rawJs],
  ] as const) {
    for (const pat of TRUNCATION_PATTERNS) {
      if (pat.test(content)) {
        blockingErrors.push(`${name} 检测到未完成的省略占位符注释，禁止省略任何代码片段。`);
        break;
      }
    }
  }

  // 2. Real Acorn JS AST Syntax Check
  const jsCheck = checkJsSyntax(rawJs);
  if (!jsCheck.ok && jsCheck.error) {
    blockingErrors.push(jsCheck.error);
  }

  // 3. CSS Brace Balance Check
  const cssCheck = checkCssBalance(rawCss);
  if (!cssCheck.ok) {
    blockingErrors.push(
      `styles.css 花括号未闭合或数量不匹配 (差值 ${cssCheck.delta})，疑似样式输出截断。`
    );
  }

  // 4. HTML <-> JS DOM ID Cross-Contract Check
  const declaredIds = extractDeclaredIds(rawHtml, rawJs);
  const domAnalysis = analyzeDomIdBindings(rawJs, declaredIds);

  if (domAnalysis.unguardedMissingIds.length > 0) {
    blockingErrors.push(
      `app.js 对 index.html 中不存在的 DOM ID 进行了非可选链属性读写（如 .style / .addEventListener，运行时必抛 null TypeError）：${domAnalysis.unguardedMissingIds
        .map((id) => `#${id}`)
        .join(', ')}。请在 index.html 补齐对应 id 元素并使用 ?. 防护。`
    );
  } else if (domAnalysis.missingIds.length > 0) {
    blockingErrors.push(
      `app.js 查询的 DOM ID (${domAnalysis.missingIds
        .slice(0, 5)
        .map((id) => `#${id}`)
        .join(', ')}) 在 index.html 与动态模板中均不存在，会导致对应交互或状态更新失效，请统一 HTML 与 JS 的 id 命名。`
    );
  }

  // 5. Bob's Architectural DOM Contract Check
  const missingContractIds: string[] = [];
  if (opts.domContracts && opts.domContracts.length > 0) {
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

  // 6. Interactive Controls & Event Binding Check
  const interactiveControls = countInteractiveControls(rawHtml, rawJs);
  const hasEventBinding =
    /addEventListener\s*\(|\.onclick\s*=|\.onsubmit\s*=|onclick=["']/i.test(
      rawJs + '\n' + rawHtml
    );
  if (interactiveControls === 0 || !hasEventBinding) {
    blockingErrors.push(
      '应用缺少可点击/可输入的交互控件或事件监听器（按钮/表单未绑定任何事件），无法完成真实交互。'
    );
  }

  // 7. Cloud Persistence Contract Check
  const atomsCloudBound = /\bAtomsCloud\s*\.\s*(?:list|get|set|remove)\b/.test(rawJs);
  if (opts.requirePersistence !== false && !atomsCloudBound) {
    warnings.push('app.js 未检测到 window.AtomsCloud 持久化调用，刷新后状态可能无法写回 D1。');
  }

  const passed = blockingErrors.length === 0;

  const summaryBadges: string[] = [
    jsCheck.ok ? 'AST OK' : 'AST FAIL',
    cssCheck.ok ? 'CSS OK' : 'CSS FAIL',
    domAnalysis.queriedIds.length > 0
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
      jsSyntaxOk: jsCheck.ok,
      cssBalanced: cssCheck.ok,
      interactiveControls,
      declaredDomIds: declaredIds.size,
      matchedDomIds: domAnalysis.matchedCount,
      totalQueriedDomIds: domAnalysis.queriedIds.length,
      unguardedMissingIds: domAnalysis.unguardedMissingIds,
      missingContractIds,
      atomsCloudBound,
    },
  };
}
