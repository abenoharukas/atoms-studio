import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import * as acorn from 'acorn';
import {
  buildDirectPlan,
  buildMikeDispatchBrief,
  detectTargetStack,
  extractStreamingFiles,
  filterRelevantConnectors,
  parseGeneratedFiles,
  parseSseToken,
} from '../worker/agents.ts';
import { compileVirtualProject } from '../worker/compiler.ts';
import { computeFeishuSign } from '../worker/index.ts';
import { assembleRunnableHtml } from '../worker/runtime-bridge.ts';
import { verifyGeneratedApp } from '../worker/verifier.ts';
import { buildStandaloneExportHtml } from '../src/api.ts';

describe('SSE Token & Incremental Code Stream Parser', () => {
  it('extracts tokens from Workers AI and OpenAI SSE payloads', () => {
    assert.equal(parseSseToken('{"response":"<div class=\\"card\\">"}'), '<div class="card">');
    assert.equal(
      parseSseToken('{"choices":[{"delta":{"content":"const x = 1;"}}]}'),
      'const x = 1;'
    );
    assert.equal(parseSseToken('[DONE]'), '');
    assert.equal(parseSseToken('malformed-json'), '');
  });

  it('incrementally extracts open and completed files while stripping open <think> tags', () => {
    const thinkingChunk = '<think>Analyzing layout and color tokens...';
    const snap0 = extractStreamingFiles(thinkingChunk);
    assert.equal(Object.keys(snap0.files).length, 0);

    const partialHtmlChunk =
      '<think>Done</think>\n<file path="index.html">\n<header><h1>Amber Cafe</h1>';
    const snap1 = extractStreamingFiles(partialHtmlChunk);
    assert.equal(snap1.currentFile, 'index.html');
    assert.ok(snap1.files['index.html']?.includes('Amber Cafe'));
    assert.equal(snap1.completedFiles.length, 0);

    const partialCssChunk =
      partialHtmlChunk +
      '</header>\n</file>\n<file path="styles.css">\nbody { background: #FAF8F5; ';
    const snap2 = extractStreamingFiles(partialCssChunk);
    assert.equal(snap2.currentFile, 'styles.css');
    assert.deepEqual(snap2.completedFiles, ['index.html']);
    assert.ok(snap2.files['styles.css']?.includes('#FAF8F5'));
  });

  it('splits monolithic HTML fallback into index.html, styles.css, and app.js', () => {
    const monolithic = `\`\`\`html
<style>.box { color: teal; }</style>
<div class="box">Hello</div>
<script>window.AtomsCloud.list('tasks');</script>
\`\`\``;
    const parsed = parseGeneratedFiles(monolithic);
    assert.ok(parsed.files['index.html'].includes('<div class="box">Hello</div>'));
    assert.ok(parsed.files['styles.css'].includes('.box { color: teal; }'));
    assert.ok(parsed.files['app.js'].includes("AtomsCloud.list('tasks')"));
  });

  it('builds instant direct plan when Team Mode is turned off and normalizes empty blueprints safely', () => {
    const plan = buildDirectPlan({
      prompt: '请帮我做一个极简番茄钟应用',
      isIteration: false,
      preferredModel: '@cf/qwen/qwen2.5-coder-32b-instruct',
    });
    assert.equal(plan.projectTitle, '极简番茄钟应用');
    assert.ok(plan.blueprint.filePlan.length >= 3);

    // Defensive check against manual-save empty blueprint_json "{}"
    const emptyBpPlan = buildDirectPlan({
      prompt: '增加筛选标签',
      isIteration: true,
      existingBlueprint: {} as never,
      preferredModel: '@cf/qwen/qwen2.5-coder-32b-instruct',
    });
    assert.ok(Array.isArray(emptyBpPlan.blueprint.coreFeatures));
    assert.ok(emptyBpPlan.blueprint.coreFeatures.length > 0);
  });
});

