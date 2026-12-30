import type { FileChangeEntry, VirtualFiles } from '../src/types.ts';
import { normalizeVirtualPath } from './compiler.ts';

export interface ParsedModelOutput {
  files: VirtualFiles;
  returnedFiles: VirtualFiles;
  inheritedFiles: string[];
  deletedFiles: string[];
  patchErrors: string[];
  summary: string;
  hasUnclosedBlock: boolean;
  rawOutputEmpty: boolean;
}

export interface SelectedContextFile {
  path: string;
  content: string;
  truncated: boolean;
}

interface ScannedFence {
  info: string;
  code: string;
  closed: boolean;
}

const METADATA_FILE_RE =
  /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig[^/]*\.json|vite\.config\.[a-z]+|tailwind\.config\.[a-z]+|postcss\.config\.[a-z]+|eslint\.config\.[a-z]+|readme\.md|\.gitignore)$/i;

const KNOWN_FILE_EXT_RE =
  /^[a-zA-Z0-9_./-]+\.(?:tsx|ts|jsx|js|mjs|cjs|css|html|htm|json|svg)$/i;

function stripThinkingBlocks(rawText: string): string {
  return rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

function unwrapSingleMarkdownFence(code: string): string {
  const trimmed = code.trim();
  const closedMatch = trimmed.match(/^```[a-zA-Z0-9_./="': -]*\r?\n([\s\S]*?)\r?\n```$/);
  if (closedMatch) {
    return closedMatch[1].trim();
  }
  return trimmed;
}

function scanMarkdownFences(text: string): ScannedFence[] {
  const fences: ScannedFence[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let fenceTicks = 3;
  let fenceInfo = '';
  let fenceLines: string[] = [];

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^[ \t]*(`{3,})(.*)$/);
      if (openMatch) {
        inFence = true;
        fenceTicks = openMatch[1].length;
        fenceInfo = openMatch[2].trim();
        fenceLines = [];
      }
    } else {
      const closeMatch = line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1].length >= fenceTicks) {
        fences.push({
          info: fenceInfo,
          code: fenceLines.join('\n'),
          closed: true,
        });
        inFence = false;
        fenceInfo = '';
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
    }
  }

  if (inFence) {
    fences.push({
      info: fenceInfo,
      code: fenceLines.join('\n'),
      closed: false,
    });
  }

  return fences;
}

function extractExplicitPathFromFenceInfo(info: string): string | null {
  const attrMatch = info.match(/(?:path|file)=["']?([^"'\s]+)["']?/i);
  if (attrMatch && attrMatch[1]) {
    const norm = normalizeVirtualPath(attrMatch[1]);
    return norm || null;
  }

  const tokens = info.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const cleanedToken = token.replace(/^["'`]|["'`]$/g, '');
    if (KNOWN_FILE_EXT_RE.test(cleanedToken)) {
      const norm = normalizeVirtualPath(cleanedToken);
      if (norm) return norm;
    }
  }
  return null;
}

function inferPathFromClassicFence(
  info: string,
  code: string,
  hasReactContext: boolean
): string | null {
  const langToken = (info.split(/\s+/)[0] || '').toLowerCase();
  if (langToken === 'html' || langToken === 'htm') {
    return 'index.html';
  }
  if (langToken === 'css') {
    return hasReactContext ? 'src/styles.css' : 'styles.css';
  }
  if (langToken === 'tsx' || langToken === 'jsx') {
    return 'src/App.tsx';
  }
  if (
    langToken === 'javascript' ||
    langToken === 'js' ||
    langToken === 'typescript' ||
    langToken === 'ts' ||
    langToken === 'mjs'
  ) {
    if (
      /from\s+['"]react['"]|export\s+default\s+function\s+[A-Z]|<[A-Z][A-Za-z0-9]*[\s/>]/m.test(
        code
      ) ||
      hasReactContext
    ) {
      return 'src/App.tsx';
    }
    return 'app.js';
  }
  if (langToken === 'json') {
    if (/"dependencies"\s*:|"devDependencies"\s*:/i.test(code)) {
      return 'package.json';
    }
  }
  return null;
}

export function parseModelFileOutput(
  rawText: string,
  fallbackFiles?: VirtualFiles
): ParsedModelOutput {
  const cleaned = stripThinkingBlocks(rawText || '');
  const rawOutputEmpty = cleaned.length === 0;

  const summaryMatch = cleaned.match(/<summary>([\s\S]*?)<\/summary>/i);
  const summary = summaryMatch ? summaryMatch[1].trim() : '';
  const bodyForFiles = cleaned.replace(/<summary>[\s\S]*?<\/summary>/gi, '').trim();

  const normalizedBase: VirtualFiles = {};
  for (const [k, v] of Object.entries(fallbackFiles || {})) {
    const norm = normalizeVirtualPath(k);
    if (norm) normalizedBase[norm] = v;
  }

  const deletedSet = new Set<string>();
  const deleteRegex = /<delete_file\s+path=["']([^"']+)["']\s*(?:\/>|>\s*<\/delete_file>)/gi;
  let delMatch: RegExpExecArray | null;
  while ((delMatch = deleteRegex.exec(bodyForFiles)) !== null) {
    const norm = normalizeVirtualPath(delMatch[1]);
    if (norm) deletedSet.add(norm);
  }

  const returnedFiles: VirtualFiles = {};
  const truncatedFiles: VirtualFiles = {};
  const patchErrors: string[] = [];
  let hasUnclosedBlock = false;

  // 0. Surgical local patch format: <edit_file path="..."> <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE </edit_file>
  const editOpenRegex = /<edit_file\s+path=["']([^"']+)["']\s*>/gi;
  const editTags: Array<{ path: string; tagStart: number; contentStart: number }> = [];
  let editMatch: RegExpExecArray | null;
  while ((editMatch = editOpenRegex.exec(bodyForFiles)) !== null) {
    const norm = normalizeVirtualPath(editMatch[1]);
    if (!norm) continue;
    editTags.push({
      path: norm,
      tagStart: editMatch.index,
      contentStart: editMatch.index + editMatch[0].length,
    });
  }

  if (editTags.length > 0) {
    for (let i = 0; i < editTags.length; i++) {
      const current = editTags[i];
      const nextStart = i + 1 < editTags.length ? editTags[i + 1].tagStart : bodyForFiles.length;
      const segment = bodyForFiles.slice(current.contentStart, nextStart);
      const closeIdx = segment.search(/<\/edit_file>/i);
      if (closeIdx === -1) {
        hasUnclosedBlock = true;
        patchErrors.push(`${current.path} 的 <edit_file> 补丁块未正确闭合 </edit_file>`);
        continue;
      }
      const patchBody = segment.slice(0, closeIdx);
      let workingContent =
        returnedFiles[current.path] !== undefined
          ? returnedFiles[current.path]
          : normalizedBase[current.path];

      if (workingContent === undefined) {
        patchErrors.push(`局部补丁目标文件 ${current.path} 不存在，新增文件请使用 <file path="${current.path}">`);
        continue;
      }

      const hunkRegex =
        /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/g;
      const hunks = Array.from(patchBody.matchAll(hunkRegex));
      if (hunks.length === 0) {
        patchErrors.push(`${current.path} 的 <edit_file> 未包含有效的 SEARCH/REPLACE 块`);
        continue;
      }

      let appliedAny = false;
      for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
        const searchText = hunks[hIdx][1];
        const replaceText = hunks[hIdx][2];
        const normWorking = workingContent.replace(/\r\n/g, '\n');
        const normSearch = searchText.replace(/\r\n/g, '\n');
        const normReplace = replaceText.replace(/\r\n/g, '\n');

        const exactIdx = normWorking.indexOf(normSearch);
        if (exactIdx !== -1) {
          workingContent =
            normWorking.slice(0, exactIdx) +
            normReplace +
            normWorking.slice(exactIdx + normSearch.length);
          appliedAny = true;
        } else {
          // Whitespace-tolerant line-based fallback for minor indentation drift
          const trimmedSearch = normSearch.trim();
          const trimmedIdx = trimmedSearch ? normWorking.indexOf(trimmedSearch) : -1;
          if (trimmedIdx !== -1) {
            workingContent =
              normWorking.slice(0, trimmedIdx) +
              normReplace.trim() +
              normWorking.slice(trimmedIdx + trimmedSearch.length);
            appliedAny = true;
          } else {
            patchErrors.push(
              `${current.path} 第 ${hIdx + 1} 个局部补丁未匹配到源码片段（请核对上下文或改用完整 <file> 输出）`
            );
          }
        }
      }

      if (appliedAny) {
        returnedFiles[current.path] = workingContent;
        deletedSet.delete(current.path);
      }
    }
  }

  // 1. Primary format: <file path="...">...</file>
  const openTagRegex = /<file\s+path=["']([^"']+)["']\s*>/gi;
  const openTags: Array<{ path: string; tagStart: number; contentStart: number }> = [];
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = openTagRegex.exec(bodyForFiles)) !== null) {
    const norm = normalizeVirtualPath(tagMatch[1]);
    if (!norm) continue;
    openTags.push({
      path: norm,
      tagStart: tagMatch.index,
      contentStart: tagMatch.index + tagMatch[0].length,
    });
  }

  if (openTags.length > 0) {
    for (let i = 0; i < openTags.length; i++) {
      const current = openTags[i];
      const nextTagStart =
        i + 1 < openTags.length ? openTags[i + 1].tagStart : bodyForFiles.length;
      const segment = bodyForFiles.slice(current.contentStart, nextTagStart);
      const closeIdx = segment.search(/<\/file>/i);
      if (closeIdx !== -1) {
        const code = unwrapSingleMarkdownFence(segment.slice(0, closeIdx));
        returnedFiles[current.path] = code;
        deletedSet.delete(current.path);
      } else {
        hasUnclosedBlock = true;
        const partial = segment.replace(/^\s*```[a-zA-Z0-9_./="': -]*\n/, '');
        truncatedFiles[current.path] = partial;
        deletedSet.delete(current.path);
      }
    }
  } else if (editTags.length === 0) {
    // 2. Fallback: Named code fences or classic unnamed code fences
    const fences = scanMarkdownFences(bodyForFiles);
    if (fences.length > 0) {
      const hasExplicitNamed = fences.some(
        (f) => extractExplicitPathFromFenceInfo(f.info) !== null
      );

      if (hasExplicitNamed) {
        for (const fence of fences) {
          const explicitPath = extractExplicitPathFromFenceInfo(fence.info);
          if (!fence.closed) {
            hasUnclosedBlock = true;
            if (explicitPath) {
              truncatedFiles[explicitPath] = fence.code;
              deletedSet.delete(explicitPath);
            }
            continue;
          }
          if (explicitPath) {
            returnedFiles[explicitPath] = fence.code.trim();
            deletedSet.delete(explicitPath);
          }
        }
      } else {
        const baseIsReact = Boolean(
          normalizedBase['src/App.tsx'] ||
            normalizedBase['src/App.jsx'] ||
            normalizedBase['src/main.tsx'] ||
            normalizedBase['src/main.jsx']
        );
        const outputHasTsx = fences.some((f) => {
          const lang = (f.info.split(/\s+/)[0] || '').toLowerCase();
          return lang === 'tsx' || lang === 'jsx';
        });
        const hasReactContext = baseIsReact || outputHasTsx;

        for (const fence of fences) {
          const inferredPath = inferPathFromClassicFence(fence.info, fence.code, hasReactContext);
          if (!fence.closed) {
            hasUnclosedBlock = true;
            if (inferredPath) {
              truncatedFiles[inferredPath] = fence.code;
              deletedSet.delete(inferredPath);
            }
            continue;
          }
          if (inferredPath && fence.code.trim().length > 0) {
            returnedFiles[inferredPath] = fence.code.trim();
            deletedSet.delete(inferredPath);
          }
        }
      }
    }
  }

  // Merge base files (excluding deleted), then overlay returned & truncated files
  const files: VirtualFiles = {};
  const inheritedFiles: string[] = [];

  for (const [path, content] of Object.entries(normalizedBase)) {
    if (deletedSet.has(path)) continue;
    files[path] = content;
    if (!(path in returnedFiles) && !(path in truncatedFiles)) {
      inheritedFiles.push(path);
    }
  }

  for (const [path, content] of Object.entries(returnedFiles)) {
    files[path] = content;
  }
  for (const [path, content] of Object.entries(truncatedFiles)) {
    files[path] = content;
  }

  // Split single monolithic HTML document containing inline <style> or executable <script>
  const hasModuleCode = Object.keys(files).some(
    (p) => /\.(?:tsx|ts|jsx|mjs)$/i.test(p) || p.startsWith('src/')
  );
  if (
    !hasModuleCode &&
    !hasUnclosedBlock &&
    returnedFiles['index.html'] &&
    (!files['styles.css'] || !files['app.js'])
  ) {
    let html = returnedFiles['index.html'];
    const styleMatches = Array.from(html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi));
    const scriptMatches = Array.from(
      html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)
    ).filter((m) => {
      const attrs = m[1] || '';
      // Never extract non-executable data/importmap scripts as JS source
      return !/\btype\s*=\s*["']?(?:importmap|application\/(?:ld\+)?json|speculationrules|text\/template)["']?/i.test(
        attrs
      );
    });

    const extractedCss = styleMatches.map((m) => m[1].trim()).filter(Boolean).join('\n\n');
    const extractedJs = scriptMatches.map((m) => m[2].trim()).filter(Boolean).join('\n\n');
    const isReactScript =
      /from\s+['"](?:react|react-dom(?:\/client)?|lucide-react)['"]|createRoot\s*\(|<[A-Z][A-Za-z0-9]*[\s/>]/.test(
        extractedJs
      );

    if (isReactScript && extractedJs) {
      if (extractedCss && !files['src/styles.css']) {
        files['src/styles.css'] = extractedCss;
        returnedFiles['src/styles.css'] = extractedCss;
      }
      const cssImport = files['src/styles.css'] ? "import './styles.css';\n" : '';
      files['src/main.tsx'] = `${cssImport}${extractedJs}`;
      returnedFiles['src/main.tsx'] = files['src/main.tsx'];
      // Strip inline styles, executable inline scripts, and manual importmap from HTML shell
      html = html
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(
          /<script(?![^>]*\bsrc=)[^>]*\btype\s*=\s*["']?importmap["']?[^>]*>[\s\S]*?<\/script>/gi,
          ''
        )
        .replace(/<script(?![^>]*\bsrc=)([^>]*)>[\s\S]*?<\/script>/gi, (full, attrs) =>
          /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|speculationrules|text\/template)["']?/i.test(
            attrs || ''
          )
            ? full
            : ''
        );
      if (!/src=["']\/?src\/main\.tsx["']/i.test(html)) {
        html = html.includes('</body>')
          ? html.replace('</body>', '  <script type="module" src="/src/main.tsx"></script>\n</body>')
          : `${html}\n<script type="module" src="/src/main.tsx"></script>`;
      }
      const cleanHtml = html.trim();
      files['index.html'] = cleanHtml;
      returnedFiles['index.html'] = cleanHtml;
    } else {
      if (!files['styles.css'] && extractedCss) {
        files['styles.css'] = extractedCss;
        returnedFiles['styles.css'] = extractedCss;
        html = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
      }
      if (!files['app.js'] && extractedJs) {
        files['app.js'] = extractedJs;
        returnedFiles['app.js'] = extractedJs;
        html = html.replace(/<script(?![^>]*\bsrc=)([^>]*)>[\s\S]*?<\/script>/gi, (full, attrs) =>
          /\btype\s*=\s*["']?(?:importmap|application\/(?:ld\+)?json|speculationrules|text\/template)["']?/i.test(
            attrs || ''
          )
            ? full
            : ''
        );
      }
      const cleanHtml = html.trim();
      files['index.html'] = cleanHtml;
      returnedFiles['index.html'] = cleanHtml;
    }
  }

  inheritedFiles.sort();
  const deletedFiles = Array.from(deletedSet).sort();

  return {
    files,
    returnedFiles,
    inheritedFiles,
    deletedFiles,
    patchErrors,
    summary,
    hasUnclosedBlock,
    rawOutputEmpty,
  };
}

function normalizeContentForDiff(content: string): string {
  return content.replace(/\r\n/g, '\n').trimEnd();
}

function countNormalizedLines(content: string): number {
  const norm = normalizeContentForDiff(content);
  if (norm.length === 0) return 0;
  return norm.split('\n').length;
}

export function computeFileChanges(
  baseFiles: VirtualFiles | undefined,
  candidateFiles: VirtualFiles
): { changed: boolean; entries: FileChangeEntry[] } {
  const normBase: VirtualFiles = {};
  for (const [k, v] of Object.entries(baseFiles || {})) {
    const norm = normalizeVirtualPath(k);
    if (norm) normBase[norm] = v ?? '';
  }

  const normCandidate: VirtualFiles = {};
  for (const [k, v] of Object.entries(candidateFiles || {})) {
    const norm = normalizeVirtualPath(k);
    if (norm) normCandidate[norm] = v ?? '';
  }

  const allPaths = Array.from(
    new Set([...Object.keys(normBase), ...Object.keys(normCandidate)])
  ).sort();

  const entries: FileChangeEntry[] = [];
  for (const path of allPaths) {
    const inBase = Object.prototype.hasOwnProperty.call(normBase, path);
    const inCand = Object.prototype.hasOwnProperty.call(normCandidate, path);

    if (!inBase && inCand) {
      entries.push({
        path,
        kind: 'added',
        beforeLines: 0,
        afterLines: countNormalizedLines(normCandidate[path]),
      });
    } else if (inBase && !inCand) {
      entries.push({
        path,
        kind: 'deleted',
        beforeLines: countNormalizedLines(normBase[path]),
        afterLines: 0,
      });
    } else if (inBase && inCand) {
      const baseNorm = normalizeContentForDiff(normBase[path]);
      const candNorm = normalizeContentForDiff(normCandidate[path]);
      if (baseNorm !== candNorm) {
        entries.push({
          path,
          kind: 'modified',
          beforeLines: countNormalizedLines(normBase[path]),
          afterLines: countNormalizedLines(normCandidate[path]),
        });
      }
    }
  }

  return {
    changed: entries.length > 0,
    entries,
  };
}

function isFileMentionedInPrompt(path: string, promptLower: string): boolean {
  const pathLower = path.toLowerCase();
  if (promptLower.includes(pathLower)) return true;

  const baseName = pathLower.split('/').pop() || pathLower;
  if (baseName.length >= 4 && promptLower.includes(baseName)) return true;

  const stem = baseName.replace(/\.[a-z0-9]+$/i, '');
  if (stem.length >= 4 && stem !== 'index' && stem !== 'main' && stem !== 'styles') {
    if (promptLower.includes(stem)) return true;
  }

  if (
    pathLower === 'package.json' &&
    /(?:package\.json|依赖|安装包|npm|dependencies|lucide)/i.test(promptLower)
  ) {
    return true;
  }

  return false;
}

function scoreContextFilePriority(path: string, promptLower: string): {
  score: number;
  isUntouchedMetadata: boolean;
} {
  const mentioned = isFileMentionedInPrompt(path, promptLower);
  const isMetadata = METADATA_FILE_RE.test(path);
  if (isMetadata && !mentioned) {
    return { score: 5, isUntouchedMetadata: true };
  }

  let score = 40;
  if (mentioned) {
    score += 100;
  }

  const lower = path.toLowerCase();
  if (lower === 'atoms.runtime.json' || /^vite\.config\.(?:js|mjs|cjs|ts)$/i.test(lower)) {
    score += 90;
  } else if (/^(?:server\/(?:index|main|app)|src\/server|backend\/(?:server|main)|server)\.(?:mjs|cjs|js|py|go)$/i.test(lower)) {
    score += 88;
  } else if (lower.startsWith('server/') || lower.startsWith('backend/')) {
    score += 84;
  } else if (lower === 'public/index.html') {
    score += 82;
  } else if (/^(?:src\/)?app\.(?:vue|svelte|tsx|jsx|ts|js)$/i.test(lower)) {
    score += 80;
  } else if (lower.endsWith('.vue') || lower.endsWith('.svelte') || lower.endsWith('.py') || lower.endsWith('.go')) {
    score += 72;
  } else if (/^src\/components\//i.test(lower)) {
    score += 68;
  } else if (/^src\/(?:hooks|utils|lib|pages|store|state)\//i.test(lower)) {
    score += 60;
  } else if (/^(?:src\/)?styles\.css$/i.test(lower) || lower.endsWith('.css')) {
    score += 52;
    if (/(?:样式|配色|颜色|主题|暗黑|排版|布局|字体|css|style|theme|ui)/i.test(promptLower)) {
      score += 20;
    }
  } else if (lower === 'index.html') {
    score += 48;
  } else if (/^(?:src\/)?(?:main|index)\.(?:tsx|jsx|ts|js)$/i.test(lower)) {
    score += 30;
  } else if (isMetadata) {
    score += 20;
  }

  return { score, isUntouchedMetadata: false };
}

function truncatePreservingHeadAndTail(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const marker = '\n/* ... [middle truncated to fit context budget; preserve untouched logic] ... */\n';
  const usable = Math.max(200, maxChars - marker.length);
  const headChars = Math.floor(usable * 0.7);
  const tailChars = usable - headChars;
  return `${content.slice(0, headChars)}${marker}${content.slice(content.length - tailChars)}`;
}

export function selectRelevantContextFiles(
  existingFiles: VirtualFiles,
  prompt: string,
  maxTotalChars = 48000
): SelectedContextFile[] {
  const MAX_KEY_FILE_CHARS = 32000;
  const promptLower = (prompt || '').toLowerCase();

  const normalizedEntries: Array<{
    path: string;
    content: string;
    score: number;
    isUntouchedMetadata: boolean;
  }> = [];

  for (const [rawPath, rawContent] of Object.entries(existingFiles || {})) {
    const path = normalizeVirtualPath(rawPath);
    if (!path) continue;
    const content = rawContent ?? '';
    const { score, isUntouchedMetadata } = scoreContextFilePriority(path, promptLower);
    normalizedEntries.push({ path, content, score, isUntouchedMetadata });
  }

  if (normalizedEntries.length === 0) return [];

  // Exclude untouched metadata files unless the project has only metadata files
  const nonMetadata = normalizedEntries.filter((item) => !item.isUntouchedMetadata);
  const candidates = (nonMetadata.length > 0 ? nonMetadata : normalizedEntries).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.path.localeCompare(b.path);
  });

  const selected: SelectedContextFile[] = [];
  let usedChars = 0;

  for (const item of candidates) {
    const remaining = maxTotalChars - usedChars;
    if (remaining <= 0) break;

    const perFileLimit = Math.min(MAX_KEY_FILE_CHARS, remaining);
    if (item.content.length <= perFileLimit) {
      selected.push({
        path: item.path,
        content: item.content,
        truncated: false,
      });
      usedChars += item.content.length;
    } else if (perFileLimit >= 800 || selected.length === 0) {
      const clipped = truncatePreservingHeadAndTail(item.content, perFileLimit);
      selected.push({
        path: item.path,
        content: clipped,
        truncated: true,
      });
      usedChars += clipped.length;
    }
  }

  return selected;
}
