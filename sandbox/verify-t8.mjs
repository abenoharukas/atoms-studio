import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createSandbox,
  destroySandbox,
  getSandboxLogs,
  getSandboxMetrics,
  restartBackendServer,
  runBuildCommand,
  startBackendServer,
  writeProjectFiles,
} from './local-runner.mjs';

const TODO_BACKEND_SOURCE = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.PORT || 0);
const DATA_DIR = process.env.SANDBOX_DATA_DIR;
if (!DATA_DIR) {
  console.error('SANDBOX_DATA_DIR is required');
  process.exit(1);
}

const DATA_FILE = path.join(DATA_DIR, 'todos.json');
const HTML_FILE = path.resolve(process.cwd(), 'public', 'index.html');

async function readTodos() {
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeTodosAtomically(todos) {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const tmpFile = path.join(DATA_DIR, \`.todos.\${process.pid}.\${crypto.randomBytes(4).toString('hex')}.tmp\`);
  await fsp.writeFile(tmpFile, JSON.stringify(todos, null, 2), 'utf8');
  await fsp.rename(tmpFile, DATA_FILE);
}

function validateTitle(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Title must be a string' };
  }
  const title = raw.trim();
  if (!title) {
    return { ok: false, error: 'Title cannot be empty' };
  }
  if (title.length < 2) {
    return { ok: false, error: 'Title must be at least 2 characters long' };
  }
  if (title.length > 80) {
    return { ok: false, error: 'Title must be at most 80 characters long' };
  }
  return { ok: true, title };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 64 * 1024) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, pid: process.pid });
    }

    if (method === 'GET' && pathname === '/') {
      const html = await fsp.readFile(HTML_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (method === 'GET' && pathname === '/api/env-check') {
      return sendJson(res, 200, {
        keys: Object.keys(process.env).sort(),
        nodeEnv: process.env.NODE_ENV ?? null,
        hasDataDir: Boolean(process.env.SANDBOX_DATA_DIR),
      });
    }

    if (method === 'GET' && pathname === '/api/todos') {
      const todos = await readTodos();
      return sendJson(res, 200, { todos });
    }

    if (method === 'POST' && pathname === '/api/todos') {
      const body = await readJsonBody(req);
      const check = validateTitle(body.title);
      if (!check.ok) {
        return sendJson(res, 400, { error: check.error });
      }
      const todos = await readTodos();
      const todo = {
        id: crypto.randomUUID(),
        title: check.title,
        completed: false,
        createdAt: new Date().toISOString(),
      };
      todos.push(todo);
      await writeTodosAtomically(todos);
      return sendJson(res, 201, { todo });
    }

    const itemMatch = pathname.match(/^\\/api\\/todos\\/([^/]+)$/);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        const todos = await readTodos();
        const target = todos.find((t) => t.id === id);
        if (!target) {
          return sendJson(res, 404, { error: 'Todo not found' });
        }
        if (body.title !== undefined) {
          const check = validateTitle(body.title);
          if (!check.ok) {
            return sendJson(res, 400, { error: check.error });
          }
          target.title = check.title;
        }
        if (body.completed !== undefined) {
          if (typeof body.completed !== 'boolean') {
            return sendJson(res, 400, { error: 'completed must be a boolean' });
          }
          target.completed = body.completed;
        }
        target.updatedAt = new Date().toISOString();
        await writeTodosAtomically(todos);
        return sendJson(res, 200, { todo: target });
      }

      if (method === 'DELETE') {
        const todos = await readTodos();
        const next = todos.filter((t) => t.id !== id);
        if (next.length === todos.length) {
          return sendJson(res, 404, { error: 'Todo not found' });
        }
        await writeTodosAtomically(next);
        return sendJson(res, 200, { deleted: true, id });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err && typeof err.statusCode === 'number' ? err.statusCode : 500;
    return sendJson(res, status, { error: err instanceof Error ? err.message : 'Internal error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(\`[todo-backend] listening on http://127.0.0.1:\${boundPort} (pid=\${process.pid})\`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
`;

const TODO_FRONTEND_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sandbox Todo App</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 560px; margin: 2rem auto; padding: 0 1rem; }
    form { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
    input[type="text"] { flex: 1; padding: 0.5rem; }
    .error { color: #b91c1c; min-height: 1.25rem; font-size: 0.9rem; }
    ul { list-style: none; padding: 0; }
    li { display: flex; align-items: center; justify-content: space-between; padding: 0.5rem 0; border-bottom: 1px solid #e5e7eb; }
    .done { text-decoration: line-through; color: #6b7280; }
  </style>
</head>
<body>
  <h1>Sandbox Todo App</h1>
  <form id="todo-form">
    <input id="todo-input" type="text" placeholder="Add a todo (2-80 chars)" />
    <button type="submit">Add</button>
  </form>
  <div id="error" class="error"></div>
  <ul id="todo-list"></ul>
  <script>
    const form = document.getElementById('todo-form');
    const input = document.getElementById('todo-input');
    const list = document.getElementById('todo-list');
    const errorEl = document.getElementById('error');

    async function loadTodos() {
      const res = await fetch('/api/todos');
      const data = await res.json();
      list.innerHTML = '';
      for (const todo of data.todos || []) {
        const li = document.createElement('li');
        const label = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(todo.completed);
        cb.onchange = async () => {
          await fetch('/api/todos/' + encodeURIComponent(todo.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ completed: cb.checked }),
          });
          await loadTodos();
        };
        const span = document.createElement('span');
        span.textContent = ' ' + todo.title;
        if (todo.completed) span.className = 'done';
        label.append(cb, span);

        const del = document.createElement('button');
        del.textContent = 'Delete';
        del.onclick = async () => {
          await fetch('/api/todos/' + encodeURIComponent(todo.id), { method: 'DELETE' });
          await loadTodos();
        };
        li.append(label, del);
        list.append(li);
      }
    }

    form.onsubmit = async (e) => {
      e.preventDefault();
      errorEl.textContent = '';
      const res = await fetch('/api/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: input.value }),
      });
      const data = await res.json();
      if (!res.ok) {
        errorEl.textContent = data.error || 'Validation failed';
        return;
      }
      input.value = '';
      await loadTodos();
    };

    loadTodos();
  </script>
</body>
</html>
`;

async function requestJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const data = await res.json();
  return { status: res.status, data };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

async function main() {
  // Inject canary workbench secrets into the parent process env so isolation is strictly verified.
  process.env.FALLBACK_LLM_API_KEY =
    process.env.FALLBACK_LLM_API_KEY || 'sk-canary-workbench-secret-do-not-leak';
  process.env.CLOUDFLARE_API_TOKEN =
    process.env.CLOUDFLARE_API_TOKEN || 'cf-canary-token-do-not-leak';
  process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'ghp_canary_token_do_not_leak';
  process.env.AWS_SECRET_ACCESS_KEY =
    process.env.AWS_SECRET_ACCESS_KEY || 'aws-canary-secret-do-not-leak';
  process.env.ATOMS_HOST_CANARY = 'workbench-host-canary-do-not-leak';

  const checks = [];
  let sandbox = null;

  try {
    sandbox = await createSandbox('t8-todo-backend');

    // 0. Guardrail check: path traversal must be rejected.
    let traversalBlocked = false;
    try {
      await writeProjectFiles(sandbox, { '../escape.txt': 'nope' });
    } catch {
      traversalBlocked = true;
    }
    assert.equal(traversalBlocked, true, 'Path traversal should be blocked');
    checks.push({ name: 'path_traversal_guard', passed: true });

    // Write backend + frontend files into isolated sandbox.
    await writeProjectFiles(sandbox, {
      'src/server.mjs': TODO_BACKEND_SOURCE,
      'public/index.html': TODO_FRONTEND_HTML,
    });

    // 0b. Guardrail check: build command hard timeout kills hung child process.
    const timeoutRes = await runBuildCommand(
      sandbox,
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      { timeoutMs: 200 }
    );
    assert.equal(timeoutRes.ok, false, 'Hung build command must fail');
    assert.equal(timeoutRes.timedOut, true, 'Hung build command must report timedOut=true');
    checks.push({
      name: 'build_timeout_guard',
      passed: true,
      durationMs: timeoutRes.durationMs,
    });

    // 1. Build / syntax check via runBuildCommand.
    const buildRes = await runBuildCommand(sandbox, process.execPath, ['--check', 'src/server.mjs']);
    assert.equal(buildRes.ok, true, `Build check failed: ${buildRes.stderr}`);
    assert.equal(buildRes.exitCode, 0);
    checks.push({
      name: 'build_syntax_check',
      passed: true,
      durationMs: buildRes.durationMs,
    });

    // 2. Start isolated backend server.
    const bootRes = await startBackendServer(sandbox, 'src/server.mjs');
    assert.ok(bootRes.pid > 0, 'Backend should have a positive PID');
    assert.ok(bootRes.port > 0, 'Backend should listen on an allocated ephemeral port');
    const firstPid = bootRes.pid;
    checks.push({
      name: 'backend_boot_and_health',
      passed: true,
      pid: bootRes.pid,
      port: bootRes.port,
      durationMs: bootRes.bootDurationMs,
    });

    // Verify frontend HTML is served by the isolated backend.
    const htmlRes = await fetch(`${bootRes.url}/`);
    assert.equal(htmlRes.status, 200);
    const htmlBody = await htmlRes.text();
    assert.ok(htmlBody.includes('Sandbox Todo App'), 'Frontend HTML should be served at /');
    checks.push({ name: 'frontend_html_served', passed: true });

    // 3. Verify credential / env isolation.
    const envCheck = await requestJson(`${bootRes.url}/api/env-check`);
    assert.equal(envCheck.status, 200);
    const envKeys = envCheck.data.keys;
    for (const requiredKey of ['HOME', 'NODE_ENV', 'PATH', 'PORT', 'SANDBOX_DATA_DIR']) {
      assert.ok(envKeys.includes(requiredKey), `Expected sanitized env key: ${requiredKey}`);
    }
    const forbiddenCanaries = [
      'FALLBACK_LLM_API_KEY',
      'CLOUDFLARE_API_TOKEN',
      'GITHUB_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'ATOMS_HOST_CANARY',
    ];
    for (const key of forbiddenCanaries) {
      assert.ok(!envKeys.includes(key), `Host canary leaked into sandbox env: ${key}`);
    }
    const leakedSecrets = envKeys.filter((k) =>
      /FALLBACK_LLM_API_KEY|CLOUDFLARE_|GITHUB_|AWS_|OPENAI_|ANTHROPIC_|SECRET|TOKEN|PASSWORD/i.test(
        k
      )
    );
    assert.deepEqual(
      leakedSecrets,
      [],
      `Workbench secrets leaked into sandbox env: ${leakedSecrets.join(', ')}`
    );
    const allowedEnvKeys = new Set([
      'HOME',
      'NODE_ENV',
      'PATH',
      'PORT',
      'SANDBOX_DATA_DIR',
      // macOS CoreFoundation / dyld injects this key automatically into spawned processes.
      ...(process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : []),
    ]);
    for (const key of envKeys) {
      assert.ok(allowedEnvKeys.has(key), `Unexpected env key in sandbox: ${key}`);
    }
    checks.push({
      name: 'env_credential_isolation',
      passed: true,
      sandboxEnvKeys: envKeys,
    });

    // 4. Verify custom server-side validation rejects invalid inputs with HTTP 400.
    const invalidCases = [
      { label: 'empty_title', title: '' },
      { label: 'too_short_title', title: 'a' },
      { label: 'too_long_title', title: 'x'.repeat(100) },
    ];
    for (const testCase of invalidCases) {
      const res = await requestJson(`${bootRes.url}/api/todos`, {
        method: 'POST',
        body: JSON.stringify({ title: testCase.title }),
      });
      assert.equal(
        res.status,
        400,
        `Expected HTTP 400 for ${testCase.label}, got ${res.status}`
      );
      assert.ok(
        typeof res.data.error === 'string' && res.data.error.length > 0,
        `Expected JSON error message for ${testCase.label}`
      );
    }
    checks.push({
      name: 'server_side_validation_rejects_invalid',
      passed: true,
      rejectedCases: invalidCases.map((c) => c.label),
    });

    // 5. Verify valid todo creation (201), readback, PATCH, and DELETE.
    const createRes = await requestJson(`${bootRes.url}/api/todos`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Verify T8 backend sandbox' }),
    });
    assert.equal(createRes.status, 201);
    const persistedId = createRes.data.todo.id;
    assert.ok(persistedId);

    const patchRes = await requestJson(`${bootRes.url}/api/todos/${persistedId}`, {
      method: 'PATCH',
      body: JSON.stringify({ completed: true }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.todo.completed, true);

    // Create & delete a secondary todo to verify DELETE works cleanly.
    const tempCreate = await requestJson(`${bootRes.url}/api/todos`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Temporary item to delete' }),
    });
    assert.equal(tempCreate.status, 201);
    const delRes = await requestJson(`${bootRes.url}/api/todos/${tempCreate.data.todo.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.deleted, true);

    const listBeforeRestart = await requestJson(`${bootRes.url}/api/todos`);
    assert.equal(listBeforeRestart.status, 200);
    assert.equal(listBeforeRestart.data.todos.length, 1);
    assert.equal(listBeforeRestart.data.todos[0].id, persistedId);
    assert.equal(listBeforeRestart.data.todos[0].title, 'Verify T8 backend sandbox');
    assert.equal(listBeforeRestart.data.todos[0].completed, true);
    checks.push({
      name: 'valid_crud_and_persistence',
      passed: true,
      persistedId,
    });

    // 6. Restart backend server -> fresh PID, persisted data MUST still be readable.
    const restartRes = await restartBackendServer(sandbox, 'src/server.mjs');
    assert.notEqual(restartRes.pid, firstPid, 'Restarted backend should run under a fresh PID');
    const listAfterRestart = await requestJson(`${restartRes.url}/api/todos`);
    assert.equal(listAfterRestart.status, 200);
    assert.equal(listAfterRestart.data.todos.length, 1);
    assert.equal(listAfterRestart.data.todos[0].id, persistedId);
    assert.equal(listAfterRestart.data.todos[0].title, 'Verify T8 backend sandbox');
    assert.equal(listAfterRestart.data.todos[0].completed, true);
    checks.push({
      name: 'restart_persistence',
      passed: true,
      previousPid: firstPid,
      newPid: restartRes.pid,
      durationMs: restartRes.restartDurationMs,
    });

    // Snapshot references before destruction.
    const lastUrl = restartRes.url;
    const lastPid = restartRes.pid;
    const rootDir = sandbox.rootDir;
    const logsBeforeDestroy = getSandboxLogs(sandbox);

    // 7. Destroy sandbox -> process gone, old port unreachable, temp dir deleted.
    const destroyRes = await destroySandbox(sandbox);
    assert.equal(destroyRes.destroyed, true);
    assert.equal(destroyRes.processExited, true);
    assert.equal(destroyRes.dirRemoved, true);
    assert.equal(isPidAlive(lastPid), false, 'Destroyed backend PID must not be alive');
    assert.equal(fs.existsSync(rootDir), false, 'Sandbox temp directory must be removed');

    let portUnreachable = false;
    try {
      await fetch(`${lastUrl}/health`);
    } catch {
      portUnreachable = true;
    }
    assert.equal(portUnreachable, true, 'Destroyed backend port must be unreachable');
    checks.push({
      name: 'destroy_and_resource_release',
      passed: true,
      durationMs: destroyRes.cleanupMs,
    });

    const metrics = getSandboxMetrics(sandbox);
    const report = {
      ok: true,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      sandboxId: metrics.id,
      timings: {
        buildDurationMs: metrics.buildDurationMs,
        bootDurationMs: bootRes.bootDurationMs,
        restartDurationMs: metrics.restartDurationMs,
        cleanupMs: metrics.cleanupMs,
      },
      limits: {
        memoryLimitMb: metrics.memoryLimitMb,
        logBufferMaxBytes: logsBeforeDestroy.maxBytes,
        logBytesCaptured: logsBeforeDestroy.totalBytes,
        logEntriesCaptured: logsBeforeDestroy.entries.length,
      },
      checks,
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (sandbox && sandbox.state !== 'destroyed') {
      await destroySandbox(sandbox);
    }
  }
}

main().catch((err) => {
  console.error('[verify-t8] FAILED:', err);
  process.exitCode = 1;
});
