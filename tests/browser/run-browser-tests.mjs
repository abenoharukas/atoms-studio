import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import worker from '../../worker/index.ts';
import { assembleRunnableHtml } from '../../worker/runtime-bridge.ts';
import {
  DEAD_BUTTON_TRAP_FILES,
  GAME_2048_BROKEN_OVERLAY_FILES,
  GAME_2048_WORKING_REACT_FILES,
  TODO_V1_CLASSIC_FILES,
  TODO_V1_REACT_FILES,
  TODO_V2_REACT_FILTER_FILES,
  TODO_V3_REACT_COUNTS_FILES,
} from './fixtures.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const VENDOR_RUNTIME_PATH = path.join(ROOT_DIR, 'public/vendor/atoms-react-runtime.js');
const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const FIXTURE_REGISTRY = {
  'todo-v1': { title: 'Todo V1 React', versionNum: 1, files: TODO_V1_REACT_FILES },
  'todo-v2': { title: 'Todo V2 Filter', versionNum: 2, files: TODO_V2_REACT_FILTER_FILES },
  'todo-v3': { title: 'Todo V3 Counts', versionNum: 3, files: TODO_V3_REACT_COUNTS_FILES },
  'todo-classic': { title: 'Todo V1 Classic', versionNum: 1, files: TODO_V1_CLASSIC_FILES },
  '2048-working': { title: '2048 React', versionNum: 1, files: GAME_2048_WORKING_REACT_FILES },
  '2048-broken-overlay': {
    title: '2048 Broken Overlay Trap',
    versionNum: 1,
    files: GAME_2048_BROKEN_OVERLAY_FILES,
  },
  'dead-button-trap': {
    title: 'Dead Button Trap',
    versionNum: 1,
    files: DEAD_BUTTON_TRAP_FILES,
  },
};

function createTestServer(vendorJsBuffer) {
  /** @type {Map<string, Map<string, Map<string, unknown>>>} */
  const cloudStore = new Map();
  const faultState = {
    failGet: false,
    failPut: false,
    failDelete: false,
    statusCode: 500,
  };

  function getCollectionMap(projectId, collection) {
    let projMap = cloudStore.get(projectId);
    if (!projMap) {
      projMap = new Map();
      cloudStore.set(projectId, projMap);
    }
    let colMap = projMap.get(collection);
    if (!colMap) {
      colMap = new Map();
      projMap.set(collection, colMap);
    }
    return colMap;
  }

  function readRequestBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/vendor/atoms-react-runtime.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(vendorJsBuffer);
        return;
      }

      if (pathname.startsWith('/preview/')) {
        const fixtureName = decodeURIComponent(pathname.slice('/preview/'.length));
        const entry = FIXTURE_REGISTRY[fixtureName];
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Unknown fixture: ${fixtureName}`);
          return;
        }
        const projectId = url.searchParams.get('projectId') || `proj_${fixtureName}`;
        const modeParam = url.searchParams.get('mode');
        const mode = modeParam === 'published' ? 'published' : 'studio';
        const html = assembleRunnableHtml(entry.files, {
          projectId,
          projectTitle: entry.title,
          versionNum: entry.versionNum,
          mode,
          apiOrigin: baseUrl,
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/api/cloud/')) {
        const segments = pathname
          .slice('/api/cloud/'.length)
          .split('/')
          .filter(Boolean)
          .map((s) => decodeURIComponent(s));

        const [projectId, collection, key] = segments;
        if (!projectId || !collection) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid cloud path' }));
          return;
        }

        const colMap = getCollectionMap(projectId, collection);

        if (method === 'GET' && !key) {
          if (faultState.failGet) {
            res.writeHead(faultState.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Injected cloud read failure' }));
            return;
          }
          const items = Array.from(colMap.entries()).map(([k, value]) => ({ key: k, value }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items }));
          return;
        }

        if (method === 'GET' && key) {
          if (faultState.failGet) {
            res.writeHead(faultState.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Injected cloud read failure' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ value: colMap.has(key) ? colMap.get(key) : null }));
          return;
        }

        if (method === 'PUT' && key) {
          if (faultState.failPut) {
            res.writeHead(faultState.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Injected cloud write failure (HTTP 500)' }));
            return;
          }
          const rawBody = await readRequestBody(req);
          const parsed = rawBody ? JSON.parse(rawBody) : {};
          colMap.set(key, parsed.value);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, key, value: parsed.value }));
          return;
        }

        if (method === 'DELETE' && key) {
          if (faultState.failDelete) {
            res.writeHead(faultState.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Injected cloud delete failure' }));
            return;
          }
          colMap.delete(key);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  return {
    server,
    cloudStore,
    faultState,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      baseUrl = `http://127.0.0.1:${addr.port}`;
      return baseUrl;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function attachErrorCollector(page) {
  const errors = [];
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  return errors;
}

async function isGameOverOverlayVisible(page) {
  return page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('#overlay, .overlay, [role="dialog"]'));
    for (const el of candidates) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        parseFloat(style.opacity || '1') > 0 &&
        rect.width > 0 &&
        rect.height > 0;
      if (visible && /游戏结束|Game Over/i.test(el.textContent || '')) {
        return true;
      }
    }
    return false;
  });
}

