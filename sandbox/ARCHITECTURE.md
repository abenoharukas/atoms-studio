# T8 Architecture: Isolated Build & Independent Backend Execution Sandbox

This document defines the three-layer execution architecture for `atoms-demo` (TODO **T8**) and records the measured local benchmark results from [`sandbox/local-runner.mjs`](./local-runner.mjs) and [`sandbox/verify-t8.mjs`](./verify-t8.mjs).

---

## 1. Separation of the Three Runtime Layers

Existing browser preview iframes and the workbench's shared D1 `AtomsCloud` proxy cannot execute untrusted user backend code, enforce custom server-side business rules, or install arbitrary npm dependencies. T8 separates execution into three distinct layers with clear boundaries:

| Layer | Purpose | Current / Local Implementation | Cloud Production Target | Isolation Boundary |
| --- | --- | --- | --- | --- |
| **1. Browser Preview Sandbox** | Render generated UI safely inside the studio without trusting DOM/JS | `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups">` (no `allow-same-origin`) in `src/App.tsx` + CSP (`frame-ancestors 'self'; object-src 'none'; base-uri 'none'`) in `worker/index.ts` | Same iframe sandbox for studio preview; dedicated app origin (`*.apps.<domain>`) for published apps | Opaque origin (`null`), cannot read workbench cookies, `localStorage`, or parent DOM |
| **2. Project Build Environment** | Compile source files, resolve dependencies, and verify artifacts before boot | **Fast path**: in-Worker `worker/compiler.ts` (Sucrase + Acorn + pre-bundled vendor runtime). **Full build path**: `runBuildCommand()` in `sandbox/local-runner.mjs` | Fast path stays in Worker for React/TSX using built-in packages; full `package.json` + lockfile builds run inside isolated container via `@cloudflare/sandbox` `exec()` | Per-project isolated workspace dir/container, sanitized env, wall-clock timeout, capped output |
| **3. Independent Backend Execution Environment** | Run user-authored HTTP APIs, custom validation, and server-side persistence | Isolated Node child process per sandbox (`sandbox/local-runner.mjs`) on ephemeral `127.0.0.1` port with `--max-old-space-size=128` | Cloudflare Containers via `@cloudflare/sandbox` (Durable Object + container instance per sandbox ID) | Dedicated process/container, zero workbench secrets, scoped data directory/storage, explicit lifecycle (`created -> built -> running -> stopped -> destroyed`) |

### Layer 1: Browser Preview Sandbox

- **What it solves**: Instant preview of generated HTML/CSS/JS/React apps inside the workbench UI without exposing workbench session state.
- **How it is isolated**:
  - `src/App.tsx` mounts the preview iframe with `sandbox="allow-scripts allow-forms allow-modals allow-popups"` and **deliberately omits `allow-same-origin`**, giving the preview an opaque origin.
  - `worker/index.ts` attaches `Content-Security-Policy: frame-ancestors 'self'; object-src 'none'; base-uri 'none'` on studio preview responses and `object-src 'none'; base-uri 'none'` on published app responses.
- **Why it is insufficient for full-stack apps**: Code runs in the visitor's browser, so any validation can be bypassed, no server-only secrets can be held safely, and platform `AtomsCloud` D1 CRUD endpoints only provide a generic key/collection store rather than custom business logic.

### Layer 2: Project Build Environment

Two complementary paths avoid paying container startup overhead on simple frontend iterations while still supporting real npm projects:

1. **Fast Path (Sucrase + Acorn in Worker — `worker/compiler.ts`)**
   - Transpiles JSX/TSX/TS and bundles relative ES modules in-memory in milliseconds.
   - Resolves pre-bundled built-in packages (`react`, `react-dom`, `lucide-react`, `clsx`, `classnames`).
   - Zero container cold start, zero extra billing; remains the default for frontend-only projects.
2. **Full Build Path (Isolated Runner / Container)**
   - Triggered when a project includes custom backend entrypoints (`server.mjs`, Hono/Express/Fastify APIs), third-party npm packages in `package.json` with a lockfile (`pnpm-lock.yaml` / `package-lock.json`), or external build steps (`tsc`, `vite build`).
   - Executes inside the project's isolated sandbox root with:
     - **Allowlisted environment variables only** (`PATH`, `HOME`, `NODE_ENV`, `SANDBOX_DATA_DIR`, `PORT`).
     - **Hard timeout** that terminates the entire detached process group (`SIGTERM` to `-pid`, escalating to `SIGKILL` after 1s).
     - **Output truncation cap** (default `64 KiB` per command + `64 KiB` ring buffer) so runaway logs cannot OOM the workbench host.

### Layer 3: Independent Backend Execution Environment

#### Local Implementation (`sandbox/local-runner.mjs`)

Implemented with **Node built-ins only** (zero extra npm dependencies) for fast local development, automated testing, and T8 acceptance verification:

