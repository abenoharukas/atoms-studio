# Atoms Studio — 多智能体 Web 应用生成工作台

在工作台里说出需求，AI 会生成代码。你可以在右侧预览应用，也可以继续提要求或直接编辑源码。工作台会保留历史版本，方便对比和回退。

## 本地架构

**生成的前端在浏览器的 iframe 里执行。** 如果应用需要自己的后端，本地沙箱会启动独立进程来处理请求。下图对应 Mac 上的 `pnpm run dev:all`，只描述本地运行方式。

[![Atoms Studio 本地架构图，浏览器运行应用前端，Worker 管理项目和 D1，本地沙箱运行应用后端](docs/architecture.svg)](docs/architecture.svg)

- **内置预览**适合使用内置依赖的 React、TSX 和原生网页。Worker 负责处理源码，iframe 加载页面。应用可以通过 `AtomsCloud` 读写数据，无需单独启动后端。
- **独立预览**适合需要 Vite 构建或自定义后端的项目。比如用户新增待办时，页面可以向 `/api/todos` 发请求。网关把请求转给应用后端，后端校验内容后可调用 Worker 的数据接口写入 D1。

代码入口包括 [工作台与 iframe](src/App.tsx)、[Worker](worker/index.ts)、[沙箱管理](sandbox/daemon.mjs)、[进程启动与隔离](sandbox/local-runner.mjs) 和 [预览网关](sandbox/preview-gateway.mjs)。

---

## 功能演示

> **[▶ 观看完整产品演练录屏（MP4 · 1440×900 · 3 分 31 秒 · 6.7 MB）](docs/demos/atoms-studio-full-e2e.mp4)**

这段一镜到底的演示围绕同一款应用，完整走了一遍从生成、改版、迭代、回退到部署上线的全过程：

- **从零生成全栈应用**：在工作台输入需求，生成一个浅薄荷风格的限定球鞋店（Vue 3 前端 + Python 后端），直接在预览页选款下单并保存库存与订单。
- **跨技术栈重构改版**：继续在对话框提出改版需求，把整个项目切换为黑金风格的 React + Go 架构并新增优惠码功能，此前已产生的订单和库存自动承接。
- **继续迭代新功能（`03:00`）**：在 React + Go 版本上继续新增限时闪购横幅、倒计时以及订单搜索与折扣筛选，现场体验新交互。
- **不满意一键回退最初版本（`03:09 – 03:20`）**：觉得新加的功能过于花哨，点击左侧 `Version 1` 里程碑卡片一键回退到最初清爽的 Vue 3 + Python 版本，此前所有订单数据完好保留。
- **一键部署发布（`03:21 – 03:31`）**：点击发布生成免登录的独立访问链接，脱离工作台全宽打开并再次真实下单。

| 首版生成 · Vue 3 + Python 浅薄荷球鞋店 | 跨栈改版 · React + Go 黑金主题与优惠码 |
| --- | --- |
| [![Vue 3 + Python 球鞋店](docs/screenshots/demo-01-v1-vue-python.png)](docs/demos/atoms-studio-full-e2e.mp4) | [![React + Go 黑金主题](docs/screenshots/demo-02-v2-react-go.png)](docs/demos/atoms-studio-full-e2e.mp4) |

| 新增闪购与筛选功能 · V3 迭代 | 一键回退最初版 · V1 恢复且订单数据保留 | 一键部署发布 · 独立访问并下单 |
| --- | --- | --- |
| [![新增闪购与筛选功能](docs/screenshots/demo-03-v3-feature-iteration.png)](docs/demos/atoms-studio-full-e2e.mp4) | [![一键回退至 Version 1](docs/screenshots/demo-04-rollback-v1.png)](docs/demos/atoms-studio-full-e2e.mp4) | [![独立部署发布页面](docs/screenshots/demo-05-published-deploy.png)](docs/demos/atoms-studio-full-e2e.mp4) |

---

## 一、在线体验与主要功能

