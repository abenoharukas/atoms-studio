// Offline regression. Only the model response is scripted. Never call a remote model.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import worker from '../worker/index.ts';
import { localTestDb } from './local-test-db.mjs';
import {
  TODO_V1_REACT_FILES,
  TODO_V2_REACT_FILTER_FILES,
  TODO_V3_REACT_COUNTS_FILES,
} from './browser/fixtures.ts';

for (const teamMode of [true, false])
  test(
    'Agent /runs React V1-V3 and replay, teamMode=' + teamMode,
    async (t) => {
      const { DB, sql } = localTestDb(t);
      const origin = 'https://studio.test';
      let response,
        calls = 0,
        context = '';
      const env = {
        DB,
        AI: {
          async run(model, { messages }) {
            calls++;
            const role = messages[0].content;
            if (role.includes('产品经理 Emma。'))
              return {
                response: JSON.stringify({
                  projectTitle: '待办验收',
                  productGoal: '保存并筛选待办',
                  coreFeatures: ['添加', '筛选', '统计'],
                }),
              };
            if (role.includes('系统架构师 Bob。'))
              return {
                response: JSON.stringify({
                  cloudCollections: [
                    {
                      name: 'todos',
                      purpose: '待办',
                      sampleFields: ['title', 'completed'],
                    },
                  ],
                  filePlan: [
                    { path: 'src/App.tsx', responsibility: '待办清单' },
                  ],
                }),
              };
            context = messages.at(-1).content;
            return { response };
          },
        },
      };
      t.mock.method(globalThis, 'fetch', async () => {
        throw Error('External fetch disabled in offline test');
      });
      async function request(path, body) {
        const pending = [];
        const res = await worker.fetch(
          new Request(origin + '/api/projects' + path, {
            method: body ? 'POST' : 'GET',
            headers: {
              'Content-Type': 'application/json',
              'x-atoms-workspace': 'qa',
            },
            body: body ? JSON.stringify(body) : undefined,
          }),
          env,
          {
            waitUntil(p) {
              pending.push(p);
            },
          },
        );
        const text = await res.text();
        await Promise.all(pending);
        assert.ok(res.ok, text.slice(0, 200));
        return text;
      }
      const id = JSON.parse(
        await request('', { workspaceId: 'qa', title: '离线验收' }),
      ).project.id;
      const page = process.env.BROWSER_CHECK
        ? await openBrowser(t, origin, env)
        : null;
      const prompts = [
        '用 React 写一个持久化待办清单',
        '增加全部、未完成、已完成筛选',
        '每个筛选按钮显示对应的实时数量',
      ];
      const versions = [
        TODO_V1_REACT_FILES,
        TODO_V2_REACT_FILTER_FILES,
        TODO_V3_REACT_COUNTS_FILES,
      ];
      let prev = {};
      const seen = new Set();
      for (const [i, files] of versions.entries()) {
        const changes = Object.entries(files).filter(
          ([key, v]) => prev[key] !== v,
        );
        response =
          changes
            .map(([key, v]) => '<file path="' + key + '">\n' + v + '\n</file>')
            .join('\n') +
          '\n<summary>' +
          prompts[i] +
          '</summary>';
        const body = {
          prompt: prompts[i],
          idempotencyKey: 'qa-turn-' + i,
          teamMode,
          sandboxMode: false,
        };
        const turn = async () =>
          (await request('/' + id + '/runs', body))
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => JSON.parse(l.slice(6)));
        const events = await turn();
        if (teamMode)
          for (const agent of ['emma', 'bob'])
            assert.ok(
              events.some(
                (e) =>
                  e.type === 'message_committed' && e.message.agentId === agent,
              ),
              agent,
            );
        const version = events.find(
          (e) => e.type === 'version_created',
        )?.version;
        assert.ok(version, JSON.stringify(events.slice(-2)).slice(0, 500));
        if (i > 0) assert.match(context, /current_file path="src\/App.tsx"/);
        assert.equal(version.versionNum, i + 1);
        assert.ok(!seen.has(version.id));
        seen.add(version.id);
        const row = sql
          .prepare(
            'SELECT v.* FROM projects p JOIN versions v ON v.id=p.active_version_id WHERE p.id=?',
          )
          .get(id);
        assert.equal(row.id, version.id);
        const saved = JSON.parse(row.files_json);
        for (const [path, code] of Object.entries(files))
          assert.equal(saved[path]?.trim(), code.trim(), path);
        const before = calls;
        const replay = await turn();
        assert.equal(
          replay.find((e) => e.type === 'version_created')?.version.id,
          version.id,
        );
        assert.equal(calls, before);
        assert.equal(
          sql
            .prepare('SELECT count(*) n FROM versions WHERE project_id=?')
            .get(id).n,
          i + 1,
        );
        console.log(
          'V' + (i + 1),
          version.id,
          'changed',
          changes.map(([k]) => k),
          'replay OK',
        );
        if (page) await verifyPreview(page, origin, id, i);
        prev = files;
        if (i === 2) {
          const identical = await request('/' + id + '/runs', {
            ...body,
            idempotencyKey: 'qa-identical',
          });
          assert.match(identical, /run_no_change/);
          assert.equal(
            sql
              .prepare('SELECT count(*) n FROM versions WHERE project_id=?')
              .get(id).n,
            3,
          );
        }
      }
    },
  );

