import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildDirectPlan,
  extractStreamingFiles,
  parseGeneratedFiles,
  parseSseToken,
} from '../worker/agents.ts';
import { computeFeishuSign } from '../worker/index.ts';
import { assembleRunnableHtml } from '../worker/runtime-bridge.ts';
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

  it('builds instant direct plan when Team Mode is turned off', () => {
    const plan = buildDirectPlan({
      prompt: '请帮我做一个极简番茄钟应用',
      isIteration: false,
      preferredModel: '@cf/qwen/qwen2.5-coder-32b-instruct',
    });
    assert.equal(plan.projectTitle, '极简番茄钟应用');
    assert.equal(plan.blueprint.filePlan.length, 3);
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
        'index.html': '<main id="root">Ready</main>',
        'styles.css': '#root { padding: 12px; }',
        'app.js': 'console.log("booted");',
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
