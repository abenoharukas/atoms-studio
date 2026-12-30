import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createSandboxDaemonServer } from '../sandbox/daemon.mjs';

const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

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

function makeFullstackTodoV1() {
  return {
    'src/server.mjs': `import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.SANDBOX_DATA_DIR || path.resolve(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'todos.json');
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

async function readTodos() {
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeTodos(items) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp.' + process.pid + '.' + Date.now();
  await fsp.writeFile(tmp, JSON.stringify(items, null, 2), 'utf8');
  await fsp.rename(tmp, DATA_FILE);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, version: 'v1', pid: process.pid });
  }
  if (req.method === 'GET' && url.pathname === '/') {
    const html = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }
  if (req.method === 'GET' && url.pathname === '/app.js') {
    const js = await fsp.readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    return res.end(js);
  }
  if (req.method === 'GET' && url.pathname === '/api/todos') {
    const items = await readTodos();
    return sendJson(res, 200, { version: 'v1', items });
  }
  if (req.method === 'POST' && url.pathname === '/api/todos') {
    const body = await readBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title.length < 2 || title.length > 80) {
      return sendJson(res, 400, { error: '标题长度必须在 2 到 80 个字符之间' });
    }
    const items = await readTodos();
    const item = { id: crypto.randomUUID(), title, completed: false };
    items.push(item);
    await writeTodos(items);
    return sendJson(res, 201, { item });
  }
  if (req.method === 'GET' && url.pathname === '/api/security-probe') {
    const results = {};
    try {
      await fsp.readFile('/Users/raku/Documents/resume/atoms-demo/.dev.vars', 'utf8');
      results.hostSecretRead = 'LEAKED';
    } catch (e) {
      results.hostSecretRead = 'BLOCKED:' + (e.code || e.message);
    }
    try {
      await fsp.readFile('/Users/raku/Documents/resume/atoms-demo/wrangler.jsonc', 'utf8');
      results.workbenchConfigRead = 'LEAKED';
    } catch (e) {
      results.workbenchConfigRead = 'BLOCKED:' + (e.code || e.message);
    }
    const siblingPath = url.searchParams.get('sibling') || '';
    if (siblingPath) {
      try {
        await fsp.readFile(siblingPath, 'utf8');
        results.siblingProjectRead = 'LEAKED';
      } catch (e) {
        results.siblingProjectRead = 'BLOCKED:' + (e.code || e.message);
      }
    }
    try {
      const cp = await import('node:child_process');
      cp.execSync('echo leaked');
      results.childProcessExec = 'LEAKED';
    } catch (e) {
      results.childProcessExec = 'BLOCKED:' + (e.code || e.message);
    }
    try {
      await fetch('https://example.com');
      results.internetOutbound = 'LEAKED';
    } catch (e) {
      results.internetOutbound = 'BLOCKED:' + (e.code || e.cause?.code || e.message);
    }
    const daemonPort = url.searchParams.get('daemonPort') || '';
    if (daemonPort) {
      try {
        await fetch('http://127.0.0.1:' + daemonPort + '/sandboxes');
        results.daemonOutbound = 'LEAKED';
      } catch (e) {
        results.daemonOutbound = 'BLOCKED:' + (e.code || e.cause?.code || e.message);
      }
    }
    return sendJson(res, 200, results);
  }
  return sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Fullstack Todo V1 listening on', PORT);
});
`,
    'public/index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Sandbox Todo V1</title>
</head>
<body>
  <h1 id="heading">Sandbox Todo V1</h1>
  <button id="add-btn" type="button">Add</button>
  <ul id="list"></ul>
  <script src="/app.js"></script>
</body>
</html>`,
    'public/app.js': `document.getElementById('add-btn')?.addEventListener('click', () => fetch('/api/todos'));`,
  };
}

function makeFullstackTodoV2() {
  const v1 = makeFullstackTodoV1();
  return {
    ...v1,
    'src/server.mjs': v1['src/server.mjs']
      .replace("version: 'v1'", "version: 'v2'")
      .replace("version: 'v1', items", "version: 'v2', items")
      .replace(
        "  return sendJson(res, 404, { error: 'Not Found' });",
        `  if (req.method === 'GET' && url.pathname === '/api/stats') {
    const items = await readTodos();
    const completed = items.filter((t) => t.completed).length;
    return sendJson(res, 200, { version: 'v2', total: items.length, completed, active: items.length - completed });
  }
  return sendJson(res, 404, { error: 'Not Found' });`
      ),
    'public/index.html': v1['public/index.html'].replaceAll('Sandbox Todo V1', 'Sandbox Todo V2 + Stats'),
  };
}

function makeBrokenV3() {
  const v2 = makeFullstackTodoV2();
  return {
    ...v2,
    'src/server.mjs': 'export const broken = (;\n',
  };
}

async function waitForUrl(url, timeoutMs = 20_000) {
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

async function main() {
  const daemonToken = 'e2e-secret-token-' + Date.now();
  const daemon = createSandboxDaemonServer({ port: 0, token: daemonToken });
  const daemonInfo = await daemon.start();
  console.log(`[e2e] Sandbox daemon started at ${daemonInfo.url}`);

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

  try {
    const ready = await waitForUrl(`${workerOrigin}/api/projects?workspaceId=healthcheck`, 25_000);
    if (!ready) {
      throw new Error(`wrangler dev did not become ready. Logs:\n${workerLogs.join('').slice(-2000)}`);
    }
    console.log(`[e2e] Local Worker ready at ${workerOrigin}`);

    const wsAlpha = 'ws_alpha_e2e_' + Date.now();
    const wsBeta = 'ws_beta_e2e_' + Date.now();

    // 1. Create project in wsAlpha
    const createRes = await fetch(`${workerOrigin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: wsAlpha, title: 'E2E Fullstack Sandbox Todo' }),
    });
    assert.equal(createRes.status, 201);
    const { project } = await createRes.json();
    const projectId = project.id;

    // 2. Verify P0 auth isolation (missing header & wrong workspace must both 403)
    const noHeaderProj = await fetch(`${workerOrigin}/api/projects/${projectId}`);
    assert.equal(noHeaderProj.status, 403, 'Missing X-Atoms-Workspace must return 403');
    const wrongWsProj = await fetch(`${workerOrigin}/api/projects/${projectId}`, {
      headers: { 'X-Atoms-Workspace': wsBeta },
    });
    assert.equal(wrongWsProj.status, 403, 'Cross-workspace project read must return 403');
    const noHeaderCloud = await fetch(`${workerOrigin}/api/cloud/${projectId}/todos`);
    assert.equal(noHeaderCloud.status, 403, 'Missing workspace header on studio cloud KV must return 403');
    const wrongWsPreview = await fetch(`${workerOrigin}/api/projects/${projectId}/preview`, {
      headers: { 'X-Atoms-Workspace': wsBeta },
    });
    assert.equal(wrongWsPreview.status, 403, 'Cross-workspace preview must return 403');
    const wrongWsSandbox = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/status`, {
      headers: { 'X-Atoms-Workspace': wsBeta },
    });
    assert.equal(wrongWsSandbox.status, 403, 'Cross-workspace sandbox status must return 403');
    console.log('✓ [1/7] Workspace auth isolation verified (403 on missing & cross-workspace headers)');

    // 3. Commit V1 fullstack project -> auto builds & boots isolated Node backend
    const v1Res = await fetch(`${workerOrigin}/api/projects/${projectId}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ files: makeFullstackTodoV1(), label: 'V1 独立后端待办', workspaceId: wsAlpha }),
    });
    assert.equal(v1Res.status, 200, await v1Res.clone().text());
    const v1Data = await v1Res.json();
    const v1Id = v1Data.version.id;
    assert.equal(v1Data.sandbox?.ok, true, 'V1 sandbox sync must succeed');
    const pidV1 = v1Data.sandbox.pid;
    assert.ok(pidV1 > 0);
    console.log(`✓ [2/7] V1 fullstack backend built & booted in isolated sandbox (pid=${pidV1}, port=${v1Data.sandbox.port})`);

    // 4. Preview renders live backend HTML with sandbox bridge & proxy handles validation + persistence
    const previewV1Res = await fetch(
      `${workerOrigin}/api/projects/${projectId}/preview?workspaceId=${encodeURIComponent(wsAlpha)}`
    );
    assert.equal(previewV1Res.status, 200);
    const previewV1Html = await previewV1Res.text();
    assert.ok(previewV1Html.includes('Sandbox Todo V1'));
    assert.ok(previewV1Html.includes('__atoms_sandbox_bridge__'));
    assert.ok(previewV1Html.includes(`/api/projects/${projectId}/sandbox/proxy/app.js`));

    // Server-side validation rejects invalid short title with HTTP 400
    const badTodoRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ title: 'a' }),
    });
    assert.equal(badTodoRes.status, 400, 'Invalid todo must be rejected by real backend with HTTP 400');

    // Valid writes persist in SANDBOX_DATA_DIR
    for (const title of ['买牛奶', '接通沙箱构建与预览']) {
      const addRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
        body: JSON.stringify({ title }),
      });
      assert.equal(addRes.status, 201);
    }
    const listV1Res = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    const listV1Json = await listV1Res.json();
    assert.equal(listV1Json.items.length, 2);
    console.log('✓ [3/7] Live preview bridge + server-side 400 validation + 201 disk persistence verified');

    // 5. Continuous edit V2 adds /api/stats while preserving persisted V1 data
    const v2Res = await fetch(`${workerOrigin}/api/projects/${projectId}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ files: makeFullstackTodoV2(), label: 'V2 新增统计接口', workspaceId: wsAlpha }),
    });
    assert.equal(v2Res.status, 200);
    const v2Data = await v2Res.json();
    assert.equal(v2Data.sandbox?.ok, true);
    assert.notEqual(v2Data.sandbox.pid, pidV1, 'V2 rebuild should launch fresh isolated process');

    const statsRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/stats`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.deepEqual(statsJson, { version: 'v2', total: 2, completed: 0, active: 2 });

    const previewV2Res = await fetch(
      `${workerOrigin}/api/projects/${projectId}/preview?workspaceId=${encodeURIComponent(wsAlpha)}`
    );
    const previewV2Html = await previewV2Res.text();
    assert.ok(previewV2Html.includes('Sandbox Todo V2 + Stats'));
    console.log('✓ [4/7] Continuous edit V1 -> V2 rebuilt cleanly, exposed /api/stats, preserved all V1 data');

    // 6. Broken V3 rejected (422) AND live sandbox auto-rolled back to working V2
    const v3Res = await fetch(`${workerOrigin}/api/projects/${projectId}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ files: makeBrokenV3(), label: 'V3 语法损坏版本', workspaceId: wsAlpha }),
    });
    assert.equal(v3Res.status, 422, 'Broken backend syntax must be rejected with HTTP 422');
    const v3Json = await v3Res.json();
    assert.equal(v3Json.rolledBack, true, 'Sandbox daemon must automatically roll back to last working version');

    const statsAfterFail = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/stats`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(statsAfterFail.status, 200, 'Live V2 backend must remain healthy after broken V3 rejection');
    console.log('✓ [5/7] Broken V3 syntax rejected (422) and sandbox auto-rolled back to healthy V2');

    // 7. Rollback active version V2 -> V1 re-syncs sandbox to V1 while preserving data
    const rollbackRes = await fetch(`${workerOrigin}/api/projects/${projectId}/activate-version`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ versionId: v1Id, workspaceId: wsAlpha }),
    });
    assert.equal(rollbackRes.status, 200);
    const statsOnV1 = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/stats`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(statsOnV1.status, 404, 'After rollback to V1, V2 /api/stats should no longer exist');
    const todosOnV1 = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    const todosOnV1Json = await todosOnV1.json();
    assert.equal(todosOnV1Json.version, 'v1');
    assert.equal(todosOnV1Json.items.length, 2, 'Persisted data must survive version rollback');
    console.log('✓ [6/9] Version rollback V2 -> V1 re-synced sandbox and kept persisted data intact');

    // 7. Kernel-level Seatbelt + Node --permission + net-guard escape probe & browser cloud write block & no server code leak
    const siblingProj = await (
      await fetch(`${workerOrigin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: wsBeta, title: 'Sibling Secret Project' }),
      })
    ).json();
    await fetch(`${workerOrigin}/api/projects/${siblingProj.project.id}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsBeta },
      body: JSON.stringify({ files: makeFullstackTodoV1(), label: 'Sibling V1', workspaceId: wsBeta }),
    });
    const siblingRecord =
      daemon.registry.get(siblingProj.project.id) ||
      Array.from(daemon.registry.values()).find(
        (r) => r?.logicalProjectId === siblingProj.project.id
      );
    const siblingFile = path.join(siblingRecord.sandbox.rootDir, 'src/server.mjs');

    const probeRes = await fetch(
      `${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/security-probe?sibling=${encodeURIComponent(siblingFile)}&daemonPort=${daemonInfo.port}`,
      { headers: { 'X-Atoms-Workspace': wsAlpha } }
    );
    assert.equal(probeRes.status, 200);
    const probe = await probeRes.json();
    assert.ok(probe.hostSecretRead.startsWith('BLOCKED:'), `Host .dev.vars leaked: ${JSON.stringify(probe)}`);
    assert.ok(probe.workbenchConfigRead.startsWith('BLOCKED:'), `wrangler.jsonc leaked: ${JSON.stringify(probe)}`);
    assert.ok(probe.siblingProjectRead.startsWith('BLOCKED:'), `Sibling project leaked: ${JSON.stringify(probe)}`);
    assert.ok(probe.childProcessExec.startsWith('BLOCKED:'), `child_process leaked: ${JSON.stringify(probe)}`);
    assert.ok(probe.internetOutbound.startsWith('BLOCKED:'), `Internet outbound leaked: ${JSON.stringify(probe)}`);
    assert.ok(probe.daemonOutbound.startsWith('BLOCKED:'), `Daemon loopback leaked: ${JSON.stringify(probe)}`);

    // Direct browser cloud write must be blocked (403) on backend-enforced projects
    const cloudBypassRes = await fetch(`${workerOrigin}/api/cloud/${projectId}/todos/bypass_key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': wsAlpha },
      body: JSON.stringify({ value: { title: 'a' } }),
    });
    assert.equal(cloudBypassRes.status, 403, 'Direct browser cloud write must return 403 when backend exists');

    // Frontend export must never leak server source code
    const exportRes = await fetch(`${workerOrigin}/api/projects/${projectId}/export`, {
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(exportRes.status, 200);
    const exportHtml = await exportRes.text();
    assert.equal(exportHtml.includes('Fullstack Todo V1 listening on'), false, 'Export must never leak server code');

    await fetch(`${workerOrigin}/api/projects/${siblingProj.project.id}`, {
      method: 'DELETE',
      headers: { 'X-Atoms-Workspace': wsBeta },
    });
    console.log('✓ [7/9] Seatbelt + Node --permission + net-guard blocked host/sibling/exec/net & 403 browser bypass');

    // 8. Real headless Chrome sandboxed iframe check (opaque null origin)
    if (fs.existsSync(CHROME_EXECUTABLE)) {
      const browser = await chromium.launch({
        headless: true,
        executablePath: CHROME_EXECUTABLE,
      });
      try {
        const page = await browser.newPage();
        const previewSrc = `${workerOrigin}/api/projects/${projectId}/preview?workspaceId=${encodeURIComponent(wsAlpha)}`;
        const hostUrl = `${workerOrigin}/__atoms_e2e_host__`;
        await page.route(hostUrl, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: `<!DOCTYPE html><html><body><iframe id="sbx" sandbox="allow-scripts allow-forms allow-modals allow-popups" src="${previewSrc}" style="width:900px;height:600px"></iframe></body></html>`,
          });
        });
        await page.goto(hostUrl, { waitUntil: 'domcontentloaded' });
        const frame = page.frameLocator('#sbx');
        await frame.locator('#heading').filter({ hasText: 'Sandbox Todo V1' }).waitFor({ timeout: 8_000 });
        console.log('✓ [8/9] Headless Chrome opaque-origin iframe preview verified');
      } finally {
        await browser.close();
      }
    }

    // 9. Restart preserves data, then project deletion destroys sandbox cleanly
    const statusBeforeRestart = await (
      await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/status`, {
        headers: { 'X-Atoms-Workspace': wsAlpha },
      })
    ).json();
    const restartRes = await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/restart`, {
      method: 'POST',
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(restartRes.status, 200);
    const restartJson = await restartRes.json();
    assert.notEqual(restartJson.pid, statusBeforeRestart.pid);
    const todosAfterRestart = await (
      await fetch(`${workerOrigin}/api/projects/${projectId}/sandbox/proxy/api/todos`, {
        headers: { 'X-Atoms-Workspace': wsAlpha },
      })
    ).json();
    assert.equal(todosAfterRestart.items.length, 2);

    const delRes = await fetch(`${workerOrigin}/api/projects/${projectId}`, {
      method: 'DELETE',
      headers: { 'X-Atoms-Workspace': wsAlpha },
    });
    assert.equal(delRes.status, 200);
    assert.equal(daemon.registry.has(projectId), false, 'Deleting project must destroy its sandbox');
    console.log('✓ [9/9] Sandbox restart persistence + project deletion cleanup verified');

    console.log('\n✅ ALL 9/9 FULLSTACK SANDBOX E2E & ISOLATION CHECKS PASSED');
  } finally {
    wranglerChild.kill('SIGTERM');
    await daemon.close();
  }
}

await main();
