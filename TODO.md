# Atoms Demo 工程改造 TODO

目标是让用户从一句话生成应用，再连续修改、验证、回退和发布。先解决改版失效和错误结果被当成成功的问题，再扩展可运行的项目类型。

这份清单按复刻体验安排。React、通用依赖安装和独立后端沙箱是产品目标，飞书笔试没有指定这些技术。

## 接手先看

- 2026-12-30 审查时，工作区有未提交的编译器和 React 运行时改动。`worker/runtime-bridge.ts` 和 `worker/verifier.ts` 已调用 `worker/compiler.ts`。先看 `git status --short` 和 `git diff`，也要检查未跟踪的 `scripts/`。其他分支可能还没有这些文件。
- 现有普通脚本能使用现代 JavaScript 语法。要补的是模块导入、组件编译、依赖解析和完整的生成流程。保留旧三文件项目的预览和发布能力。
- 测试者反馈待办筛选连续两次没看到新版本。没有那两次的运行记录，根因未定。下方列出的故障路径要分别验证。
- 测试者反馈 2048 首次打开就提示游戏结束。反馈修复后，移动、合并、计分和重开通过。保留这些回归用例。

## P0 · 先让每次修改都有明确结果

### [x] T1 建立可重复的失败用例

入口在 `tests/core.test.ts`、`src/api.ts`、`worker/agents.ts`。已新建 `tests/browser/` 与 `tests/t1-regression.test.ts`。

- [x] 固定一个待办初版，准备已完成和未完成两种数据。第一次要求增加全部、未完成、已完成筛选。第二次要求每项显示数量。保留每次请求、版本号和实际界面结果。（`tests/browser/fixtures.ts`、`tests/browser/run-browser-tests.mjs` + 本地 `wrangler dev` 真实模型 V1→V2→V3 验收均已通过）
- [x] 用模拟模型响应覆盖只返回总结、代码块截断、只改一个文件和内容完全相同。用模拟事件流覆盖提前结束、缺少版本事件、服务端已保存但浏览器断线。（`tests/t1-regression.test.ts`，13 项回归全过）
- [x] 增加 2048 行为测试。检查开局可操作、一次移动只合并合法方块、分数变化、无合法移动时才结束、重开清零。使用固定 React 2048 样例及复现初始遮罩缺陷的合成样例（原线上故障在首版 CSS `.overlay { display: flex }` 覆盖 `[hidden]` 中已定位）。

### [x] T2 让构建任务可查询、可恢复

入口在 `worker/index.ts`、`worker/run-store.ts`、`migrations/0003_runs_and_scopes.sql`、`src/types.ts`、`src/api.ts`、`src/App.tsx`。

- [x] 持久化任务 ID、项目、基准版本、阶段、状态、错误原因和结果版本（`build_runs` 表 + `GET /api/projects/:id/runs` & `GET /api/projects/:id/runs/:runId`）。日志经 `redactForLog` 排除密钥和连接器凭证。
- [x] 分开处理用户停止（`POST /api/projects/:id/stop`）和网络断开（SSE 断线不中断 `waitUntil`）。停止时半成品存为草稿（`is_draft = 1, switchActive = false`），保留上一个可用版本。
- [x] 修正 `streamAgentRun`。返回 `sawTerminal` / `sawVersionOrRace` / `runId` / `parseErrors` / `handlerErrors`；流提前结束或缺失 `version_created` 时自动按 `runId` 轮询服务端恢复，页面生成中刷新（`loadProject`）也自动同步；失败/无改动/草稿态暂停后续排队修改。
- [x] 同一项目的写入通过 `idempotency_key` 去重与 `commitVersionAtomically`（单次 D1 `batch` + `UNIQUE` 冲突重试 + `expectedBaseVersionId` 冲突检测）保障并发安全。已在本地 `wrangler dev` 实测重复提交仅创建一个版本。

### [x] T3 防止旧代码和坏版本被当成成功结果

入口在 `worker/file-diff.ts`、`worker/agents.ts`、`worker/run-store.ts`、`worker/index.ts`。

