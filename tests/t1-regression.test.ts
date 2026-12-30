import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as acorn from 'acorn';
import { fetchProjectDetail, streamAgentRun } from '../src/api.ts';
import type { StreamEvent } from '../src/types.ts';
import { extractStreamingFiles, parseGeneratedFiles } from '../worker/agents.ts';
import { compileVirtualProject } from '../worker/compiler.ts';
import { parseModelFileOutput } from '../worker/file-diff.ts';
import { parseProjectRuntimeConfig } from '../shared/runtime-config.ts';
import { detectProjectStackProfile } from '../worker/agents.ts';
import { assembleRunnableHtml, wrapSandboxPreviewHtml } from '../worker/runtime-bridge.ts';
import { hasSandboxFrontendProject } from '../worker/sandbox-client.ts';
import { verifyGeneratedApp } from '../worker/verifier.ts';
import {
  DEAD_BUTTON_TRAP_FILES,
  diffVirtualFiles,
  encodeSseStream,
  GAME_2048_BROKEN_OVERLAY_FILES,
  GAME_2048_WORKING_REACT_FILES,
  MOCK_LLM_IDENTICAL_NOOP,
  MOCK_LLM_SINGLE_FILE_UPDATE,
  MOCK_LLM_SUMMARY_ONLY,
  MOCK_LLM_TRUNCATED_BLOCK,
  MOCK_SSE_MISSING_VERSION,
  MOCK_SSE_PREMATURE_END,
  MOCK_SSE_SAVED_AFTER_DISCONNECT,
  TODO_V1_CLASSIC_FILES,
  TODO_V1_REACT_FILES,
  TODO_V2_REACT_FILTER_FILES,
  TODO_V3_REACT_COUNTS_FILES,
} from './browser/fixtures.ts';

function assertAllInlineScriptsParse(html: string, label: string): void {
  const scriptBlocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptBlocks.length >= 2, `${label}: expected assembled <script> blocks`);
  for (const [, code] of scriptBlocks) {
    if (!code.trim()) continue;
    assert.doesNotThrow(() => {
      acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
    }, `${label}: inline script block must parse as valid JS`);
  }
}

