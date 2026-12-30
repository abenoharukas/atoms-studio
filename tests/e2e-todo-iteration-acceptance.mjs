// Real-Model End-to-End Todo Iteration Acceptance Test (V1 -> V2 Filter -> V3 Live Counts -> Rollback)
// Spawns real local wrangler dev (with configured LLM in .dev.vars) + real headless Chrome.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const CHROME_EXECUTABLE =
  process.env.CHROME_EXECUTABLE_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForUrl(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function runRealAgentTurn(workerOrigin, projectId, workspaceId, prompt) {
  const t0 = Date.now();
  const res = await fetch(`${workerOrigin}/api/projects/${encodeURIComponent(projectId)}/runs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Atoms-Workspace': workspaceId,
    },
    body: JSON.stringify({
      workspaceId,
      prompt,
      teamMode: false,
      sandboxMode: false,
      idempotencyKey: `e2etodo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    }),
  });
  assert.equal(res.status, 200, `Agent run HTTP status was ${res.status}`);
  assert.ok(res.body, 'SSE response body missing');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let createdVersion = null;
  let draftSaved = null;
  let runError = null;
  let runId = null;
  let modelUsed = null;
  const repairStages = [];

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      const ev = JSON.parse(line.slice(6));
      if (ev.type === 'run_started') runId = ev.runId;
      if (ev.type === 'agent_stage' && /自动修复|修复|回炉/.test(ev.statusText || '')) {
        repairStages.push(ev.statusText);
      }
      if (ev.type === 'message_committed' && ev.message?.meta?.modelUsed) {
        modelUsed = ev.message.meta.modelUsed;
      }
      if (ev.type === 'version_created') createdVersion = ev.version;
      if (ev.type === 'draft_saved') draftSaved = ev;
      if (ev.type === 'run_error') runError = ev;
    }
  }

  return {
    runId,
    modelUsed,
    createdVersion,
    draftSaved,
    runError,
    repairStages,
    durationMs: Date.now() - t0,
  };
}