- **在线体验**：[https://atoms-studio.lumixraku.workers.dev/zh/dashboard](https://atoms-studio.lumixraku.workers.dev/zh/dashboard)（不用注册、不用填 API Key，点开就能直接生成应用）。
- **独立发布的跨境服装店示例**：[https://atoms-studio.lumixraku.workers.dev/app/valen-studio](https://atoms-studio.lumixraku.workers.dev/app/valen-studio)
- **双层模型自动切换**：默认走 Cloudflare Workers AI，服务端同时配好了加密的 DeepSeek 备用密钥。一旦当天免费额度用完会自动切到 DeepSeek 流式生成，右上角也支持填自定义的 OpenAI 兼容接口。
- **边写代码边出画面**：Alex 写代码时通过 SSE 逐段推送内容。前端每 420ms 把已经写出来的页面结构与样式放进静态沙盒预览（React 项目显示实时 TSX 编译行数与代码流），右下角同步滚动实时源码，不用干等半分钟白屏。
- **团队模式、Alex 直出模式与中途停止**：
  - **团队模式**：Mike 负责分发任务 → Emma 单独调模型写用户场景和验收要求 → Bob 单独调模型设计 D1 数据表与模块文件规划 → Alex 按规划流式编写 React 19 / TSX 或原生 ES6+ 多文件源码。
  - **Alex 直出模式**：做局部小修改时可以跳过前面的规划步骤，直接让 Alex 改代码，响应更快。
  - **中途停止保护可用版本**：生成到一半点「停止」会通过独立取消接口中止后端任务；半成品只存为草稿版本，不会覆盖原可用线上/活跃版本。
- **React 19 / TSX / ES6 模块服务端编译 + 自动重修 + 隔离沙盒**：
  - 按需求自动支持 **React 19 + TypeScript/JSX + ES6 多文件工程**（`package.json`、`index.html`、`src/main.tsx`、`src/App.tsx`、`src/components/*`、`src/hooks/*`、`src/styles.css`）以及原生 ES6+ 网页应用。
  - 保存前在服务端用 `sucrase` + `acorn` 编译 JSX/TSX 与 ES6 `import/export` 依赖图，核对相对模块路径、CSS 花括号闭合、DOM 契约与未绑定按钮；一旦发现编译错误、空输出或代码截断，会自动触发 Alex 回炉重修；修复仍未通过时仅存草稿并提示失败，绝不静默伪造新版本。
  - 内置预览的 iframe 省略 `allow-same-origin`。工作台拿到独立预览源并确认会话版本与当前版本一致后，才为 iframe 开启 `allow-same-origin`。此时应用和工作台仍然跨源。
- **两层真实数据库存储（Cloudflare D1）与作用域隔离**：
  - 工作台自身的项目、聊天记录、构建任务（`build_runs`）、历史版本和连接器日志都存在 D1；支持按 `idempotencyKey` 幂等去重、页面刷新或 SSE 断流后自动轮询恢复结果。
  - 生成的子应用自动注入 `window.AtomsCloud`（`list` / `get` / `set` / `remove`）通过 Worker 接口读写 D1，严格区分 `default` / `race_b` / `test` / `published` 数据作用域并校验工作区归属；接口异常时直接抛错并同步错误态，不再伪装“已保存”。

---

## 二、延展功能

1. **竞赛模式（双模型盲测对比）**：打开「竞赛模式」后，系统会同时调两个不同模型生成方案 A 和方案 B，两版数据作用域相互隔离。预览区顶部可以来回切换试用（先隐藏模型名避免偏见），选定更好的一版后再揭晓两边用的模型和耗时。
2. **点选页面元素局部修改**：打开「点选改」后，鼠标移到预览网页任意位置会高亮框出元素并提取选择器。点一下就能挂到输入框里，让 Alex 只改这一块。
3. **运行报错提示与一键修复**：自动捕获预览沙盒里的 JS 运行报错，在顶部弹出提示条，点一下就能把报错堆栈交给 Alex 修复。
4. **7 个工作区连接器与执行日志**：支持 GitHub（校验 Token 并把代码推到仓库）、Supabase（测试连接并导出建表与 RLS SQL）、Stripe（沙盒收银台或支付链接）、GA4、Google Search Console、Google Ads，以及飞书群机器人（支持官方 `HmacSHA256` 签名橙色交互卡片推送，也内置了免配置的本地卡片弹窗预览）。仅在业务确实需要外部服务时接入，不会给纯游戏/待办塞多余的付费或推送按钮。
5. **生成期间发消息自动排队**：模型还在写代码时继续发新要求不会打断当前任务，新消息会进队列，等当前这轮成功产出后再按顺序执行（失败或无改动时自动暂停队列避免误覆盖）。
6. **代码版本回滚与多标签防覆盖**：
   - **安全回退历史版本**：在左侧对话里程碑卡片或顶部版本选择器中可一键回退到任意历史版本（直接引用历史版本，不重复复制源码）。需要沙箱运行的版本会先在独立实例中构建并校验通过，再通过单次 D1 事务原子切换代码版本与运行记录；如果启动失败（`422`）、沙箱服务离线（`503`）或发生并发切换冲突（`409`），原生效版本与运行实例保持不变。回退只切换代码，保留已写入的业务数据，也不改动已发布的正式版本。
   - **预览与正式发布数据隔离**：首次发布时正式数据库为空，不混入预览期测试数据；再次发布保留正式库已有业务数据；发布失败不影响线上正式版本与数据，也不发发布通知。
   - **多标签编辑防覆盖与未保存保护**：在线多文件代码编辑器会记住载入时的基准版本 ID，保存时校验 `expectedBaseVersionId`；若其他标签页已先保存新版本，收到 `409` 后保留当前草稿和未保存标记，支持对照查看最新版本、复制草稿、手动合并后再提交，不会自动覆盖。带着未保存修改切换或回退版本时，提供「先保存再切换 / 放弃修改并切换 / 取消」保护，且支持单文件 HTML 导出、`/app/:slug` 独立链接发布与桌面/平板/手机宽度预览。

---

## 三、工程取舍与完成情况

- **为什么用 Cloudflare Workers + D1**：免费容器部署常有几十秒冷启动休眠，很影响评审打开体验。跑在 Workers V8 Isolate 上没有休眠等待，静态页面、后端接口和 D1 数据库都在同一套服务里。
- **为什么用服务端 Sucrase 编译替代浏览器端 WebContainer**：WebContainer 第一次打开要在浏览器里拉几十 MB 依赖，不仅慢，还经常因为包版本冲突跑不起来。我们在 Cloudflare Worker 服务端直接集成 `sucrase` + `acorn` 多文件编译器与自托管 React 19 / Lucide 运行时，既能完整支持现代 React 19 函数组件、Hooks、TypeScript/JSX 和 ES6 `import/export` 多模块工程，又能做到毫秒级编译和零冷启动秒开。
- **多语言隔离沙箱与受控预览网关（本地已验证）**：
  - 统一运行配置单一数据源 [shared/runtime-config.ts](shared/runtime-config.ts)（Worker 与本地守护进程共用），支持 `atoms.runtime.json`、`workdir`、Vue / React / 原生前端、Node / Python / Go（含多文件包）后端与自定义命令。
  - macOS Seatbelt 进程隔离（[sandbox/local-runner.mjs](sandbox/local-runner.mjs)）+ 安装期本地受控依赖代理（[sandbox/registry-proxy.mjs](sandbox/registry-proxy.mjs)，移除宽泛外网放行）+ 独立预览网关（[sandbox/preview-gateway.mjs](sandbox/preview-gateway.mjs)，按实例隔离 Cookie、一次性 ticket、WS 同源校验）+ 基于条件提交标记的单批次原子切版/回滚与后台自动续期短时 D1 Token（[migrations/0003_sandbox_runs_and_tokens.sql](migrations/0003_sandbox_runs_and_tokens.sql)、[migrations/0004_atomic_commits_and_cleanup.sql](migrations/0004_atomic_commits_and_cleanup.sql)）。详细架构见 [`sandbox/ARCHITECTURE.md`](sandbox/ARCHITECTURE.md)。

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 多智能体分工 / Alex 直出模式 / 独立取消与草稿保护 | ✅ 已完成 | 支持 `@` 指定角色、断流恢复、草稿隔离与防空改动 |
| 边写代码边渲染画面 + 右下角实时源码浮窗 | ✅ 已完成 | SSE 增量推送代码片段，支持多文件切换查看 |
| 竞赛模式（双模型盲测对比 + 独立数据作用域） | ✅ 已完成 | 同时生成 A/B 两版网页，试用后选定并揭晓模型 |
| 工作台 + 子应用 `AtomsCloud` 双层 D1 存储与严格错误感知 | ✅ 已完成 | 刷新页面或跨设备打开 `/app/:slug` 数据持续保留；首次发布正式库为空、再次发布保留正式数据 |
| 代码版本回滚 + 原子切换 + 多标签 409 防覆盖 | ✅ 已完成 | 先验后切、回退只切代码保留业务数据、按 `(project_id, request_id)` 幂等与响应丢失恢复、未保存切换拦截 |
| 7 个工作区连接器 + 飞书机器人签名卡片 + 需求边界克制 | ✅ 已完成 | 已在真实飞书群实测收到下单通知卡片 |
| 点选元素局部修改 / 运行报错一键修复 / 队列保护 | ✅ 已完成 | 均可在工作台直接操作 |
| React 19 TSX/ESM 多模块编译 + `acorn` 校验 + 自动重修 + 隔离沙盒 | ✅ 已完成 | 支持多文件 `import/export`、按预览模式设置 iframe 权限、带加载自检 |
| 单元测试 + 真实无头 Chrome 回归 + 多语言隔离沙箱 E2E 验证 | ✅ 已完成 | 50 项离线单测与故障测试 + 6 项浏览器 E2E + 10 项沙箱断言 + 9 项沙箱全栈 E2E + 11 项多语言/Cookie 隔离/续期/代理 E2E 全部实测通过 |
| 云端自动无头浏览器修复闭环 / 泛域名云端后端容器 | ⏳ 待上线 | 云端浏览器校验与 Cloudflare Containers 泛域名预览留待接入自定义域名后启用 |

---

## 四、如果继续投入时间

1. **P0 — 云端接入无头浏览器自动巡检闭环**：把当前本地已跑通的无头 Chrome 交互检查（开局误弹窗、死按钮、数据持久化）接入云端生成后置校验，发现交互失败自动把复现步骤交回 Alex 修复。
2. **P1 — 接入自定义泛域名与 Cloudflare Containers 后端沙盒**：为每个带真实后端服务的项目分配独立容器与子域名预览，把当前本地已验证的 `sandbox/` 隔离运行器升级到云端生产环境。
3. **P1 — 竞赛模式模型胜率榜**：根据盲测选择结果计算各模型在不同应用类型上的胜率与 Elo 排位，用来动态优化默认路由。

---

## 五、本地运行与验证

```bash
# 1. 安装依赖
pnpm install

# 2. 跑离线单测与故障测试（50 项，含版本回滚/并发冲突/AI 正式预览失败）、代码检查与构建
pnpm run test
pnpm run lint
pnpm run build

# 3. 跑浏览器回归（6 项，含双标签页 409 冲突合并）、本地沙箱校验（10 项）、沙箱全栈 E2E（9 项）与多语言/隔离/续期 E2E（11 项）
pnpm run test:browser
pnpm run test:sandbox
pnpm run test:sandbox-e2e
pnpm run test:polyglot

# 4. 初始化本地 D1 表结构并启动本地服务 (http://127.0.0.1:8787)
pnpm run db:migrate:local
pnpm run dev:all  # 同时启动工作台和本地沙箱。只启动工作台可用 pnpm run dev

# 5. 同步远程 D1 表结构并部署到 Cloudflare Workers（需确认上线时执行）
pnpm run db:migrate:remote
pnpm run deploy
```
