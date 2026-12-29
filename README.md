# Atoms Studio — 多智能体驱动的全栈应用生成工作台 (Atoms Demo)

> **ROOT / AI Native 全栈工程师岗位笔试作品**  
> 一句话需求输入 → **Mike · Emma · Bob · Alex** 多智能体流式协同 → 自动生成具备**真实交互 + 云端数据库持久化（Cloudflare D1）**的多文件 Web 应用，并支持**可视化点选局部改元素、沙盒异常一键自愈、多版本回退与独立 URL 发布**。

---

## 一、在线体验与核心特性

- **免注册即开即用**：打开在线链接直接进入工作台，内置 Cloudflare Workers AI 多模型故障转移网关（`Qwen 2.5 Coder 32B` / `DeepSeek V4.1 Flash` / `GLM-5.3` / `Llama 3.3 70B`），面试官**无需注册、无需配置任何 API Key** 即可直接生成和交互；同时也支持在右上角 `Atoms Router` 填入自定义 OpenAI 兼容端点。
- **真实多智能体流式协同（SSE）**：
  - **Mike（Team Leader）**：解析用户意图（或增量修改上下文、点选 DOM 选择器、运行时异常堆栈），输出可展开的 Activity 步骤卡片与任务派单简报。
  - **Emma（Product Manager）**：收敛核心用户场景、功能验收清单与交互约束（Blueprint 面板实时可查）。
  - **Bob（System Architect）**：规划 `index.html` / `styles.css` / `app.js` 三层结构与 `AtomsCloud` 云端集合 Schema。
  - **Alex（Full-Stack Engineer）**：生成完整多文件可运行代码，自动绑定 `window.AtomsCloud` 云存储 SDK，输出工具执行卡片（Tool Cards）与命名里程碑版本卡（`Version N`）。
- **双重数据持久化（Cloudflare D1 SQLite）**：
  1. **工作台工程级持久化**：所有项目、多智能体对话流、Activity/Tool 元数据、每一次迭代的多文件版本快照均持久化在 Cloudflare D1。
  2. **生成子应用级云端持久化（内置 `AtomsCloud`）**：运行沙盒与独立发布页自动注入 `window.AtomsCloud`（`list` / `get` / `set` / `remove`），直连后端 `/api/cloud/:projectId/:collection`（D1 `app_kv_store` 表 + 本地乐观缓存兜底）。**连 AI 生成出来的咖啡点单系统、敏捷看板、待办清单都天然具备真实服务端数据库持久化**，并在工作台 `Atoms Cloud` 标签页提供实时数据表查看器。

---

## 二、四个延展 / 衍生能力亮点

1. **可视化点选局部修改（Visual Point-to-Edit）**：
   - 开启聊天框左下角 **「点选改元素」** 后，鼠标悬停在右侧预览网页任意组件上会实时绘制几何高亮选框与精准选择器标签（如 `button.pick-btn`）。
   - 点击目标元素即可将其 DOM 选择器、文本摘要与 HTML 片段挂载到输入框上下文芯片，让 Alex 定向做局部样式或逻辑增量修改，避免全量重写破坏既有结构。
2. **预览沙盒异常捕获与一键自愈（Issue Report Auto-Heal）**：
   - 预览沙盒注入轻量级 `error` / `unhandledrejection` 探针。一旦生成的应用出现运行时脚本错误，工作台顶部自动弹出 **Issue Report** 告警条，点击 **「让 Alex 一键修复」** 即可将报错现场自动回传给智能体完成闭环修复。
3. **构建期追加指令队列（Non-blocking Follow-up Queue）**：
   - 对齐 Atoms 官方交互体验：当智能体团队正在构建时，用户可以继续发送新想法，消息不会打断当前构建，而是进入可视化排队队列（可随时取消），并在当前版本落盘后自动衔接执行。
4. **版本快照回退、在线源码微调与独立 URL 发布（`/app/:slug`）**：
   - 支持任意历史 `Version N` 一键切换回退；
   - 内置 `index.html` / `styles.css` / `app.js` 多文件源码编辑器，手动修改可保存为新版本快照或一键导出离线单文件 HTML；
   - 点击右上角 **「发布上线」** 可生成独立访问地址 `/app/:slug`（草稿迭代与线上已发布版本解耦，点击「更新线上版本」才同步至公开链接）。

---

## 三、实现思路与关键工程取舍