- **Workspace & Filesystem Guard**: `createSandbox(projectId)` allocates `/tmp/atoms-sandboxes/<safeId>-<nonce>` (`0700`) with separate `src/` and `data/` subdirectories. `writeProjectFiles()` blocks absolute paths, null bytes, `../` traversal, and symlink escapes outside `sandbox.rootDir`.
- **Credential & Env Isolation**: Both `runBuildCommand()` and `startBackendServer()` pass a freshly constructed 5-key `env` object (`PATH`, `HOME`, `NODE_ENV`, `SANDBOX_DATA_DIR`, `PORT`). Host/workbench secrets (`FALLBACK_LLM_API_KEY`, `CLOUDFLARE_*`, `GITHUB_*`, `AWS_*`, etc.) are never inherited.
  - *macOS note*: On `darwin`, `dyld`/CoreFoundation automatically injects `__CF_USER_TEXT_ENCODING` into spawned processes; all user/host secrets remain completely stripped.
- **Process Resource Controls**:
  - V8 heap capped via `--max-old-space-size=128` (configurable via `memoryLimitMb`).
  - Detached process group (`detached: true`) ensures child subprocesses are reaped together on timeout/stop/destroy.
  - Capped stdout/stderr ring buffer (`64 KiB` default) prevents unbounded log memory growth.
- **Lifecycle & Persistence**:
  - `startBackendServer()` allocates an ephemeral free `127.0.0.1` port, spawns the server, and polls `GET /health` until HTTP 2xx or timeout.
  - `stopBackendServer()` sends `SIGTERM` (with `SIGKILL` fallback after `2000ms`) while preserving `sandbox.dataDir`.
  - `restartBackendServer()` proves state survives process restarts on a new PID and port.
  - `destroySandbox()` terminates any running process, recursively removes `sandbox.rootDir`, and verifies both PID exit and directory deletion.

#### Cloud Production Mapping: Cloudflare Containers & `@cloudflare/sandbox`

To move Layer 2 (full builds) and Layer 3 (independent backends) from local Node processes to Cloudflare's cloud runtime, `local-runner.mjs` maps directly to `@cloudflare/sandbox` (backed by Durable Objects + Cloudflare Containers):

| Local Runner Primitive (`sandbox/local-runner.mjs`) | Cloudflare `@cloudflare/sandbox` Equivalent |
| --- | --- |
| `createSandbox(projectId)` | `const sb = getSandbox(env.Sandbox, sandboxId)` (lazy container start on first call) |
| `writeProjectFiles(sb, files)` | `sb.mkdir(...)` + `sb.writeFile('/workspace/...', content)` |
| `runBuildCommand(sb, cmd, args, { timeoutMs })` | `sb.exec(command, { timeout })` |
| `startBackendServer(sb, entryFile)` | `sb.exec('node ...')` / background server + `sb.exposePort(port)` |
| `stopBackendServer(sb)` / `restartBackendServer(sb)` | Process restart inside container or container recycle with external persistent storage |
| `destroySandbox(sb)` | `await sb.destroy()` (immediately frees container resources) |

Required `wrangler.jsonc` additions for cloud enablement (not enabled in this repo yet):
- `containers` binding (`class_name: "Sandbox"`, lean custom `Dockerfile` extending `docker.io/cloudflare/sandbox`, `instance_type: "lite"`, `max_instances` cap)
- `durable_objects` binding (`class_name: "Sandbox"`, `name: "Sandbox"`) + SQLite DO migration
- Worker entry re-export: `export { Sandbox } from '@cloudflare/sandbox'`

---

## 2. Cloud Production Constraints, Tradeoffs & Isolation Boundaries

### Deployment & Networking Limitations on Cloudflare

1. **`.workers.dev` Does NOT Support Wildcard Preview URLs**
   - `sandbox.exposePort(port)` generates per-sandbox subdomain preview URLs.
   - **Hard Cloudflare limitation**: `.workers.dev` does **not** support preview URL subdomains. Production deployment **requires a custom domain with wildcard DNS (`*.yourdomain.com`)** routed to the Worker.
   - Without a custom domain, local/staging tests must either proxy requests through a path-scoped Worker route (with strict cookie/path isolation caveats) or run the local runner.
2. **Container Cold-Start & Sleep Tradeoffs**
   - `getSandbox()` returns immediately and boots the container lazily on first operation.
   - Containers sleep automatically after inactivity (default `10 minutes`, configurable via `sleepAfter`).
   - Cold-starting a container (typically seconds, strongly affected by Docker image size) is orders of magnitude slower than local Node boot (~42 ms) or in-Worker Sucrase compilation (<10 ms). Keep the base Dockerfile minimal and reserve containers for projects that actually need custom backend code or non-builtin npm packages.
   - **Ephemeral container disk vs durable state**: When a container sleeps, restarts, or is rescheduled across hosts, local container filesystem state is ephemeral. Production backends should persist user data to an isolated durable store (per-app scoped D1/SQLite, R2 snapshot sync, or managed DB) rather than relying solely on container disk.
3. **Cost Controls**
   - Billing scales with active container vCPU/memory/disk time. Aggressive `sleepAfter` timeouts for preview sandboxes (e.g., 2–5 minutes), strict `max_instances` caps, and immediate `destroy()` on project deletion or abandoned drafts keep idle cost near zero.