describe('T1 · Deterministic Mock LLM Output Regression (parseGeneratedFiles & extractStreamingFiles)', () => {
  it('detects summary-only output emits zero files and produces zero diff against V1', () => {
    const streamSnap = extractStreamingFiles(MOCK_LLM_SUMMARY_ONLY);
    assert.equal(Object.keys(streamSnap.files).length, 0);
    assert.deepEqual(streamSnap.completedFiles, []);

    const parsed = parseGeneratedFiles(MOCK_LLM_SUMMARY_ONLY, TODO_V1_REACT_FILES);
    assert.equal(parsed.summary, '已完成筛选功能');

    const diff = diffVirtualFiles(TODO_V1_REACT_FILES, parsed.files);
    assert.deepEqual(diff, { added: [], modified: [], deleted: [] });
  });

  it('detects truncated unclosed <file> block as incomplete and uncompilable', () => {
    const streamSnap = extractStreamingFiles(MOCK_LLM_TRUNCATED_BLOCK, TODO_V1_REACT_FILES);
    assert.equal(streamSnap.currentFile, 'src/App.tsx');
    assert.equal(streamSnap.completedFiles.includes('src/App.tsx'), false);
    assert.ok(streamSnap.files['src/App.tsx']?.includes('useState(0)'));

    // Compiling the truncated partial snapshot MUST fail syntax check
    const partialCompile = compileVirtualProject(streamSnap.files);
    assert.equal(partialCompile.ok, false);
    assert.ok(partialCompile.errors.some((e) => e.includes('src/App.tsx')));

    // Parsing the truncated response MUST NOT silently produce a valid modified V2
    const parsed = parseGeneratedFiles(MOCK_LLM_TRUNCATED_BLOCK, TODO_V1_REACT_FILES);
    const diff = diffVirtualFiles(TODO_V1_REACT_FILES, parsed.files);
    const hasDiff =
      diff.added.length > 0 || diff.modified.length > 0 || diff.deleted.length > 0;
    if (hasDiff) {
      const compiledParsed = compileVirtualProject(parsed.files);
      assert.equal(compiledParsed.ok, false, 'Truncated file diff must fail compilation');
    } else {
      assert.deepEqual(diff, { added: [], modified: [], deleted: [] });
    }
  });

  it('applies valid single-file partial update while preserving all existing V1 files', () => {
    const streamSnap = extractStreamingFiles(MOCK_LLM_SINGLE_FILE_UPDATE, TODO_V1_REACT_FILES);
    assert.equal(streamSnap.currentFile, 'src/components/FilterBar.tsx');
    assert.deepEqual(streamSnap.completedFiles, ['src/components/FilterBar.tsx']);

    const parsed = parseGeneratedFiles(MOCK_LLM_SINGLE_FILE_UPDATE, TODO_V1_REACT_FILES);
    assert.ok(parsed.summary.includes('FilterBar'));
    assert.ok(parsed.files['src/components/FilterBar.tsx']?.includes('export function FilterBar'));

    const diff = diffVirtualFiles(TODO_V1_REACT_FILES, parsed.files);
    assert.deepEqual(diff, {
      added: ['src/components/FilterBar.tsx'],
      modified: [],
      deleted: [],
    });

    // Unrelated V1 files must remain untouched
    assert.equal(parsed.files['src/App.tsx'], TODO_V1_REACT_FILES['src/App.tsx']);
    assert.equal(
      parsed.files['src/components/TodoList.tsx'],
      TODO_V1_REACT_FILES['src/components/TodoList.tsx']
    );
    assert.equal(parsed.files['src/main.tsx'], TODO_V1_REACT_FILES['src/main.tsx']);

    const compiled = compileVirtualProject(parsed.files);
    assert.equal(compiled.ok, true, `Unexpected compile errors: ${compiled.errors.join('; ')}`);
  });

  it('detects identical no-op output as zero effective change vs V1', () => {
    const streamSnap = extractStreamingFiles(MOCK_LLM_IDENTICAL_NOOP, TODO_V1_REACT_FILES);
    assert.deepEqual(streamSnap.completedFiles, ['src/App.tsx']);

    const parsed = parseGeneratedFiles(MOCK_LLM_IDENTICAL_NOOP, TODO_V1_REACT_FILES);
    assert.equal(parsed.summary, '代码保持不变。');

    const diff = diffVirtualFiles(TODO_V1_REACT_FILES, parsed.files);
    assert.deepEqual(diff, { added: [], modified: [], deleted: [] });
  });
});

