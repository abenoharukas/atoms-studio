# 本地沙箱验收存档（2026-12-30）

以下是当时的本地开发记录。文中接口结果来自本地测试，不代表公开部署的状态。

## 1. 让本地工作台能调用沙箱

- [x] 在 `sandbox/` 增加一个只监听本机的 Node 服务（`sandbox/daemon.mjs`，仅绑定 `127.0.0.1:8788` + `X-Sandbox-Token` 鉴权）。新增一条开发命令 `pnpm run dev:all`（`scripts/dev-fullstack.mjs`）同时启动本地沙箱服务与本地工作台。仅由本地 Worker（`worker/sandbox-client.ts`）调用沙箱，浏览器和生成页面均无法直接控制沙箱。
- [x] 复用 `sandbox/local-runner.mjs` 的文件写入、构建、启停、日志和销毁方法。按项目 ID 和任务 ID（`runId` + `/sandboxes/by-run/:runId`）索引运行实例。仅暴露预定义操作（`sync` / `restart` / `stop` / `logs` / `verify-browser` / `proxy` / `DELETE`），拒绝任意终端命令。守护进程不可用时，预览页与工作台「沙箱后端」面板明确展示原因与启动指引。
- [x] 在自动运行模型代码前，叠加 **macOS 内置 `sandbox-exec`（Seatbelt 内核沙箱）+ Node `--permission`（`--allow-fs-read` 仅限当前沙箱目录、`--allow-fs-write` 仅限当前 `dataDir`、禁止 `child_process`/`worker_threads`）+ `sandbox/net-guard.mjs` + `--max-old-space-size=128`** 限制目录、网络与资源，且沙箱仅写入后端所需文件。已在 `pnpm run test:sandbox-e2e` 中实测拦截读取宿主机 `.dev.vars`、`wrangler.jsonc`、其他项目沙箱文件、执行 `child_process`、访问公网与访问沙箱守护端口。

## 2. 让 Agent 写出能一起运行的前后端

- [x] 修改 `worker/agents.ts`：新增 `fullstack` 目标栈与工作台「沙箱」模式开关，需要服务端规则时生成前后端分离代码，后端入口采用 `server/index.mjs`（读取 `PORT`、提供 `GET /health`、仅用 Node 内置模块），纯前端项目保持原流程。
- [x] 复用 `worker/compiler.ts` 与 `worker/file-diff.ts`（同时支持 `<edit_file>` 局部 SEARCH/REPLACE 补丁与 `<delete_file>`）：前端文件（React/TSX/CSS）单独编译，服务端文件（`server/*`）单独交给沙箱；同步时清理已删除文件不留残留；`stripBackendFiles` 确保预览页面和 `/api/projects/:id/export` 导出绝不包含服务端源码。
- [x] 复用本地 D1 保存业务数据：工作台通过内部受保护接口 `/api/internal/sandbox-data/:projectId/:scope/*`（`X-Sandbox-Data-Token` 鉴权）向沙箱后端提供限定项目与作用域的 D1 读写接口；启用独立后端的项目在 `/api/cloud/:projectId/*` 拦截浏览器直接 `PUT`/`DELETE`（返回 `403`）；重启沙箱、连续改版或回退版本时 D1 业务数据完整保留。

## 3. 接通构建、预览和连续修改

- [x] 在 `worker/index.ts` 的生成流程中将候选版本同步至沙箱，执行 `node --check` 语法检查并启动服务；健康检查通过后，由 `worker/runtime-bridge.ts` 将不透明源 iframe 中的相对 `/api/*` 请求代理到 `/api/projects/:id/sandbox/proxy/*`，前端不写死本机端口。
- [x] 复用 `worker/run-store.ts` 记录 `sandbox_verify` / `browser_verify` 阶段；前后端全部通过校验后才原子切换版本，提交校验 `expectedBaseVersionId` 防止过期任务覆盖；失败时保存草稿、保留上一个可用版本并自动回滚沙箱。
- [x] 修改与回退（`POST /versions`、`POST /activate-version`）自动重启受影响的沙箱服务并按选中版本恢复前后端；停止任务（`POST /stop`）、删除项目（`DELETE /api/projects/:id`）及退出 `pnpm run dev:all` 时自动回收进程、端口与临时目录。

## 4. 把真实运行结果交给 Agent 修复

- [x] 复用 `playwright-core` 无头 Chrome 封装 `sandbox/browser-verifier.mjs`（经守护进程 `/verify-browser` 预定义入口调用），在隔离测试实例（`${projectId}__test` + D1 `test` 作用域）上打开候选版本预览，验证渲染、表单提交、控制台/页面异常与接口状态，完成后清理测试沙箱与测试数据，不触碰用户数据。
- [x] 将构建错误、后端 `stderr` 日志、浏览器异常和失败步骤自动回传给 `worker/agents.ts` 修复流程，最多重试 2 轮（`MAX_RUNTIME_REPAIRS = 2`），达到上限后落盘草稿并展示具体诊断错误；未执行浏览器校验时明确标注 `Interactive: unverified`。

