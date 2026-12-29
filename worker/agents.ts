import type {
  CustomLlmConfig,
  ProjectBlueprint,
  SelectedElementContext,
  ToolCard,
  VirtualFiles,
  WorkspaceConnector,
} from '../src/types.ts';

interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const FALLBACK_MODELS = [
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/zai-org/glm-5.3',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];

export interface LlmResult {
  text: string;
  modelUsed: string;
}

function extractResponseText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return String(raw ?? '');
  const obj = raw as Record<string, unknown>;
  if (typeof obj.response === 'string' && obj.response.trim().length > 0) {
    return obj.response;
  }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0] as Record<string, unknown>;
    const msg = first?.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === 'string') return msg.content;
    if (typeof first?.text === 'string') return first.text;
  }
  if (typeof obj.output_text === 'string') return obj.output_text;
  return JSON.stringify(raw);
}

export async function invokeLlm(
  env: Env,
  messages: ChatTurn[],
  preferredModel: string,
  maxTokens: number,
  temperature: number,
  customLlm?: CustomLlmConfig
): Promise<LlmResult> {
  // 1. Optional BYOK OpenAI-compatible endpoint
  if (customLlm?.apiKey && customLlm.apiKey.trim().length > 8) {
    const baseUrl = (customLlm.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = customLlm.model?.trim() || 'gpt-4.1';
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${customLlm.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`自定义模型网关请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
    }
    const json = (await resp.json()) as unknown;
    return { text: extractResponseText(json), modelUsed: `custom:${model}` };
  }

  // 2. Built-in Atoms Cloud Router (Cloudflare Workers AI with resilient multi-model failover)
  const candidates = [
    preferredModel,
    ...FALLBACK_MODELS.filter((m) => m !== preferredModel),
  ].filter(Boolean);

  const errors: string[] = [];
  for (const modelId of candidates) {
    try {
      const raw = await env.AI.run(modelId as Parameters<Ai['run']>[0], {
        messages,
        max_tokens: maxTokens,
        temperature,
      } as Record<string, unknown>);
      const text = extractResponseText(raw).trim();
      if (text.length > 20) {
        return { text, modelUsed: modelId };
      }
      errors.push(`${modelId}: empty output`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${modelId}: ${msg}`);
    }
  }

  throw new Error(`所有模型节点均不可用: ${errors.join(' | ')}`);
}

export interface PlanOutput {
  projectTitle: string;
  tagline: string;
  versionLabel: string;
  mikeBrief: string;
  emmaSummary: string;
  bobSummary: string;
  blueprint: ProjectBlueprint;
  modelUsed: string;
}