async function openBrowser(t, origin, env) {
  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CHROME_EXECUTABLE_PATH ||
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const vendor = readFileSync(
    new URL('../public/vendor/atoms-react-runtime.js', import.meta.url),
  );
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/host')
      return route.fulfill({
        contentType: 'text/html',
        body: '<iframe sandbox="allow-scripts allow-forms" width="1000" height="800"></iframe>',
      });
    if (url.pathname === '/vendor/atoms-react-runtime.js')
      return route.fulfill({
        contentType: 'application/javascript',
        body: vendor,
      });
    const res = await worker.fetch(
      new Request(url, {
        method: req.method(),
        headers: req.headers(),
        body: req.postDataBuffer(),
      }),
      env,
    );
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.from(await res.arrayBuffer()),
    });
  });
  await page.goto(origin + '/host');
  return page;
}
async function verifyPreview(page, origin, id, i) {
  const src =
    origin + '/api/projects/' + id + '/preview?workspaceId=qa&turn=' + i;
  const navigation = page.waitForEvent('framenavigated', {
    predicate: (f) => f.url() === src,
  });
  await page.locator('iframe').evaluate((el, url) => {
    el.src = url;
  }, src);
  await navigation;
  const frame = page.frameLocator('iframe');
  const sample = '跨版本验收';
  const title = frame.getByText(sample, { exact: true });
  if (i === 0) {
    await frame.locator('#todo-input').fill(sample);
    const persisted = page.waitForResponse(
      (res) =>
        res.url().includes('/api/cloud/') &&
        res.request().method() === 'PUT' &&
        res.ok(),
    );
    await frame.locator('#add-btn').click();
    await persisted;
    await title.waitFor();
  } else {
    await frame
      .locator(i === 1 ? '#filter-bar' : '[data-filter="all"]')
      .waitFor();
    await title.waitFor();
    await frame.locator('[data-filter="completed"]').click();
    await title.waitFor({ state: 'hidden' });
    await frame.locator('[data-filter="active"]').click();
    await title.waitFor();
    if (i === 2) {
      const all = frame.locator('[data-filter="all"]');
      assert.equal((await all.innerText()).trim(), '全部 (4)');
      const row = frame.locator('[data-testid="todo-item"]', {
        hasText: sample,
      });
      await row.locator('[data-testid="todo-toggle"]').click();
      await frame.getByText('已完成 (2)', { exact: true }).waitFor();
      await frame.locator('[data-filter="completed"]').click();
      await title.waitFor();
    }
  }
  console.log('Browser V' + (i + 1) + ' OK');
}