async function read2048Board(page) {
  return page.evaluate(() => {
    const grid = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ];
    const cells = document.querySelectorAll('[data-testid="cell"]');
    for (const cell of cells) {
      const r = Number(cell.getAttribute('data-row'));
      const c = Number(cell.getAttribute('data-col'));
      const v = Number(cell.getAttribute('data-value') || '0');
      if (r >= 0 && r < 4 && c >= 0 && c < 4) {
        grid[r][c] = v;
      }
    }
    return grid;
  });
}

// T4 Interactive Verifier Helpers
async function verify2048InitialPlayable(page) {
  const overlayVisible = await isGameOverOverlayVisible(page);
  if (overlayVisible) {
    return {
      passed: false,
      reason: 'Initial load displays visible "游戏结束" overlay before any move',
    };
  }
  return { passed: true, reason: 'Start screen playable without premature game-over overlay' };
}

async function verifyTodoAddInteractive(page, sampleText = '互动校验待办') {
  const beforeCount = await page.locator('#todo-list li, [data-testid="todo-item"]').count();
  await page.fill('#todo-input', sampleText);
  await page.click('#add-btn');
  await page.waitForTimeout(150);
  const afterCount = await page.locator('#todo-list li, [data-testid="todo-item"]').count();
  const bodyText = await page.locator('body').innerText();
  if (afterCount <= beforeCount || !bodyText.includes(sampleText)) {
    return {
      passed: false,
      reason: `Clicking #add-btn produced no list mutation (items: ${beforeCount} -> ${afterCount})`,
    };
  }
  return { passed: true, reason: `Added item (${beforeCount} -> ${afterCount})` };
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

async function suite1_2048Working(browser, baseUrl) {
  // 1a. Start screen playable & NO "游戏结束" overlay
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = attachErrorCollector(page);
    try {
      await page.goto(`${baseUrl}/preview/2048-working?projectId=proj_2048_start`, {
        waitUntil: 'networkidle',
      });
      await page.waitForSelector('[data-testid="game-2048"]');
      assert.deepEqual(errors, [], `Unexpected runtime errors: ${errors.join('; ')}`);

      const check = await verify2048InitialPlayable(page);
      assert.equal(check.passed, true, check.reason);

      const board = await read2048Board(page);
      const nonZero = board.flat().filter((v) => v > 0);
      assert.ok(nonZero.length >= 2, `Expected at least 2 starting tiles, got ${nonZero.length}`);
      const score = Number((await page.locator('#score').innerText()).trim());
      assert.equal(score, 0, 'Initial score must be 0');
    } finally {
      await context.close();
    }
  }

  // 1b. Deterministic legal merge: [2, 2, 2, 0] -> ArrowLeft -> [4, 2, 0, 0] (NOT [8, 0, 0, 0]) & score +4
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = attachErrorCollector(page);
    try {
      await page.addInitScript(() => {
        window.__SEED_BOARD__ = [
          [2, 2, 2, 0],
          [0, 0, 0, 0],
          [0, 0, 0, 0],
          [0, 0, 0, 0],
        ];
        window.__NEXT_SPAWN__ = { row: 3, col: 3, value: 2 };
      });
      await page.goto(`${baseUrl}/preview/2048-working?projectId=proj_2048_merge_left`, {
        waitUntil: 'networkidle',
      });
      await page.waitForSelector('[data-testid="game-2048"]');
      await page.keyboard.press('ArrowLeft');

      const boardAfterLeft = await read2048Board(page);
      assert.deepEqual(
        boardAfterLeft[0],
        [4, 2, 0, 0],
        `Expected [2,2,2,0] -> [4,2,0,0], got ${JSON.stringify(boardAfterLeft[0])}`
      );
      assert.equal(boardAfterLeft[3][3], 2, 'Expected deterministic spawn tile at (3,3)');
      const scoreAfterLeft = Number((await page.locator('#score').innerText()).trim());
      assert.equal(scoreAfterLeft, 4, `Expected score 4 after merging 2+2, got ${scoreAfterLeft}`);

      // Verify ArrowRight slides [4, 2, 0, 0] -> [0, 0, 4, 2] without illegal merge
      await page.evaluate(() => {
        window.__NEXT_SPAWN__ = { row: 2, col: 0, value: 2 };
      });
      await page.keyboard.press('ArrowRight');
      const boardAfterRight = await read2048Board(page);
      assert.deepEqual(boardAfterRight[0], [0, 0, 4, 2]);
      assert.equal(Number((await page.locator('#score').innerText()).trim()), 4);
      assert.deepEqual(errors, [], `Unexpected runtime errors: ${errors.join('; ')}`);
    } finally {
      await context.close();
    }
  }

  // 1c. Game over triggers ONLY when board is full with zero valid merges; Restart resets score to 0 & hides overlay
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = attachErrorCollector(page);
    try {
      await page.addInitScript(() => {
        window.__SEED_BOARD__ = [
          [2, 2, 8, 16],
          [8, 32, 64, 128],
          [2, 4, 8, 16],
          [32, 64, 128, 256],
        ];
        window.__NEXT_SPAWN__ = { row: 0, col: 3, value: 2 };
      });
      await page.goto(`${baseUrl}/preview/2048-working?projectId=proj_2048_gameover`, {
        waitUntil: 'networkidle',
      });
      await page.waitForSelector('[data-testid="game-2048"]');

      // Still has a valid merge (2+2), so overlay MUST NOT be visible yet
      assert.equal(
        await isGameOverOverlayVisible(page),
        false,
        'Game over overlay must NOT appear while a valid merge exists'
      );

      // Perform final merge; spawn 2 at (0,3) -> full board with zero valid merges
      await page.keyboard.press('ArrowLeft');
      await page.waitForSelector('#overlay');
      assert.equal(
        await isGameOverOverlayVisible(page),
        true,
        'Game over overlay MUST appear when board is full with zero valid merges'
      );
      assert.equal(Number((await page.locator('#score').innerText()).trim()), 4);

      // Click Restart -> clears score to 0, hides overlay, spawns fresh tiles
      await page.click('#restart-btn');
      assert.equal(
        await isGameOverOverlayVisible(page),
        false,
        'Restart must hide game-over overlay'
      );
      assert.equal(
        Number((await page.locator('#score').innerText()).trim()),
        0,
        'Restart must reset score to 0'
      );
      const freshBoard = await read2048Board(page);
      const freshNonZero = freshBoard.flat().filter((v) => v > 0);
      assert.equal(freshNonZero.length, 2, 'Restart must spawn 2 fresh tiles');
      assert.deepEqual(errors, [], `Unexpected runtime errors: ${errors.join('; ')}`);
    } finally {
      await context.close();
    }
  }
}

