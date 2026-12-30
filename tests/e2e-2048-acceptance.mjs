// Real-Model End-to-End 2048 Acceptance Test
// Spawns real local wrangler dev (with configured LLM in .dev.vars) + real headless Chrome.
// Verifies: V1 React 2048 generation -> initial playable check (2 tiles, no false game-over) ->
// real keyboard moves & merges -> Restart -> V2 feedback iteration (Undo + Moves counter) ->
// V2 verification -> Rollback V2 -> V1 -> V2.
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
      idempotencyKey: `e2e2048_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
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

/**
 * Extract 2048 board cell values flexibly from a generated React 2048 DOM.
 * Supports explicit data-testid/data-cell attributes OR 16-cell CSS grid containers.
 */
async function inspect2048Frame(frame) {
  return await frame.locator('body').evaluate(() => {
    const bodyText = (document.body.innerText || '').trim();

    // Detect visible game-over overlay/text
    const gameOverRe = /(游戏结束|game\s*over|挑战失败|无法移动)/i;
    let visibleGameOver = false;
    for (const el of document.querySelectorAll('*')) {
      if (el.children.length > 3) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 60 || !gameOverRe.test(txt)) continue;
      const st = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (
        st.display !== 'none' &&
        st.visibility !== 'hidden' &&
        Number(st.opacity) > 0.05 &&
        rect.width > 0 &&
        rect.height > 0
      ) {
        visibleGameOver = true;
        break;
      }
    }

    // Find 16 board cells
    let cells = [];
    const byAttr = Array.from(
      document.querySelectorAll(
        '[data-testid^="cell-"], [data-cell], [data-row][data-col], [role="gridcell"]'
      )
    );
    if (byAttr.length === 16) {
      cells = byAttr;
    } else {
      // Heuristic: find container with exactly 16 direct children that represent tiles/cells
      const candidates = Array.from(document.querySelectorAll('div, section, main')).filter(
        (el) => el.children.length === 16
      );
      for (const container of candidates) {
        const kids = Array.from(container.children);
        const allTileLike = kids.every((k) => {
          const t = (k.textContent || '').trim();
          return t === '' || /^(2|4|8|16|32|64|128|256|512|1024|2048|4096)$/.test(t);
        });
        if (allTileLike) {
          cells = kids;
          break;
        }
      }
    }

    const values = cells.map((c) => {
      const t = (c.textContent || '').trim();
      const n = Number(t);
      return Number.isFinite(n) && n > 0 ? n : 0;
    });

    // Extract score & moves if displayed
    const scoreEl =
      document.querySelector('[data-testid="score"]') ||
      document.querySelector('#score') ||
      Array.from(document.querySelectorAll('*')).find((el) => {
        const txt = (el.textContent || '').trim();
        return el.children.length <= 2 && /^(得分|分数|当前分数|score)\s*[:：]?\s*\d+$/i.test(txt);
      });
    const scoreMatch = (scoreEl?.textContent || '').match(/\d+/);
    const score = scoreMatch ? Number(scoreMatch[0]) : null;

    const movesEl =
      document.querySelector('[data-testid="moves"]') ||
      document.querySelector('#moves') ||
      Array.from(document.querySelectorAll('*')).find((el) => {
        const txt = (el.textContent || '').trim();
        return el.children.length <= 2 && /^(步数|移动步数|moves)\s*[:：]?\s*\d+$/i.test(txt);
      });
    const movesMatch = (movesEl?.textContent || '').match(/\d+/);
    const moves = movesMatch ? Number(movesMatch[0]) : null;

    const buttons = Array.from(document.querySelectorAll('button')).map((b) =>
      (b.textContent || '').trim()
    );

    return {
      cellCount: cells.length,
      values,
      nonZeroCount: values.filter((v) => v > 0).length,
      sum: values.reduce((a, b) => a + b, 0),
      visibleGameOver,
      score,
      moves,
      buttons,
      bodyTextSample: bodyText.slice(0, 260),
    };
  });
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    v1: null,
    v2: null,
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

  const wsId = 'ws_e2e_2048_' + Date.now();
  let projectId = '';
  let browser = null;

  try {
    const ready = await waitForUrl(`${workerOrigin}/api/projects?workspaceId=health`, 25_000);
    if (!ready) {
      throw new Error(`wrangler dev failed to start:\n${workerLogs.join('').slice(-2000)}`);
    }
    console.log(`[2048-e2e] Worker ready at ${workerOrigin}`);

    const createRes = await fetch(`${workerOrigin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsId, title: '真实模型 2048 E2E 验收' }),
    });
    assert.equal(createRes.status, 201);
    projectId = (await createRes.json()).project.id;
    report.projectId = projectId;

    // -----------------------------------------------------------------------
    // Turn 1: Real LLM generates React 2048 from scratch
    // -----------------------------------------------------------------------
    console.log('[2048-e2e] Turn 1: Generating React 2048 game with real LLM...');
    const v1Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '请用 React 19 + TypeScript 创建一个经典 2048 小游戏（纯前端内置预览，无需后端，不接入支付或外部通知）。要求：1) 4x4 棋盘，每个格子带 data-cell="row-col" 属性（共 16 个格子），开局严格随机生成 2 个数字方块（2 或 4），开局绝对不能误显示“游戏结束”遮罩；2) 支持键盘方向键（ArrowUp/ArrowDown/ArrowLeft/ArrowRight）和 WASD 合法移动、同数合并并每次合法移动后在空位生成新方块；3) 显示当前分数（带 data-testid="score"）与最高分（使用 window.AtomsCloud 持久化）；4) 提供“重新开始”按钮可重置棋盘和分数；5) 仅在棋盘满且无任何可合并相邻格时显示“游戏结束”。'
    );
    assert.ok(
      v1Turn.createdVersion,
      `V1 generation failed: ${JSON.stringify(v1Turn.draftSaved || v1Turn.runError)}`
    );
    const v1 = v1Turn.createdVersion;
    const isReactV1 = Object.keys(v1.files).some((f) => /\.(tsx|jsx)$/.test(f));
    assert.ok(isReactV1, `V1 should be React TSX/JSX, got files: ${Object.keys(v1.files).join(', ')}`);
    console.log(
      `✓ V1 generated: ${v1.id} (v${v1.versionNum}) model=${v1Turn.modelUsed} repairs=${v1Turn.repairStages.length} (${v1Turn.durationMs}ms)`
    );

    assert.ok(fs.existsSync(CHROME_EXECUTABLE), 'Google Chrome binary required');
    browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_EXECUTABLE,
      args: ['--no-sandbox', '--disable-gpu'],
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const hostUrl = `${workerOrigin}/__atoms_2048_host__`;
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
      await page.waitForTimeout(800);
      return frame;
    };

    // Verify V1 in headless Chrome
    const frameV1 = await openVersionPreview(v1.id, 'v1');
    const v1Init = await inspect2048Frame(frameV1);
    assert.equal(v1Init.cellCount, 16, `V1 expected 16 board cells, got ${v1Init.cellCount}`);
    assert.equal(v1Init.nonZeroCount, 2, `V1 expected 2 initial tiles, got ${v1Init.nonZeroCount}: ${JSON.stringify(v1Init.values)}`);
    assert.equal(v1Init.visibleGameOver, false, 'V1 must NOT show game-over overlay on initial start');

    // Focus iframe and play real keyboard moves
    await frameV1.locator('body').click({ position: { x: 200, y: 200 } });
    const seq = ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown'];
    let movedCount = 0;
    let prevSig = v1Init.values.join(',');
    let afterMoves = v1Init;
    for (const key of seq) {
      await page.keyboard.press(key);
      await page.waitForTimeout(180);
      const snap = await inspect2048Frame(frameV1);
      const sig = snap.values.join(',');
      if (sig !== prevSig) {
        movedCount += 1;
        prevSig = sig;
      }
      afterMoves = snap;
    }
    assert.ok(movedCount >= 2, `V1 board must respond to keyboard moves (movedCount=${movedCount})`);
    assert.ok(afterMoves.sum > v1Init.sum, `V1 tile sum should grow after moves (${v1Init.sum} -> ${afterMoves.sum})`);

    // Click Restart button and verify reset
    const restartBtnV1 = frameV1
      .locator('button:has-text("重新开始"), button:has-text("新游戏"), button:has-text("Restart"), button:has-text("New Game")')
      .first();
    await restartBtnV1.click();
    await page.waitForTimeout(300);
    const v1AfterRestart = await inspect2048Frame(frameV1);
    assert.equal(v1AfterRestart.nonZeroCount, 2, `V1 restart should reset to 2 tiles, got ${v1AfterRestart.nonZeroCount}`);
    assert.equal(v1AfterRestart.visibleGameOver, false, 'V1 restart must not show game-over');
    if (v1AfterRestart.score !== null) {
      assert.equal(v1AfterRestart.score, 0, `V1 restart should reset score to 0, got ${v1AfterRestart.score}`);
    }

    report.v1 = {
      id: v1.id,
      versionNum: v1.versionNum,
      modelUsed: v1Turn.modelUsed,
      repairCount: v1Turn.repairStages.length,
      durationMs: v1Turn.durationMs,
      files: Object.keys(v1.files),
      initialTiles: v1Init.nonZeroCount,
      movedCount,
      sumGrowth: `${v1Init.sum} -> ${afterMoves.sum}`,
      scoreAfterMoves: afterMoves.score,
      restartResetOk: true,
    };
    console.log('✓ V1 browser gameplay verified:', JSON.stringify(report.v1));

    // -----------------------------------------------------------------------
    // Turn 2: Real LLM feedback / feature iteration (Add Undo + Moves counter)
    // -----------------------------------------------------------------------
    console.log('[2048-e2e] Turn 2: Iterating 2048 with Undo button & Moves counter...');
    const v2Turn = await runRealAgentTurn(
      workerOrigin,
      projectId,
      wsId,
      '在当前 2048 游戏基础上进行迭代改进：1) 增加“撤销一步”按钮（支持撤销上一步合法移动，恢复棋盘、分数和步数）；2) 增加“移动步数”统计（带 data-testid="moves"，初始为 0，每次合法移动 +1，撤销时 -1，重新开始时归零）；3) 完整保留原有的 4x4 棋盘（每个格子保留 data-cell 属性）、方向键移动合并、开局 2 个方块、计分和重新开始功能。'
    );
    assert.ok(
      v2Turn.createdVersion,
      `V2 iteration failed: ${JSON.stringify(v2Turn.draftSaved || v2Turn.runError)}`
    );
    const v2 = v2Turn.createdVersion;
    assert.notEqual(v2.id, v1.id);
    console.log(
      `✓ V2 generated: ${v2.id} (v${v2.versionNum}) model=${v2Turn.modelUsed} repairs=${v2Turn.repairStages.length} (${v2Turn.durationMs}ms)`
    );

    const frameV2 = await openVersionPreview(v2.id, 'v2');
    const v2Init = await inspect2048Frame(frameV2);
    assert.equal(v2Init.cellCount, 16, `V2 expected 16 cells, got ${v2Init.cellCount}`);
    assert.equal(v2Init.nonZeroCount, 2, `V2 expected 2 initial tiles, got ${v2Init.nonZeroCount}`);
    assert.equal(v2Init.visibleGameOver, false, 'V2 must NOT show game-over on start');

    const undoBtn = frameV2
      .locator('button:has-text("撤销"), button:has-text("Undo")')
      .first();
    await undoBtn.waitFor({ timeout: 5_000 });

    // Perform a guaranteed legal move and capture before/after
    await frameV2.locator('body').click({ position: { x: 200, y: 200 } });
    const beforeUndoMove = v2Init.values.join(',');
    let v2AfterMove = v2Init;
    for (const key of ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp']) {
      await page.keyboard.press(key);
      await page.waitForTimeout(220);
      const snap = await inspect2048Frame(frameV2);
      if (snap.values.join(',') !== beforeUndoMove) {
        v2AfterMove = snap;
        break;
      }
    }
    assert.notEqual(v2AfterMove.values.join(','), beforeUndoMove, 'V2 move must change board');
    if (v2AfterMove.moves !== null) {
      assert.equal(v2AfterMove.moves, 1, `V2 moves after 1 legal move should be 1, got ${v2AfterMove.moves}`);
    }

    // Click Undo -> board & moves must restore!
    await undoBtn.click();
    await page.waitForTimeout(250);
    const v2AfterUndo = await inspect2048Frame(frameV2);
    assert.equal(
      v2AfterUndo.values.join(','),
      beforeUndoMove,
      `V2 Undo must restore previous board (${beforeUndoMove}), got ${v2AfterUndo.values.join(',')}`
    );
    if (v2AfterUndo.moves !== null) {
      assert.equal(v2AfterUndo.moves, 0, `V2 Undo should restore moves to 0, got ${v2AfterUndo.moves}`);
    }

    report.v2 = {
      id: v2.id,
      versionNum: v2.versionNum,
      modelUsed: v2Turn.modelUsed,
      repairCount: v2Turn.repairStages.length,
      durationMs: v2Turn.durationMs,
      files: Object.keys(v2.files),
      movesAfterOneMove: v2AfterMove.moves,
      undoRestoredExactBoard: true,
    };
    console.log('✓ V2 Undo & Moves verified:', JSON.stringify(report.v2));

    // -----------------------------------------------------------------------
    // Turn 3: Version Rollback V2 -> V1 -> V2
    // -----------------------------------------------------------------------
    const rbV1Res = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ versionId: v1.id }),
    });
    assert.equal(rbV1Res.status, 200);
    const rbV1Data = await rbV1Res.json();
    assert.equal(rbV1Data.project.activeVersionId, v1.id);

    const frameRbV1 = await openVersionPreview(v1.id, 'rb-v1');
    const rbV1Snap = await inspect2048Frame(frameRbV1);
    assert.equal(rbV1Snap.cellCount, 16);
    assert.equal(rbV1Snap.nonZeroCount, 2);
    assert.equal(
      rbV1Snap.buttons.some((b) => /撤销|Undo/i.test(b)),
      false,
      'Rolled-back V1 must not contain V2 Undo button'
    );

    const fwdV2Res = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsId },
      body: JSON.stringify({ versionId: v2.id }),
    });
    assert.equal(fwdV2Res.status, 200);
    const fwdV2Data = await fwdV2Res.json();
    assert.equal(fwdV2Data.project.activeVersionId, v2.id);

    const frameFwdV2 = await openVersionPreview(v2.id, 'fwd-v2');
    const fwdV2Snap = await inspect2048Frame(frameFwdV2);
    assert.equal(
      fwdV2Snap.buttons.some((b) => /撤销|Undo/i.test(b)),
      true,
      'Restored V2 must contain Undo button'
    );

    assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);
    report.rollback = {
      rolledBackToV1: true,
      v1UndoAbsent: true,
      switchedBackToV2: true,
      v2UndoPresent: true,
      pageErrors: pageErrors.length,
    };
    console.log('\n✅ REAL-MODEL 2048 E2E ACCEPTANCE PASSED!');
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
  console.error('❌ REAL-MODEL 2048 E2E FAILED:', err);
  process.exit(1);
});
