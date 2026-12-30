import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createSandboxDaemonServer } from '../sandbox/daemon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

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

async function runRealAgentTurn(workerOrigin, projectId, workspaceId, prompt, extra = {}) {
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
      sandboxMode: true,
      idempotencyKey: `acc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      ...extra,
    }),
  });
  assert.equal(res.status, 200, `Agent run HTTP status was ${res.status}`);
  assert.ok(res.body, 'SSE response body missing');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  let createdVersion = null;
  let draftSaved = null;
  let runError = null;
  let runId = null;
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
      events.push(ev);
      if (ev.type === 'run_started') runId = ev.runId;
      if (ev.type === 'agent_stage' && /自动修复|修复/.test(ev.statusText || '')) {
        repairStages.push(ev.statusText);
      }
      if (ev.type === 'version_created') createdVersion = ev.version;
      if (ev.type === 'draft_saved') draftSaved = ev;
      if (ev.type === 'run_error') runError = ev;
    }
  }

  return { runId, events, createdVersion, draftSaved, runError, repairStages };
}

function extractTodosList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.todos)) return payload.todos;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

async function main() {
  const summary = {
    command: 'pnpm run test:acceptance',
    versions: {},
    apiResults: {},
    isolation: {},
  };

  const daemonToken = 'acc-token-' + Date.now();
  const daemon = createSandboxDaemonServer({ port: 0, token: daemonToken });
  const daemonInfo = await daemon.start();
  const workerPort = await allocateFreePort();
  const workerOrigin = `http://127.0.0.1:${workerPort}`;
  const workerLogs = [];

  const wranglerChild = spawn(
    'pnpm',
    [
      'exec',
      'wrangler',
      'dev',
      '--local',
      '--port',
      String(workerPort),
      '--var',
      `SANDBOX_DAEMON_URL:${daemonInfo.url}`,
      '--var',
      `SANDBOX_DAEMON_TOKEN:${daemonToken}`,
    ],
    {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    }
  );
  wranglerChild.stdout?.on('data', (d) => workerLogs.push(d.toString('utf8')));
  wranglerChild.stderr?.on('data', (d) => workerLogs.push(d.toString('utf8')));

  const wsId = 'ws_acceptance_' + Date.now();
  let projectId = '';

  try {
    const ready = await waitForUrl(`${workerOrigin}/api/projects?workspaceId=health`, 25_000);
    if (!ready) {
      throw new Error(`wrangler dev failed to start:\n${workerLogs.join('').slice(-2000)}`);
    }
    console.log(`[acceptance] Daemon=${daemonInfo.url} Worker=${workerOrigin}`);

    // Create empty project
    const createRes = await fetch(`${workerOrigin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsId, title: '真实 Agent 沙箱验收待办' }),
    });
    assert.equal(createRes.status, 201);
    const { project } = await createRes.json();
    projectId = project.id;
    summary.projectId = projectId;

    // -----------------------------------------------------------------------
    // 1. Real Agent V1: Todo app with >=2 char server validation + D1 storage
    // -----------------------------------------------------------------------
    console.log('[acceptance] Step 1: Running REAL Agent V1 generation...');
    const v1Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '请使用独立 Node 后端沙箱（server/index.mjs）和 React 前端创建一个待办清单应用。要求：1) 后端提供 GET /api/todos（返回 { items: [...] }）、POST /api/todos（接收 { title }）、PATCH /api/todos/:id（切换 completed）、DELETE /api/todos/:id；2) 后端严格校验待办标题去除首尾空格后长度必须至少 2 个字，少于 2 个字返回 HTTP 400 和 JSON { error: "..." }，合法创建返回 HTTP 201；3) 后端必须通过 process.env.ATOMS_DATA_API_URL 将待办持久化到 D1（集合名固定为 todos）；4) 前端通过相对路径 fetch("/api/todos") 调用后端，严禁调用 window.AtomsCloud，不接入支付或外部通知。'
    );
    assert.ok(v1Turn.createdVersion, `V1 Agent generation failed: ${JSON.stringify(v1Turn.draftSaved || v1Turn.runError)}`);
    const v1 = v1Turn.createdVersion;
    assert.ok(v1.files['server/index.mjs'], 'Agent V1 must generate server/index.mjs');
    summary.versions.v1 = { id: v1.id, versionNum: v1.versionNum, runId: v1Turn.runId, files: Object.keys(v1.files) };
    console.log(`✓ V1 created: ${v1.id} (v${v1.versionNum}), files=${Object.keys(v1.files).join(', ')}`);

    // Verify preview & export do NOT contain server/index.mjs source code
    const previewV1Html = await (
      await fetch(`${workerOrigin}/api/projects/${projectId}/preview?workspaceId=${encodeURIComponent(wsId)}`)
    ).text();
    const exportV1Html = await (
      await fetch(`${workerOrigin}/api/projects/${projectId}/export`, { headers: { 'X-Atoms-Workspace': wsId } })
    ).text();
    assert.equal(previewV1Html.includes('ATOMS_DATA_API_TOKEN'), false, 'Preview HTML must not leak server code');
    assert.equal(exportV1Html.includes('ATOMS_DATA_API_TOKEN'), false, 'Export HTML must not leak server code');

    // Direct browser write to /api/cloud must be rejected (403)
    const directCloudRes = await fetch(`${workerOrigin}/api/cloud/${projectId}/todos/bypass`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ value: { title: 'x' } }),
    });
    assert.equal(directCloudRes.status, 403, 'Browser direct cloud write must be blocked with 403');
    summary.isolation.browserCloudWriteBlocked = directCloudRes.status;

    // Bypass UI: direct POST with 1-char title -> backend must return 400
    const v1BadRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ title: '一' }),
    });
    assert.equal(v1BadRes.status, 400, `V1 1-char direct POST expected 400, got ${v1BadRes.status}`);
    summary.apiResults.v1SingleCharStatus = v1BadRes.status;

    // UI add via real headless Chrome sandboxed iframe
    assert.ok(fs.existsSync(CHROME_EXECUTABLE), 'Google Chrome binary required for acceptance test');
    const browser = await chromium.launch({ headless: true, executablePath: CHROME_EXECUTABLE });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      const previewUrl = `${workerOrigin}/api/projects/${projectId}/preview?workspaceId=${encodeURIComponent(wsId)}`;
      let currentIframeSrc = previewUrl;
      const hostUrl = `${workerOrigin}/__atoms_accept_host__`;
      await page.route(`${hostUrl}*`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `<!DOCTYPE html><html><body style="margin:0"><iframe id="sbx" sandbox="allow-scripts allow-forms allow-modals allow-popups" src="${currentIframeSrc}" style="width:1280px;height:820px;border:0"></iframe></body></html>`,
        });
      });
      const openPreviewFrame = async (suffix = '') => {
        currentIframeSrc = suffix ? `${previewUrl}&${suffix}` : previewUrl;
        await page.goto(`${hostUrl}?t=${Date.now()}`, { waitUntil: 'domcontentloaded' });
        return page.frameLocator('#sbx');
      };

      const frame = await openPreviewFrame('v=1');
      await frame.locator('input[type="text"], input:not([type])').first().waitFor({ timeout: 10_000 });
      await frame.locator('input[type="text"], input:not([type])').first().fill('购买全脂牛奶');
      await frame.locator('button[type="submit"], form button, button:has-text("添加"), button:has-text("新增"), button:has-text("Add")').first().click();
      await frame.locator('text=购买全脂牛奶').first().waitFor({ timeout: 8_000 });

      // Verify persisted via API
      const v1List = extractTodosList(
        await (await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, { headers: { 'X-Atoms-Workspace': wsId } })).json()
      );
      assert.ok(v1List.some((t) => String(t.title || '').includes('购买全脂牛奶')), 'UI added todo must persist in D1');
      summary.apiResults.v1AfterUiAddCount = v1List.length;
      console.log(`✓ V1 verified: UI added "购买全脂牛奶", direct 1-char POST -> HTTP ${v1BadRes.status}`);

      // ---------------------------------------------------------------------
      // 2. Real Agent V2: Add completion status filter (keep 2-char rule & data)
      // ---------------------------------------------------------------------
      console.log('[acceptance] Step 2: Running REAL Agent V2 edit (add completion status filter)...');
      const v2Turn = await runRealAgentTurn(
        workerOrigin,
        projectId,
        wsId,
        '在当前待办应用基础上增加按完成状态筛选的功能：在页面上提供「全部」「未完成」「已完成」三个筛选按钮，点击后过滤列表显示。严禁更改后端 2 个字的最短标题校验规则，严禁更改集合名 todos，保留所有已有待办数据和增删改功能。'
      );
      assert.ok(v2Turn.createdVersion, `V2 Agent edit failed: ${JSON.stringify(v2Turn.draftSaved || v2Turn.runError)}`);
      const v2 = v2Turn.createdVersion;
      summary.versions.v2 = { id: v2.id, versionNum: v2.versionNum, runId: v2Turn.runId };
      console.log(`✓ V2 created: ${v2.id} (v${v2.versionNum})`);

      const frameV2 = await openPreviewFrame('v=2');
      await frameV2.locator('text=购买全脂牛奶').first().waitFor({ timeout: 10_000 });
      await frameV2.locator('button:has-text("已完成")').first().click();
      await page.waitForTimeout(400);
      assert.equal(await frameV2.locator('text=购买全脂牛奶').count(), 0, 'V2 已完成 filter should hide active todo');
      await frameV2.locator('button:has-text("未完成")').first().click();
      await frameV2.locator('text=购买全脂牛奶').first().waitFor({ timeout: 5_000 });
      console.log('✓ V2 verified: 全部/未完成/已完成 filters work and V1 persisted todo remained intact');

      // ---------------------------------------------------------------------
      // 3. Real Agent V3: Change min title length from 2 -> 5 chars (keep filter & data)
      // ---------------------------------------------------------------------
      console.log('[acceptance] Step 3: Running REAL Agent V3 edit (change min title length to 5)...');
      const v3Turn = await runRealAgentTurn(
        workerOrigin,
        projectId,
        wsId,
        '把 server/index.mjs 中新增和更新待办时的标题最短长度校验从 2 个字严格改为至少 5 个字（去除首尾空格后 length < 5 返回 HTTP 400），前端提示也同步更新为至少 5 个字。完整保留「全部 / 未完成 / 已完成」筛选按钮、集合名 todos 与已有数据。'
      );
      assert.ok(v3Turn.createdVersion, `V3 Agent edit failed: ${JSON.stringify(v3Turn.draftSaved || v3Turn.runError)}`);
      const v3 = v3Turn.createdVersion;
      summary.versions.v3 = { id: v3.id, versionNum: v3.versionNum, runId: v3Turn.runId };
      console.log(`✓ V3 created: ${v3.id} (v${v3.versionNum})`);

      // 4-char must be rejected with 400; 5-char must be accepted with 201
      const v3FourRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
        body: JSON.stringify({ title: '测试四个' }),
      });
      assert.equal(v3FourRes.status, 400, `V3 4-char POST expected 400, got ${v3FourRes.status}`);

      const v3FiveRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
        body: JSON.stringify({ title: '测试五个字' }),
      });
      assert.equal(v3FiveRes.status, 201, `V3 5-char POST expected 201, got ${v3FiveRes.status}`);
      summary.apiResults.v3FourCharStatus = v3FourRes.status;
      summary.apiResults.v3FiveCharStatus = v3FiveRes.status;

      // Refresh preview + restart sandbox -> previous todos remain & filter still works
      const restartRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/restart`, {
        method: 'POST',
        headers: { 'X-Atoms-Workspace': wsId },
      });
      assert.equal(restartRes.status, 200);
      const restartJson = await restartRes.json();
      summary.apiResults.v3RestartPid = restartJson.pid;

      const frameV3 = await openPreviewFrame('v=3');
      await frameV3.locator('text=购买全脂牛奶').first().waitFor({ timeout: 10_000 });
      await frameV3.locator('text=测试五个字').first().waitFor({ timeout: 5_000 });
      await frameV3.locator('button:has-text("已完成")').first().click();
      await page.waitForTimeout(350);
      assert.equal(await frameV3.locator('text=测试五个字').count(), 0, 'V3 filter still hides active todos under 已完成');
      console.log(`✓ V3 verified: 4-char -> 400, 5-char -> 201, filter intact, data survived reload & restart (new pid=${restartJson.pid})`);

      // ---------------------------------------------------------------------
      // 4. Rollback V3 -> V2: filter stays, 2-char rule restored, data preserved
      // ---------------------------------------------------------------------
      console.log('[acceptance] Step 4: Rolling back V3 -> V2...');
      const rbRes = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
        body: JSON.stringify({ versionId: v2.id, workspaceId: wsId }),
      });
      assert.equal(rbRes.status, 200);

      const rbOneChar = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
        body: JSON.stringify({ title: '一' }),
      });
      assert.equal(rbOneChar.status, 400, `Rollback V2 1-char expected 400, got ${rbOneChar.status}`);

      const rbTwoChar = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
        body: JSON.stringify({ title: '两字' }),
      });
      assert.equal(rbTwoChar.status, 201, `Rollback V2 2-char expected 201, got ${rbTwoChar.status}`);
      summary.apiResults.rollbackToV2 = {
        targetVersionId: v2.id,
        oneCharStatus: rbOneChar.status,
        twoCharStatus: rbTwoChar.status,
      };

      const frameRb = await openPreviewFrame('v=rb2');
      await frameRb.locator('text=购买全脂牛奶').first().waitFor({ timeout: 10_000 });
      await frameRb.locator('text=两字').first().waitFor({ timeout: 5_000 });
      assert.ok((await frameRb.locator('button:has-text("已完成")').count()) > 0, 'Filter button must remain after rollback to V2');
      console.log('✓ Rollback V3 -> V2 verified: filter intact, 2-char rule restored (1-char->400, 2-char->201), D1 data preserved');

      // ---------------------------------------------------------------------
      // 5. Simulate boot failure -> Agent receives logs & retries; if unfixable, old V2 stays alive
      // ---------------------------------------------------------------------
      console.log('[acceptance] Step 5: Simulating persistent boot failure with real Agent retries & draft fallback...');
      daemon.injectBootFault(projectId, {
        count: 10,
        error: 'Backend exited before becoming healthy (exitCode=1): ReferenceError: simulatedBootCrash is not defined',
        stderr: 'ReferenceError: simulatedBootCrash is not defined\n    at server/index.mjs:1:1',
      });
      const failTurn = await runRealAgentTurn(
        workerOrigin,
        projectId,
        wsId,
        '在 server/index.mjs 的 GET /health 响应中增加一个 uptimeSeconds 字段，其他保持不变。'
      );
      daemon.clearBootFault(projectId);

      assert.ok(failTurn.repairStages.length >= 2, `Expected Agent to retry up to cap (2), got ${failTurn.repairStages.length}`);
      assert.ok(failTurn.draftSaved, 'When boot repair fails after retries, Worker must emit draft_saved instead of switching active version');

      // Confirm active version is STILL V2 and V2 live backend is still serving 200 OK
      const projAfterFail = await (
        await fetch(`${workerOrigin}/api/projects/${projectId}`, { headers: { 'X-Atoms-Workspace': wsId } })
      ).json();
      assert.equal(projAfterFail.project.activeVersionId, v2.id, 'Active version must remain V2 when boot repair fails');
      const liveAfterFailRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        headers: { 'X-Atoms-Workspace': wsId },
      });
      assert.equal(liveAfterFailRes.status, 200, 'Previous working V2 backend must remain online after failed run');
      summary.apiResults.bootFailureSimulation = {
        runId: failTurn.runId,
        repairRetriesTriggered: failTurn.repairStages.length,
        draftSaved: Boolean(failTurn.draftSaved),
        draftDiagnostics: (failTurn.draftSaved?.diagnostics || []).slice(0, 2),
        activeVersionPreserved: projAfterFail.project.activeVersionId === v2.id,
        liveBackendStatusAfterFailure: liveAfterFailRes.status,
      };
      console.log(`✓ Boot failure simulation verified: Agent retried ${failTurn.repairStages.length} time(s), saved draft, preserved live V2 (HTTP 200)`);
    } finally {
      await browser.close();
    }

    // Cleanup project & sandbox
    await fetch(`${workerOrigin}/api/projects/${projectId}`, {
      method: 'DELETE',
      headers: { 'X-Atoms-Workspace': wsId },
    });
    assert.equal(daemon.registry.has(projectId), false, 'Sandbox destroyed on cleanup');

    console.log('\n✅ REAL AGENT FULLSTACK SANDBOX ACCEPTANCE PASSED');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    wranglerChild.kill('SIGTERM');
    await daemon.close();
  }
}

await main();