- [x] 分开记录模型本轮真正返回的文件（`returnedFiles`）、沿用文件（`inheritedFiles`）和删除文件（`deletedFiles`）。仅总结、空输出、未闭合代码块/标签均标记阻断错误并触发修复，不再静默沿用旧文件通过校验。
- [x] 通过 `computeFileChanges` 比较候选文件与基准版本。无变化时返回 `run_no_change` 与明确提示，不生成内容相同的成功版本。
- [x] 修复后仍有阻断错误时，保留诊断和草稿（`draft_saved` + `is_draft = 1`），不切换 `active_version_id`。普通生成、竞赛、手动保存和停止构建统一走 `commitVersionAtomically`。
- [x] 将任务成功状态、版本写入和当前版本切换放在同一次原子 D1 `batch` 提交中。本地实测待办 V1→V2→V3 及 V1↔V3 回退切换一致。

### [ ] T4 检查用户实际能不能操作

入口在 `worker/verifier.ts`、`worker/runtime-bridge.ts` 的 `runSmokeProbe`、`src/App.tsx` 与 `tests/browser/run-browser-tests.mjs`。

- [x] 区分编译通过、页面启动成功、交互验证通过（`VerificationTierStatus`: `compile` / `boot` / `interactive: 'unverified'`）。工作台不再把静态探针误报为交互已验证，并在首屏检测疑似结束遮罩（`suspiciousInitialOverlay`）。
- [x] 在隔离测试数据上运行 T1 的真实无头 Chrome 浏览器用例（`pnpm run test:browser`），覆盖 2048 规则、初始结束遮罩陷阱、无事件死按钮陷阱、React 多文件待办 V1→V2→V3 与刷新恢复，均不触碰真实订单/支付/通知。
- [ ] 把浏览器失败步骤、预期、实际结果和报错自动回传给云端 Worker 修复流程并重跑失败用例（注：Cloudflare Workers 免费/标准运行时内未挂接云端无头浏览器，目前仅在本地 CI / `pnpm run test:browser` 离线验收，未闭环接入线上自动修复循环，保持未勾选）。

### [x] T5 让保存结果可信，隔离不同项目的数据

入口在 `worker/runtime-bridge.ts` 的 `AtomsCloud`、`worker/index.ts` 的 cloud、preview、publish 和连接器路由、`src/api.ts`。

- [x] 写入和删除严格检查 `res.ok`（HTTP 状态与网络错误抛错 + `ATOMS_CLOUD_STATUS` 事件 + `AtomsCloud.getStatus()`）。读取失败时不返回空数组诱发重写种子数据。已在无头 Chrome 模拟 HTTP 500 验收界面显示报错而非“已保存”。
- [x] 明确工作区归属校验（`X-Atoms-Workspace` + `hasWorkspaceWriteAccess`），保留免注册体验与公开 `/app/:slug` 只读访问，跨工作区读写/删除返回 `403`（已在本地 `wrangler dev` 实测双工作区 `403/403` 隔离）。
- [x] 用 `versions.data_scope` 字段替代 `[方案 B]` 标题字符串匹配，按 `default` / `race_b` / `test` / `published` 显式隔离数据范围；发布时仅在发布域为空时从当前预览域初始化快照，后续预览改动与回退不污染已发布数据（已在本地 `wrangler dev` 实测验证）。

## P1 · 支持真正的多文件工程

### [x] T6 补齐 React、TypeScript 和 ES Modules

入口在 `worker/compiler.ts`、`scripts/vendor-entry.ts`、`scripts/build-react-runtime.mjs`、`worker/agents.ts`、`worker/verifier.ts`、`worker/runtime-bridge.ts`、`src/api.ts`、`src/App.tsx`。

