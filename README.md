# Atoms Studio — 多智能体 Web 应用生成工作台

输入一句话需求，由 Mike、Emma、Bob、Alex 分工生成（也可以切到 Alex 直出模式或双模型盲测竞赛模式），按需输出 **React 19 + TypeScript/JSX + ES6 多文件工程**或原生 ES6+ 网页，边写代码边在右侧实时渲染预览，生成的网页自带 Cloudflare D1 云数据库读写与 7 个外部连接器。

---

## 演示视频与界面截图

### 1. React 19 多文件工程端到端实测录屏（2048 + 待办 V1→V2 筛选改版）

> **[▶ 点击查看 / 下载完整实测录屏（MP4 · 1440×900 · 约 2 分钟 · 4.9 MB）](docs/demos/react-2048-and-todo-e2e.mp4)**
>
> 录屏在本地 `wrangler dev --local` + 真实 LLM + 无头 Chrome 下实测完成，包含两套完整闭环：
> 1. **React + TypeScript 2048（00:04 – 00:52）**：生成 8 个模块化文件（`src/game.ts`、`src/hooks/useGame2048.ts`、`src/components/Board.tsx`、`src/App.tsx` 等），开局无误弹“游戏结束”、无多余付费按钮，方向键移动合并得分涨到 20，点击「重新开始」正常重置。
> 2. **React + TypeScript 待办 V1 → 筛选改版 V2（00:56 – 01:58）**：新增 2 条待办并写入本地 D1；随后发起“增加全部 / 未完成 / 已完成筛选标签及数量统计”改版，产出 **Version 2** 并新增 `src/components/FilterTabs.tsx`（共 10 个模块文件）；切换筛选标签并刷新预览沙盒后，2 条待办依然完整保留。

| React 2048（8 个模块文件 · 移动合并与计分实测） | React 待办 V2（10 个模块文件 · 筛选统计 + D1 持久化） |
| --- | --- |
| [![React 2048 实测画面（点击看完整 MP4）](docs/screenshots/05-react-2048-multifile.png)](docs/demos/react-2048-and-todo-e2e.mp4) | [![React 待办 V2 实测画面（点击看完整 MP4）](docs/screenshots/06-react-todo-v2-filter.png)](docs/demos/react-2048-and-todo-e2e.mp4) |

### 2. 跨境服装独立站在线演练录屏（VALEN STUDIO）

https://github.com/user-attachments/assets/a0054c8a-e9e7-4c8f-91af-b26b8ec3bddb

上方视频为从零生成「VALEN STUDIO 跨境服装独立站」的完整录屏（包含选尺码加购、Stripe 沙盒支付、Google Ads 转化记录、发消息到真实飞书群并切到网页版飞书查看订单卡片、D1 数据保存与一键发布）。

| 初始工作台首页（0 预置项目） | 边写代码边渲染画面 + 右下角实时源码 |
| --- | --- |
| ![工作台首页](docs/screenshots/01-dashboard.png) | ![边写代码边渲染](docs/screenshots/02-streaming-preview.png) |

| 双模型盲测竞赛与语法/DOM 检查 | 切到网页版飞书群聊收到新订单卡片 |
| --- | --- |
| ![双模型盲测竞赛](docs/screenshots/03-race-mode.png) | ![网页版飞书收到新订单卡片](docs/screenshots/04-feishu-live-card.png) |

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
  - 交互预览运行在不带 `allow-same-origin` 的 `iframe sandbox` 里（独立 `null` 源 + CSP 头 + 同源预置 React 19 / Lucide 运行时），防止生成的脚本读取工作台页面或本地存储。
- **两层真实数据库存储（Cloudflare D1）与作用域隔离**：
  - 工作台自身的项目、聊天记录、构建任务（`build_runs`）、历史版本和连接器日志都存在 D1；支持按 `idempotencyKey` 幂等去重、页面刷新或 SSE 断流后自动轮询恢复结果。
  - 生成的子应用自动注入 `window.AtomsCloud`（`list` / `get` / `set` / `remove`）直连 D1，严格区分 `default` / `race_b` / `test` / `published` 数据作用域并校验工作区归属；接口异常时直接抛错并同步错误态，不再伪装“已保存”。

---

## 二、延展功能

1. **竞赛模式（双模型盲测对比）**：打开「竞赛模式」后，系统会同时调两个不同模型生成方案 A 和方案 B，两版数据作用域相互隔离。预览区顶部可以来回切换试用（先隐藏模型名避免偏见），选定更好的一版后再揭晓两边用的模型和耗时。
2. **点选页面元素局部修改**：打开「点选改」后，鼠标移到预览网页任意位置会高亮框出元素并提取选择器。点一下就能挂到输入框里，让 Alex 只改这一块。
3. **运行报错提示与一键修复**：自动捕获预览沙盒里的 JS 运行报错，在顶部弹出提示条，点一下就能把报错堆栈交给 Alex 修复。
4. **7 个工作区连接器与执行日志**：支持 GitHub（校验 Token 并把代码推到仓库）、Supabase（测试连接并导出建表与 RLS SQL）、Stripe（沙盒收银台或支付链接）、GA4、Google Search Console、Google Ads，以及飞书群机器人（支持官方 `HmacSHA256` 签名橙色交互卡片推送，也内置了免配置的本地卡片弹窗预览）。仅在业务确实需要外部服务时接入，不会给纯游戏/待办塞多余的付费或推送按钮。
5. **生成期间发消息自动排队**：模型还在写代码时继续发新要求不会打断当前任务，新消息会进队列，等当前这轮成功产出后再按顺序执行（失败或无改动时自动暂停队列避免误覆盖）。
6. **历史版本回退、多文件在线编辑、单文件 HTML 导出与 `/app/:slug` 独立链接发布**（支持桌面、平板、手机三种宽度预览）。