## 5. 从工作台跑一次完整验收

- [x] 新增可重复运行的真实 Agent 端到端验收脚本 `tests/agent-sandbox-acceptance.mjs`（命令：`pnpm run test:acceptance`），从空项目要求真实 Agent 生成待办应用（标题至少 2 个字），无头 Chrome 沙箱 iframe 新增 `"购买全脂牛奶"` 成功，绕过页面直接提交单字标题返回 `400`，直接写 `/api/cloud` 返回 `403`。
- [x] 连续发两条真实 Agent 修改要求：先增加「全部 / 未完成 / 已完成」筛选（V2），再把标题最短长度改为 5 个字（V3）；验证筛选有效、4 字返回 `400`、5 字返回 `201`，刷新预览并重启沙箱（新 PID）后之前待办仍在。
- [x] 回退 V3 → V2，确认筛选仍在、服务端恢复 2 字规则（1 字 `400`、2 字 `201`）、D1 数据不丢失；再注入启动失败，确认 Agent 收到真实 `stderr` 日志并自动重试 2 次，达到上限后存为草稿，活跃版本保持 V2 且实时接口仍返回 `200`。
- [x] 留下测试命令、版本号和接口结果（见下方实测记录；全部经过真实 Agent 生成流程）。

---

## 本次验收记录（2026-12-30）

### 一键启动本地全栈开发（沙箱守护进程 + 工作台 Worker）

```bash
pnpm run dev:all
```

### 自动化验证命令汇总

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 静态代码检查 | `pnpm run lint` | ✅ 0 warnings, 0 errors |
| 类型检查 + 构建 | `pnpm run build` | ✅ 通过 |
| 单元测试 + 局部补丁/全栈回归 | `pnpm run test` | ✅ 29 / 29 通过 |
| T8 沙箱进程隔离基线 | `pnpm run test:sandbox` | ✅ 10 / 10 通过（含 macOS `sandbox-exec` + Node `--permission`） |
| 全栈沙箱代理与逃逸拦截 E2E | `pnpm run test:sandbox-e2e` | ✅ 9 / 9 通过（含 `.dev.vars`/`wrangler.jsonc`/跨项目/`child_process`/公网/守护端口全拦截 + Chrome iframe） |
| 原有浏览器回归 | `pnpm run test:browser` | ✅ 5 / 5 通过 |
| **真实 Agent 全流程验收** | `pnpm run test:acceptance` | ✅ **全部 5 阶段通过（耗时 73s）** |

### 真实 Agent 全流程验收实测数据（`pnpm run test:acceptance`）

- **项目 ID**：`proj_5c18432f29bf`
- **V1（空项目真实生成 · 2 字校验 + React 前端 + `server/index.mjs` + D1）**：
  - 版本：`ver_2b18c614f0a3`（`v1`，任务 `run_68f8591236a74c`）
  - 生成文件：`index.html`, `src/App.tsx`, `src/styles.css`, `package.json`, `src/main.tsx`, `server/index.mjs`
  - 接口结果：绕过 UI 提交单字 `"一"` -> **`HTTP 400`**；浏览器直写 `/api/cloud` -> **`HTTP 403`**；Chrome iframe 新增 `"购买全脂牛奶"` -> 写入 D1 成功（1 条）
- **V2（连续修改 #1 · 增加完成状态筛选）**：
  - 版本：`ver_f5e8721c0559`（`v2`，任务 `run_b7b3b5cea5184a`）
  - 结果：「全部 / 未完成 / 已完成」筛选实测有效，V1 待办保留
- **V3（连续修改 #2 · 标题最短长度改为 5 字）**：
  - 版本：`ver_a189440aa43b`（`v3`，任务 `run_c504772622c340`）
  - 接口结果：提交 4 字 `"测试四个"` -> **`HTTP 400`**；提交 5 字 `"测试五个字"` -> **`HTTP 201`**；重启沙箱（新 PID `34275`）并刷新预览后 2 条待办均完整保留，筛选有效
- **回退 V3 → V2**：
  - 目标版本：`ver_f5e8721c0559`
  - 接口结果：单字 `"一"` -> **`HTTP 400`**；2 字 `"两字"` -> **`HTTP 201`**（2 字规则恢复），筛选按钮与 D1 历史待办保留
- **模拟启动失败与 Agent 重试保护**：
  - 任务：`run_2d63575cfa3043`
  - 结果：Agent 收到 `ReferenceError: simulatedBootCrash is not defined` 真实 `stderr` 日志后触发 **`2` 次自动修复重试**；达重试上限后落盘草稿（`draftSaved: true`），`activeVersionId` 保持 `ver_f5e8721c0559`（V2），本地 `/api/todos` 持续返回 **`HTTP 200`**。