describe('T1 & T2 · Deterministic Mock SSE Streams (streamAgentRun)', () => {
  it('handles premature SSE stream close without terminal event (sawTerminal = false)', async () => {
    const originalFetch = globalThis.fetch;
    const events: StreamEvent[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/runs') && (init?.method || 'GET').toUpperCase() === 'POST') {
        return new Response(encodeSseStream(MOCK_SSE_PREMATURE_END), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.includes('/runs/')) {
        return new Response(
          JSON.stringify({
            run: {
              id: 'run_premature_1',
              projectId: 'proj_sse_test',
              status: 'running',
              stage: 'alex',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }) as typeof globalThis.fetch;

    try {
      const res = await streamAgentRun({
        projectId: 'proj_sse_test',
        prompt: '增加筛选标签',
        modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(res.sawTerminal, false);
      assert.deepEqual(
        events.map((e) => e.type),
        ['run_started', 'agent_stage']
      );
      assert.equal(
        events.some((e) => e.type === 'version_created' || e.type === 'run_completed'),
        false
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('captures run_completed stream that omitted version_created event', async () => {
    const originalFetch = globalThis.fetch;
    const events: StreamEvent[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/runs')) {
        return new Response(encodeSseStream(MOCK_SSE_MISSING_VERSION), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }) as typeof globalThis.fetch;

    try {
      const res = await streamAgentRun({
        projectId: 'proj_sse_test',
        prompt: '增加筛选标签',
        modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(res.sawTerminal, true);
      assert.deepEqual(
        events.map((e) => e.type),
        ['run_started', 'message_committed', 'run_completed']
      );
      assert.equal(
        events.some((e) => e.type === 'version_created'),
        false
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('recovers saved V2 version via server polling after SSE disconnects mid-stream', async () => {
    const originalFetch = globalThis.fetch;
    const events: StreamEvent[] = [];
    let pollCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || 'GET').toUpperCase();

      if (url.endsWith('/runs') && method === 'POST') {
        return new Response(encodeSseStream(MOCK_SSE_SAVED_AFTER_DISCONNECT.streamEvents), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.includes(`/runs/${MOCK_SSE_SAVED_AFTER_DISCONNECT.runId}`)) {
        pollCalls += 1;
        return new Response(
          JSON.stringify({
            run: MOCK_SSE_SAVED_AFTER_DISCONNECT.recoveredRun,
            version: MOCK_SSE_SAVED_AFTER_DISCONNECT.recoveredVersion,
            project: MOCK_SSE_SAVED_AFTER_DISCONNECT.recoveredDetail.project,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${MOCK_SSE_SAVED_AFTER_DISCONNECT.projectId}`)) {
        pollCalls += 1;
        return new Response(JSON.stringify(MOCK_SSE_SAVED_AFTER_DISCONNECT.recoveredDetail), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'Unexpected mock URL: ' + url }), {
        status: 404,
      });
    }) as typeof globalThis.fetch;

    try {
      const res = await streamAgentRun({
        projectId: MOCK_SSE_SAVED_AFTER_DISCONNECT.projectId,
        prompt: '增加全部、未完成、已完成筛选标签',
        modelId: '@cf/qwen/qwen2.5-coder-32b-instruct',
        onEvent: (ev) => events.push(ev),
      });

      assert.ok(events.some((e) => e.type === 'run_started'));
      assert.ok(events.some((e) => e.type === 'code_stream'));

      // If stream ended prematurely without emitting version_created, client polls server to recover V2
      const emittedVersion = events.find((e) => e.type === 'version_created');
      if (!emittedVersion) {
        assert.equal(res.sawTerminal, false);
        const detail = await fetchProjectDetail(MOCK_SSE_SAVED_AFTER_DISCONNECT.projectId);
        assert.equal(detail.project.activeVersionId, 'ver_todo_v2');
        const v2 = detail.versions.find((v) => v.id === 'ver_todo_v2');
        assert.ok(v2, 'Expected recovered V2 version from server polling');
        assert.equal(v2.versionNum, 2);
        assert.ok(v2.files['src/components/FilterBar.tsx']?.includes('export function FilterBar'));
      } else {
        assert.equal(emittedVersion.version.id, 'ver_todo_v2');
      }
      assert.ok(pollCalls >= 1, 'Expected at least one server recovery poll after SSE drop');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('T1 & T6 · Compile, Verify & Assemble Runnable HTML for All Fixtures', () => {
  const reactFixtures = [
    { name: 'TODO_V1_REACT_FILES', files: TODO_V1_REACT_FILES, requirePersistence: true },
    {
      name: 'TODO_V2_REACT_FILTER_FILES',
      files: TODO_V2_REACT_FILTER_FILES,
      requirePersistence: true,
    },
    {
      name: 'TODO_V3_REACT_COUNTS_FILES',
      files: TODO_V3_REACT_COUNTS_FILES,
      requirePersistence: true,
    },
    {
      name: 'GAME_2048_WORKING_REACT_FILES',
      files: GAME_2048_WORKING_REACT_FILES,
      requirePersistence: false,
    },
  ];

  for (const fx of reactFixtures) {
    it(`compiles, verifies, and assembles runnable HTML for ${fx.name}`, () => {
      const compiled = compileVirtualProject(fx.files);
      assert.equal(
        compiled.ok,
        true,
        `${fx.name} compile failed: ${compiled.errors.join('; ')}`
      );
      assert.equal(compiled.mode, 'module');
      assert.equal(compiled.usesReact, true);
      assert.equal(compiled.entryPath, 'src/main.tsx');
      assert.deepEqual(compiled.externalPackages, []);

      const report = verifyGeneratedApp(fx.files, {
        requirePersistence: fx.requirePersistence,
      });
      assert.equal(
        report.passed,
        true,
        `${fx.name} verification failed: ${report.blockingErrors.join('; ')}`
      );
      assert.equal(report.metrics.usesReact, true);
      if (fx.requirePersistence) {
        assert.equal(report.metrics.atomsCloudBound, true);
      }

      const html = assembleRunnableHtml(fx.files, {
        projectId: `proj_${fx.name.toLowerCase()}`,
        projectTitle: fx.name,
        versionNum: 1,
        mode: 'studio',
        apiOrigin: 'http://127.0.0.1:0',
      });
      assert.ok(html.includes('/vendor/atoms-react-runtime.js'));
      assert.ok(html.includes('window.AtomsCloud'));
      assertAllInlineScriptsParse(html, fx.name);
    });
  }

  it('compiles and assembles classic 3-file Todo fixture cleanly', () => {
    const compiled = compileVirtualProject(TODO_V1_CLASSIC_FILES);
    assert.equal(compiled.ok, true);
    assert.equal(compiled.mode, 'classic');
    assert.equal(compiled.usesReact, false);

    const report = verifyGeneratedApp(TODO_V1_CLASSIC_FILES, { requirePersistence: true });
    assert.equal(report.passed, true, report.blockingErrors.join('; '));

    const html = assembleRunnableHtml(TODO_V1_CLASSIC_FILES, {
      projectId: 'proj_todo_classic',
      projectTitle: 'Classic Todo',
      versionNum: 1,
      mode: 'studio',
    });
    assertAllInlineScriptsParse(html, 'TODO_V1_CLASSIC_FILES');
  });

  it('proves T4 trap fixtures pass naive static checks (requiring browser interactive checks)', () => {
    const broken2048 = verifyGeneratedApp(GAME_2048_BROKEN_OVERLAY_FILES, {
      requirePersistence: false,
    });
    assert.equal(
      broken2048.passed,
      true,
      'Broken overlay 2048 trap must pass static verifier so T4 browser check proves its value'
    );

    const deadBtn = verifyGeneratedApp(DEAD_BUTTON_TRAP_FILES, {
      requirePersistence: false,
    });
    assert.equal(
      deadBtn.passed,
      true,
      'Dead button trap must pass static verifier so T4 browser check proves its value'
    );
  });

  it('never leaks <script type="importmap"> into JS and lifts monolithic React HTML into src/main.tsx', () => {
    const raw = `<file path="index.html">
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>body { background: #faf8ef; }</style>
  <script type="importmap">{"imports": {"react": "https://esm.sh/react@19"}}</script>
</head>
<body>
  <div id="root"></div>
  <script type="module">
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    function App() { return <h1>Hello</h1>; }
    createRoot(document.getElementById('root')).render(<App />);
  </script>
</body>
</html>
</file>`;
    const parsed = parseModelFileOutput(raw);
    assert.equal(parsed.files['app.js'], undefined, 'Should not produce classic app.js for React');
    assert.ok(parsed.files['src/main.tsx'], 'Should extract inline React module to src/main.tsx');
    assert.ok(parsed.files['src/styles.css']?.includes('#faf8ef'));
    assert.equal(
      parsed.files['src/main.tsx'].includes('"imports"'),
      false,
      'Must never leak importmap JSON into JS/TSX source'
    );
    const compiled = compileVirtualProject(parsed.files);
    assert.equal(compiled.ok, true, compiled.errors.join('; '));
    assert.equal(compiled.usesReact, true);
  });

  it('strips stray </style> tags inside CSS so safeguard rules never leak into visible DOM', () => {
    const html = assembleRunnableHtml(
      {
        ...TODO_V1_REACT_FILES,
        'src/styles.css': 'body { color: #111; }\n</style>\n.card { padding: 12px; }',
      },
      {
        projectId: 'proj_css_escape',
        projectTitle: 'CSS Escape Test',
        versionNum: 1,
        mode: 'studio',
      }
    );
    const styleMatch = html.match(/<style id="__atoms_styles__">([\s\S]*?)<\/style>/i);
    assert.ok(styleMatch, 'Expected __atoms_styles__ block');
    assert.ok(
      styleMatch[1].includes('[hidden] { display: none !important; }'),
      'Safeguard CSS must remain inside __atoms_styles__ instead of leaking out'
    );
  });

  it('applies surgical <edit_file> SEARCH/REPLACE hunks cleanly and flags unmatched search targets', () => {
    const base = {
      'src/App.tsx': 'export default function App() {\n  const title = "V1 Todo";\n  return <h1>{title}</h1>;\n}\n',
      'src/styles.css': 'body { color: #111; }\n',
    };
    const patchOutput = `<edit_file path="src/App.tsx">
<<<<<<< SEARCH
  const title = "V1 Todo";
=======
  const title = "V2 Todo (Filtered)";
>>>>>>> REPLACE
</edit_file>
<summary>Updated title surgically</summary>`;

    const okParsed = parseModelFileOutput(patchOutput, base);
    assert.equal(okParsed.patchErrors.length, 0);
    assert.equal(okParsed.hasUnclosedBlock, false);
    assert.ok(okParsed.files['src/App.tsx'].includes('V2 Todo (Filtered)'));
    assert.deepEqual(okParsed.inheritedFiles, ['src/styles.css']);

    const badPatch = `<edit_file path="src/App.tsx">
<<<<<<< SEARCH
  const nonExistentLine = true;
=======
  const replaced = false;
>>>>>>> REPLACE
</edit_file>`;
    const badParsed = parseModelFileOutput(badPatch, base);
    assert.ok(badParsed.patchErrors.length > 0, 'Unmatched SEARCH target must report patchError');
  });

  it('verifies fullstack Node backend projects and wraps preview HTML with sandbox proxy bridge', () => {
    const fullstackFiles = {
      'src/server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') { res.end(JSON.stringify({ ok: true })); return; }
  res.end('ok');
}).listen(port, '127.0.0.1');`,
      'public/index.html': `<!DOCTYPE html><html><head><link rel="stylesheet" href="/styles.css"></head><body><button id="add" onclick="addTodo()">Add</button><script src="/app.js"></script></body></html>`,
      'public/styles.css': 'body { margin: 0; }',
      'public/app.js': 'function addTodo() { return fetch("/api/todos"); }',
    };
    const report = verifyGeneratedApp(fullstackFiles);
    assert.equal(report.passed, true, report.blockingErrors.join('; '));
    assert.ok(report.summaryBadges.includes('Node Backend OK'));

    const bridged = wrapSandboxPreviewHtml(fullstackFiles['public/index.html'], {
      projectId: 'proj_sbx_1',
      projectTitle: 'Fullstack Todo',
      apiOrigin: 'http://127.0.0.1:8787',
      workspaceId: 'ws_owner',
      sandboxPid: 12345,
      sandboxPort: 54321,
    });
    assert.ok(bridged.includes('__atoms_sandbox_bridge__'));
    assert.ok(bridged.includes('/api/projects/proj_sbx_1/sandbox/proxy/styles.css?workspaceId=ws_owner'));
    assert.ok(bridged.includes('/api/projects/proj_sbx_1/sandbox/proxy/app.js?workspaceId=ws_owner'));
  });

  it('detects multi-framework stacks without silently falling back Vue/Python/Go to React', () => {
    const vueNew = detectProjectStackProfile({
      prompt: '用 Vue 3 + Vite 写一个极简待办应用，带 Node 后端校验',
      isIteration: false,
    });
    assert.equal(vueNew.frontendFramework, 'vue');
    assert.equal(vueNew.backendRuntime, 'node');
    assert.equal(vueNew.usesViteSandbox, true);

    const pyNew = detectProjectStackProfile({
      prompt: '用 Python 后端写一个笔记接口，前端默认即可',
      isIteration: false,
    });
    assert.equal(pyNew.frontendFramework, 'react');
    assert.equal(pyNew.backendRuntime, 'python');

    const goNew = detectProjectStackProfile({
      prompt: '用 Go 语言写后端服务，提供商品库存接口',
      isIteration: false,
    });
    assert.equal(goNew.backendRuntime, 'go');

    const defaultNew = detectProjectStackProfile({
      prompt: '做一个番茄钟工具',
      isIteration: false,
    });
    assert.equal(defaultNew.frontendFramework, 'react');
    assert.equal(defaultNew.backendRuntime, 'none');

    const vueIter = detectProjectStackProfile({
      prompt: '增加筛选按钮',
      isIteration: true,
      existingFiles: {
        'src/App.vue': '<template><div>Hi</div></template>',
        'vite.config.js': 'export default {}',
      },
    });
    assert.equal(vueIter.frontendFramework, 'vue');
    assert.equal(vueIter.usesViteSandbox, true);
    assert.equal(
      hasSandboxFrontendProject({ 'src/App.vue': '<template></template>' }),
      true
    );

    // Cross-stack migration: Vue + Python -> React + Go MUST select target stack (React + Go), NOT old Vue/Python!
    const migrateVuePyToReactGo = detectProjectStackProfile({
      prompt: '把当前 Vue 3 + Python 应用重构迁移为 React + Vite 前端 + Go 后端，保留 D1 数据',
      isIteration: true,
      existingFiles: {
        'atoms.runtime.json': JSON.stringify({ version: 1, mode: 'fullstack', framework: 'vue', backend: { entry: 'server/main.py' } }),
        'src/App.vue': '<template><div>V1</div></template>',
        'server/main.py': 'print(1)',
      },
    });
    assert.equal(migrateVuePyToReactGo.frontendFramework, 'react');
    assert.equal(migrateVuePyToReactGo.backendRuntime, 'go');
    assert.equal(migrateVuePyToReactGo.usesViteSandbox, true);
  });

  it('parses shared runtime config identically for Go packages, workdir, custom scripts, and conflict diagnostics', () => {
    const goMulti = parseProjectRuntimeConfig({
      'go.mod': 'module demo\ngo 1.22\n',
      'server/main.go': 'package main',
      'server/message.go': 'package main',
    });
    assert.equal(goMulti.ok, true);
    assert.equal(goMulti.mode, 'unified');
    assert.equal(goMulti.backend?.command, 'go run ./server');
    assert.equal(goMulti.backend?.check?.command, 'go vet ./server');

    const appWorkdir = parseProjectRuntimeConfig({
      'atoms.runtime.json': JSON.stringify({
        version: 1,
        mode: 'fullstack',
        workdir: 'app',
        backend: { entry: 'cmd/api/main.go' },
      }),
      'app/package.json': JSON.stringify({
        name: 'app',
        dependencies: { vue: '^3.5.0' },
        devDependencies: { vite: '^6.0.0' },
        scripts: { dev: 'vite', build: 'vite build' },
      }),
      'app/go.mod': 'module app\ngo 1.22\n',
      'app/cmd/api/main.go': 'package main',
    });
    assert.equal(appWorkdir.ok, true);
    assert.equal(appWorkdir.workdir, 'app');
    assert.equal(appWorkdir.backend?.command, 'go run ./cmd/api');
    assert.equal(appWorkdir.build?.outDir, 'dist');

    const customNoVite = parseProjectRuntimeConfig({
      'atoms.runtime.json': JSON.stringify({
        version: 1,
        mode: 'frontend',
        frontend: { command: 'node dev-server.mjs', healthPath: '/' },
      }),
      'dev-server.mjs': 'console.log("hi")',
    });
    assert.equal(customNoVite.ok, true);
    assert.equal(customNoVite.viteBased, false);
    assert.equal(customNoVite.frontend?.command, 'node dev-server.mjs');
    assert.equal(customNoVite.build, null);

    const conflict = parseProjectRuntimeConfig({
      'package.json': JSON.stringify({ dependencies: { vue: '^3.5.0' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0',
      'package-lock.json': '{}',
    });
    assert.equal(conflict.ok, false);
    assert.ok(conflict.errors.some((e) => e.field === 'toolchain.packageManager'));

    const brokenJson = parseProjectRuntimeConfig({
      'atoms.runtime.json': '{bad json',
    });
    assert.equal(brokenJson.ok, false);
    assert.equal(brokenJson.errors[0]?.field, 'atoms.runtime.json');
  });
});
