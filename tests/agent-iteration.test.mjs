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
