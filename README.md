# Atoms Studio — 多智能体 Web 应用生成工作台

输入一句话需求，由 Mike、Emma、Bob、Alex 分工生成（也可以切到 Alex 直出模式或双模型盲测竞赛模式），边写代码边在右侧实时长出页面，生成的网页自带 Cloudflare D1 云数据库读写和 7 个外部连接器。

---

## 演示视频与界面截图

https://github.com/user-attachments/assets/a0054c8a-e9e7-4c8f-91af-b26b8ec3bddb

从零生成「VALEN STUDIO 跨境服装独立站」完整录屏（包含选尺码加购、Stripe 沙盒支付、Google Ads 转化记录、发消息到真实飞书群并切到网页版飞书查看订单卡片、D1 数据保存与一键发布）：[视频播放页 Issue #1](https://github.com/abenoharukas/atoms-studio/issues/1)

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
- **边写代码边出画面**：Alex 写代码时通过 SSE 逐段推送内容。前端每 420ms 把已经写出来的 `index.html` 和 `styles.css` 放进静态沙盒渲染画面，右下角同步滚动实时代码，不用干等半分钟白屏。
- **团队模式、Alex 直出模式与中途停止**：
  - **团队模式**：Mike 负责分发任务 → Emma 单独调模型写用户场景和验收要求 → Bob 单独调模型设计 D1 数据表和 HTML/JS 的 DOM ID 约定 → Alex 按约定写完三个文件。
  - **Alex 直出模式**：做局部小修改时可以跳过前面的规划步骤，直接让 Alex 改代码（本地实测约 1.4 秒开始刷新画面）。
  - **中途停止保留页面**：生成到一半点「停止」可以立刻中断请求，已经生成出来的页面会存成临时版本，方便补充要求后接着改。
- **语法和 DOM ID 检查 + 自动重修 + 隔离沙盒**：
  - 保存前用 `acorn` 解析 `app.js` 语法树，并核对 HTML 和 JS 里的 DOM ID 对不对得上。如果发现语法报错或写了找不到的元素 ID，会自动让 Alex 修好。
  - 交互预览运行在不带 `allow-same-origin` 的 `iframe sandbox` 里（独立 `null` 源 + CSP 头），防止生成的脚本读取工作台页面或本地存储。
- **两层真实数据库存储（Cloudflare D1）**：
  - 工作台自身的项目、聊天记录、历史版本和连接器日志都存在 D1。
  - 生成的子应用自动注入 `window.AtomsCloud`（`list` / `get` / `set` / `remove`）直连 D1，刷新页面或换台设备打开数据都在，工作台右侧也能直接查看表里的实时记录。

---

## 二、延展功能

1. **竞赛模式（双模型盲测对比）**：打开「竞赛模式」后，系统会同时调两个不同模型生成方案 A 和方案 B。预览区顶部可以来回切换试用两版真实网页（先隐藏模型名避免偏见），选定更好的一版后再揭晓两边用的模型和耗时。
2. **点选页面元素局部修改**：打开「点选改」后，鼠标移到预览网页任意位置会高亮框出元素并提取选择器。点一下就能挂到输入框里，让 Alex 只改这一块。
3. **运行报错提示与一键修复**：自动捕获预览沙盒里的 JS 运行报错，在顶部弹出提示条，点一下就能把报错堆栈交给 Alex 修复。
4. **7 个工作区连接器与执行日志**：支持 GitHub（校验 Token 并把代码推到仓库）、Supabase（测试连接并导出建表与 RLS SQL）、Stripe（沙盒收银台或支付链接）、GA4、Google Search Console、Google Ads，以及飞书群机器人（支持官方 `HmacSHA256` 签名橙色交互卡片推送，也内置了免配置的本地卡片弹窗预览）。每次触发都会记入连接器日志。
5. **生成期间发消息自动排队**：模型还在写代码时继续发新要求不会打断当前任务，新消息会进队列，等当前这轮跑完按顺序接着执行。
6. **历史版本回退、在线改源码、单文件 HTML 导出与 `/app/:slug` 独立链接发布**（支持桌面、平板、手机三种宽度预览）。

---

## 三、工程取舍与完成情况

- **为什么用 Cloudflare Workers + D1**：免费容器部署常有几十秒冷启动休眠，很影响评审打开体验。跑在 Workers V8 Isolate 上没有休眠等待，静态页面、后端接口和 D1 数据库都在同一套服务里。
- **为什么没用浏览器端 WebContainer**：WebContainer 第一次打开要在浏览器里拉几十 MB 依赖，不仅慢，还经常因为包版本冲突跑不起来。直接生成标准 `index.html + styles.css + app.js`，再由平台注入数据库和连接器 SDK、配上 `acorn` 语法与 DOM ID 检查，生成出来的页面稳得多。

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 多智能体分工 / Alex 直出模式 / 中途停止保留半成品 | ✅ 已完成 | 支持 `@` 指定角色、折叠步骤卡与版本卡片 |
| 边写代码边渲染画面 + 右下角实时源码浮窗 | ✅ 已完成 | SSE 增量推送代码片段，每 420ms 刷新静态预览 |
| 竞赛模式（双模型盲测对比） | ✅ 已完成 | 同时生成 A/B 两版网页，试用后选定并揭晓模型 |
| 工作台 + 子应用 `AtomsCloud` 双层 D1 存储 | ✅ 已完成 | 刷新页面或跨设备打开 `/app/:slug` 数据持续保留 |
| 7 个工作区连接器 + 飞书机器人签名卡片 + 日志 | ✅ 已完成 | 已在真实飞书群实测收到下单通知卡片 |
| 点选元素局部修改 / 运行报错一键修复 / 消息排队 | ✅ 已完成 | 均可在工作台直接操作 |
| `acorn` 语法与 DOM ID 检查 + 自动重修 + 隔离沙盒 | ✅ 已完成 | 不含 `allow-same-origin`，并带加载后页面元素自检 |
| 单元测试（Node Test Runner）+ GitHub Actions CI | ✅ 已完成 | 11 项单测覆盖流式解析、语法检查、飞书签名与脚本注入 |
| 多人实时协同光标 / 自定义域名绑定 | ⏳ 未做 | 免登录模式下暂不需要多人光标，留给后续扩展 |

---

## 四、如果继续投入时间

1. **P0 — 按局部补丁改代码**：项目代码变长后，把整文件重写改成只输出局部差异补丁，再用语法树校验合并，把小修改压到 3 秒内。
2. **P1 — 竞赛模式模型胜率榜**：根据大家在盲测里选了哪一边，用 Elo 分数算出各个模型写哪类应用胜率更高，用来自动挑默认模型。
3. **P1 — 无头浏览器自动巡检**：生成完成前用无头浏览器打开截张图、点一遍主要按钮，提前拦住白屏或手机端排版错位。

---

## 五、本地运行与部署

```bash
# 1. 安装依赖
pnpm install

# 2. 跑单元测试、代码检查与构建
pnpm run test
pnpm run lint
pnpm run build

# 3. 初始化本地 D1 表结构并启动本地服务 (http://127.0.0.1:8787)
pnpm run db:migrate:local
pnpm run dev

# 4. 同步远程 D1 表结构并部署到 Cloudflare Workers
pnpm run db:migrate:remote
pnpm run deploy
```