async function suite2_2048BrokenOverlayTrap(browser, baseUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = attachErrorCollector(page);
  try {
    await page.goto(`${baseUrl}/preview/2048-broken-overlay?projectId=proj_2048_trap`, {
      waitUntil: 'networkidle',
    });
    // Proves naive boot check passes (zero JS errors)
    assert.deepEqual(errors, [], 'Broken overlay trap should boot with zero JS errors');

    // Interactive check MUST catch the initial "游戏结束" overlay and FAIL
    const result = await verify2048InitialPlayable(page);
    assert.equal(
      result.passed,
      false,
      'T4 interactive verifier MUST fail when initial screen displays "游戏结束" overlay'
    );
  } finally {
    await context.close();
  }
}

async function suite3_DeadButtonTrap(browser, baseUrl) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = attachErrorCollector(page);
  try {
    await page.goto(`${baseUrl}/preview/dead-button-trap?projectId=proj_dead_btn`, {
      waitUntil: 'networkidle',
    });
    // Proves naive smoke check passes (zero errors, input & button rendered)
    assert.deepEqual(errors, [], 'Dead button trap should boot with zero JS errors');
    assert.equal(await page.locator('#add-btn').count(), 1);
    assert.equal(await page.locator('#todo-input').count(), 1);

    // Interactive check MUST catch that clicking #add-btn does nothing
    const result = await verifyTodoAddInteractive(page, '验证死按钮');
    assert.equal(
      result.passed,
      false,
      'T4 interactive verifier MUST fail when clicking #add-btn produces zero mutation'
    );
  } finally {
    await context.close();
  }
}