describe('Feishu Bot Webhook Signature & Runtime Sandbox Injection', () => {
  it('computes official Feishu HmacSHA256 base64 signature accurately', async () => {
    const ts = '1735459200';
    const secret = 'feishu_test_secret_key';
    const actual = await computeFeishuSign(ts, secret);
    const expected = createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
    assert.equal(actual, expected);
  });

  it('injects AtomsCloud, Studio inspect bridge, and active connectors into runnable HTML', () => {
    const html = assembleRunnableHtml(
      {
        'index.html': '<!DOCTYPE html><html><head><title>Store</title></head><body><main id="root">Ready</main></body>\n</html>',
        'styles.css': '#root { padding: 12px; }',
        'app.js': "const money = (n) => '$' + n; console.log(money(59));",
      },
      {
        projectId: 'proj_test_1',
        projectTitle: 'Test App',
        versionNum: 1,
        mode: 'studio',
        workspaceId: 'ws_unit',
        connectors: [
          {
            providerId: 'stripe',
            enabled: true,
            config: { mode: 'sandbox', merchantName: 'Atoms Cafe' },
            updatedAt: '2026-12-29T00:00:00Z',
          },
          {
            providerId: 'webhook',
            enabled: true,
            config: { webhookUrl: 'http://127.0.0.1:8787/api/webhook-sink/ws_unit' },
            updatedAt: '2026-12-29T00:00:00Z',
          },
        ],
      }
    );

    assert.ok(html.includes('window.AtomsCloud'));
    assert.ok(html.includes('ATOMS_INSPECT_TOGGLE'));
    assert.ok(html.includes('window.AtomsStripe'));
    assert.ok(html.includes('window.AtomsWebhook'));

    const scriptBlocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptBlocks.length >= 3, 'Expected injected runtime bridge script blocks');
    for (const [, code] of scriptBlocks) {
      if (!code.trim()) continue;
      assert.doesNotThrow(() => {
        acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
      }, 'Every injected runtime bridge <script> block must parse cleanly as valid JS');
    }
  });

  it('exports full HTML documents cleanly without nesting DOCTYPE and includes offline connector polyfills', () => {
    const exported = buildStandaloneExportHtml('Amber Cafe', {
      'index.html': '<!DOCTYPE html><html><head><link rel="stylesheet" href="./styles.css"></head><body><main>Amber</main><script src="app.js"></script></body></html>',
      'styles.css': 'main { color: #b45309; }',
      'app.js': 'window.AtomsWebhook.notify("test");',
    });

    assert.equal((exported.match(/<!DOCTYPE html>/gi) || []).length, 1);
    assert.ok(!exported.includes('href="./styles.css"'));
    assert.ok(!exported.includes('src="app.js"'));
    assert.ok(exported.includes('window.AtomsCloud'));
    assert.ok(exported.includes('window.AtomsStripe'));
    assert.ok(exported.includes('window.AtomsWebhook'));
  });
});