test('Agent /runs formal preview boot failure keeps draft & active version, next turn reads active version, and first-gen failure allows retry', async (t) => {
  const { DB, sql } = localTestDb(t);
  const origin = 'http://127.0.0.1:8787';

  const makeBackendApp = (marker) => ({
    'server/index.mjs': [
      'import http from "node:http";',
      `// ${marker}`,
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/health") {',
      '    res.writeHead(200, { "Content-Type": "application/json" });',
      '    res.end(JSON.stringify({ ok: true }));',
      '    return;',
      '  }',
      '  res.writeHead(200, { "Content-Type": "application/json" });',
      `  res.end(JSON.stringify({ marker: "${marker}" }));`,
      '});',
      'server.listen(Number(process.env.PORT || 3000));',
    ].join('\n'),
    'index.html': `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>${marker}</h1><button id="btn">Click</button><script src="app.js"></script></body></html>`,
    'styles.css': 'body { font-family: sans-serif; margin: 16px; }',
    'app.js': `document.getElementById('btn').addEventListener('click', () => fetch('/api/ping')); // ${marker}`,
  });

  let nextModelResponse = '';
  const capturedContexts = [];
  let failFormalPreviewBoot = false;
  const syncCalls = [];

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes('/sandboxes/') && init?.method === 'DELETE') {
      return Response.json({ ok: true });
    }
    if (urlStr.endsWith('/sync')) {
      const instanceId = decodeURIComponent(
        urlStr.split('/sandboxes/')[1].split('/')[0],
      );
      const payload = { ...JSON.parse(init.body), instanceId };
      syncCalls.push(payload);
      // Candidate test syncs use __cand_ or __test; formal preview uses __run_
      const isFormalPreview = instanceId.includes('__run_');
      if (isFormalPreview && failFormalPreviewBoot) {
        return Response.json(
          { ok: false, stage: 'boot', error: 'simulated formal preview boot failure' },
          { status: 422 },
        );
      }
      return Response.json({ ok: true, stage: 'running', pid: 101, port: 4100 });
    }
    if (urlStr.endsWith('/verify-browser')) {
      return Response.json({ ok: true, executed: true, passed: true });
    }
    return Response.json({ ok: true });
  });

  const env = {
    DB,
    SANDBOX_DAEMON_URL: 'http://127.0.0.1:8788',
    SANDBOX_DAEMON_TOKEN: 'test',
    AI: {
      async run(_model, { messages }) {
        capturedContexts.push(messages.at(-1).content);
        return { response: nextModelResponse };
      },
    },
  };

  async function runTurn(projectId, prompt, idempotencyKey) {
    const pending = [];
    const res = await worker.fetch(
      new Request(origin + '/api/projects/' + projectId + '/runs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-atoms-workspace': 'qa',
        },
        body: JSON.stringify({
          prompt,
          idempotencyKey,
          teamMode: false,
          sandboxMode: true,
        }),
      }),
      env,
      {
        waitUntil(p) {
          pending.push(p);
        },
      },
    );
    const text = await res.text();
    await Promise.all(pending);
    assert.ok(res.ok, text.slice(0, 300));
    return text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)));
  }

  function formatFilesXml(files, summary) {
    return (
      Object.entries(files)
        .map(([k, v]) => `<file path="${k}">\n${v}\n</file>`)
        .join('\n') + `\n<summary>${summary}</summary>`
    );
  }

  // Create fresh project
  const createRes = await worker.fetch(
    new Request(origin + '/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-atoms-workspace': 'qa' },
      body: JSON.stringify({ workspaceId: 'qa', title: 'Formal Preview Failure Test' }),
    }),
    env,
  );
  const projectId = (await createRes.json()).project.id;

  // 1) First generation fails formal preview boot -> no version_created/run_completed, active stays null, status resets to ready (allows retry)
  failFormalPreviewBoot = true;
  nextModelResponse = formatFilesXml(makeBackendApp('FIRST_FAIL_MARKER'), 'first attempt');
  const firstFailEvents = await runTurn(projectId, '生成后端待办', 'turn-first-fail');
  assert.ok(
    syncCalls.some((s) => s.instanceId.includes('__run_')),
    'expected formal preview sandbox sync attempt on first-gen turn',
  );
  assert.ok(firstFailEvents.some((e) => e.type === 'draft_saved'), 'expected draft_saved event');
  assert.ok(!firstFailEvents.some((e) => e.type === 'version_created'), 'must NOT emit version_created on boot failure');
  assert.ok(!firstFailEvents.some((e) => e.type === 'run_completed'), 'must NOT emit run_completed on boot failure');
  const projAfterFirstFail = sql.prepare('SELECT active_version_id, status FROM projects WHERE id=?').get(projectId);
  assert.equal(projAfterFirstFail.active_version_id, null);
  assert.equal(projAfterFirstFail.status, 'ready');

  // 2) Retry first generation with daemon healthy -> succeeds and becomes active V1
  failFormalPreviewBoot = false;
  nextModelResponse = formatFilesXml(makeBackendApp('V1_WORKING_MARKER'), 'v1 ok');
  const v1Events = await runTurn(projectId, '重试生成后端待办', 'turn-v1-ok');
  const v1Ver = v1Events.find((e) => e.type === 'version_created')?.version;
  assert.ok(v1Ver, 'retry should succeed and emit version_created; got: ' + JSON.stringify(v1Events.map((e) => ({ type: e.type, reason: e.reason, error: e.error }))));
  assert.ok(v1Events.some((e) => e.type === 'run_completed'));
  const projAfterV1 = sql.prepare('SELECT active_version_id, status FROM projects WHERE id=?').get(projectId);
  assert.equal(projAfterV1.active_version_id, v1Ver.id);
  const runAfterV1 = sql
    .prepare("SELECT version_id FROM project_active_runs WHERE project_id=? AND environment='preview'")
    .get(projectId);
  assert.equal(runAfterV1.version_id, v1Ver.id);

  // 3) Iteration V2 fails formal preview boot -> draft preserved, active stays V1, NO completion event
  failFormalPreviewBoot = true;
  nextModelResponse = formatFilesXml(makeBackendApp('V2_FAILED_DRAFT_MARKER'), 'v2 broken preview');
  const v2Events = await runTurn(projectId, '给待办加统计接口', 'turn-v2-fail');
  assert.ok(v2Events.some((e) => e.type === 'draft_saved'));
  assert.ok(!v2Events.some((e) => e.type === 'version_created'));
  assert.ok(!v2Events.some((e) => e.type === 'run_completed'));
  const projAfterV2Fail = sql.prepare('SELECT active_version_id, status FROM projects WHERE id=?').get(projectId);
  assert.equal(projAfterV2Fail.active_version_id, v1Ver.id);
  assert.equal(projAfterV2Fail.status, 'ready');
  const runAfterV2Fail = sql
    .prepare("SELECT version_id FROM project_active_runs WHERE project_id=? AND environment='preview'")
    .get(projectId);
  assert.equal(runAfterV2Fail.version_id, v1Ver.id);
  const failedBuildRun = sql
    .prepare("SELECT status, result_version_id FROM build_runs WHERE project_id=? AND idempotency_key='turn-v2-fail'")
    .get(projectId);
  assert.equal(failedBuildRun.status, 'draft_saved');
  const draftRow = sql
    .prepare('SELECT is_draft FROM versions WHERE id=?')
    .get(failedBuildRun.result_version_id);
  assert.equal(draftRow.is_draft, 1);

  // 4) Next AI iteration must read active V1 (NOT the failed V2 draft!) and succeed
  failFormalPreviewBoot = false;
  nextModelResponse = formatFilesXml(makeBackendApp('V3_SUCCESS_MARKER'), 'v3 recovered');
  const v3Events = await runTurn(projectId, '继续优化待办接口', 'turn-v3-ok');
  const v3Ver = v3Events.find((e) => e.type === 'version_created')?.version;
  assert.ok(v3Ver);
  const lastContext = capturedContexts.at(-1);
  assert.match(lastContext, /V1_WORKING_MARKER/, 'next AI turn must read current active version V1');
  assert.doesNotMatch(lastContext, /V2_FAILED_DRAFT_MARKER/, 'next AI turn must NOT read failed draft V2');
  const projAfterV3 = sql.prepare('SELECT active_version_id FROM projects WHERE id=?').get(projectId);
  const runAfterV3 = sql
    .prepare("SELECT version_id FROM project_active_runs WHERE project_id=? AND environment='preview'")
    .get(projectId);
  assert.equal(projAfterV3.active_version_id, v3Ver.id);
  assert.equal(runAfterV3.version_id, v3Ver.id);
});