async function suite4_TodoV1ToV2ToV3AndPersistence(browser, baseUrl) {
  const projectId = 'proj_todo_e2e_lifecycle';
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = attachErrorCollector(page);

  async function getVisibleTitles() {
    return page.locator('[data-testid="todo-title"]').allInnerTexts();
  }

  try {
    // --- Stage 1: V1 (seeded active + completed, add, toggle, delete, reload persistence) ---
    await page.goto(`${baseUrl}/preview/todo-v1?projectId=${projectId}`, {
      waitUntil: 'networkidle',
    });
    await page.waitForSelector('[data-testid="todo-item"]');
    assert.deepEqual(errors, [], `V1 boot errors: ${errors.join('; ')}`);

    // Seeded active + completed items
    const initialTitles = await getVisibleTitles();
    assert.deepEqual(initialTitles, ['完成周报', '整理需求文档', '回复客户邮件']);
    assert.ok((await page.locator('#pending-count').innerText()).includes('2'));

    // Add item
    await page.fill('#todo-input', '买牛奶');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      page.click('#add-btn'),
    ]);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="todo-item"]').length === 4);
    assert.ok((await getVisibleTitles()).includes('买牛奶'));
    assert.ok((await page.locator('#pending-count').innerText()).includes('3'));

    // Toggle "买牛奶" completed
    const milkRow = page.locator('[data-testid="todo-item"]', { hasText: '买牛奶' });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      milkRow.locator('[data-testid="todo-toggle"]').click(),
    ]);
    assert.equal(await milkRow.getAttribute('data-completed'), 'true');
    assert.ok((await page.locator('#pending-count').innerText()).includes('2'));

    // Delete "回复客户邮件"
    const mailRow = page.locator('[data-testid="todo-item"]', { hasText: '回复客户邮件' });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'DELETE'),
      mailRow.locator('[data-testid="todo-delete"]').click(),
    ]);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="todo-item"]').length === 3);
    assert.ok((await page.locator('#pending-count').innerText()).includes('1'));

    // Reload V1 and confirm cloud state persists
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="todo-item"]');
    assert.deepEqual(await getVisibleTitles(), ['完成周报', '整理需求文档', '买牛奶']);
    assert.equal(
      await page.locator('[data-testid="todo-item"]', { hasText: '买牛奶' }).getAttribute('data-completed'),
      'true'
    );
    assert.ok((await page.locator('#pending-count').innerText()).includes('1'));

    // --- Stage 2: V2 (FilterBar: 全部 / 未完成 / 已完成 while preserving data & CRUD) ---
    await page.goto(`${baseUrl}/preview/todo-v2?projectId=${projectId}`, {
      waitUntil: 'networkidle',
    });
    await page.waitForSelector('#filter-bar');
    await page.waitForSelector('[data-testid="todo-item"]');

    // Preserved V1 persisted data
    assert.deepEqual(await getVisibleTitles(), ['完成周报', '整理需求文档', '买牛奶']);

    // Filter: 未完成
    await page.click('[data-filter="active"]');
    assert.deepEqual(await getVisibleTitles(), ['整理需求文档']);

    // Filter: 已完成
    await page.click('[data-filter="completed"]');
    assert.deepEqual(await getVisibleTitles(), ['完成周报', '买牛奶']);

    // Filter: 全部 + verify add/toggle/delete still work in V2
    await page.click('[data-filter="all"]');
    assert.deepEqual(await getVisibleTitles(), ['完成周报', '整理需求文档', '买牛奶']);

    await page.fill('#todo-input', '写回归测试');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      page.click('#add-btn'),
    ]);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="todo-item"]').length === 4);

    // Toggle "整理需求文档" -> completed
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      page.locator('[data-testid="todo-item"]', { hasText: '整理需求文档' }).locator('[data-testid="todo-toggle"]').click(),
    ]);
    // Delete "买牛奶"
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'DELETE'),
      page.locator('[data-testid="todo-item"]', { hasText: '买牛奶' }).locator('[data-testid="todo-delete"]').click(),
    ]);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="todo-item"]').length === 3);
    // Now persisted state: 完成周报 (done), 整理需求文档 (done), 写回归测试 (active) -> all=3, active=1, completed=2

    // --- Stage 3: V3 (Live counts on every filter tab) ---
    await page.goto(`${baseUrl}/preview/todo-v3?projectId=${projectId}`, {
      waitUntil: 'networkidle',
    });
    await page.waitForSelector('#filter-bar');
    await page.waitForSelector('[data-testid="todo-item"]');

    assert.equal((await page.locator('[data-filter="all"]').innerText()).trim(), '全部 (3)');
    assert.equal((await page.locator('[data-filter="active"]').innerText()).trim(), '未完成 (1)');
    assert.equal((await page.locator('[data-filter="completed"]').innerText()).trim(), '已完成 (2)');

    // Add a new item and verify live counts update immediately
    await page.fill('#todo-input', '验证实时计数');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      page.click('#add-btn'),
    ]);
    await page.waitForFunction(() =>
      document.querySelector('[data-filter="all"]')?.textContent?.includes('(4)')
    );
    assert.equal((await page.locator('[data-filter="all"]').innerText()).trim(), '全部 (4)');
    assert.equal((await page.locator('[data-filter="active"]').innerText()).trim(), '未完成 (2)');
    assert.equal((await page.locator('[data-filter="completed"]').innerText()).trim(), '已完成 (2)');

    // Toggle newly added item -> counts become 4 / 1 / 3
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'),
      page.locator('[data-testid="todo-item"]', { hasText: '验证实时计数' }).locator('[data-testid="todo-toggle"]').click(),
    ]);
    assert.equal((await page.locator('[data-filter="all"]').innerText()).trim(), '全部 (4)');
    assert.equal((await page.locator('[data-filter="active"]').innerText()).trim(), '未完成 (1)');
    assert.equal((await page.locator('[data-filter="completed"]').innerText()).trim(), '已完成 (3)');

    assert.deepEqual(errors, [], `Unexpected errors during Todo V1->V2->V3: ${errors.join('; ')}`);
  } finally {
    await context.close();
  }
}