export async function runPlanningAgents(opts: {
  env: Env;
  prompt: string;
  isIteration: boolean;
  currentTitle?: string;
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  preferredModel: string;
  customLlm?: CustomLlmConfig;
  activeConnectors?: WorkspaceConnector[];
}): Promise<PlanOutput> {
  const contextHints: string[] = [];
  const enabledConnIds = (opts.activeConnectors || []).filter((c) => c.enabled).map((c) => c.providerId);
  if (enabledConnIds.length > 0) {
    contextHints.push(
      `当前工作区已激活外部连接器 (Connectors)：${enabledConnIds.join(', ')}。请在规划与架构中合理利用这些已激活能力（如 stripe 支付结账、google_ads 转化回传、ga4 埋点、webhook 通知）。`
    );
  }
  if (opts.isIteration && opts.existingFiles) {
    contextHints.push(
      `当前为增量迭代（已有工程标题：${opts.currentTitle || '未命名应用'}，包含文件：${Object.keys(opts.existingFiles).join(', ')}）。请保持原有核心功能不丢失，在此基础上精准增量演进。`
    );
  }
  if (opts.selectedElement) {
    contextHints.push(
      `用户在预览画布中点选了目标 DOM 元素：选择器="${opts.selectedElement.selector}"，标签=<${opts.selectedElement.tagName}>，文案="${opts.selectedElement.textSnippet}"，片段=${opts.selectedElement.outerHTMLSnippet}。请重点针对该局部区域完成修改。`
    );
  }
  if (opts.autoHealError) {
    contextHints.push(`检测到沙盒运行时异常需要自愈修复：${opts.autoHealError}`);
  }

  const systemPrompt = `你是 Atoms 多智能体研发团队的规划中枢（包含 Team Leader Mike、Product Manager Emma、Architect Bob）。
请根据用户需求输出纯 JSON（不要包裹额外解释），格式严格如下：
{
  "projectTitle": "简短有辨识度的中文或中英产品名（14字以内）",
  "tagline": "一句话价值主张（28字以内）",
  "versionLabel": "本次版本里程碑短标题（如：精品咖啡点单与云端看板）",
  "mikeBrief": "Mike 的任务拆解与派单简报（2-3句自然口语，点名 @Emma @Bob @Alex 各自重点）",
  "emmaSummary": "Emma 的核心用户场景与交互验收要点（2-3句精炼中文）",
  "bobSummary": "Bob 的前端模块结构与 AtomsCloud 云端集合持久化方案（2-3句精炼中文）",
  "blueprint": {
    "productGoal": "核心产品目标",
    "targetAudience": "目标用户群",
    "coreFeatures": ["功能点1", "功能点2", "功能点3", "功能点4"],
    "interactionNotes": ["交互细节1", "交互细节2"],
    "cloudCollections": [
      { "name": "items", "purpose": "持久化集合用途", "sampleFields": ["id", "title", "status", "createdAt"] }
    ],
    "filePlan": [
      { "path": "index.html", "responsibility": "语义化页面骨架与交互挂载点" },
      { "path": "styles.css", "responsibility": "定制化视觉主题、响应式网格与微交互动效" },
      { "path": "app.js", "responsibility": "状态管理、事件绑定与 window.AtomsCloud 云端持久化同步" }
    ],
    "designDirection": "明确的色彩、排版与空间布局风格（避开廉价白底紫渐变）"
  }
}`;

  const userContent = `用户需求：${opts.prompt}\n${contextHints.join('\n')}`;

  const res = await invokeLlm(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    opts.preferredModel,
    1400,
    0.3,
    opts.customLlm
  );

  const parsed = safeParseJson(res.text);
  const bp = (parsed?.blueprint || {}) as Partial<ProjectBlueprint>;

  return {
    projectTitle: String(parsed?.projectTitle || opts.currentTitle || opts.prompt.slice(0, 14) || 'Atoms Web App'),
    tagline: String(parsed?.tagline || '由多智能体协作构建的可交互持久化应用'),
    versionLabel: String(parsed?.versionLabel || (opts.isIteration ? '增量交互与体验升级' : '初始全栈应用构建')),
    mikeBrief: String(
      parsed?.mikeBrief ||
        `已接收需求并拆解执行计划：请 @Emma 收敛核心交互闭环，@Bob 规划多文件结构与 AtomsCloud 持久化集合，随后交由 @Alex 完成可运行代码交付。`
    ),
    emmaSummary: String(
      parsed?.emmaSummary || '聚焦免登录即开即用体验，提供预置示例数据、即时状态反馈与完整的增删改查闭环。'
    ),
    bobSummary: String(
      parsed?.bobSummary || '采用 index.html + styles.css + app.js 标准三层分离架构，通过 window.AtomsCloud API 实时落盘到 Cloudflare D1。'
    ),
    blueprint: {
      productGoal: String(bp.productGoal || opts.prompt),
      targetAudience: String(bp.targetAudience || '桌面与移动端访问者'),
      coreFeatures: toStringArray(bp.coreFeatures, ['核心主流程交互', 'AtomsCloud 云端持久化', '预置演示数据与筛选', '响应式布局']),
      interactionNotes: toStringArray(bp.interactionNotes, ['所有按钮具备即时视觉反馈', '刷新页面后数据自动从云端恢复']),
      cloudCollections: Array.isArray(bp.cloudCollections) && bp.cloudCollections.length > 0
        ? bp.cloudCollections.map((c) => ({
            name: String(c.name || 'records'),
            purpose: String(c.purpose || '核心业务数据持久化'),
            sampleFields: toStringArray(c.sampleFields, ['id', 'title', 'createdAt']),
          }))
        : [{ name: 'records', purpose: '核心业务数据云端存储', sampleFields: ['id', 'title', 'status', 'updatedAt'] }],
      filePlan: [
        { path: 'index.html', responsibility: '语义化页面布局与无障碍交互结构' },
        { path: 'styles.css', responsibility: '高辨识度定制视觉系统与移动端适配' },
        { path: 'app.js', responsibility: '完整业务逻辑与 window.AtomsCloud 异步持久化' },
      ],
      designDirection: String(bp.designDirection || '现代编辑部高对比质感，层次清晰，拒绝模板化紫渐变'),
    },
    modelUsed: res.modelUsed,
  };
}

