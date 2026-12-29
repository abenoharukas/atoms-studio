# Atoms Studio — 多智能体驱动的全栈应用生成工作台 (Atoms Demo)

> **ROOT / AI Native 全栈工程师岗位笔试作品**  
> 一句话需求输入 → **Mike · Emma · Bob · Alex** 多智能体流式协同（或 **Alex 直出模式 / 双模型竞赛盲测模式**）→ **边编码边实时渐进渲染画面** → 自动交付具备**真实交互 + 云端数据库持久化（Cloudflare D1）+ 7 大外部连接器**的多文件 Web 应用。

---

## 演示视频与界面截图

<video src="https://github.com/user-attachments/assets/8086cb46-f9e1-42d3-81a9-4a89762c7403" controls width="100%"></video>

75 秒完整演示：[直接打开视频](https://github.com/user-attachments/assets/8086cb46-f9e1-42d3-81a9-4a89762c7403) · [视频附件所在 Issue #1](https://github.com/abenoharukas/atoms-studio/issues/1)

| 工作台首页 | 边编码边渐进渲染 + 实时代码流 | 双模型盲测竞赛与采纳 |
| --- | --- | --- |
| ![工作台首页](docs/screenshots/01-dashboard.png) | ![边编码边渐进渲染](docs/screenshots/02-streaming-preview.png) | ![双模型盲测竞赛](docs/screenshots/03-race-mode.png) |

---

## 一、在线体验与核心特性

- **在线体验地址**：[https://atoms-studio.lumixraku.workers.dev/zh/dashboard](https://atoms-studio.lumixraku.workers.dev/zh/dashboard)（免注册、免 API Key，打开即用）。
- **免注册即开即用**：打开在线链接直接进入工作台（支持 `/zh/dashboard` 首页与 `/zh/chat/:projectId` 独立路由）。内置 Cloudflare Workers AI 多模型故障转移网关（`Qwen 2.5 Coder 32B` / `DeepSeek V4.1 Flash` / `GLM-5.3` / `Llama 3.3 70B`），评审**无需注册、无需配置 API Key** 即可直接生成和交互；同时支持在右上角填入自定义 OpenAI 兼容网关。
- **边编码边实时渐进渲染（True Token Streaming + Progressive Live Preview）**：
  - Alex 编码阶段采用真实 Token 级 SSE 流式传输（`code_stream`），后端增量解析正在生成的 `<file path="...">` 文件流。
  - 前端 **App Viewer** 每 420ms 安全渐进注入已生成的 `index.html` 与 `styles.css`（自动剥离未闭合脚本防止半成品语法报错），同时在右下角悬浮展示实时滚动源码视窗（Live Code HUD），用户可亲眼看着页面骨架生长、样式上色并在落盘瞬间切换为完整可交互应用。
- **团队协作模式 vs Alex 直出模式 + 随时停止保留半成品**：
  - **团队模式（Team Mode）**：还原 **Mike（负责人拆解简报并 `@Emma @Bob @Alex` 派单）→ Emma（PRD 规格收敛）→ Bob（文件与 `AtomsCloud` 集合设计）→ Alex（多文件流式编码）** 完整协作链。
  - **Alex 直出模式（Engineer Direct Mode）**：针对局部微调一键跳过团队规划会议，直接调度 Alex 秒级进入代码流式输出。
  - **随时暂停并保留半成品（Stop & Preserve）**：构建中途点击「停止」可立即中断推理流，若已产出有效页面结构会自动保存为临时里程碑版本，方便补充遗漏需求后继续迭代。
- **双重数据持久化（Cloudflare D1 SQLite）**：
  1. **工作台工程级持久化**：所有项目、多智能体对话流、Activity/Tool 元数据、多版本源码快照与连接器配置均持久化在 Cloudflare D1。
  2. **生成子应用级云端持久化（内置 `AtomsCloud`）**：沙盒与独立发布页自动注入 `window.AtomsCloud`（`list` / `get` / `set` / `remove`），直连后端 `/api/cloud/:projectId/:collection` 落盘 D1，并在工作台 `Atoms Cloud` 标签页提供实时数据库查看器。

---

## 二、六个延展 / 衍生能力亮点

1. **竞赛模式（Race Mode · 双模型并发盲测对比）**：
   - 开启输入框「竞赛模式」后，系统同一需求并发调度两个不同大模型（如 `Qwen 2.5 Coder 32B` vs `DeepSeek V4.1 Flash`）同步生成 **方案 A** 与 **方案 B**。
   - 预览区顶部自动出现**盲测竞技场**（默认隐藏模型名防止品牌偏见），支持一键切换试玩两版真实网页，点击 **「采纳方案并揭晓模型」** 即可锁定胜出版本并展示各自底层模型与耗时。
2. **可视化点选局部修改（Visual Point-to-Edit）**：
   - 开启 **「点选改」** 后，跨 iframe 悬停在预览网页任意组件上实时绘制高亮选框与 DOM 选择器标签；点击即可挂载到输入框，让 Alex 精准定向修改局部区域。
3. **预览沙盒异常捕获与一键自愈（Issue Report Auto-Heal）**：
   - 自动捕获预览沙盒内 `error` / `unhandledrejection` 运行时异常，顶部弹出 **Issue Report** 告警条，一键触发 Alex 定向修复。
4. **7 大真实工作区连接器中心（Workspace Connectors Hub）**：
   - 支持 **GitHub**（真实 Token 鉴权校验与一键推送多文件源码至仓库）、**Supabase**（PostgREST 连通性校验与一键导出业务表 PostgreSQL DDL + RLS 迁移脚本）、**Stripe**（收银台沙盒/Payment Link 注入）、**GA4**、**Google Search Console**、**Google Ads**（转化事件回传验证）以及 **飞书群机器人 / Webhook**（官方 `HmacSHA256` 签名橙色交互卡片推送 + 内置免配置环回接收器与实时卡片弹窗预览），所有触发均写入「连接器日志」审计面板。
5. **构建期追加指令排队队列（Non-blocking Follow-up Queue）**：
   - 智能体忙碌时继续发送新消息不会打断当前任务，自动进入可视化排队队列并在当前构建结束后依次衔接运行。
6. **版本历史回退、多文件在线源码编辑、单文件离线导出与 `/app/:slug` 独立 URL 发布**（含桌面/平板/手机三端响应式视口切换）。

---

## 三、实现思路与关键工程取舍

1. **全边缘零冷启动架构（`React 19 + Vite 8 + Hono 5 + Cloudflare Workers + D1 + Workers AI`）**：
   - 彻底规避传统容器免费层休眠冷启动慢或 API Key 失效痛点，全球边缘节点毫秒级响应，配合 `run_worker_first: ["/api/*", "/app/*"]` 同源沙盒渲染，让预览环境与 `/app/:slug` 独立发布页保持 100% 一致。
2. **规划合并推理 + 代码流式渐进渲染的体验平衡**：
   - 团队模式下将前序规划合并为一次结构化 JSON 推理再按角色分步推送，同时提供了「Alex 直出模式」跳过规划，配合 Alex 编码期的 Token 流式传输与渐进 `srcDoc` 画面渲染，把首屏可见反馈压缩到 **2–3 秒内**。
3. **标准三层 Web 虚拟文件系统 vs 重量级浏览器端编译链**：
   - 主动舍弃首次加载慢且易因 npm 包冲突白屏的浏览器端 WebContainer，聚焦 `index.html + styles.css + app.js` + 平台级 SDK 注入（`AtomsCloud` / `AtomsStripe` / `AtomsWebhook` / `AtomsAds`），实现 100% 稳定可运行与一键离线单文件导出。

---

## 四、当前完成程度（Done vs Not Done）

| 模块 | 状态 | 说明 |
| --- | --- | --- |
| 多智能体协同（团队模式 + Alex 直出模式 + 随时停止保留半成品） | ✅ 已完成 | 真实 LLM 驱动 + `@` 提及派单、折叠步骤卡、Tool Cards 与里程碑版本卡 |
| 边编码边渐进渲染画面 + 右下角实时代码流视窗 | ✅ 已完成 | Token 级 SSE 流式增量解析 `<file>`，实时上色渲染与源码联动 |
| 竞赛模式（Race Mode 双模型并发盲测对比与胜出采纳） | ✅ 已完成 | 并发生成方案 A/B，盲测切换交互后一键采纳并揭晓底层模型 |
| 双层真实数据持久化（工程库 + 子应用 `AtomsCloud`） | ✅ 已完成 | 基于 Cloudflare D1，刷新页面或跨设备访问均永久保留 |
| 7 大工作区连接器 + 飞书机器人 `HmacSHA256` 签名卡片 + 审计日志 | ✅ 已完成 | 开箱预激活沙盒支付、广告转化与飞书卡片环回验证，支持填写真实飞书群 Webhook |
| 点选元素局部修改 / 运行时报错一键自愈 / 追加消息队列 | ✅ 已完成 | 完整闭环验证 |
| 自动化单元测试（Node Test Runner）+ GitHub Actions CI | ✅ 已完成 | 覆盖 SSE 流式解析、增量文件提取、飞书签名加密与沙盒 SDK 注入 |
| 多人实时协同光标 / 自定义域名 DNS CNAME 托管 | ⏳ 未纳入本期 | 受限于免登录要求与时间窗口，留作后续迭代 |

---

## 五、如果继续投入时间：后续扩展路线与优先级判断

1. **P0 — AST 校验下的代码增量 Hunk Diff Patch 引擎**：当单应用代码超过千行时，由全文件流式替换升级为局部 Hunk Patch，将小改动延迟进一步压缩至 3 秒内。
2. **P1 — 无头浏览器视觉巡检子 Agent（VLM Visual QA）**：在版本交付前自动跑一次无头渲染截图与按钮点击巡检，主动拦截布局溢出或对比度问题。
3. **P1 — 竞赛模式 Elo 模型胜率排行榜**：汇总工作区内所有盲测采纳记录，用 Elo 评分机制实时统计各编码模型在不同类型应用上的真实人类偏好胜率。

---

## 六、本地运行、测试与部署指南

```bash
# 1. 安装依赖
pnpm install

# 2. 运行核心单元测试、代码检查与类型构建校验
pnpm run test
pnpm run lint
pnpm run build

# 3. 初始化本地 D1 数据库表结构并启动全栈开发服务 (http://127.0.0.1:8787)
pnpm run db:migrate:local
pnpm run dev

# 4. 同步远程 D1 迁移并部署至 Cloudflare Workers 生产环境
pnpm run db:migrate:remote
pnpm run deploy
```