async function suite5_CloudSaveFailureHonesty(browser, baseUrl, faultState) {
  const projectId = 'proj_todo_fault_t5';
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    // Load initial state cleanly with HTTP 200
    await page.goto(`${baseUrl}/preview/todo-v1?projectId=${projectId}`, {
      waitUntil: 'networkidle',
    });
    await page.waitForSelector('[data-testid="todo-item"]');
    assert.equal((await page.locator('#sync-status').innerText()).trim(), '已保存');

    // Inject HTTP 500 on PUT /api/cloud/...
    faultState.failPut = true;
    await page.fill('#todo-input', '断网保存测试项');
    const [putRes] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes(`/api/cloud/${projectId}/todos/`) && r.request().method() === 'PUT'
      ),
      page.click('#add-btn'),
    ]);
    assert.equal(putRes.status(), 500, 'Fault injector must return HTTP 500 on PUT');
    await page.waitForTimeout(200);

    const syncText = (await page.locator('#sync-status').innerText()).trim();
    const bannerCount = await page.locator('#save-error-banner').count();
    const bannerVisible = bannerCount > 0 ? await page.locator('#save-error-banner').isVisible() : false;
    const bannerText = bannerVisible ? (await page.locator('#save-error-banner').innerText()).trim() : '';

    assert.notEqual(
      syncText,
      '已保存',
      'T5 Honesty violation: UI must NOT falsely claim "已保存" when cloud PUT returns HTTP 500'
    );
    assert.equal(
      bannerVisible,
      true,
      'T5 Honesty violation: UI must show a visible error/offline warning banner when cloud PUT fails'
    );
    assert.match(bannerText, /失败|未同步|离线|错误/);
  } finally {
    faultState.failPut = false;
    await context.close();
  }
}