### 1. 架构选型：为什么选择 `React + Vite + Hono + Cloudflare Workers + D1 + Workers AI`？
- **评审零门槛与高可用可交付性**：传统容器免费层存在冷启动休眠（首屏等待 30s+）或环境变量 Key 过期问题。部署在 Cloudflare Workers 边缘节点配合 D1 SQLite 与 Workers AI 原生绑定（`env.DB` / `env.AI`），实现了 **0 冷启动休眠、全球低延迟访问、免配置开箱即用**。
- **同源沙盒路由设计（`run_worker_first: ["/api/*", "/app/*"]`）**：预览沙盒通过 `/api/projects/:id/preview` 同源渲染而非裸 `srcdoc`，既解决了无源 iframe 无法读写存储与相对路径 API 的问题，又让 `/app/:slug` 独立发布路由与预览运行环境保持 100% 一致。

### 2. 关键取舍（6–8 小时窗口内的复杂度控制）
- **规划阶段合并推理降低首字延迟**：如果 Mike、Emma、Bob 串行发起 3 次独立大模型请求，总耗时将增加 12–18 秒。我将规划中枢收敛为 **1 次结构化 JSON 规划推理 + 分阶段流式事件拆解推送**，把核心 Token 预算和等待时间留给 Alex 的高质量多文件代码合成，兼顾了真实多角色产物（Brief / PRD / Schema Blueprint）与端到端生成速度。
- **三层标准 Web 虚拟文件系统 vs 重量级 WebContainer 编译链**：在浏览器内跑完整 Node/Webpack WebContainer 首次加载需下载数十 MB 依赖且极易因依赖版本冲突白屏。采用语义化 `index.html + styles.css + app.js` + 平台注入 `window.AtomsCloud` 云端 SDK 的方案，让生成产物**秒级可预览、100% 可预测、可一键导出单文件**，在有限时间内把交互完成度和数据持久化做到极致。

---

## 四、当前完成程度（Done vs Not Done）

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 多智能体流式生成主流程（Mike/Emma/Bob/Alex） | ✅ 已完成 | 真实 LLM 驱动 + SSE 实时阶段、活动步数、Tool Cards 与版本卡 |
| 双层真实数据持久化（工程库 + 子应用 `AtomsCloud`） | ✅ 已完成 | 基于 Cloudflare D1，刷新页面或跨设备打开均持久保留 |
| 免注册工作台 + 预置多版本交互示例项目 | ✅ 已完成 | 开箱预置「琥珀手冲咖啡馆（含 v1/v2 双版本）」与「敏捷冲刺看板」 |
| 延展 1：可视化点选元素局部修改（Inspect Bridge） | ✅ 已完成 | 支持跨 iframe 悬停选框、选择器提取与定向增量迭代 |
| 延展 2：运行时异常捕获与一键自愈（Issue Report） | ✅ 已完成 | 自动拦截运行时报错并支持一键触发 Alex 修复 |
| 延展 3：版本切换、多文件编辑、离线导出与 `/app/:slug` 发布 | ✅ 已完成 | 支持桌面/平板/手机三端视口切换与独立 URL 发布 |
| 多人实时协同光标 / 外部 GitHub OAuth 双向同步 | ⏳ 未纳入本期 | 受限于笔试免登录要求与时间窗口，留作下一阶段扩展 |

---

## 五、如果继续投入时间：后续扩展路线与优先级判断

1. **P0 — 代码增量 AST Patch 引擎（提升大项目迭代速度与稳定性）**：
   - 目前增量迭代采用输出完整三文件替换以保证一致性；后续当单应用超过千行代码时，改为 Search/Replace Hunk Diff 协议并配合语法树校验，可将二次修改耗时从 ~15s 压降至 **3–5s**。
2. **P1 — Race Mode（多模型赛马双盲对比）**：
   - 并发调度 2 个不同编码模型生成候选版本，在右侧提供左右分屏或一键切换对比，用户点选更满意的一版晋级为主分支，并沉淀线上评测偏好数据。
3. **P1 — 组件级流式增量热更新与 Playwright 视觉自检子 Agent**：
   - 引入无头浏览器截图巡检子 Agent，在交付版本前自动检测空白页、布局溢出或对比度问题并自愈。
4. **P2 — 外部生态连接器（Supabase / Stripe / 自定义域名绑定）**：
   - 将内置 `AtomsCloud` 抽象为标准 Adapter，支持一键导出建表 SQL 并切换到用户自己的 Supabase 实例。

---

## 六、本地运行与部署指南

```bash
# 1. 安装依赖
pnpm install

# 2. 初始化本地 D1 数据库表结构
pnpm run db:migrate:local

# 3. 构建前端并启动本地 Cloudflare Worker 全栈开发服务 (http://127.0.0.1:8787)
pnpm run dev

# 4. 部署至 Cloudflare Workers 生产环境
pnpm run db:migrate:remote
pnpm run deploy
```