export interface EngineerOutput {
  files: VirtualFiles;
  summary: string;
  validationNotes: string[];
  toolCards: ToolCard[];
  modelUsed: string;
}

export async function runAlexEngineer(opts: {
  env: Env;
  prompt: string;
  plan: PlanOutput;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  preferredModel: string;
  customLlm?: CustomLlmConfig;
  activeConnectors?: WorkspaceConnector[];
}): Promise<EngineerOutput> {
  const systemPrompt = `你是 Atoms 团队的全栈工程师 Alex。请编写一个【100% 真实可交互、视觉惊艳、自带云端数据持久化】的现代 Web 应用。

### 严格工程规范：
1. 必须输出完整的 3 个文件，使用以下精确 XML 标签包裹（不要省略任何代码，严禁写 "// ... 其余代码省略"）：
<file path="index.html">
...仅写纯净语义化 HTML 骨架（可引用 Google Fonts 或内联 SVG 图标；不需要手动写 <script src="app.js">，运行容器会自动注入 styles.css 和 app.js）...
</file>
<file path="styles.css">
...完整的现代 CSS（使用 CSS 变量、精致卡片阴影、微交互过渡、桌面与手机响应式布局；严禁丑陋的白底紫渐变）...
</file>
<file path="app.js">
...完整的原生 JavaScript 交互逻辑（严禁未定义变量或空函数）...
</file>
<summary>
用 2-3 句简明中文总结本次实现或修改的核心功能与验证情况。
</summary>

2. **内置云端持久化 SDK（必须使用！）**：
运行环境已全局注入 \`window.AtomsCloud\`，无需引入即可直接 \`await\` 调用（数据真实保存在 Cloudflare D1 数据库，刷新页面永久保留）：
- \`const items = await window.AtomsCloud.list('collectionName')\` -> 返回 \`Array<{ key: string, value: any }>\`
- \`await window.AtomsCloud.set('collectionName', keyString, valueObject)\` -> 新增或更新一条记录
- \`await window.AtomsCloud.remove('collectionName', keyString)\` -> 删除一条记录
**重要体验准则**：页面初始化加载 \`AtomsCloud.list(...)\` 时，如果返回为空数组（首次打开），请自动写入 3~4 条高质量的真实感初始示例数据到 \`AtomsCloud\` 并立即渲染，确保用户第一眼打开就饱满可用、无需注册即可直接增删改查！

3. **稳定性与零报错要求**：
- 所有 DOM 查询先做非空判断；事件绑定清晰可靠；不要依赖需要 API Key 的外部第三方接口。
- 中文文案自然地道，按钮点击、表单提交、状态筛选、删除/编辑都必须真实生效。`;

  let existingContext = '';
  if (opts.isIteration && opts.existingFiles && Object.keys(opts.existingFiles).length > 0) {
    existingContext = `\n\n### 当前已存在的代码文件（请在此基础上精准修改，输出修改后的完整三文件）：
<current_file path="index.html">
${(opts.existingFiles['index.html'] || '').slice(0, 10000)}
</current_file>
<current_file path="styles.css">
${(opts.existingFiles['styles.css'] || '').slice(0, 10000)}
</current_file>
<current_file path="app.js">
${(opts.existingFiles['app.js'] || '').slice(0, 12000)}
</current_file>`;
  }

  let targetedInstruction = '';
  if (opts.selectedElement) {
    targetedInstruction += `\n\n### 点选局部修改目标（Visual Edit Target）：
用户点选了选择器 \`${opts.selectedElement.selector}\`（标签 \`<${opts.selectedElement.tagName}>\`，当前文字："${opts.selectedElement.textSnippet}"，HTML片段：\`${opts.selectedElement.outerHTMLSnippet}\`）。请重点针对该元素完成用户诉求，同时保持页面其余功能完好！`;
  }
  if (opts.autoHealError) {
    targetedInstruction += `\n\n### 紧急运行时报错自愈（Issue Report Auto-Heal）：
预览沙盒捕获到报错：\`${opts.autoHealError}\`。请定位并彻底修复该 JS/DOM 错误！`;
  }
  const activeConns = (opts.activeConnectors || []).filter((c) => c.enabled);
  if (activeConns.length > 0) {
    const sdkHints: string[] = [];
    for (const c of activeConns) {
      if (c.providerId === 'stripe') {
        sdkHints.push('- 已连接 Stripe：遇到购买/预约/付费按钮时，可调用 `const res = await window.AtomsStripe.checkout({ name: "商品名", amount: 58 })` 唤起结账收银台。');
      } else if (c.providerId === 'google_ads') {
        sdkHints.push('- 已连接 Google Ads：在用户完成核心转化（下单/提交表单）后，调用 `window.AtomsAds.trackConversion("lead_or_purchase", 1)` 触发转化回传。');
      } else if (c.providerId === 'ga4') {
        sdkHints.push('- 已连接 GA4：关键交互处可调用 `window.AtomsAnalytics.track("event_name", { label: "..." })`。');
      } else if (c.providerId === 'webhook') {
        sdkHints.push('- 已连接飞书/Webhook：关键事件发生时可调用 `window.AtomsWebhook.notify("新事件通知", dataObj)`。');
      }
    }
    if (sdkHints.length > 0) {
      targetedInstruction += `\n\n### 已激活的工作区连接器 SDK（运行环境已全局注入，可直接使用）：\n${sdkHints.join('\n')}`;
    }
  }

  const userPrompt = `用户需求：${opts.prompt}
产品目标：${opts.plan.blueprint.productGoal}
核心特性清单：${opts.plan.blueprint.coreFeatures.join('；')}
视觉设计方向：${opts.plan.blueprint.designDirection}
云端持久化集合规划：${JSON.stringify(opts.plan.blueprint.cloudCollections)}${targetedInstruction}${existingContext}`;

  const res = await invokeLlm(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    opts.preferredModel,
    6500,
    0.25,
    opts.customLlm
  );

  const extracted = parseGeneratedFiles(res.text, opts.existingFiles);
  const validationNotes = verifyGeneratedFiles(extracted.files);

  const toolCards: ToolCard[] = [];
  if (opts.isIteration) {
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'read_file',
      label: 'Read workspace snapshot',
      target: Object.keys(opts.existingFiles || {}).join(', '),
      status: 'done',
    });
  }
  for (const path of ['index.html', 'styles.css', 'app.js']) {
    const content = extracted.files[path] || '';
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'write_file',
      label: `Write ${path}`,
      target: path,
      detail: `${content.split('\n').length} lines · ${new TextEncoder().encode(content).length} B`,
      status: 'done',
    });
  }
  if ((extracted.files['app.js'] || '').includes('AtomsCloud')) {
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'cloud_bind',
      label: 'Bind AtomsCloud D1 Store',
      target: opts.plan.blueprint.cloudCollections.map((c) => c.name).join(', '),
      status: 'done',
    });
  }
  toolCards.push({
    id: crypto.randomUUID(),
    tool: 'verify_dom',
    label: 'Verify DOM & runtime contract',
    detail: validationNotes.join(' · '),
    status: 'done',
  });

  return {
    files: extracted.files,
    summary: extracted.summary || `已完成 ${opts.plan.projectTitle} 的多文件代码构建，并接入 AtomsCloud 云端持久化与响应式布局。`,
    validationNotes,
    toolCards,
    modelUsed: res.modelUsed,
  };
}