async function suite6_DualTabConflictAndUnsavedSwitchGuard(browser) {
  const sql = new DatabaseSync(':memory:');
  const migrationsDir = path.join(ROOT_DIR, 'migrations');
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sql.exec(readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  const DB = {
    prepare(query) {
      let args = [];
      return {
        bind(...values) {
          args = values;
          return this;
        },
        async first() {
          return sql.prepare(query).get(...args) ?? null;
        },
        async all() {
          return { results: sql.prepare(query).all(...args) };
        },
        async run() {
          return { meta: sql.prepare(query).run(...args), success: true };
        },
      };
    },
    async batch(items) {
      sql.exec('BEGIN');
      try {
        const results = await Promise.all(items.map((s) => s.run()));
        sql.exec('COMMIT');
        return results;
      } catch (err) {
        sql.exec('ROLLBACK');
        throw err;
      }
    },
  };

  const wsId = 'ws_p02_dual_tab';
  const projectId = 'proj_p02_dual';
  const v1Files = {
    'index.html':
      '<!doctype html><html><body><h1>Initial Title</h1><p>Initial Body</p></body></html>',
  };
  sql
    .prepare(
      `INSERT INTO projects (id, workspace_id, title, tagline, status, active_version_id, model_id, is_featured, created_at, updated_at)
       VALUES (?, ?, 'Dual Tab Concurrency', 'P0-2 test', 'ready', 'ver_p02_v1', '@cf/qwen/qwen2.5-coder-32b-instruct', 0, 'now', 'now')`
    )
    .run(projectId, wsId);
  sql
    .prepare(
      `INSERT INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, data_scope, is_draft, created_at)
       VALUES ('ver_p02_v1', ?, 1, 'Version 1 · 初始版本', 'v1', '{}', ?, 'default', 0, 'now')`
    )
    .run(projectId, JSON.stringify(v1Files));

  const distDir = path.join(ROOT_DIR, 'dist');
  const distIndexHtml = await fs.readFile(path.join(distDir, 'index.html'));
  const env = { DB };

  const mimeFor = (filePath) => {
    if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.svg')) return 'image/svg+xml';
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    return 'application/octet-stream';
  };

  let studioUrl = '';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', studioUrl || 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/app/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const bodyBuf = Buffer.concat(chunks);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(', '));
        }
        const workerRes = await worker.fetch(
          new Request(url.toString(), {
            method: req.method,
            headers,
            body: ['GET', 'HEAD'].includes(req.method || 'GET') ? undefined : bodyBuf,
          }),
          env
        );
        const respBuf = Buffer.from(await workerRes.arrayBuffer());
        res.writeHead(workerRes.status, Object.fromEntries(workerRes.headers));
        res.end(respBuf);
        return;
      }

      const relPath = url.pathname.replace(/^\/+/, '');
      if (relPath && !relPath.includes('..')) {
        const candidate = path.join(distDir, relPath);
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) {
            const content = await fs.readFile(candidate);
            res.writeHead(200, { 'Content-Type': mimeFor(candidate) });
            res.end(content);
            return;
          }
        } catch {}
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(distIndexHtml);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  studioUrl = `http://127.0.0.1:${addr.port}`;

  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.addInitScript((id) => {
    try {
      localStorage.setItem('atoms_studio_workspace_id', id);
    } catch {}
  }, wsId);

  try {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    const targetUrl = `${studioUrl}/zh/chat/${projectId}`;

    // Both tabs open V1 simultaneously
    await Promise.all([
      pageA.goto(targetUrl, { waitUntil: 'networkidle' }),
      pageB.goto(targetUrl, { waitUntil: 'networkidle' }),
    ]);

    for (const p of [pageA, pageB]) {
      p.on('pageerror', (err) => console.error('[Suite 6 pageerror]', err));
      await p.locator('button.tab-btn:has-text("Code")').waitFor({ timeout: 10000 });
      await p.locator('button.tab-btn:has-text("Code")').click();
      await p.locator('textarea.code-textarea').waitFor({ timeout: 10000 });
      const val = await p.locator('textarea.code-textarea').inputValue();
      assert.match(val, /Initial Title/);
      assert.match(val, /Initial Body/);
    }

    // Tab A edits Title and saves -> creates V2
    const tabAContent =
      '<!doctype html><html><body><h1>Title From Tab A</h1><p>Initial Body</p></body></html>';
    await pageA.locator('textarea.code-textarea').fill(tabAContent);
    const [saveARes] = await Promise.all([
      pageA.waitForResponse(
        (r) => r.url().includes(`/api/projects/${projectId}/versions`) && r.request().method() === 'POST'
      ),
      pageA.locator('[data-testid="save-manual-code-btn"]').click(),
    ]);
    assert.equal(saveARes.status(), 200, 'Tab A save on V1 must succeed');

    // Tab B edits Body (still based on V1) and tries to save -> MUST receive 409 and preserve draft!
    const tabBContent =
      '<!doctype html><html><body><h1>Initial Title</h1><p>Body From Tab B</p></body></html>';
    await pageB.locator('textarea.code-textarea').fill(tabBContent);
    const [saveBRes] = await Promise.all([
      pageB.waitForResponse(
        (r) => r.url().includes(`/api/projects/${projectId}/versions`) && r.request().method() === 'POST'
      ),
      pageB.locator('[data-testid="save-manual-code-btn"]').click(),
    ]);
    assert.equal(saveBRes.status(), 409, 'Tab B stale save must be rejected with 409');

    // Verify conflict banner shown, draft body STILL intact, dirty indicator STILL shown
    await pageB.locator('[data-testid="save-conflict-banner"]').waitFor();
    assert.equal(
      await pageB.locator('textarea.code-textarea').inputValue(),
      tabBContent,
      'Tab B draft must NOT be overwritten on 409'
    );
    assert.ok(
      await pageB.locator('button.tab-btn:has-text("Code ●")').isVisible(),
      'Dirty indicator must remain visible after 409'
    );

    // Tab B copies draft & inspects latest server version without losing draft
    await pageB.locator('[data-testid="conflict-copy-draft-btn"]').click();
    await pageB.locator('[data-testid="conflict-view-latest-btn"]').click();
    const latestPreviewText = await pageB.locator('[data-testid="conflict-latest-preview"]').innerText();
    assert.match(latestPreviewText, /Title From Tab A/);
    assert.equal(await pageB.locator('textarea.code-textarea').inputValue(), tabBContent);

    // Tab B merges both Title From Tab A + Body From Tab B, adopts latest base, and saves V3
    const mergedContent =
      '<!doctype html><html><body><h1>Title From Tab A</h1><p>Body From Tab B</p></body></html>';
    await pageB.locator('textarea.code-textarea').fill(mergedContent);
    await pageB.locator('[data-testid="conflict-adopt-base-btn"]').click();
    const [saveMergedRes] = await Promise.all([
      pageB.waitForResponse(
        (r) => r.url().includes(`/api/projects/${projectId}/versions`) && r.request().method() === 'POST'
      ),
      pageB.locator('[data-testid="save-manual-code-btn"]').click(),
    ]);
    assert.equal(saveMergedRes.status(), 200, 'Merged save based on latest version must succeed');

    // Reload Tab B and confirm BOTH Title From Tab A and Body From Tab B persisted
    await pageB.reload({ waitUntil: 'networkidle' });
    await pageB.locator('button.tab-btn:has-text("Code")').waitFor({ timeout: 10000 });
    await pageB.locator('button.tab-btn:has-text("Code")').click();
    const reloadedVal = await pageB.locator('textarea.code-textarea').inputValue();
    assert.match(reloadedVal, /Title From Tab A/);
    assert.match(reloadedVal, /Body From Tab B/);

    // Verify unsaved draft protection during version rollback + cancel keeps edits
    const unsavedEdit = reloadedVal + '\n<!-- UNSAVED_DRAFT_KEEP -->';
    await pageB.locator('textarea.code-textarea').fill(unsavedEdit);
    await pageB.locator('select[aria-label="切换版本"]').selectOption('ver_p02_v1');
    await pageB.locator('[data-testid="unsaved-switch-guard"]').waitFor();
    await pageB.locator('[data-testid="switch-guard-cancel"]').click();
    await pageB.locator('[data-testid="unsaved-switch-guard"]').waitFor({ state: 'hidden' });
    assert.equal(
      await pageB.locator('textarea.code-textarea').inputValue(),
      unsavedEdit,
      'Cancelling rollback guard must preserve unsaved draft edits'
    );
    assert.notEqual(
      await pageB.locator('select[aria-label="切换版本"]').inputValue(),
      'ver_p02_v1',
      'Cancelling rollback guard must keep current active version'
    );
  } finally {
    await context.close();
    await new Promise((resolve) => server.close(resolve));
    sql.close();
  }
}

