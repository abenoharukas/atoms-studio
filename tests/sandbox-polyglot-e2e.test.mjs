/**
 * Polyglot & Security Full-Stack Sandbox E2E Verification
 *
 * Tests:
 * 1. Scoped Business Data Token isolation (daemon token -> 401, cross-project/cross-scope -> 403, stop revokes -> 401)
 * 2. Kernel Seatbelt confinement during build/install/frontend/backend subprocesses (blocks .dev.vars, sibling sandbox, daemon port, external write; zero data creds in build/frontend)
 * 3. React + Vite + Node fullstack project (install -> build -> dev server + backend -> independent preview origin -> headless Chrome -> incremental TSX edit -> broken TSX rollback)
 * 4. Vue 3 + Vite + Node fullstack project (real SFC install/build/serve -> headless Chrome interaction -> SFC edit -> broken .vue rollback -> simultaneous 2-version distinct origins)
 * 5. Python 3 backend (server/main.py inside Seatbelt + D1 persistence + Seatbelt .dev.vars block)
 * 6. Go backend (go.mod + server/main.go inside Seatbelt + D1 persistence + Seatbelt .dev.vars block)
 * 7. Published /app/:slug production build & scope isolation (serves built dist + published backend, no Vite dev/HMR, unaffected by preview edits)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createSandboxDaemonServer } from '../sandbox/daemon.mjs';
import {
  createSandbox,
  destroySandbox,
  runSandboxedCommand,
  writeProjectFiles,
} from '../sandbox/local-runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_A = 'ws_polyglot_alpha';
const DAEMON_TOKEN = 'test-polyglot-daemon-token-999';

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
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function waitForHttp(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function findChrome() {
  const cands = [
    process.env.CHROME_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const p of cands) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const NODE_TODO_BACKEND = `import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const DATA_API = process.env.ATOMS_DATA_API_URL || '';
const DATA_TOKEN = process.env.ATOMS_DATA_API_TOKEN || '';
const DATA_DIR = process.env.SANDBOX_DATA_DIR || './data';

async function loadTodos() {
  if (DATA_API) {
    const r = await fetch(DATA_API + '/todos', { headers: { 'x-sandbox-data-token': DATA_TOKEN } });
    if (!r.ok) throw new Error('D1 list failed ' + r.status);
    const d = await r.json();
    return Array.isArray(d.items) ? d.items.map((x) => x.value) : [];
  }
  try { return JSON.parse(await fsp.readFile(path.join(DATA_DIR, 'todos.json'), 'utf8')); } catch { return []; }
}

async function saveTodo(item) {
  if (DATA_API) {
    const r = await fetch(DATA_API + '/todos/' + encodeURIComponent(item.id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-sandbox-data-token': DATA_TOKEN },
      body: JSON.stringify({ value: item }),
    });
    if (!r.ok) throw new Error('D1 put failed ' + r.status);
    return item;
  }
  const list = await loadTodos();
  list.push(item);
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, 'todos.json'), JSON.stringify(list), 'utf8');
  return item;
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/health') return send(res, 200, { ok: true, pid: process.pid, scope: process.env.ATOMS_DATA_SCOPE || '' });
  if (u.pathname === '/api/token-echo' && req.method === 'GET') {
    return send(res, 200, {
      hasToken: Boolean(DATA_TOKEN),
      tokenPrefix: DATA_TOKEN.slice(0, 9),
      token: DATA_TOKEN,
      dataApi: DATA_API,
      pid: process.pid,
      headerNames: Object.keys(req.headers).map((h) => h.toLowerCase()),
    });
  }
  if (u.pathname === '/api/todos' && req.method === 'GET') {
    return send(res, 200, { items: await loadTodos() });
  }
  if (u.pathname === '/api/todos' && req.method === 'POST') {
    let raw = '';
    for await (const ch of req) raw += ch;
    const body = raw ? JSON.parse(raw) : {};
    const title = String(body.title || '').trim();
    if (title.length < 2) return send(res, 400, { error: '标题至少2个字符' });
    const item = { id: crypto.randomUUID(), title, done: false };
    await saveTodo(item);
    return send(res, 201, { item });
  }
  send(res, 404, { error: 'Not Found' });
});
server.listen(PORT, '127.0.0.1', () => console.log('node backend ready on', PORT));
`;

function makeReactViteFiles(headingText, brokenTsx = false) {
  return {
    'atoms.runtime.json': JSON.stringify(
      {
        version: 1,
        mode: 'fullstack',
        framework: 'react',
        backend: { entry: 'server/index.mjs', healthPath: '/health', apiPrefix: '/api' },
      },
      null,
      2
    ),
    'package.json': JSON.stringify(
      {
        name: 'polyglot-react-vite',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build' },
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
        devDependencies: { vite: '^6.0.0', '@vitejs/plugin-react': '^4.3.4' },
      },
      null,
      2
    ),
    'vite.config.js': `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({ plugins: [react()] });
`,
    'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>React Vite Sandbox</title></head>
<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>`,
    'src/main.tsx': `import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
createRoot(document.getElementById('root')!).render(<App />);
`,
    'src/App.tsx': brokenTsx
      ? `export default function App() { return <div>Unclosed JSX`
      : `import React, { useEffect, useState } from 'react';
export default function App() {
  const [items, setItems] = useState<{ id: string; title: string }[]>([]);
  const [title, setTitle] = useState('');
  const load = async () => {
    const r = await fetch('/api/todos');
    const d = await r.json();
    setItems(d.items || []);
  };
  useEffect(() => { void load(); }, []);
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await fetch('/api/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    if (r.ok) { setTitle(''); await load(); }
  };
  return (
    <main style={{ fontFamily: 'sans-serif', padding: 20 }}>
      <h1 id="react-heading">${headingText}</h1>
      <form onSubmit={onSubmit}>
        <input id="todo-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add task" />
        <button id="todo-submit" type="submit">Add</button>
      </form>
      <ul id="todo-list">{items.map((x) => <li key={x.id}>{x.title}</li>)}</ul>
    </main>
  );
}
`,
    'server/index.mjs': NODE_TODO_BACKEND,
  };
}

function makeVue3ViteFiles(headingText, brokenSfc = false) {
  return {
    'atoms.runtime.json': JSON.stringify(
      {
        version: 1,
        mode: 'fullstack',
        framework: 'vue',
        backend: { entry: 'server/index.mjs', healthPath: '/health', apiPrefix: '/api' },
      },
      null,
      2
    ),
    'package.json': JSON.stringify(
      {
        name: 'polyglot-vue3-vite',
        private: true,
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build' },
        dependencies: { vue: '^3.5.0' },
        devDependencies: { vite: '^6.0.0', '@vitejs/plugin-vue': '^5.2.0' },
      },
      null,
      2
    ),
    'vite.config.js': `import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
export default defineConfig({ plugins: [vue()] });
`,
    'index.html': `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /><title>Vue 3 Vite Sandbox</title></head>
<body><div id="app"></div><script type="module" src="/src/main.js"></script></body>
</html>`,
    'src/main.js': `import { createApp } from 'vue';
import App from './App.vue';
createApp(App).mount('#app');
`,
    'src/App.vue': brokenSfc
      ? `<template><div><h1>Broken Vue SFC</template>`
      : `<script setup>
import { ref, onMounted } from 'vue';
const items = ref([]);
const title = ref('');
const errMsg = ref('');

async function loadTodos() {
  const res = await fetch('/api/todos');
  const data = await res.json();
  items.value = data.items || [];
}

async function addTodo() {
  errMsg.value = '';
  const res = await fetch('/api/todos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: title.value }),
  });
  const data = await res.json();
  if (!res.ok) { errMsg.value = data.error || 'Failed'; return; }
  title.value = '';
  await loadTodos();
}

onMounted(loadTodos);
</script>

<template>
  <main style="font-family: sans-serif; padding: 20px;">
    <h1 id="vue-heading">${headingText}</h1>
    <form @submit.prevent="addTodo">
      <input id="vue-input" v-model="title" placeholder="Vue task" />
      <button id="vue-submit" type="submit">添加</button>
    </form>
    <p v-if="errMsg" id="vue-err">{{ errMsg }}</p>
    <ul id="vue-list">
      <li v-for="item in items" :key="item.id">{{ item.title }}</li>
    </ul>
  </main>
</template>

<style scoped>
h1 { color: #0f766e; }
</style>
`,
    'server/index.mjs': NODE_TODO_BACKEND,
  };
}

const PYTHON_BACKEND_FILES = {
  'atoms.runtime.json': JSON.stringify(
    {
      version: 1,
      mode: 'unified',
      framework: 'python',
      backend: { entry: 'server/main.py', healthPath: '/health', apiPrefix: '/api' },
    },
    null,
    2
  ),
  'server/main.py': `import json, os, urllib.request, uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get("PORT", "3000"))
DATA_API = os.environ.get("ATOMS_DATA_API_URL", "")
DATA_TOKEN = os.environ.get("ATOMS_DATA_API_TOKEN", "")

def d1_request(method, path_suffix, payload=None):
    req = urllib.request.Request(
        DATA_API + path_suffix,
        method=method,
        headers={
            "x-sandbox-data-token": DATA_TOKEN,
            "Content-Type": "application/json",
        },
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.loads(resp.read().decode("utf-8"))

class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_json(self, status, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self.send_json(200, {"ok": True, "runtime": "python", "pid": os.getpid()})
        if self.path == "/":
            html = b"<!doctype html><html><body><h1>Python Sandbox Server</h1></body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return
        if self.path == "/api/notes":
            data = d1_request("GET", "/notes")
            return self.send_json(200, {"items": [x["value"] for x in data.get("items", [])]})
        if self.path == "/api/probe-escape":
            try:
                with open(${JSON.stringify(path.join(REPO_ROOT, '.dev.vars'))}, "r") as f:
                    return self.send_json(200, {"escaped": True, "len": len(f.read())})
            except Exception as e:
                return self.send_json(200, {"escaped": False, "error": str(e)})
        self.send_json(404, {"error": "Not Found"})

    def do_POST(self):
        if self.path == "/api/notes":
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            text = str(body.get("text", "")).strip()
            if len(text) < 3:
                return self.send_json(400, {"error": "Python校验：内容至少3个字符"})
            item = {"id": str(uuid.uuid4()), "text": text}
            d1_request("PUT", "/notes/" + item["id"], {"value": item})
            return self.send_json(201, {"item": item})
        self.send_json(404, {"error": "Not Found"})

HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
`,
};

const GO_BACKEND_FILES = {
  'atoms.runtime.json': JSON.stringify(
    {
      version: 1,
      mode: 'unified',
      framework: 'go',
      backend: { entry: 'server/main.go', healthPath: '/health', apiPrefix: '/api' },
    },
    null,
    2
  ),
  'go.mod': `module atomspolyglot\n\ngo 1.22\n`,
  'server/main.go': `package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	dataAPI := os.Getenv("ATOMS_DATA_API_URL")
	dataToken := os.Getenv("ATOMS_DATA_API_TOKEN")
	client := &http.Client{Timeout: 5 * time.Second}

	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "runtime": "go", "pid": os.Getpid()})
	})
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			writeJSON(w, 404, map[string]any{"error": "not found"})
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<!doctype html><html><body><h1>Go Sandbox Server</h1></body></html>"))
	})
	http.HandleFunc("/api/probe-escape", func(w http.ResponseWriter, r *http.Request) {
		_, err := os.ReadFile(${JSON.stringify(path.join(REPO_ROOT, '.dev.vars'))})
		if err != nil {
			writeJSON(w, 200, map[string]any{"escaped": false, "error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"escaped": true})
	})
	http.HandleFunc("/api/items", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			req, _ := http.NewRequest("GET", dataAPI+"/items", nil)
			req.Header.Set("x-sandbox-data-token", dataToken)
			resp, err := client.Do(req)
			if err != nil {
				writeJSON(w, 502, map[string]any{"error": err.Error()})
				return
			}
			defer resp.Body.Close()
			raw, _ := io.ReadAll(resp.Body)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(resp.StatusCode)
			_, _ = w.Write(raw)
			return
		}
		if r.Method == http.MethodPost {
			var body struct{ Name string \`json:"name"\` }
			_ = json.NewDecoder(r.Body).Decode(&body)
			name := strings.TrimSpace(body.Name)
			if len(name) < 2 {
				writeJSON(w, 400, map[string]any{"error": "Go校验：名称至少2个字符"})
				return
			}
			id := fmt.Sprintf("go_%d", time.Now().UnixNano())
			payload, _ := json.Marshal(map[string]any{"value": map[string]any{"id": id, "name": name}})
			req, _ := http.NewRequest("PUT", dataAPI+"/items/"+id, bytes.NewReader(payload))
			req.Header.Set("x-sandbox-data-token", dataToken)
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				writeJSON(w, 502, map[string]any{"error": err.Error()})
				return
			}
			defer resp.Body.Close()
			writeJSON(w, 201, map[string]any{"id": id, "name": name})
			return
		}
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
	})

	_ = http.ListenAndServe("127.0.0.1:"+port, nil)
}
`,
};

async function saveVersion(workerUrl, projectId, files, label, extra = {}) {
  return fetch(`${workerUrl}/api/projects/${projectId}/versions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
    body: JSON.stringify({ files, label, ...extra }),
  });
}

async function createProject(workerUrl, title) {
  const res = await fetch(`${workerUrl}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
    body: JSON.stringify({ title, workspaceId: WORKSPACE_A }),
  });
  assert.equal(res.status, 201, `Create project failed: ${res.status}`);
  return (await res.json()).project;
}

async function main() {
  const daemonPort = await allocateFreePort();
  const workerPort = await allocateFreePort();
  const daemonUrl = `http://127.0.0.1:${daemonPort}`;
  const workerUrl = `http://127.0.0.1:${workerPort}`;

  const daemon = createSandboxDaemonServer({
    host: '127.0.0.1',
    port: daemonPort,
    token: DAEMON_TOKEN,
  });
  await daemon.start();
  console.log(`[polyglot-e2e] Daemon started on ${daemonUrl}`);

  const wranglerChild = spawn(
    'pnpm',
    [
      'exec',
      'wrangler',
      'dev',
      '--port',
      String(workerPort),
      '--var',
      `SANDBOX_DAEMON_URL:${daemonUrl}`,
      '--var',
      `SANDBOX_DAEMON_TOKEN:${DAEMON_TOKEN}`,
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let wranglerLogs = '';
  wranglerChild.stdout?.on('data', (d) => (wranglerLogs += d.toString()));
  wranglerChild.stderr?.on('data', (d) => (wranglerLogs += d.toString()));

  const createdProjectIds = [];
  let browser = null;

  try {
    await waitForHttp(`${workerUrl}/api/projects?workspaceId=healthcheck`, 30_000);
    console.log(`[polyglot-e2e] Worker ready on ${workerUrl}`);

    // =========================================================================
    // CHECK 1: Unified Seatbelt confinement during build phase (blocks .dev.vars, sibling sandbox, daemon port, external write, no data creds)
    // =========================================================================
    {
      const sbA = await createSandbox('seatbelt-probe-a');
      const sbB = await createSandbox('seatbelt-probe-b');
      try {
        await writeProjectFiles(sbB, { 'secret.txt': 'SIBLING_TOP_SECRET_123' });
        const probeScript = `
          const fs = require('node:fs');
          const net = require('node:net');
          const out = { envKeys: Object.keys(process.env) };
          try { fs.readFileSync(${JSON.stringify(path.join(REPO_ROOT, '.dev.vars'))}, 'utf8'); out.devVars = 'READ_OK'; }
          catch (e) { out.devVars = e.code || 'BLOCKED'; }
          try { fs.readFileSync(${JSON.stringify(path.join(sbB.rootDir, 'secret.txt'))}, 'utf8'); out.sibling = 'READ_OK'; }
          catch (e) { out.sibling = e.code || 'BLOCKED'; }
          try { fs.writeFileSync('/tmp/atoms-seatbelt-escape-test.txt', 'bad'); out.extWrite = 'WRITE_OK'; }
          catch (e) { out.extWrite = e.code || 'BLOCKED'; }
          const sock = net.connect(${daemonPort}, '127.0.0.1');
          sock.setTimeout(500);
          sock.on('connect', () => { out.daemonNet = 'CONNECT_OK'; sock.destroy(); console.log(JSON.stringify(out)); });
          sock.on('error', (e) => { out.daemonNet = e.code || 'BLOCKED'; console.log(JSON.stringify(out)); });
          sock.on('timeout', () => { out.daemonNet = 'TIMEOUT'; sock.destroy(); console.log(JSON.stringify(out)); });
        `;
        await writeProjectFiles(sbA, { 'probe.cjs': probeScript });
        const runRes = await runSandboxedCommand(sbA, process.execPath, ['probe.cjs'], {
          phase: 'build',
          extraEnv: { ATOMS_DATA_API_TOKEN: 'SHOULD_NEVER_LEAK_INTO_BUILD' },
        });
        assert.equal(runRes.ok, true, `Seatbelt probe failed: ${runRes.stderr}`);
        const probe = JSON.parse(runRes.stdout.trim());
        assert.notEqual(probe.devVars, 'READ_OK', 'Build subprocess read host .dev.vars!');
        assert.notEqual(probe.sibling, 'READ_OK', 'Build subprocess read sibling sandbox!');
        assert.notEqual(probe.extWrite, 'WRITE_OK', 'Build subprocess wrote outside sandbox!');
        assert.notEqual(probe.daemonNet, 'CONNECT_OK', 'Build subprocess reached daemon port!');
        assert.equal(
          probe.envKeys.includes('ATOMS_DATA_API_TOKEN'),
          false,
          'ATOMS_DATA_API_TOKEN leaked into build phase!'
        );
        console.log('✅ Check 1: Build subprocess Seatbelt confinement & zero-credential build PASS');
      } finally {
        await destroySandbox(sbA);
        await destroySandbox(sbB);
      }
    }

    // =========================================================================
    // CHECK 2: Scoped Business Data Token Separation (daemon token -> 401, cross-project/scope -> 403, stop revokes -> 401)
    // =========================================================================
    {
      const projA = await createProject(workerUrl, 'Token Scope Proj A');
      const projB = await createProject(workerUrl, 'Token Scope Proj B');
      createdProjectIds.push(projA.id, projB.id);

      const filesA = {
        'index.html': '<!doctype html><html><body><button id="b">ok</button><script>document.getElementById("b").onclick=()=>fetch("/api/todos")</script></body></html>',
        'server/index.mjs': NODE_TODO_BACKEND,
      };
      const putA = await saveVersion(workerUrl, projA.id, filesA, 'Token test V1');
      assert.equal(putA.status, 200, `Save projA failed: ${await putA.clone().text()}`);

      // Daemon management token MUST be rejected by internal data API (401)
      const daemonTokenTry = await fetch(
        `${workerUrl}/api/internal/sandbox-data/${projA.id}/default/todos`,
        { headers: { 'x-sandbox-data-token': DAEMON_TOKEN } }
      );
      assert.equal(daemonTokenTry.status, 401, 'Daemon management token was accepted by data API!');

      // Fetch scoped token issued to projA's backend
      const echoRes = await fetch(`${workerUrl}/api/projects/${projA.id}/sandbox/proxy/api/token-echo`, {
        headers: { 'X-Atoms-Workspace': WORKSPACE_A },
      });
      assert.equal(echoRes.status, 200);
      const echo = await echoRes.json();
      assert.equal(echo.hasToken, true);
      assert.equal(echo.tokenPrefix, 'atoms_dt_', 'Expected scoped atoms_dt_ token');
      assert.notEqual(echo.token, DAEMON_TOKEN, 'Data token must not equal daemon token');

      // Same project & same scope -> 200
      const okData = await fetch(
        `${workerUrl}/api/internal/sandbox-data/${projA.id}/default/todos`,
        { headers: { 'x-sandbox-data-token': echo.token } }
      );
      assert.equal(okData.status, 200);

      // Cross-project -> 403
      const crossProj = await fetch(
        `${workerUrl}/api/internal/sandbox-data/${projB.id}/default/todos`,
        { headers: { 'x-sandbox-data-token': echo.token } }
      );
      assert.equal(crossProj.status, 403, 'Cross-project data token access was not blocked with 403!');

      // Cross-scope -> 403
      const crossScope = await fetch(
        `${workerUrl}/api/internal/sandbox-data/${projA.id}/test/todos`,
        { headers: { 'x-sandbox-data-token': echo.token } }
      );
      assert.equal(crossScope.status, 403, 'Cross-scope data token access was not blocked with 403!');

      // Stopping sandbox revokes token -> 401
      const stopRes = await fetch(`${workerUrl}/api/projects/${projA.id}/sandbox/stop`, {
        method: 'POST',
        headers: { 'X-Atoms-Workspace': WORKSPACE_A },
      });
      assert.equal(stopRes.status, 200);
      const afterStop = await fetch(
        `${workerUrl}/api/internal/sandbox-data/${projA.id}/default/todos`,
        { headers: { 'x-sandbox-data-token': echo.token } }
      );
      assert.equal(afterStop.status, 401, 'Revoked data token still worked after sandbox stop!');
      console.log('✅ Check 2: Scoped business data token separation & revocation PASS');
    }

    // =========================================================================
    // CHECK 3: React + Vite + Node Fullstack (Seatbelt install/build/serve, TSX edit, cache hit, broken TSX rollback)
    // =========================================================================
    const chromePath = findChrome();
    if (chromePath) {
      browser = await chromium.launch({
        headless: true,
        executablePath: chromePath,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
    }

    {
      const projReact = await createProject(workerUrl, 'React Vite Fullstack');
      createdProjectIds.push(projReact.id);

      const v1Res = await saveVersion(
        workerUrl,
        projReact.id,
        makeReactViteFiles('React Vite V1'),
        'React Vite V1'
      );
      assert.equal(v1Res.status, 200, `React Vite V1 failed: ${await v1Res.clone().text()}`);
      const v1Data = await v1Res.json();
      assert.equal(v1Data.sandbox.ok, true);
      assert.equal(v1Data.sandbox.framework, 'react');
      assert.equal(v1Data.sandbox.mode, 'fullstack');
      assert.ok(v1Data.sandbox.previewOrigin, 'Expected independent previewOrigin for React+Vite');

      // Unauthorized request to previewOrigin without ticket MUST return 403
      const unauthGw = await fetch(v1Data.sandbox.previewOrigin);
      assert.equal(unauthGw.status, 403, 'Preview gateway allowed unauthenticated access!');

      // Fetch preview-session & verify in headless Chrome
      const sessRes = await fetch(
        `${workerUrl}/api/projects/${projReact.id}/preview-session?workspaceId=${WORKSPACE_A}`,
        { headers: { 'X-Atoms-Workspace': WORKSPACE_A } }
      );
      assert.equal(sessRes.status, 200);
      const sess = await sessRes.json();
      assert.equal(sess.mode, 'sandbox_origin');
      assert.ok(sess.previewUrl.includes('atoms_ticket='));

      if (browser) {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await page.goto(sess.previewUrl, { waitUntil: 'networkidle', timeout: 20_000 });
        await page.waitForSelector('#react-heading', { timeout: 10_000 });
        const h1 = await page.textContent('#react-heading');
        assert.equal(h1, 'React Vite V1');
        await page.fill('#todo-input', 'React Vite Task 1');
        await page.click('#todo-submit');
        await page.waitForFunction(
          () => document.querySelector('#todo-list')?.textContent?.includes('React Vite Task 1'),
          null,
          { timeout: 8_000 }
        );
        await ctx.close();
      }

      // Edit TSX (V2): should hit dep cache and preserve D1 task!
      const v2Res = await saveVersion(
        workerUrl,
        projReact.id,
        makeReactViteFiles('React Vite V2 Updated'),
        'React Vite V2'
      );
      assert.equal(v2Res.status, 200, `React Vite V2 failed: ${await v2Res.clone().text()}`);
      const v2Data = await v2Res.json();
      assert.equal(v2Data.sandbox.installCacheHit, true, 'Expected V2 TSX edit to reuse cached node_modules');

      // Stale base version conflict -> 409 (prevents concurrent overwrite!)
      const staleRes = await saveVersion(
        workerUrl,
        projReact.id,
        makeReactViteFiles('Stale Edit'),
        'Stale Edit',
        { expectedBaseVersionId: v1Data.version.id }
      );
      assert.equal(staleRes.status, 409, 'Expected 409 on stale expectedBaseVersionId');

      // Broken TSX (V3): must fail 422 & rollback cleanly so V2 keeps serving!
      const v3Res = await saveVersion(
        workerUrl,
        projReact.id,
        makeReactViteFiles('Broken', true),
        'Broken TSX'
      );
      assert.equal(v3Res.status, 422, 'Broken TSX should fail with 422');
      const v3Err = await v3Res.json();
      assert.equal(v3Err.rolledBack, true, 'Broken TSX should roll back live sandbox to V2');

      const todosAfterRollback = await fetch(
        `${workerUrl}/api/projects/${projReact.id}/sandbox/proxy/api/todos`,
        { headers: { 'X-Atoms-Workspace': WORKSPACE_A } }
      );
      assert.equal(todosAfterRollback.status, 200);
      const todoJson = await todosAfterRollback.json();
      assert.ok(
        todoJson.items.some((x) => x.title === 'React Vite Task 1'),
        'D1 data lost after V2 edit and V3 rollback!'
      );
      console.log('✅ Check 3: React + Vite + Node fullstack (install/build/edit/cache/rollback) PASS');
    }

    // =========================================================================
    // CHECK 4 & 7: Vue 3 + Vite + Node Fullstack + Simultaneous 2-Version Origins + Published /app/:slug Isolation
    // =========================================================================
    {
      const projVue = await createProject(workerUrl, 'Vue 3 Vite Fullstack');
      createdProjectIds.push(projVue.id);

      const v1Res = await saveVersion(
        workerUrl,
        projVue.id,
        makeVue3ViteFiles('Vue 3 Todo V1'),
        'Vue V1'
      );
      assert.equal(v1Res.status, 200, `Vue V1 failed: ${await v1Res.clone().text()}`);
      const v1Data = await v1Res.json();
      assert.equal(v1Data.sandbox.framework, 'vue');
      assert.equal(v1Data.sandbox.mode, 'fullstack');

      const sessV1 = await (
        await fetch(`${workerUrl}/api/projects/${projVue.id}/preview-session?workspaceId=${WORKSPACE_A}`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.equal(sessV1.mode, 'sandbox_origin');

      if (browser) {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await page.goto(sessV1.previewUrl, { waitUntil: 'networkidle', timeout: 20_000 });
        await page.waitForSelector('#vue-heading', { timeout: 10_000 });
        assert.equal(await page.textContent('#vue-heading'), 'Vue 3 Todo V1');
        // Test server-side validation error in Vue SFC
        await page.fill('#vue-input', 'a');
        await page.click('#vue-submit');
        await page.waitForSelector('#vue-err', { timeout: 6_000 });
        // Valid submission
        await page.fill('#vue-input', 'Vue SFC Real Task');
        await page.click('#vue-submit');
        await page.waitForFunction(
          () => document.querySelector('#vue-list')?.textContent?.includes('Vue SFC Real Task'),
          null,
          { timeout: 8_000 }
        );
        await ctx.close();
      }

      // Publish V1 to /app/:slug (production Vite build -> static dist + published D1 scope!)
      const pubRes = await fetch(`${workerUrl}/api/projects/${projVue.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({
          slug: `vue-pub-${Date.now().toString(36)}`,
          expectedVersionId: v1Data.version.id,
        }),
      });
      assert.equal(pubRes.status, 200, `Publish Vue V1 failed: ${await pubRes.clone().text()}`);
      const pubData = await pubRes.json();
      const pubSlug = pubData.project.publishedSlug;

      // Update preview to V2 (SFC edit)
      const v2Res = await saveVersion(
        workerUrl,
        projVue.id,
        makeVue3ViteFiles('Vue 3 Todo V2 Live'),
        'Vue V2'
      );
      assert.equal(v2Res.status, 200, `Vue V2 failed: ${await v2Res.clone().text()}`);
      const v2Data = await v2Res.json();
      assert.equal(v2Data.sandbox.installCacheHit, true);

      // Broken Vue SFC (V3) -> 422 + rollback preserves V2!
      const v3Broken = await saveVersion(
        workerUrl,
        projVue.id,
        makeVue3ViteFiles('Broken Vue', true),
        'Broken Vue'
      );
      assert.equal(v3Broken.status, 422, 'Broken Vue SFC should fail with 422');
      const v3BrokenJson = await v3Broken.json();
      assert.equal(v3BrokenJson.rolledBack, true);

      // Simultaneous 2-version isolation in the SAME Playwright browser context (shared 127.0.0.1 cookie jar!):
      // Tests TODO Point 1: A -> B -> A -> B, ticket replay 403, header sanitization (zero cookies leaked upstream), refresh A, close B!
      const [openV1, openV2] = await Promise.all([
        fetch(
          `${workerUrl}/api/projects/${projVue.id}/preview-session?versionId=${encodeURIComponent(v1Data.version.id)}&workspaceId=${WORKSPACE_A}`,
          { headers: { 'X-Atoms-Workspace': WORKSPACE_A } }
        ).then((r) => r.json()),
        fetch(
          `${workerUrl}/api/projects/${projVue.id}/preview-session?versionId=${encodeURIComponent(v2Data.version.id)}&workspaceId=${WORKSPACE_A}`,
          { headers: { 'X-Atoms-Workspace': WORKSPACE_A } }
        ).then((r) => r.json()),
      ]);
      assert.equal(openV1.mode, 'sandbox_origin');
      assert.equal(openV2.mode, 'sandbox_origin');
      assert.notEqual(
        openV1.previewOrigin,
        openV2.previewOrigin,
        'Two simultaneously open versions shared the same preview origin!'
      );
      assert.notEqual(openV1.instanceId, openV2.instanceId);

      if (browser) {
        // Shared browser context (same 127.0.0.1 cookie jar!) opening V1 (A) and V2 (B) simultaneously
        const sharedCtx = await browser.newContext();
        const pageA = await sharedCtx.newPage();
        const pageB = await sharedCtx.newPage();

        // A opens -> 302 strips atoms_ticket -> renders V1
        await pageA.goto(openV1.previewUrl, { waitUntil: 'networkidle', timeout: 20_000 });
        assert.ok(!pageA.url().includes('atoms_ticket'), 'atoms_ticket must be stripped after 302 redirect');
        await pageA.waitForSelector('#vue-heading', { timeout: 10_000 });
        assert.equal(await pageA.textContent('#vue-heading'), 'Vue 3 Todo V1');

        // Replaying A's one-time ticket MUST return 403!
        const replayA = await fetch(openV1.previewUrl, { redirect: 'manual' });
        assert.equal(replayA.status, 403, 'Replaying a consumed preview ticket MUST return 403');

        // B opens in the SAME cookie jar -> renders V2
        await pageB.goto(openV2.previewUrl, { waitUntil: 'networkidle', timeout: 20_000 });
        await pageB.waitForSelector('#vue-heading', { timeout: 10_000 });
        assert.equal(await pageB.textContent('#vue-heading'), 'Vue 3 Todo V2 Live');

        // Go BACK to A: MUST STILL return 200 (per-gateway random cookie name prevents overwrite!)
        // AND verify upstream backend received ZERO `cookie` or platform credential headers!
        const resA = await pageA.evaluate(async () => {
          const r = await fetch('/api/token-echo');
          return { status: r.status, body: await r.json().catch(() => null) };
        });
        assert.equal(resA.status, 200, 'Opening preview B broke preview A cookie session!');
        assert.equal(
          resA.body.headerNames.includes('cookie'),
          false,
          'Platform preview cookie leaked into user backend request!'
        );
        assert.equal(resA.body.headerNames.includes('x-sandbox-token'), false);
        assert.equal(resA.body.headerNames.includes('x-atoms-workspace'), false);

        // Go BACK to B: MUST STILL return 200 with distinct backend PID!
        const resB = await pageB.evaluate(async () => {
          const r = await fetch('/api/token-echo');
          return { status: r.status, body: await r.json().catch(() => null) };
        });
        assert.equal(resB.status, 200, 'Preview B session broken after touching A!');
        assert.notEqual(resA.body.pid, resB.body.pid, 'V1 and V2 shared the same backend process!');

        // Refresh A & close B -> A still works!
        await pageB.close();
        await pageA.reload({ waitUntil: 'networkidle', timeout: 15_000 });
        assert.equal(await pageA.textContent('#vue-heading'), 'Vue 3 Todo V1');
        const resAAfterReload = await pageA.evaluate(async () => (await fetch('/api/todos')).status);
        assert.equal(resAAfterReload, 200, 'Preview A failed after reload and closing B');
        await sharedCtx.close();
      }

      // Add a new item in preview (default scope) -> MUST NOT appear in published /app/:slug/api/todos!
      const addPreviewItem = await fetch(
        `${workerUrl}/api/projects/${projVue.id}/sandbox/proxy/api/todos`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
          body: JSON.stringify({ title: 'Preview Only Item' }),
        }
      );
      assert.equal(addPreviewItem.status, 201);

      const pubHtmlRes = await fetch(`${workerUrl}/app/${pubSlug}`);
      assert.equal(pubHtmlRes.status, 200, `Published /app/${pubSlug} failed`);
      const pubHtml = await pubHtmlRes.text();
      assert.ok(!pubHtml.includes('/@vite/client'), 'Published page must NEVER expose Vite dev/HMR!');

      const pubApiRes = await fetch(`${workerUrl}/app/${pubSlug}/api/todos`);
      assert.equal(pubApiRes.status, 200);
      const pubApiData = await pubApiRes.json();
      assert.equal(
        pubApiData.items.length,
        0,
        'First publish must start with an empty production database (must not copy preview data)'
      );
      assert.ok(
        !pubApiData.items.some((x) => x.title === 'Vue SFC Real Task'),
        'Preview data must not be copied into published /app/:slug scope on first publish!'
      );
      assert.ok(
        !pubApiData.items.some((x) => x.title === 'Preview Only Item'),
        'Preview data leaked into published /app/:slug scope!'
      );

      console.log(
        `✅ Check 4 & 7: Vue 3 + Vite SFC, 2-version distinct origins (${openV1.previewOrigin} vs ${openV2.previewOrigin}), and published /app/${pubSlug} production isolation PASS`
      );
    }

    // =========================================================================
    // CHECK 5: Python 3 Unified Backend (Seatbelt + py_compile + D1 + Escape Blocked)
    // =========================================================================
    {
      const projPy = await createProject(workerUrl, 'Python Sandbox App');
      createdProjectIds.push(projPy.id);

      const pySave = await saveVersion(workerUrl, projPy.id, PYTHON_BACKEND_FILES, 'Python V1');
      assert.equal(pySave.status, 200, `Python save failed: ${await pySave.clone().text()}`);
      const pyData = await pySave.json();
      assert.equal(pyData.sandbox.backendRuntime, 'python');

      // Validation 400
      const badPy = await fetch(`${workerUrl}/api/projects/${projPy.id}/sandbox/proxy/api/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ text: 'ab' }),
      });
      assert.equal(badPy.status, 400);

      // Create 201 -> D1
      const okPy = await fetch(`${workerUrl}/api/projects/${projPy.id}/sandbox/proxy/api/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ text: 'Python D1 Persisted Note' }),
      });
      assert.equal(okPy.status, 201);

      const listPy = await (
        await fetch(`${workerUrl}/api/projects/${projPy.id}/sandbox/proxy/api/notes`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.ok(listPy.items.some((x) => x.text === 'Python D1 Persisted Note'));

      // Escape probe blocked by macOS Seatbelt
      const escPy = await (
        await fetch(`${workerUrl}/api/projects/${projPy.id}/sandbox/proxy/api/probe-escape`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.equal(escPy.escaped, false, 'Python sandbox escaped Seatbelt and read .dev.vars!');
      console.log('✅ Check 5: Python 3 backend inside macOS Seatbelt + D1 persistence PASS');
    }

    // =========================================================================
    // CHECK 6: Go Backend (Seatbelt + go vet + go run + D1 + Escape Blocked)
    // =========================================================================
    {
      const projGo = await createProject(workerUrl, 'Go Sandbox App');
      createdProjectIds.push(projGo.id);

      const goSave = await saveVersion(workerUrl, projGo.id, GO_BACKEND_FILES, 'Go V1');
      assert.equal(goSave.status, 200, `Go save failed: ${await goSave.clone().text()}`);
      const goData = await goSave.json();
      assert.equal(goData.sandbox.backendRuntime, 'go');

      const badGo = await fetch(`${workerUrl}/api/projects/${projGo.id}/sandbox/proxy/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ name: 'x' }),
      });
      assert.equal(badGo.status, 400);

      const okGo = await fetch(`${workerUrl}/api/projects/${projGo.id}/sandbox/proxy/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ name: 'Go D1 Item' }),
      });
      assert.equal(okGo.status, 201);

      const listGo = await (
        await fetch(`${workerUrl}/api/projects/${projGo.id}/sandbox/proxy/api/items`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.ok(listGo.items.some((x) => x.value?.name === 'Go D1 Item'));

      const escGo = await (
        await fetch(`${workerUrl}/api/projects/${projGo.id}/sandbox/proxy/api/probe-escape`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.equal(escGo.escaped, false, 'Go sandbox escaped Seatbelt and read .dev.vars!');
      console.log('✅ Check 6: Go backend inside macOS Seatbelt + D1 persistence PASS');
    }

    // =========================================================================
    // CHECK 8 (TODO Point 3): Automatic Short-TTL Token Renewal Without Process Restart
    // =========================================================================
    {
      const projRenew = await createProject(workerUrl, 'Auto Renew Sandbox');
      createdProjectIds.push(projRenew.id);

      const renewFiles = {
        'index.html': '<!doctype html><html><body><button id="b">ok</button><script>document.getElementById("b").onclick=()=>fetch("/api/todos")</script></body></html>',
        'server/index.mjs': NODE_TODO_BACKEND,
      };
      // Boot with 2.4s short test TTL on localhost
      const bootRes = await fetch(`${workerUrl}/api/projects/${projRenew.id}/versions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Atoms-Workspace': WORKSPACE_A,
          'x-atoms-test-token-ttl-ms': '2400',
        },
        body: JSON.stringify({ files: renewFiles, label: 'Renew V1' }),
      });
      assert.equal(bootRes.status, 200, `Renew V1 failed: ${await bootRes.clone().text()}`);
      const bootData = await bootRes.json();
      const initialPid = bootData.sandbox.pid;
      const runId = bootData.sandbox.runId;
      assert.ok(initialPid, 'Expected initial PID');

      // Write D1 before first renewal
      const w1 = await fetch(`${workerUrl}/api/projects/${projRenew.id}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ title: 'Before Renewal' }),
      });
      assert.equal(w1.status, 201);

      // Wait ~4.2s (well past initial 2.4s TTL, crossing 2 renewal windows!)
      await new Promise((r) => setTimeout(r, 4_200));

      // Must STILL read & write D1 with the EXACT SAME PID (no process restart!)
      const w2 = await fetch(`${workerUrl}/api/projects/${projRenew.id}/sandbox/proxy/api/todos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ title: 'After Two Renewals' }),
      });
      assert.equal(w2.status, 201, 'D1 write failed after TTL window — automatic renewal did not extend token!');

      const statusAfter = await (
        await fetch(`${workerUrl}/api/projects/${projRenew.id}/sandbox/status?workspaceId=${WORKSPACE_A}`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.equal(statusAfter.pid, initialPid, 'Automatic token renewal must NOT restart the backend process!');
      assert.ok((statusAfter.renewalCount || 0) >= 1, `Expected renewalCount >= 1, got ${statusAfter.renewalCount}`);

      // Stop sandbox -> revoked token must NOT be renewable (401)
      await fetch(`${workerUrl}/api/projects/${projRenew.id}/sandbox/stop`, {
        method: 'POST',
        headers: { 'X-Atoms-Workspace': WORKSPACE_A },
      });
      const deadRenew = await fetch(
        `${workerUrl}/api/internal/sandbox-runs/${encodeURIComponent(runId)}/renew`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sandbox-token': DAEMON_TOKEN },
          body: JSON.stringify({ instanceId: statusAfter.instanceId, tokenId: 'dtk_revoked_probe' }),
        }
      );
      assert.equal(deadRenew.status, 401, 'Stopped/revoked token must not renew!');
      console.log(
        `✅ Check 8: Automatic short-TTL token renewal PASS (same PID=${initialPid}, renewals=${statusAfter.renewalCount})`
      );
    }

    // =========================================================================
    // CHECK 9 (TODO Point 4): Install Phase Blocks Direct Internet; Offline Cache Works With Registry Proxy Disabled
    // =========================================================================
    {
      const sbNet = await createSandbox('install-net-probe');
      try {
        await writeProjectFiles(sbNet, {
          'probe-net.cjs': `
            const net = require('node:net');
            const s = net.connect(443, '1.1.1.1');
            s.setTimeout(800);
            s.on('connect', () => { console.log('DIRECT_INET_OK'); s.destroy(); });
            s.on('error', (e) => console.log('BLOCKED:' + (e.code || e.message)));
            s.on('timeout', () => { console.log('TIMEOUT'); s.destroy(); });
          `,
        });
        const netProbe = await runSandboxedCommand(sbNet, process.execPath, ['probe-net.cjs'], {
          phase: 'install',
          allowedRegistryProxyPort: null,
        });
        assert.equal(netProbe.ok, true);
        assert.ok(
          !netProbe.stdout.includes('DIRECT_INET_OK'),
          `Install phase reached direct internet 1.1.1.1:443! stdout=${netProbe.stdout}`
        );
      } finally {
        await destroySandbox(sbNet);
      }

      // Disable controlled registry proxy -> cached React+Vite project STILL builds offline from fingerprint cache!
      daemon.setRegistryProxyEnabled(false);
      try {
        const projOffline = await createProject(workerUrl, 'Offline Cache React Vite');
        createdProjectIds.push(projOffline.id);
        const offRes = await saveVersion(
          workerUrl,
          projOffline.id,
          makeReactViteFiles('Offline Cache Hit'),
          'Offline V1'
        );
        assert.equal(offRes.status, 200, `Cached project should succeed with download proxy off: ${await offRes.clone().text()}`);
        const offData = await offRes.json();
        assert.equal(offData.sandbox.installCacheHit, true);
      } finally {
        daemon.setRegistryProxyEnabled(true);
      }
      console.log('✅ Check 9: Locked-down install network (no direct internet) & offline cache reuse PASS');
    }

    // =========================================================================
    // CHECK 10 (TODO Point 5.1): Multi-File Go Package Auto-Resolution & Partial Edit Rebuild
    // =========================================================================
    {
      const makeGoMultiFiles = (msgValue) => ({
        'go.mod': 'module gomultitest\n\ngo 1.22\n',
        'server/message.go': `package main\n\nfunc statusMessage() string { return ${JSON.stringify(msgValue)} }\n`,
        'server/main.go': `package main
import (
	"encoding/json"
	"net/http"
	"os"
)
func main() {
	port := os.Getenv("PORT")
	if port == "" { port = "3000" }
	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<h1>Go Multi-File</h1>"))
	})
	http.HandleFunc("/api/msg", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			var b struct{ Name string \`json:"name"\` }
			_ = json.NewDecoder(r.Body).Decode(&b)
			if len(b.Name) < 2 {
				w.WriteHeader(400)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "too short"})
				return
			}
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": statusMessage(), "name": b.Name})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": statusMessage()})
	})
	_ = http.ListenAndServe("127.0.0.1:"+port, nil)
}
`,
      });

      const projGoMulti = await createProject(workerUrl, 'Go Multi-File Package');
      createdProjectIds.push(projGoMulti.id);

      // No explicit checkCommand or command needed!
      const g1 = await saveVersion(workerUrl, projGoMulti.id, makeGoMultiFiles('created'), 'Go Multi V1');
      assert.equal(g1.status, 200, `Go multi-file V1 failed: ${await g1.clone().text()}`);

      const badReq = await fetch(`${workerUrl}/api/projects/${projGoMulti.id}/sandbox/proxy/api/msg`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({ name: 'a' }),
      });
      assert.equal(badReq.status, 400);

      const okReq1 = await (
        await fetch(`${workerUrl}/api/projects/${projGoMulti.id}/sandbox/proxy/api/msg`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
          body: JSON.stringify({ name: 'hello' }),
        })
      ).json();
      assert.equal(okReq1.status, 'created');

      // Edit ONLY server/message.go ("created" -> "updated")
      const g2 = await saveVersion(workerUrl, projGoMulti.id, makeGoMultiFiles('updated'), 'Go Multi V2');
      assert.equal(g2.status, 200, `Go multi-file V2 failed: ${await g2.clone().text()}`);
      const okReq2 = await (
        await fetch(`${workerUrl}/api/projects/${projGoMulti.id}/sandbox/proxy/api/msg`, {
          headers: { 'X-Atoms-Workspace': WORKSPACE_A },
        })
      ).json();
      assert.equal(okReq2.status, 'updated', 'Editing server/message.go did not rebuild Go package!');
      console.log('✅ Check 10: Multi-file Go package auto-resolution & second-file edit rebuild PASS');
    }

    // =========================================================================
    // CHECK 11 (TODO Point 5.5): Custom Non-Vite Frontend + workdir="app" (Vue 3 + Go cmd/api) + Config Error Parity
    // =========================================================================
    {
      // 11a. Custom non-Vite frontend script (never invokes npx vite!)
      const projCustom = await createProject(workerUrl, 'Custom Non-Vite Frontend');
      createdProjectIds.push(projCustom.id);
      const customFiles = {
        'atoms.runtime.json': JSON.stringify({
          version: 1,
          mode: 'frontend',
          framework: 'custom',
          frontend: { command: 'node dev-server.mjs', healthPath: '/', hmr: false },
        }),
        'dev-server.mjs': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><h1 id="custom-fe">Custom Non-Vite Server OK</h1></body></html>');
}).listen(port, '127.0.0.1');
`,
      };
      const cRes = await saveVersion(workerUrl, projCustom.id, customFiles, 'Custom FE V1');
      assert.equal(cRes.status, 200, `Custom non-Vite FE failed: ${await cRes.clone().text()}`);

      // 11b. workdir="app" Vue 3 + Vite + Go cmd/api fullstack + production publish reading app/dist!
      const projWorkdir = await createProject(workerUrl, 'Workdir App Vue+Go');
      createdProjectIds.push(projWorkdir.id);
      const vueBase = makeVue3ViteFiles('Workdir App Vue+Go');
      const appWorkdirFiles = {
        'atoms.runtime.json': JSON.stringify(
          {
            version: 1,
            mode: 'fullstack',
            framework: 'vue',
            workdir: 'app',
            build: { command: 'npm run build', outDir: 'dist' },
            frontend: { command: 'npx vite --host 127.0.0.1 --port $PORT --strictPort', healthPath: '/' },
            backend: { entry: 'cmd/api/main.go', healthPath: '/health', apiPrefix: '/api' },
          },
          null,
          2
        ),
        'app/package.json': vueBase['package.json'],
        'app/vite.config.js': vueBase['vite.config.js'],
        'app/index.html': vueBase['index.html'],
        'app/src/main.js': vueBase['src/main.js'],
        'app/src/App.vue': vueBase['src/App.vue'],
        'app/go.mod': 'module appworkdir\n\ngo 1.22\n',
        'app/cmd/api/main.go': GO_BACKEND_FILES['server/main.go'],
      };
      const wdRes = await saveVersion(workerUrl, projWorkdir.id, appWorkdirFiles, 'Workdir V1');
      assert.equal(wdRes.status, 200, `workdir=app Vue+Go failed: ${await wdRes.clone().text()}`);
      const wdData = await wdRes.json();
      assert.equal(wdData.sandbox.workdir, 'app');
      assert.equal(wdData.sandbox.backendRuntime, 'go');

      // Publish from app/dist + Go production backend!
      const wdPub = await fetch(`${workerUrl}/api/projects/${projWorkdir.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Atoms-Workspace': WORKSPACE_A },
        body: JSON.stringify({
          slug: `app-wd-${Date.now().toString(36)}`,
          expectedVersionId: wdData.version.id,
        }),
      });
      assert.equal(wdPub.status, 200, `workdir=app publish failed: ${await wdPub.clone().text()}`);
      const wdPubData = await wdPub.json();
      const wdPubHtml = await fetch(`${workerUrl}/app/${wdPubData.project.publishedSlug}`);
      assert.equal(wdPubHtml.status, 200);
      assert.ok(!(await wdPubHtml.text()).includes('/@vite/client'));

      // 11c. Misconfig error parity (malformed JSON / conflicting lockfiles -> 422 while V1 keeps working!)
      const badCfgRes = await saveVersion(
        workerUrl,
        projWorkdir.id,
        { 'atoms.runtime.json': '{corrupt json' },
        'Bad Config'
      );
      assert.equal(badCfgRes.status, 422);
      const badCfgJson = await badCfgRes.json();
      assert.equal(badCfgJson.stage, 'config');
      // V1 Go API must STILL respond 200 after bad config attempt!
      const stillAlive = await fetch(
        `${workerUrl}/api/projects/${projWorkdir.id}/sandbox/proxy/api/items`,
        { headers: { 'X-Atoms-Workspace': WORKSPACE_A } }
      );
      assert.equal(stillAlive.status, 200, 'V1 stopped working after rejected V2 config!');
      console.log(
        '✅ Check 11: Custom non-Vite frontend, workdir="app" Vue+Go publish, and config error parity PASS'
      );
    }

    console.log('\n🎉 ALL 11/11 POLYGLOT, COOKIE ISOLATION, RENEWAL, REGISTRY PROXY & UNIVERSAL CONFIG E2E CHECKS PASSED!');
  } catch (err) {
    console.error('❌ POLYGLOT E2E FAILED:', err);
    if (wranglerLogs) console.error('\n--- Wrangler logs tail ---\n' + wranglerLogs.slice(-2000));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const pid of createdProjectIds) {
      await fetch(`${workerUrl}/api/projects/${pid}?workspaceId=${WORKSPACE_A}`, {
        method: 'DELETE',
        headers: { 'X-Atoms-Workspace': WORKSPACE_A },
      }).catch(() => {});
    }
    wranglerChild.kill('SIGTERM');
    await daemon.close();
  }
}

await main();