- [x] 跑通 `sucrase` + `acorn` 多文件编译器，导出 `COMPILER_CAPABILITIES` 明确标注支持 JSX/TSX 转译、相对导入、CSS 合并与内置 React 19 + Lucide 运行时，区分 TS 转译与完整 `tsc` 类型检查。
- [x] 统一 `<file path="...">` 多文件生成、流式解析、修复提示词与源码编辑器动态文件树，移除了旧三文件硬编码限制；保留旧三文件经典项目兼容。
- [x] 对齐预览、独立发布与离线导出（`GET /api/projects/:id/export`）：导出模式清零 `API_ORIGIN` 走本地存储，不依赖工作台私有路径或 `localhost`；外部包加载失败渲染清晰可见错误横幅而非静默白屏。

### [x] T7 让局部修改保留原有功能

入口在 `worker/file-diff.ts`、`worker/agents.ts`、`src/App.tsx`。

- [x] `selectRelevantContextFiles` 按相关性优先保留完整文件（单文件最高 32,000 字符、总预算 48,000 字符），避免固定截取文件开头截断长文件末尾逻辑。
- [x] 支持新增、修改、`<delete_file path="..." />` 删除文件及 `FileChangeEntry[]` 差异统计；源码编辑器存在未保存手动改动（`isCodeDirty`）时拦截 AI 发起并提示用户先保存或放弃。
- [x] 连续改版（V1→V2 筛选→V3 计数）均保留新增、勾选、删除、已有数据与未改动文件。

### [ ] T8 独立构建和后端运行环境

入口在 `sandbox/ARCHITECTURE.md`、`sandbox/local-runner.mjs`、`sandbox/verify-t8.mjs`。

- [x] 在 `sandbox/ARCHITECTURE.md` 明确区分浏览器 iframe 预览、项目构建环境与独立后端执行环境三层边界。
- [x] 实现本地隔离 Node 进程沙箱 `sandbox/local-runner.mjs`，实测构建（`~22–38ms`）、启动（`~43–86ms`）、内存上限（128MB）、命令超时强杀（`200ms` 限幅实测 `~203ms`）、日志截断、重启（`~57–61ms`）与销毁回收（`~3–4ms`），记录成本与 Cloudflare Containers `.workers.dev` 域名限制。
- [x] 验证生成代码环境变量白名单隔离（宿主机 `FALLBACK_LLM_API_KEY`、`CLOUDFLARE_API_TOKEN` 等零泄露）与路径穿越防护。
- [x] 用带服务端 2–80 字符校验与持久化落盘的待办接口完成 `pnpm run test:sandbox` 10/10 项验收（非法输入拒收 `400`、合法写入 `201`、重启换 PID 后数据可读、销毁后进程退出且目录释放）。
- [ ] 将独立后端沙箱接入线上云端生产环境（Cloudflare Containers 预览端口暴露依赖自定义泛域名 `*.yourdomain.com`，当前 `.workers.dev` 域名未开通，故云端生产接入暂未验证，保持未勾选）。

---

## 本次本地验收记录（2026-12-30，未部署、未推送）

| 验收项 | 命令 | 结果 |
| --- | --- | --- |
| 单元测试 + T1 回归 | `pnpm run test` | ✅ **25 / 25 通过**（6 suites） |
| 静态代码检查 | `pnpm run lint` | ✅ **0 warnings, 0 errors**（23 files） |
| 生产构建 + 类型检查 | `pnpm run build` | ✅ 通过（`atoms-react-runtime.js` 260 KB / gzip 82 KB） |
| 无头 Chrome 浏览器回归（T1/T4/T5/T6） | `pnpm run test:browser` | ✅ **5 / 5 通过**（2048 规则、2 个 T4 陷阱拦截、React 多文件待办 V1→V2→V3 刷新持久化、HTTP 500 报错诚实性） |
| T8 独立后端沙箱验收 | `pnpm run test:sandbox` | ✅ **10 / 10 通过**（环境变量隔离、路径穿越防护、服务端校验、重启持久化、销毁释放） |
| 本地 `wrangler dev` + D1 端到端验收 | 本地脚本（`wrangler dev --local` + `0003_runs_and_scopes.sql`） | ✅ 通过（跨工作区 `403/403`、真实模型 React 待办 V1→V2→V3、幂等去重、任务查询、发布域隔离、无 `localhost` 导出） |