describe('AST Syntax, DOM Contract Verifier & Multi-Agent Handoff', () => {
  it('passes valid interactive HTML/CSS/JS with matched DOM IDs and AtomsCloud persistence', () => {
    const report = verifyGeneratedApp(
      {
        'index.html':
          '<main id="app-root"><input id="task-input" placeholder="输入任务" /><button id="add-btn">添加</button><ul id="task-list"></ul></main>',
        'styles.css': 'body { margin: 0; background: #faf8f5; } #app-root { padding: 20px; }',
        'app.js': `
          async function init() {
            const list = await window.AtomsCloud.list('tasks');
            document.getElementById('add-btn')?.addEventListener('click', async () => {
              const val = document.getElementById('task-input')?.value || '';
              await window.AtomsCloud.set('tasks', 't1', { title: val });
            });
          }
          init();
        `,
      },
      {
        requirePersistence: true,
        domContracts: [{ id: 'app-root', tag: 'main', purpose: '主容器' }],
      }
    );

    assert.equal(report.passed, true);
    assert.equal(report.blockingErrors.length, 0);
    assert.equal(report.metrics.jsSyntaxOk, true);
    assert.equal(report.metrics.matchedDomIds, 2);
    assert.equal(report.metrics.atomsCloudBound, true);
  });

  it('catches real JavaScript AST syntax errors and unguarded missing DOM IDs', () => {
    const brokenSyntax = verifyGeneratedApp({
      'index.html': '<main><button id="save-btn">保存</button></main>',
      'styles.css': 'main { padding: 16px; }',
      'app.js': 'function broken( { console.log("unclosed"); }',
    });
    assert.equal(brokenSyntax.passed, false);
    assert.equal(brokenSyntax.metrics.jsSyntaxOk, false);
    assert.ok(brokenSyntax.blockingErrors.some((e) => e.includes('语法错误')));

    const danglingDom = verifyGeneratedApp({
      'index.html': '<main class="wrap"><button class="btn id=real-btn">提交</button></main>',
      'styles.css': '.wrap { display: flex; }',
      'app.js': `document.getElementById('non-existent-btn').addEventListener('click', () => {});`,
    });
    assert.equal(danglingDom.passed, false);
    assert.deepEqual(danglingDom.metrics.unguardedMissingIds, ['non-existent-btn']);
    // Quote-drop typo on real-btn was also sanitized
    assert.ok(danglingDom.sanitizedFiles['index.html'].includes('class="btn" id="real-btn"'));

    const varAssignedMissing = verifyGeneratedApp({
      'index.html': '<main><div id="progress-track"></div><button id="add-btn">+250ml</button></main>',
      'styles.css': '#progress-track { height: 10px; }',
      'app.js': `
        const progressFill = document.getElementById('progress-fill');
        document.getElementById('add-btn')?.addEventListener('click', () => {
          progressFill.style.width = '50%';
        });
      `,
    });
    assert.equal(varAssignedMissing.passed, false);
    assert.deepEqual(varAssignedMissing.metrics.unguardedMissingIds, ['progress-fill']);
  });

  it('compiles modern React 19 JSX/TSX + ES6 multi-file modules and flags missing local imports', () => {
    const reactAppFiles = {
      'package.json': JSON.stringify({
        name: 'todo-react',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'lucide-react': '^1.0.0' },
      }),
      'index.html':
        '<!DOCTYPE html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
      'src/styles.css': '.todo-shell { padding: 24px; } .overlay { display: flex; }',
      'src/components/FilterBar.tsx': `
        import React from 'react';
        export type FilterType = 'all' | 'active' | 'completed';
        export function FilterBar({ current, onChange }: { current: FilterType; onChange: (f: FilterType) => void }) {
          return (
            <div className="filters">
              {(['all', 'active', 'completed'] as const).map((f) => (
                <button key={f} onClick={() => onChange(f)}>{f === current ? '[' + f + ']' : f}</button>
              ))}
            </div>
          );
        }
      `,
      'src/App.tsx': `
        import { useState, useEffect } from 'react';
        import { Plus, Trash2 } from 'lucide-react';
        import { FilterBar, type FilterType } from './components/FilterBar';

        export default function App() {
          const [todos, setTodos] = useState<Array<{ id: string; title: string; completed: boolean }>>([]);
          const [filter, setFilter] = useState<FilterType>('all');
          useEffect(() => {
            (window as any).AtomsCloud?.list('todos').then((rows: any[]) => {
              setTodos(rows.map((r) => r.value));
            });
          }, []);
          return (
            <main className="todo-shell">
              <FilterBar current={filter} onChange={setFilter} />
              <button onClick={() => (window as any).AtomsCloud?.set('todos', '1', { id: '1', title: 'Task', completed: false })}>
                <Plus size={16} /> Add <Trash2 size={14} />
              </button>
            </main>
          );
        }
      `,
      'src/main.tsx': `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import App from './App';
        import './styles.css';
        createRoot(document.getElementById('root')!).render(<App />);
      `,
    };

    const compiled = compileVirtualProject(reactAppFiles);
    assert.equal(compiled.ok, true);
    assert.equal(compiled.mode, 'module');
    assert.equal(compiled.usesReact, true);
    assert.equal(compiled.entryPath, 'src/main.tsx');
    assert.doesNotThrow(() => {
      acorn.parse(compiled.bundledScript, { ecmaVersion: 'latest', sourceType: 'script' });
    });

    const report = verifyGeneratedApp(reactAppFiles, { requirePersistence: true });
    assert.equal(report.passed, true, `Unexpected blocking errors: ${report.blockingErrors.join('; ')}`);
    assert.equal(report.metrics.usesReact, true);
    assert.equal(report.metrics.atomsCloudBound, true);

    const runnableHtml = assembleRunnableHtml(reactAppFiles, {
      projectId: 'proj_react_1',
      projectTitle: 'React Todo',
      versionNum: 1,
      mode: 'studio',
      apiOrigin: 'https://atoms-studio.lumixraku.workers.dev',
    });
    assert.ok(runnableHtml.includes('atoms-react-runtime.js'));
    assert.ok(runnableHtml.includes('[hidden] { display: none !important; }'));

    // Missing local relative import + broken CSS braces must fail verification
    const brokenModuleAndCss = verifyGeneratedApp({
      'index.html': '<div id="root"></div>',
      'src/styles.css': '.card { color: #111; ',
      'src/App.tsx': `import { Missing } from './components/DoesNotExist';\nexport default function App() { return <button onClick={() => {}}>{String(Missing)}</button>; }`,
    });
    assert.equal(brokenModuleAndCss.passed, false);
    assert.equal(brokenModuleAndCss.metrics.cssBalanced, false);
    assert.ok(brokenModuleAndCss.blockingErrors.some((e) => e.includes('DoesNotExist')));
    assert.ok(brokenModuleAndCss.blockingErrors.some((e) => e.includes('花括号未闭合')));
  });

  it('detects React stack requests and suppresses external connectors on utility/no-service prompts', () => {
    assert.equal(
      detectTargetStack({
        prompt: '请使用 React 生成一个可直接运行的 2048 小游戏',
        isIteration: false,
      }),
      'react'
    );
    assert.equal(
      detectTargetStack({
        prompt: '请用纯原生 HTML 和 JS 写一个计时器，不要 React',
        isIteration: false,
      }),
      'vanilla'
    );
    const mockConns = [
      { providerId: 'stripe' as const, enabled: true, config: {}, updatedAt: '' },
      { providerId: 'webhook' as const, enabled: true, config: {}, updatedAt: '' },
    ];
    assert.equal(
      filterRelevantConnectors('仅做待办，不接入支付、外部通知或广告。', mockConns).length,
      0
    );
    assert.equal(filterRelevantConnectors('做一个 2048 小游戏', mockConns).length, 0);
    assert.equal(filterRelevantConnectors('做一个精品咖啡点单支付独立站', mockConns).length, 2);
  });

  it('generates grounded Mike multi-agent dispatch brief referencing Emma, Bob, and Alex', () => {
    const dispatch = buildMikeDispatchBrief({
      prompt: '做一个门店美甲预约排班系统',
      isIteration: false,
      raceMode: true,
    });
    assert.ok(dispatch.content.includes('@Emma'));
    assert.ok(dispatch.content.includes('@Bob'));
    assert.ok(dispatch.content.includes('@Alex'));
    assert.equal(dispatch.steps.length, 3);
  });
});
