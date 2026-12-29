# ROOT 全栈岗位笔试交付说明（可直接复制到飞书副本）

## 4. 笔试结果回收通道

- **（必含）已部署的可测试在线链接**：
  - 工作台主页（免注册即用，初始 0 预置项目）：https://atoms-studio.lumixraku.workers.dev/zh/dashboard
  - 现场从零生成并发布的独立子应用示例（VALEN STUDIO 海外跨境服装独立站 · 含尺码加购、Stripe 支付、飞书订单卡片与 D1 云存储）：https://atoms-studio.lumixraku.workers.dev/app/valen-studio
- **（必含）GitHub 代码链接**：
  - https://github.com/abenoharukas/atoms-studio
- **全流程实测演示视频（从零生成跨境服装独立站 → 下单支付推送飞书 → 切换到网页版飞书群聊现场核验订单卡片）**：
  - 在线播放页：https://github.com/abenoharukas/atoms-studio/issues/1
  - 视频直链：https://github.com/user-attachments/assets/a0054c8a-e9e7-4c8f-91af-b26b8ec3bddb

---

## 简要设计说明（实现思路、完成度与后续扩展）

### 一、实现思路与关键工程取舍

1. **零门槛评审体验（边缘无容器休眠 + 内置多模型免费推理网关）**
   - 评审最怕遇到容器免费层休眠唤醒慢，或要求先填 API Key 才能体验。
   - 我选了 **React 19 + Vite 8 + Hono 5 + Cloudflare Workers + D1 (SQLite) + Workers AI** 全边缘架构，基于 V8 Isolate 免去容器休眠等待，打开链接直接可用内置多模型网关（`Qwen 2.5 Coder 32B` / `Llama 3.3 70B` / `DeepSeek V4.1 Flash` / `GLM-5.3` 自动故障转移）生成应用，右上角也保留了自定义 OpenAI 兼容网关入口。

2. **多智能体独立契约交接 + 边编码边实时渐进渲染 + AST/DOM 自动校验修复**
   - **解决了什么痛点**：一方面大模型一次性写完整三文件通常需要数十秒，白屏等待体验差；另一方面生成代码容易出现 JS 语法截断或 `getElementById` 引用了不存在的 DOM 节点导致点击无响应。
   - **方案与效果**：
     - **多智能体真实交接**：团队模式下由 **Mike** 拆解路由 → **Emma（独立模型调用）** 输出用户场景与验收标准 → **Bob（独立模型调用，消费 Emma 的 PRD）** 设计 D1 数据集合与核心 **DOM ID 绑定契约** → **Alex** 按契约流式编码；同时提供 **Alex 直出模式** 跳过前序规划（本地无头实测直出模式约 1.4 秒、团队模式在完成前序独立规划后约 14 秒开始渐进渲染新画面），并支持随时停止保留半成品。
     - **AST + DOM 契约校验与自动回炉修复**：落盘前通过 `acorn` 解析 `app.js` 真实 AST 语法树，交叉核对 HTML 与 JS 的 DOM ID 绑定、交互控件与 CSS 花括号闭合；一旦检出阻塞错误自动触发 Alex 回炉修复，并在预览加载后执行沙盒 DOM 冒烟探针自检。
     - **预览运行强隔离**：流式态使用 `sandbox=""`，交互态使用不含 `allow-same-origin` 的 `sandbox="allow-scripts allow-forms allow-modals allow-popups"`（运行于独立 `null` 源并配合 CSP 响应头），阻断生成脚本访问父工作台 DOM 与宿主存储。

3. **双重真实数据持久化 + 7 大工作区连接器闭环**
   - 平台层将项目、多智能体消息、多版本快照与连接器审计日志全部存入 Cloudflare D1；子应用层自动注入 `window.AtomsCloud` 直连 D1，刷新或跨设备访问 `/app/:slug` 数据永久保留。
   - 实现了 **GitHub**（一键同步源码至仓库）、**Supabase**（一键生成 Postgres 建表与 RLS 迁移 SQL）、**Stripe**、**GA4**、**GSC**、**Google Ads** 以及 **飞书群机器人（支持官方 `HmacSHA256` 签名交互卡片推送 + 内置免配置环回接收器与右下角实时飞书卡片弹窗）**。

---

### 二、当前完成程度

- **已完成**：
  - 免注册 `/zh/dashboard` 干净初始首页（0 预置项目）与 `/zh/chat/:id` 分栏工作台 + 双层推理网关（Cloudflare Workers AI 免费路由 + 服务端加密 DeepSeek 流式自动兜底）；
  - **核心闭环**：Mike / Emma（独立 PRD 调用）/ Bob（独立 D1 与 DOM 契约调用）/ Alex 多智能体串接、Alex 直出模式、随时停止保留半成品、边编码边渐进渲染画面、`acorn` AST 语法与 DOM 契约校验 + 自动回炉修复、以及不含 `allow-same-origin` 的独立 `null` 源预览沙盒隔离；
  - **延展能力 1 — 竞赛模式（Race Mode 双模型并发盲测对比）**：同一需求并发驱动双模型生成方案 A / B，支持盲测交互切换、一键采纳胜出方案并揭晓底层模型与耗时；
  - **延展能力 2 — 可视化点选局部修改（Inspect Mode）**：跨 iframe 悬停高亮组件并提取 DOM 选择器挂载到输入框，定向局部迭代；
  - **延展能力 3 — 沙盒异常捕获与一键自愈（Issue Report）**：拦截预览运行时 JS 报错，一键唤起 Alex 修复；
  - **延展能力 4 — 7 大工作区连接器与实时执行审计日志**（含飞书机器人签名卡片实测闭环）；
  - **延展能力 5 — 构建期追加消息排队队列、多版本回退、在线源码编辑、离线单文件导出、`/app/:slug` 独立发布与核心单元测试 + GitHub Actions CI**。
- **未做（主动裁剪）**：
  - 未引入浏览器端重量级 WebContainer 编译链（避免首次加载数十 MB 依赖及包冲突），聚焦标准三层 Web 架构 + 平台级 SDK 注入 + AST/DOM 静态校验自愈以提升生成可用率；未做多人协同光标。

---

### 三、如果继续投入时间：扩展方向与优先级判断

1. **P0 — AST 校验下的增量 Hunk Patch 引擎**：大项目二次迭代由整文件流式替换升级为局部 Diff Patch，将局部微调耗时压到 3 秒内。
2. **P1 — 竞赛模式 Elo 人类偏好排行榜**：基于盲测采纳结果自动计算各编码模型的 Elo 排位分，反哺默认模型路由策略。
3. **P1 — 无头浏览器视觉巡检子 Agent**：版本落盘前自动执行截图与关键按钮点击巡检，主动拦截空页面或移动端溢出。