### Isolation Boundaries: Workbench vs Preview vs Published

| Dimension | Workbench (`atoms-studio`) | Preview Environment | Published Environment |
| --- | --- | --- | --- |
| **Domain / Origin** | `studio.<domain>` | `preview-<projectId>-<ver>.<domain>` (or opaque iframe for static) | `<slug>.apps.<domain>` |
| **Workbench Secrets (`FALLBACK_LLM_API_KEY`, `CLOUDFLARE_*`, admin D1)** | Available only in workbench Worker | **Never exposed** | **Never exposed** |
| **App-Specific Secrets / Connectors** | Managed in studio settings | Sandbox/test credentials only (explicitly allowlisted) | Production app credentials only (least-privilege scope) |
| **Data Persistence Scope** | Workbench metadata DB (`atoms-demo-db`) | Ephemeral/preview data namespace (`preview:<projectId>`); safe for auto-verification & resets | Production data namespace (`published:<projectId>`); isolated from preview writes and rollback drafts |
| **Network & Egress** | Full access to LLM APIs and Cloudflare bindings | Outbound restricted; no access to workbench admin endpoints or host metadata | Scoped outbound according to enabled connectors; rate-limited per app |
| **Lifecycle** | Always-on Worker | Short-lived; auto-sleeps on idle and destroyed on version supersede/delete | Long-lived or wake-on-request; destroyed cleanly when project is unpublished/deleted |

---

## 3. Real Measured Local Benchmark (`node sandbox/verify-t8.mjs`)

### Test Environment

- **Command**: `node sandbox/verify-t8.mjs`
- **Runtime**: Node `v26.14.0` on `darwin` (`arm64`)
- **Limits enforced**: `--max-old-space-size=128`, `64 KiB` log ring buffer, `200 ms` build timeout test, ephemeral `127.0.0.1` ports
- **Workload**: Isolated Todo backend (`src/server.mjs`) with custom server-side title validation (`2–80` chars, HTTP `400` on invalid input), atomic JSON persistence in `SANDBOX_DATA_DIR/todos.json`, full CRUD (`GET`/`POST`/`PATCH`/`DELETE`), frontend HTML page (`public/index.html`), and `/api/env-check` secret-leak probe.

### Measured Timings (3 Consecutive Runs)

| Metric | Run 1 | Run 2 | Run 3 | Average |
| --- | ---: | ---: | ---: | ---: |
| `buildDurationMs` (`node --check src/server.mjs`) | `21.21 ms` | `22.34 ms` | `23.88 ms` | `22.48 ms` |
| `bootDurationMs` (spawn + `/health` HTTP 200) | `43.06 ms` | `42.55 ms` | `42.18 ms` | `42.60 ms` |
| `restartDurationMs` (graceful stop + fresh PID boot) | `56.49 ms` | `57.03 ms` | `57.26 ms` | `56.93 ms` |
| `cleanupMs` (stop + recursive `rm` + verification) | `2.67 ms` | `2.63 ms` | `2.62 ms` | `2.64 ms` |
| `build_timeout_guard` (200 ms cap on 10 s hung command) | `203.40 ms` | `202.20 ms` | `202.51 ms` | `202.70 ms` |

### Verified T8 Acceptance Checks (10 / 10 Passing)

1. `path_traversal_guard`: Rejects `../escape.txt` writes outside `sandbox.rootDir`.
2. `build_timeout_guard`: Kills hung build process group right at the `200 ms` deadline (`timedOut: true`, `ok: false`).
3. `build_syntax_check`: Runs `node --check src/server.mjs` inside sandbox (`exitCode: 0`, ~22.5 ms).
4. `backend_boot_and_health`: Spawns isolated Node server on ephemeral `127.0.0.1` port and passes `GET /health` (~42.6 ms).
5. `frontend_html_served`: Serves `public/index.html` over `GET /` (HTTP `200`).
6. `env_credential_isolation`: Canary secrets (`FALLBACK_LLM_API_KEY`, `CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `ATOMS_HOST_CANARY`) injected into parent process are completely absent from sandbox `process.env`.
7. `server_side_validation_rejects_invalid`: Rejects `""`, `"a"`, and 100-char titles with HTTP `400` and structured JSON errors.
8. `valid_crud_and_persistence`: `POST /api/todos` returns HTTP `201`, persists atomically to `SANDBOX_DATA_DIR/todos.json`, and supports `GET`, `PATCH`, and `DELETE`.
9. `restart_persistence`: `restartBackendServer()` boots under a new PID (`previousPid !== newPid`) and `GET /api/todos` reads back the previously persisted & updated item.
10. `destroy_and_resource_release`: `destroySandbox()` terminates the backend process, deletes `/tmp/atoms-sandboxes/<id>` (leaving `/tmp/atoms-sandboxes` empty), and confirms both PID exit and port unreachability (~2.6 ms).

### Reproducing Locally

```bash
cd atoms-demo
node sandbox/verify-t8.mjs
pnpm exec oxlint sandbox/local-runner.mjs sandbox/verify-t8.mjs
```