---

## 三、工程取舍与完成情况

- **为什么用 Cloudflare Workers + D1**：免费容器部署常有几十秒冷启动休眠，很影响评审打开体验。跑在 Workers V8 Isolate 上没有休眠等待，静态页面、后端接口和 D1 数据库都在同一套服务里。
- **为什么用服务端 Sucrase 编译替代浏览器端 WebContainer**：WebContainer 第一次打开要在浏览器里拉几十 MB 依赖，不仅慢，还经常因为包版本冲突跑不起来。我们在 Cloudflare Worker 服务端直接集成 `sucrase` + `acorn` 多文件编译器与自托管 React 19 / Lucide 运行时，既能完整支持现代 React 19 函数组件、Hooks、TypeScript/JSX 和 ES6 `import/export` 多模块工程，又能做到毫秒级编译和零冷启动秒开。
- **隔离后端沙盒（本地已验证）**：在 `sandbox/local-runner.mjs` 实现了最小化隔离后端运行器（路径穿越防护、环境变量白名单剥离宿主机密钥、超时强杀、内存上限、独立健康检查与重启持久化），详细架构与实测耗时见 [`sandbox/ARCHITECTURE.md`](sandbox/ARCHITECTURE.md)。

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 多智能体分工 / Alex 直出模式 / 独立取消与草稿保护 | ✅ 已完成 | 支持 `@` 指定角色、断流恢复、草稿隔离与防空改动 |
| 边写代码边渲染画面 + 右下角实时源码浮窗 | ✅ 已完成 | SSE 增量推送代码片段，支持多文件切换查看 |
| 竞赛模式（双模型盲测对比 + 独立数据作用域） | ✅ 已完成 | 同时生成 A/B 两版网页，试用后选定并揭晓模型 |
| 工作台 + 子应用 `AtomsCloud` 双层 D1 存储与严格错误感知 | ✅ 已完成 | 刷新页面或跨设备打开 `/app/:slug` 数据持续保留 |
| 7 个工作区连接器 + 飞书机器人签名卡片 + 需求边界克制 | ✅ 已完成 | 已在真实飞书群实测收到下单通知卡片 |
| 点选元素局部修改 / 运行报错一键修复 / 队列保护 | ✅ 已完成 | 均可在工作台直接操作 |
| React 19 TSX/ESM 多模块编译 + `acorn` 校验 + 自动重修 + 隔离沙盒 | ✅ 已完成 | 支持多文件 `import/export`、不含 `allow-same-origin`、带加载自检 |
| 单元测试 + 真实无头 Chrome 回归 + 本地隔离后端沙盒验证 | ✅ 已完成 | 27 项单测 + 5 项浏览器 E2E 回归 + 10 项沙盒断言全部本地实测通过 |
| 云端自动无头浏览器修复闭环 / 泛域名云端后端容器 | ⏳ 待上线 | 云端浏览器校验与 Cloudflare Containers 泛域名预览留待接入自定义域名后启用 |

---

## 四、如果继续投入时间

1. **P0 — 云端接入无头浏览器自动巡检闭环**：把当前本地已跑通的 5 项无头 Chrome 交互检查（开局误弹窗、死按钮、数据持久化）接入云端生成后置校验，发现交互失败自动把复现步骤交回 Alex 修复。
2. **P1 — 接入自定义泛域名与 Cloudflare Containers 后端沙盒**：为每个带真实后端服务的项目分配独立容器与子域名预览，把当前本地已验证的 `sandbox/` 隔离运行器升级到云端生产环境。
3. **P1 — 竞赛模式模型胜率榜**：根据盲测选择结果计算各模型在不同应用类型上的胜率与 Elo 排位，用来动态优化默认路由。

---

## 五、本地运行与验证

```bash
# 1. 安装依赖
pnpm install

# 2. 跑单元测试（27 项）、代码检查与构建
pnpm run test
pnpm run lint
pnpm run build

# 3. 跑真实无头 Chrome 浏览器回归（5 项）与本地隔离后端沙盒验证（10 项）
pnpm run test:browser
pnpm run test:sandbox

# 4. 初始化本地 D1 表结构并启动本地服务 (http://127.0.0.1:8787)
pnpm run db:migrate:local
pnpm run dev

# 5. 同步远程 D1 表结构并部署到 Cloudflare Workers（需确认上线时执行）
pnpm run db:migrate:remote
pnpm run deploy
```