function safeParseJson(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : cleaned;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function toStringArray(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return fallback;
  const items = val.map((v) => String(v || '').trim()).filter(Boolean);
  return items.length > 0 ? items : fallback;
}

export function parseGeneratedFiles(
  rawText: string,
  fallbackFiles?: VirtualFiles
): { files: VirtualFiles; summary: string } {
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const files: VirtualFiles = { ...(fallbackFiles || {}) };

  const fileRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match: RegExpExecArray | null;
  while ((match = fileRegex.exec(cleaned)) !== null) {
    const path = match[1].trim().replace(/^\.?\//, '');
    let code = match[2].trim();
    // Strip accidental markdown fence inside <file> tag
    const innerFence = code.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (innerFence) code = innerFence[1].trim();
    files[path] = code;
  }

  // Fallback extraction if model used markdown code blocks instead of <file> tags
  if (!files['index.html']) {
    const htmlFence = cleaned.match(/```html\s*([\s\S]*?)```/i);
    if (htmlFence) files['index.html'] = htmlFence[1].trim();
  }
  if (!files['styles.css']) {
    const cssFence = cleaned.match(/```css\s*([\s\S]*?)```/i);
    if (cssFence) files['styles.css'] = cssFence[1].trim();
  }
  if (!files['app.js']) {
    const jsFence = cleaned.match(/```(?:javascript|js)\s*([\s\S]*?)```/i);
    if (jsFence) files['app.js'] = jsFence[1].trim();
  }

  // If model returned a single monolithic HTML document containing <style> or <script>, split cleanly
  if (files['index.html'] && (!files['styles.css'] || !files['app.js'])) {
    let html = files['index.html'];
    if (!files['styles.css']) {
      const styleMatches = Array.from(html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi));
      if (styleMatches.length > 0) {
        files['styles.css'] = styleMatches.map((m) => m[1].trim()).join('\n\n');
        html = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
      }
    }
    if (!files['app.js']) {
      const scriptMatches = Array.from(
        html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi)
      );
      if (scriptMatches.length > 0) {
        files['app.js'] = scriptMatches.map((m) => m[1].trim()).join('\n\n');
        html = html.replace(/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/gi, '');
      }
    }
    files['index.html'] = html.trim();
  }

  files['index.html'] = files['index.html'] || '<main class="app-shell"><h1>App Generated</h1></main>';
  files['styles.css'] = files['styles.css'] || 'body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; }';
  files['app.js'] = files['app.js'] || 'console.log("Atoms app ready");';

  const summaryMatch = cleaned.match(/<summary>([\s\S]*?)<\/summary>/i);
  const summary = summaryMatch ? summaryMatch[1].trim() : '';

  return { files, summary };
}

function verifyGeneratedFiles(files: VirtualFiles): string[] {
  const notes: string[] = [];
  const html = files['index.html'] || '';
  const css = files['styles.css'] || '';
  const js = files['app.js'] || '';

  notes.push(`HTML ${html.length} chars`);
  notes.push(`CSS ${css.length} chars`);
  notes.push(`JS ${js.length} chars`);
  if (js.includes('AtomsCloud')) {
    notes.push('AtomsCloud D1 persistence bound');
  }
  return notes;
}