async function main() {
  const vendorJsBuffer = await fs.readFile(VENDOR_RUNTIME_PATH);
  const testServer = createTestServer(vendorJsBuffer);
  let browser = null;

  const suites = [
    {
      name: '1. 2048 Working Suite (start, legal merge, score, game-over, restart)',
      fn: (b, url) => suite1_2048Working(b, url),
    },
    {
      name: '2. 2048 Broken Overlay Trap (T4 catches initial 游戏结束 overlay)',
      fn: (b, url) => suite2_2048BrokenOverlayTrap(b, url),
    },
    {
      name: '3. Dead Button Trap (T4 catches non-mutating click handler)',
      fn: (b, url) => suite3_DeadButtonTrap(b, url),
    },
    {
      name: '4. React Multi-File Todo V1 -> V2 Filter -> V3 Counts + Reload Persistence',
      fn: (b, url) => suite4_TodoV1ToV2ToV3AndPersistence(b, url),
    },
    {
      name: '5. Cloud Save Failure Honesty (T5 rejects false "已保存" on HTTP 500)',
      fn: (b, url) => suite5_CloudSaveFailureHonesty(b, url, testServer.faultState),
    },
    {
      name: '6. Dual-Tab Optimistic Concurrency (409 Merge) & Unsaved Draft Switch Guard (P0-2)',
      fn: (b) => suite6_DualTabConflictAndUnsavedSwitchGuard(b),
    },
  ];

  let passed = 0;
  let failed = 0;

  try {
    const baseUrl = await testServer.start();
    browser = await chromium.launch({
      executablePath: CHROME_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    for (const suite of suites) {
      const t0 = Date.now();
      try {
        await suite.fn(browser, baseUrl);
        passed += 1;
        console.log(`PASS [${Date.now() - t0}ms] ${suite.name}`);
      } catch (err) {
        failed += 1;
        console.error(`FAIL [${Date.now() - t0}ms] ${suite.name}`);
        console.error(`  -> ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await testServer.close().catch(() => {});
  }

  console.log(`\nBrowser test summary: ${passed} passed, ${failed} failed (total ${suites.length})`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