function extractNumberFromText(text) {
  const m = String(text || '').match(/\d+/);
  return m ? Number(m[0]) : null;
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    v1: null,
    v2: null,
    v3: null,
    rollback: null,
  };

  const workerPort = await allocateFreePort();
  const workerOrigin = `http://127.0.0.1:${workerPort}`;
  const workerLogs = [];

  const wranglerChild = spawn(
    'pnpm',
    ['exec', 'wrangler', 'dev', '--local', '--port', String(workerPort)],
    {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    }
  );
  wranglerChild.stdout?.on('data', (d) => workerLogs.push(d.toString('utf8')));
  wranglerChild.stderr?.on('data', (d) => workerLogs.push(d.toString('utf8')));

  const wsId = 'ws_e2e_todo_' + Date.now();
  let projectId = '';
  let browser = null;

  try {
    const ready = await waitForUrl(`${workerOrigin}/api/projects?workspaceId=health`, 25_000);
    if (!ready) {
      throw new Error(`wrangler dev failed to start:\n${workerLogs.join('').slice(-2000)}`);
    }
    console.log(`[todo-e2e] Worker ready at ${workerOrigin}`);

    const createRes = await fetch(`${workerOrigin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsId, title: '真实模型待办连续迭代 E2E' }),
    });
    assert.equal(createRes.status, 201);
    projectId = (await createRes.json()).project.id;
    report.projectId = projectId;

    assert.ok(fs.existsSync(CHROME_EXECUTABLE), 'Google Chrome binary required');
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_EXECUTABLE,
      args: ['--no-sandbox', '--disable-gpu'],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const hostUrl = `${workerOrigin}/__atoms_todo_host__`;
    let currentIframeSrc = '';
    await page.route(`${hostUrl}*`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!DOCTYPE html><html><body style="margin:0"><iframe id="sbx" sandbox="allow-scripts allow-forms allow-modals allow-popups" src="${currentIframeSrc}" style="width:1280px;height:820px;border:0"></iframe></body></html>`,
      });
    });

    const openVersionPreview = async (versionId, tag) => {
      currentIframeSrc = `${workerOrigin}/api/projects/${encodeURIComponent(projectId)}/preview?versionId=${encodeURIComponent(versionId)}&workspaceId=${encodeURIComponent(wsId)}&tag=${tag}`;
      await page.goto(`${hostUrl}?t=${Date.now()}`, { waitUntil: 'domcontentloaded' });
      const frame = page.frameLocator('#sbx');
      await frame.locator('body').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(900);
      return frame;
    };

    // -----------------------------------------------------------------------
    // Turn 1: Real LLM generates React Todo V1 (with AtomsCloud persistence)
    // -----------------------------------------------------------------------
    console.log('[todo-e2e] Turn 1: Generating React Todo V1 with real LLM...');
    const v1Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '请用 React 19 + TypeScript 创建一个持久化待办清单应用（纯前端内置预览，无需后端，不接入支付或外部通知）。要求：1) 使用 window.AtomsCloud.list("todos") / set("todos", id, item) / remove("todos", id) 持久化待办数据（每项含 id、title、completed），初始列表为空不要塞假数据；2) 输入框带 id="todo-input"，添加按钮带 id="add-btn"；3) 每条待办行带 data-testid="todo-item"，包含勾选完成复选框（data-testid="todo-toggle"）和删除按钮。'
    );
    assert.ok(v1Turn.createdVersion, `V1 failed: ${JSON.stringify(v1Turn.draftSaved || v1Turn.runError)}`);
    const v1 = v1Turn.createdVersion;
    assert.ok(Object.keys(v1.files).some((f) => /\.(tsx|jsx)$/.test(f)), 'V1 must be React TSX/JSX');
    console.log(`✓ V1 generated: ${v1.id} model=${v1Turn.modelUsed} repairs=${v1Turn.repairStages.length} (${v1Turn.durationMs}ms)`);

    const frameV1 = await openVersionPreview(v1.id, 'v1');
    const addTodo = async (frame, title) => {
      const input = frame.locator('#todo-input, input[type="text"], input:not([type])').first();
      const btn = frame.locator('#add-btn, button[type="submit"], button:has-text("添加"), button:has-text("新增")').first();
      await input.fill(title);
      const saved = page.waitForResponse(
        (r) => r.url().includes('/api/cloud/') && r.request().method() === 'PUT' && r.ok(),
        { timeout: 8_000 }
      );
      await btn.click();
      await saved;
      await frame.getByText(title).first().waitFor({ timeout: 5_000 });
    };

    await addTodo(frameV1, '买全脂牛奶');
    await addTodo(frameV1, '整理发布清单');

    // Reload V1 and confirm both todos persisted in D1
    const frameV1Reload = await openVersionPreview(v1.id, 'v1-reload');
    await frameV1Reload.getByText('买全脂牛奶').first().waitFor({ timeout: 6_000 });
    await frameV1Reload.getByText('整理发布清单').first().waitFor({ timeout: 6_000 });
    report.v1 = {
      id: v1.id,
      versionNum: v1.versionNum,
      modelUsed: v1Turn.modelUsed,
      repairCount: v1Turn.repairStages.length,
      durationMs: v1Turn.durationMs,
      files: Object.keys(v1.files),
      persistedReloadOk: true,
    };
    console.log('✓ V1 persistence across reload verified');

    // -----------------------------------------------------------------------
    // Turn 2: Real LLM iterates V2 -> Add "全部 / 未完成 / 已完成" filters
    // -----------------------------------------------------------------------
    console.log('[todo-e2e] Turn 2: Iterating Todo V2 (add All/Active/Completed filters)...');
    const v2Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '在当前待办清单基础上增加筛选栏：提供「全部」「未完成」「已完成」三个按钮，分别带 data-filter="all"、data-filter="active"、data-filter="completed"，点击后按完成状态筛选列表。严禁改动 window.AtomsCloud 的集合名 "todos" 与数据结构，保留全部已有待办、勾选完成、新增和删除功能。'
    );
    assert.ok(v2Turn.createdVersion, `V2 failed: ${JSON.stringify(v2Turn.draftSaved || v2Turn.runError)}`);
    const v2 = v2Turn.createdVersion;
    assert.notEqual(v2.id, v1.id);
    console.log(`✓ V2 generated: ${v2.id} model=${v2Turn.modelUsed} repairs=${v2Turn.repairStages.length} (${v2Turn.durationMs}ms)`);

    const frameV2 = await openVersionPreview(v2.id, 'v2');
    // Both V1 items must still be loaded
    await frameV2.getByText('买全脂牛奶').first().waitFor({ timeout: 6_000 });
    await frameV2.getByText('整理发布清单').first().waitFor({ timeout: 6_000 });

    // Mark "买全脂牛奶" as completed
    const milkRowV2 = frameV2.locator('[data-testid="todo-item"]', { hasText: '买全脂牛奶' }).first();
    const toggleBtnV2 = milkRowV2.locator('[data-testid="todo-toggle"], input[type="checkbox"]').first();
    const toggleSavedV2 = page
      .waitForResponse(
        (r) => r.url().includes('/api/cloud/') && r.request().method() === 'PUT' && r.ok(),
        { timeout: 6_000 }
      )
      .catch(() => null);
    await toggleBtnV2.click();
    const putV2 = await toggleSavedV2;
    if (!putV2) {
      console.error('[todo-e2e] V2 toggle did not trigger PUT /api/cloud/. V2 App.tsx:\n', v2.files['src/App.tsx']);
      throw new Error('V2 toggle did not persist to /api/cloud/ via PUT');
    }
    await page.waitForTimeout(250);

    // Test filters
    await frameV2.locator('[data-filter="completed"], button:has-text("已完成")').first().click();
    await frameV2.getByText('买全脂牛奶').first().waitFor({ timeout: 4_000 });
    await frameV2.getByText('整理发布清单').first().waitFor({ state: 'hidden', timeout: 4_000 });

    await frameV2.locator('[data-filter="active"], button:has-text("未完成")').first().click();
    await frameV2.getByText('整理发布清单').first().waitFor({ timeout: 4_000 });
    await frameV2.getByText('买全脂牛奶').first().waitFor({ state: 'hidden', timeout: 4_000 });

    await frameV2.locator('[data-filter="all"], button:has-text("全部")').first().click();
    await frameV2.getByText('买全脂牛奶').first().waitFor({ timeout: 4_000 });
    await frameV2.getByText('整理发布清单').first().waitFor({ timeout: 4_000 });

    report.v2 = {
      id: v2.id,
      versionNum: v2.versionNum,
      modelUsed: v2Turn.modelUsed,
      repairCount: v2Turn.repairStages.length,
      durationMs: v2Turn.durationMs,
      v1DataPreserved: true,
      filtersVerified: true,
    };
    console.log('✓ V2 filters & V1 data preservation verified');

    // -----------------------------------------------------------------------
    // Turn 3: Real LLM iterates V3 -> Add live counts on each filter button
    // -----------------------------------------------------------------------
    console.log('[todo-e2e] Turn 3: Iterating Todo V3 (add live counts on filter buttons)...');
    const v3Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '继续在当前待办清单上改进筛选按钮：在「全部」「未完成」「已完成」三个按钮上实时显示各自对应的数量，格式例如「全部 (2)」「未完成 (1)」「已完成 (1)」，勾选完成状态或新增/删除待办后数字必须立刻实时更新。保持 data-filter="all"/"active"/"completed" 和 window.AtomsCloud 集合名 "todos" 不变。'
    );
    assert.ok(v3Turn.createdVersion, `V3 failed: ${JSON.stringify(v3Turn.draftSaved || v3Turn.runError)}`);
    const v3 = v3Turn.createdVersion;
    assert.notEqual(v3.id, v2.id);
    console.log(`✓ V3 generated: ${v3.id} model=${v3Turn.modelUsed} repairs=${v3Turn.repairStages.length} (${v3Turn.durationMs}ms)`);

    const frameV3 = await openVersionPreview(v3.id, 'v3');
    await frameV3.getByText('买全脂牛奶').first().waitFor({ timeout: 6_000 });
    await frameV3.getByText('整理发布清单').first().waitFor({ timeout: 6_000 });

    const allBtn = frameV3.locator('[data-filter="all"], button:has-text("全部")').first();
    const activeBtn = frameV3.locator('[data-filter="active"], button:has-text("未完成")').first();
    const doneBtn = frameV3.locator('[data-filter="completed"], button:has-text("已完成")').first();

    const initCounts = {
      all: extractNumberFromText(await allBtn.innerText()),
      active: extractNumberFromText(await activeBtn.innerText()),
      completed: extractNumberFromText(await doneBtn.innerText()),
    };
    assert.deepEqual(initCounts, { all: 2, active: 1, completed: 1 }, `Unexpected V3 initial counts: ${JSON.stringify(initCounts)}`);

    // Toggle "整理发布清单" completed -> counts must update live to all=2, active=0, completed=2
    const listRowV3 = frameV3.locator('[data-testid="todo-item"]', { hasText: '整理发布清单' }).first();
    const toggleSavedV3 = page.waitForResponse(
      (r) => r.url().includes('/api/cloud/') && r.request().method() === 'PUT' && r.ok(),
      { timeout: 8_000 }
    );
    await listRowV3.locator('[data-testid="todo-toggle"], input[type="checkbox"]').first().click();
    await toggleSavedV3;
    await page.waitForTimeout(250);

    const updatedCounts = {
      all: extractNumberFromText(await allBtn.innerText()),
      active: extractNumberFromText(await activeBtn.innerText()),
      completed: extractNumberFromText(await doneBtn.innerText()),
    };
    assert.deepEqual(updatedCounts, { all: 2, active: 0, completed: 2 }, `V3 counts did not update live: ${JSON.stringify(updatedCounts)}`);

    report.v3 = {
      id: v3.id,
      versionNum: v3.versionNum,
      modelUsed: v3Turn.modelUsed,
      repairCount: v3Turn.repairStages.length,
      durationMs: v3Turn.durationMs,
      initialCounts: initCounts,
      countsAfterToggle: updatedCounts,
    };
    console.log('✓ V3 live counts verified:', JSON.stringify(updatedCounts));

    // -----------------------------------------------------------------------
    // Turn 4: Rollback V3 -> V2 -> V3 preserves all business data
    // -----------------------------------------------------------------------
    const rbRes = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ versionId: v2.id }),
    });
    assert.equal(rbRes.status, 200);
    const frameRbV2 = await openVersionPreview(v2.id, 'rb-v2');
    await frameRbV2.getByText('买全脂牛奶').first().waitFor({ timeout: 5_000 });
    await frameRbV2.getByText('整理发布清单').first().waitFor({ timeout: 5_000 });

    const fwdRes = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ versionId: v3.id }),
    });
    assert.equal(fwdRes.status, 200);

    assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);
    report.rollback = {
      rolledBackToV2: true,
      dataIntactAfterRollback: true,
      restoredV3: true,
      pageErrors: pageErrors.length,
    };
    console.log('\n✅ REAL-MODEL TODO V1->V2->V3 E2E ACCEPTANCE PASSED!');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (projectId) {
      await fetch(`${workerOrigin}/api/projects/${projectId}`, {
        method: 'DELETE',
        headers: { 'X-Atoms-Workspace': wsId },
      }).catch(() => {});
    }
    wranglerChild.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
  }
}

main().catch((err) => {
  console.error('❌ REAL-MODEL TODO E2E FAILED:', err);
  process.exit(1);
});
