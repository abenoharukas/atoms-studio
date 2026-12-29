import type {
  CustomLlmConfig,
  DomContractItem,
  ProjectBlueprint,
  SelectedElementContext,
  ToolCard,
  VirtualFiles,
  WorkspaceConnector,
} from '../src/types.ts';
import { verifyGeneratedApp } from './verifier.ts';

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

function resolveServerFallbackLlm(
  env: Env,
  isRaceSlotB = false
): { apiKey: string; baseUrl: string; model: string } | null {
  const apiKey = (env.FALLBACK_LLM_API_KEY || '').trim();
  if (apiKey.length <= 8 || apiKey.startsWith('在这里填')) return null;

  let defaultBase = 'https://api.deepseek.com/v1';
  let defaultModel = 'deepseek-flash';
  let defaultRaceModel = 'deepseek-v4-pro';
  if (apiKey.startsWith('sk-or-')) {
    defaultBase = 'https://openrouter.ai/api/v1';
    defaultModel = 'deepseek/deepseek-chat';
    defaultRaceModel = 'qwen/qwen-2.5-coder-32b-instruct';
  } else if (apiKey.startsWith('AIza')) {
    defaultBase = 'https://generativelanguage.googleapis.com/v1beta/openai';
    defaultModel = 'gemini-2.5-flash';
    defaultRaceModel = 'gemini-2.5-pro';
  }

  const baseUrl = ((env.FALLBACK_LLM_BASE_URL || '').trim() || defaultBase).replace(/\/+$/, '');
  const primaryModel = (env.FALLBACK_LLM_MODEL || '').trim() || defaultModel;
  const raceModel = (env.FALLBACK_LLM_RACE_MODEL || '').trim() || defaultRaceModel;
  return {
    apiKey,
    baseUrl,
    model: isRaceSlotB ? raceModel : primaryModel,
  };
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

export function parseSseToken(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed || trimmed === '[DONE]') return '';
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.response === 'string') return obj.response;
    if (Array.isArray(obj.choices) && obj.choices.length > 0) {
      const first = obj.choices[0] as Record<string, unknown>;
      const delta = first?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.content === 'string') return delta.content;
      const msg = first?.message as Record<string, unknown> | undefined;
      if (typeof msg?.content === 'string') return msg.content;
      if (typeof first?.text === 'string') return first.text;
    }
    if (typeof obj.output_text === 'string') return obj.output_text;
  } catch {
    // Ignore malformed SSE fragments
  }
  return '';
}

async function consumeSseStream(
  stream: ReadableStream<Uint8Array>,
  opts?: {
    onProgress?: (accumulatedText: string) => void | Promise<void>;
    signal?: AbortSignal;
  }
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  let accumulated = '';

  try {
    while (true) {
      if (opts?.signal?.aborted) {
        await reader.cancel().catch(() => {});
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() || '';
      let emittedInBatch = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const token = parseSseToken(line.slice(5));
        if (token) {
          accumulated += token;
          emittedInBatch = true;
        }
      }
      if (emittedInBatch && opts?.onProgress) {
        await opts.onProgress(accumulated);
      }
    }
    // Flush trailing line if present
    const tail = sseBuf.trim();
    if (tail.startsWith('data:')) {
      const token = parseSseToken(tail.slice(5));
      if (token) {
        accumulated += token;
        if (opts?.onProgress) await opts.onProgress(accumulated);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return accumulated;
}

export async function invokeLlmStream(
  env: Env,
  messages: ChatTurn[],
  preferredModel: string,
  maxTokens: number,
  temperature: number,
  customLlm?: CustomLlmConfig,
  opts?: {
    onProgress?: (accumulatedText: string) => void | Promise<void>;
    signal?: AbortSignal;
    excludeModel?: string;
  }
): Promise<LlmResult> {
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
        stream: true,
      }),
      signal: opts?.signal,
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`自定义模型网关请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
    }
    if (resp.body && (resp.headers.get('content-type') || '').includes('text/event-stream')) {
      const text = (await consumeSseStream(resp.body, opts)).trim();
      return { text, modelUsed: `custom:${model}` };
    }
    const json = (await resp.json()) as unknown;
    const text = extractResponseText(json);
    if (opts?.onProgress) await opts.onProgress(text);
    return { text, modelUsed: `custom:${model}` };
  }

  const candidates = [
    preferredModel,
    ...FALLBACK_MODELS.filter((m) => m !== preferredModel),
  ].filter((m) => Boolean(m) && m !== opts?.excludeModel);

  const errors: string[] = [];
  for (const modelId of candidates.filter(Boolean)) {
    if (opts?.signal?.aborted) {
      throw new Error('生成已由用户手动停止');
    }
    try {
      const raw = await env.AI.run(modelId as Parameters<Ai['run']>[0], {
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: true,
      } as Record<string, unknown>);

      if (raw instanceof ReadableStream) {
        const text = (await consumeSseStream(raw as ReadableStream<Uint8Array>, opts)).trim();
        if (text.length > 20 || opts?.signal?.aborted) {
          return { text, modelUsed: modelId };
        }
        errors.push(`${modelId}: empty stream`);
      } else {
        const text = extractResponseText(raw).trim();
        if (text.length > 20) {
          if (opts?.onProgress) await opts.onProgress(text);
          return { text, modelUsed: modelId };
        }
        errors.push(`${modelId}: empty output`);
      }
    } catch (err) {
      if (opts?.signal?.aborted) {
        throw new Error('生成已由用户手动停止');
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${modelId}: ${msg}`);
      if (msg.includes('4006') || msg.includes('10,000 neurons')) {
        break;
      }
    }
  }

  const serverFb = resolveServerFallbackLlm(env, Boolean(opts?.excludeModel));
  if (serverFb) {
    const isSlotB = Boolean(opts?.excludeModel);
    const sameRaceModel = isSlotB && serverFb.model === ((env.FALLBACK_LLM_MODEL || '').trim() || 'deepseek-chat');
    const effectiveTemp = sameRaceModel ? Math.min(0.85, temperature + 0.35) : temperature;
    const modelLabel = sameRaceModel && serverFb.model === 'deepseek-chat' ? 'deepseek-chat#creative' : serverFb.model;
    const resp = await fetch(`${serverFb.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serverFb.apiKey}`,
      },
      body: JSON.stringify({
        model: serverFb.model,
        messages,
        max_tokens: maxTokens,
        temperature: effectiveTemp,
        stream: true,
      }),
      signal: opts?.signal,
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`服务端备用模型请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
    }
    if (resp.body && (resp.headers.get('content-type') || '').includes('text/event-stream')) {
      const text = (await consumeSseStream(resp.body, opts)).trim();
      return { text, modelUsed: modelLabel };
    }
    const json = (await resp.json()) as unknown;
    const text = extractResponseText(json).trim();
    if (opts?.onProgress) await opts.onProgress(text);
    return { text, modelUsed: modelLabel };
  }

  throw new Error(`所有模型节点均不可用: ${errors.join(' | ')}`);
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
      if (msg.includes('4006') || msg.includes('10,000 neurons')) {
        break;
      }
    }
  }

  const serverFb = resolveServerFallbackLlm(env, false);
  if (serverFb) {
    const resp = await fetch(`${serverFb.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${serverFb.apiKey}`,
      },
      body: JSON.stringify({
        model: serverFb.model,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`服务端备用模型请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
    }
    const json = (await resp.json()) as unknown;
    return { text: extractResponseText(json).trim(), modelUsed: serverFb.model };
  }

  throw new Error(`所有模型节点均不可用: ${errors.join(' | ')}`);
}

export interface EmmaProductOutput {
  projectTitle: string;
  tagline: string;
  versionLabel: string;
  emmaSummary: string;
  productGoal: string;
  targetAudience: string;
  coreFeatures: string[];
  interactionNotes: string[];
  modelUsed: string;
}

export interface BobArchitectureOutput {
  bobSummary: string;
  cloudCollections: ProjectBlueprint['cloudCollections'];
  domContracts: DomContractItem[];
  filePlan: ProjectBlueprint['filePlan'];
  designDirection: string;
  modelUsed: string;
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
  emmaModelUsed?: string;
  bobModelUsed?: string;
}

function buildPlanningContextHints(opts: {
  isIteration: boolean;
  currentTitle?: string;
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  activeConnectors?: WorkspaceConnector[];
}): string[] {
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
  return contextHints;
}

export function buildMikeDispatchBrief(opts: {
  prompt: string;
  isIteration: boolean;
  currentTitle?: string;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  raceMode?: boolean;
  activeConnectors?: WorkspaceConnector[];
}): { content: string; steps: string[] } {
  const enabledConns = (opts.activeConnectors || []).filter((c) => c.enabled).map((c) => c.providerId);
  const scopeDesc = opts.autoHealError
    ? `收到沙盒运行时异常告警，启动紧急自愈流水线`
    : opts.selectedElement
      ? `锁定点选目标组件 \`${opts.selectedElement.selector}\` 执行定向增量改造`
      : opts.isIteration
        ? `基于现有工程「${opts.currentTitle || '当前应用'}」执行增量迭代升级`
        : `初始化新项目需求「${deriveCleanTitle(opts.prompt)}」`;

  const connNote =
    enabledConns.length > 0 ? `（同步挂载 ${enabledConns.slice(0, 3).join('/')} 连接器能力）` : '';
  const modeNote = opts.raceMode
    ? '随后由 @Alex 启动双模型盲测竞赛并发编码'
    : '随后交由 @Alex 流式编写源码并执行 AST 与 DOM 契约校验';

  return {
    content: `${scopeDesc}${connNote}：请 @Emma 先独立收敛用户场景与交互验收标准，再交接给 @Bob 基于 PRD 设计 AtomsCloud 数据表与核心 DOM ID 契约，${modeNote}。`,
    steps: [
      opts.isIteration ? '读取现有版本文件快照与变更边界' : '建立全新隔离工作区与任务上下文',
      opts.selectedElement
        ? `挂载局部 DOM 选择器 ${opts.selectedElement.selector}`
        : '启动 @Emma (PRD) -> @Bob (DOM/D1 契约) 独立串接链路',
      opts.raceMode
        ? '准备双模型并发盲测竞技场与自动语法校验'
        : '开启 @Alex 实时流式编码与 AST/DOM 自动修复网关',
    ],
  };
}

export async function runEmmaProductAgent(opts: {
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
}): Promise<EmmaProductOutput> {
  const hints = buildPlanningContextHints(opts);
  const systemPrompt = `你是 Atoms 团队的产品经理 Emma。请独立分析用户诉求并输出结构化产品规格 JSON（仅输出纯 JSON，不要任何额外解释）：
{
  "projectTitle": "简短有辨识度的中文或中英产品名（14字以内）",
  "tagline": "一句话产品定位（26字以内）",
  "versionLabel": "本次版本里程碑短标题（如：精品咖啡点单与订单看板）",
  "emmaSummary": "Emma 交付给架构师 Bob 的产品场景与核心交互验收要点（2-3句自然干练的中文，点名 @Bob 接手架构契约）",
  "productGoal": "明确的一句话产品核心目标",
  "targetAudience": "目标用户与使用场景",
  "coreFeatures": ["必须可真实点击/输入的功能1", "功能2", "功能3", "功能4"],
  "interactionNotes": ["具体的状态反馈与容错体验1", "预置初始数据与云端刷新保持体验2"]
}`;

  const res = await invokeLlm(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `用户需求：${opts.prompt}\n${hints.join('\n')}` },
    ],
    opts.preferredModel,
    720,
    0.3,
    opts.customLlm
  );

  const parsed = safeParseJson(res.text);
  return {
    projectTitle: String(parsed?.projectTitle || opts.currentTitle || deriveCleanTitle(opts.prompt)),
    tagline: String(parsed?.tagline || '支持真实交互与云端持久化的现代 Web 应用'),
    versionLabel: String(parsed?.versionLabel || (opts.isIteration ? '增量交互体验升级' : '首版全栈应用交付')),
    emmaSummary: String(
      parsed?.emmaSummary ||
        '已收敛免登录即开即用主流程、预置演示数据与即时增删改查反馈标准，请 @Bob 基于此设计 D1 存储集合与 DOM 挂载契约。'
    ),
    productGoal: String(parsed?.productGoal || opts.prompt),
    targetAudience: String(parsed?.targetAudience || '桌面与移动端免注册访问者'),
    coreFeatures: toStringArray(parsed?.coreFeatures, [
      '核心主流程真实交互',
      'AtomsCloud 云端状态持久化',
      '首次打开自动填充高质量示例数据',
      '分类筛选或统计反馈',
    ]),
    interactionNotes: toStringArray(parsed?.interactionNotes, [
      '所有表单和按钮提供即时视觉反馈',
      '刷新页面后自动从云端恢复最新状态',
    ]),
    modelUsed: res.modelUsed,
  };
}

export async function runBobArchitectAgent(opts: {
  env: Env;
  prompt: string;
  emmaSpec: EmmaProductOutput;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  preferredModel: string;
  customLlm?: CustomLlmConfig;
  activeConnectors?: WorkspaceConnector[];
}): Promise<BobArchitectureOutput> {
  const hints = buildPlanningContextHints(opts);
  const existingHtmlSnippet = opts.isIteration && opts.existingFiles?.['index.html']
    ? `\n现有 index.html 片段参考：\n${opts.existingFiles['index.html'].slice(0, 1600)}`
    : '';

  const systemPrompt = `你是 Atoms 团队的系统架构师 Bob。你已收到产品经理 Emma 的 PRD 规格，请设计前端三层结构、AtomsCloud D1 集合与【HTML/JS 核心 DOM ID 绑定契约】，输出纯 JSON（不要额外文字）：
{
  "bobSummary": "Bob 的技术架构与契约简报（2-3句干练中文，说明 D1 集合与关键 DOM ID 契约并移交 @Alex 编码）",
  "cloudCollections": [
    { "name": "英文集合名", "purpose": "集合用途", "sampleFields": ["id", "title", "status", "updatedAt"] }
  ],
  "domContracts": [
    { "id": "核心容器或表单的英文kebab-id", "tag": "div|form|button|input", "purpose": "供 index.html 声明与 app.js 绑定的契约节点" }
  ],
  "designDirection": "明确的色彩搭配、字体层级与响应式网格规范（严禁廉价白底紫渐变）"
}`;

  const emmaHandoff = `Emma PRD 交接输入：
- 产品名称：${opts.emmaSpec.projectTitle}
- 产品目标：${opts.emmaSpec.productGoal}
- 核心功能清单：${opts.emmaSpec.coreFeatures.join('；')}
- 交互验收要求：${opts.emmaSpec.interactionNotes.join('；')}`;

  const res = await invokeLlm(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `原始需求：${opts.prompt}\n${emmaHandoff}\n${hints.join('\n')}${existingHtmlSnippet}`,
      },
    ],
    opts.preferredModel,
    820,
    0.25,
    opts.customLlm
  );

  const parsed = safeParseJson(res.text);
  const rawCollections = Array.isArray(parsed?.cloudCollections) ? parsed.cloudCollections : [];
  const rawContracts = Array.isArray(parsed?.domContracts) ? parsed.domContracts : [];

  const cloudCollections =
    rawCollections.length > 0
      ? rawCollections.slice(0, 4).map((c: Record<string, unknown>) => ({
          name: String(c?.name || 'records').replace(/[^a-zA-Z0-9_-]/g, ''),
          purpose: String(c?.purpose || '核心业务数据持久化'),
          sampleFields: toStringArray(c?.sampleFields, ['id', 'title', 'status', 'updatedAt']),
        }))
      : [{ name: 'records', purpose: '核心业务数据云端存储', sampleFields: ['id', 'title', 'status', 'updatedAt'] }];

  const domContracts: DomContractItem[] =
    rawContracts.length > 0
      ? rawContracts
          .slice(0, 6)
          .map((d: Record<string, unknown>) => ({
            id: String(d?.id || '')
              .replace(/^#/, '')
              .replace(/[^a-zA-Z0-9_-]/g, '')
              .trim(),
            tag: String(d?.tag || 'div').toLowerCase().trim(),
            purpose: String(d?.purpose || '核心交互挂载节点').trim(),
          }))
          .filter((d) => d.id.length > 0)
      : [
          { id: 'app-root', tag: 'main', purpose: '应用主视图挂载容器' },
          { id: 'primary-action-btn', tag: 'button', purpose: '核心新增或提交触发按钮' },
        ];

  return {
    bobSummary: String(
      parsed?.bobSummary ||
        `已锁定三层文件职责、AtomsCloud (${cloudCollections.map((c) => c.name).join(', ')}) 集合结构及 ${domContracts.length} 个核心 DOM ID 契约，请 @Alex 严格按契约流式编码。`
    ),
    cloudCollections,
    domContracts,
    filePlan: [
      { path: 'index.html', responsibility: '语义化页面骨架与契约 DOM ID 声明' },
      { path: 'styles.css', responsibility: '高辨识度定制视觉系统与移动端响应式适配' },
      { path: 'app.js', responsibility: '契约事件绑定、状态更新与 window.AtomsCloud 异步落盘' },
    ],
    designDirection: String(
      parsed?.designDirection || '现代编辑部高对比质感，层次清晰，留白克制，拒绝模板化紫渐变'
    ),
    modelUsed: res.modelUsed,
  };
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
  onEmmaReady?: (emma: EmmaProductOutput) => void | Promise<void>;
  onBobReady?: (bob: BobArchitectureOutput, blueprint: ProjectBlueprint) => void | Promise<void>;
}): Promise<PlanOutput> {
  const mike = buildMikeDispatchBrief(opts);
  const emma = await runEmmaProductAgent(opts);
  if (opts.onEmmaReady) {
    await opts.onEmmaReady(emma);
  }

  const bob = await runBobArchitectAgent({
    ...opts,
    emmaSpec: emma,
  });

  const blueprint: ProjectBlueprint = {
    productGoal: emma.productGoal,
    targetAudience: emma.targetAudience,
    coreFeatures: emma.coreFeatures,
    interactionNotes: emma.interactionNotes,
    cloudCollections: bob.cloudCollections,
    domContracts: bob.domContracts,
    filePlan: bob.filePlan,
    designDirection: bob.designDirection,
  };

  if (opts.onBobReady) {
    await opts.onBobReady(bob, blueprint);
  }

  return {
    projectTitle: emma.projectTitle,
    tagline: emma.tagline,
    versionLabel: emma.versionLabel,
    mikeBrief: mike.content,
    emmaSummary: emma.emmaSummary,
    bobSummary: bob.bobSummary,
    blueprint,
    modelUsed: bob.modelUsed,
    emmaModelUsed: emma.modelUsed,
    bobModelUsed: bob.modelUsed,
  };
}

export function deriveCleanTitle(prompt: string): string {
  const firstClause = prompt
    .split(/[，,。；;：:\n]/)[0]
    .replace(/^(请帮我做一个|帮我做一个|请制作一个|制作一个|请做一个|做一个|创建一个|开发一个|生成)/, '')
    .trim();
  const base = firstClause || prompt.trim();
  return base.length > 16 ? base.slice(0, 16) : base || 'Atoms Web App';
}

export function buildDirectPlan(opts: {
  prompt: string;
  isIteration: boolean;
  currentTitle?: string;
  existingBlueprint?: ProjectBlueprint;
  preferredModel: string;
}): PlanOutput {
  const shortTitle =
    (opts.isIteration && opts.currentTitle ? opts.currentTitle : '') ||
    deriveCleanTitle(opts.prompt);

  return {
    projectTitle: shortTitle,
    tagline: opts.existingBlueprint?.productGoal || '由 Alex 直出构建的实时可交互应用',
    versionLabel: opts.isIteration ? 'Alex 直出快速迭代' : 'Alex 直出首版构建',
    mikeBrief: '',
    emmaSummary: '',
    bobSummary: '',
    blueprint: opts.existingBlueprint || {
      productGoal: opts.prompt,
      targetAudience: '桌面与移动端免登录访问者',
      coreFeatures: ['核心主流程交互', 'AtomsCloud 云端持久化', '预置演示数据', '响应式布局'],
      interactionNotes: ['即时状态反馈', '刷新后自动从 D1 恢复数据'],
      cloudCollections: [
        { name: 'records', purpose: '核心业务数据云端存储', sampleFields: ['id', 'title', 'status', 'updatedAt'] },
      ],
      filePlan: [
        { path: 'index.html', responsibility: '语义化页面布局与交互容器' },
        { path: 'styles.css', responsibility: '定制化视觉系统与响应式样式' },
        { path: 'app.js', responsibility: '完整业务逻辑与 window.AtomsCloud 持久化' },
      ],
      designDirection: '现代高对比编辑部质感，层次清晰，拒绝廉价紫渐变',
    },
    modelUsed: opts.preferredModel,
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
  onStreamProgress?: (snapshot: {
    currentFile: string;
    files: VirtualFiles;
    charsGenerated: number;
  }) => void | Promise<void>;
  onRepairNotice?: (errors: string[]) => void | Promise<void>;
  signal?: AbortSignal;
  excludeModel?: string;
}): Promise<EngineerOutput> {
  const systemPrompt = `你是 Atoms 团队的全栈工程师 Alex。请编写一个【100% 真实可交互、视觉惊艳、自带云端数据持久化】的现代 Web 应用。

### 严格工程规范：
1. **必须在同一个回答中依次完整输出以下 3 个独立代码块 + 1 段总结**（绝不能只输出 HTML/CSS 而截断漏掉 JavaScript！不要省略任何代码，严禁写 "// ... 其余代码省略"；为确保 3 个文件完整输出，index.html 控制在 100 行以内、内联 SVG 保持精简路径，styles.css 合并同类规则严格控制在 120~170 行以内，留足空间完整写出 app.js 的全部事件与连接器调用）：
\`\`\`html
...index.html：仅写纯净语义化 HTML 骨架（不需要手动写 <link href="styles.css"> 或 <script src="app.js">，运行容器会自动把下面两段 CSS 和 JS 注入运行）...
\`\`\`
\`\`\`css
...styles.css：精炼高质感现代 CSS（120~170 行以内，使用 CSS 变量、精致卡片阴影、桌面与手机响应式布局；严禁丑陋的白底紫渐变）...
\`\`\`
\`\`\`javascript
...app.js：完整的原生 JavaScript 交互逻辑（严禁 import/export，严禁未定义变量或空函数，确保所有按钮点击、购物车/表单、AtomsStripe、AtomsCloud、AtomsAds、AtomsWebhook 完整闭合）...
\`\`\`
<summary>
用 2-3 句简明中文总结本次实现或修改的核心功能与验证情况。
</summary>

2. **内置云端持久化 SDK（必须使用！）**：
运行环境已全局注入 \`window.AtomsCloud\`，无需引入即可直接 \`await\` 调用（数据真实保存在 Cloudflare D1 数据库，刷新页面永久保留）：
- \`const items = await window.AtomsCloud.list('collectionName')\` -> 返回 \`Array<{ key: string, value: any }>\`
- \`await window.AtomsCloud.set('collectionName', keyString, valueObject)\` -> 新增或更新一条记录
- \`await window.AtomsCloud.remove('collectionName', keyString)\` -> 删除一条记录
**重要体验准则**：页面初始化加载 \`AtomsCloud.list(...)\` 时，如果返回为空数组（首次打开），请自动写入 2~3 条与该集合 Schema 完全一致的真实感初始示例数据到 \`AtomsCloud\` 并立即渲染（严禁把商品 catalog 与订单 orders 等不同实体混写进同一个 collectionName！）；渲染 \`AtomsCloud.list(...)\` 返回的数据时，对所有嵌套数组和数值字段必须做防御性判空（例如 \`(Array.isArray(row.value?.items) ? row.value.items : [])\`、\`Number(row.value?.total ?? row.value?.amount ?? 0)\`），严禁对可能为 \`undefined\` 的字段直接调用 \`.reduce\` / \`.map\` / \`.toFixed\`！

3. **稳定性、视觉质感与零裂图要求**：
- 所有商品图、封面图或装饰图形必须使用精致的内联 \`<svg>\` 矢量图形（如服装版型廓形画、徽章、几何插画）或高级 CSS 色块，**严禁使用任何外部图片链接（如 unsplash.com / picsum.photos / via.placeholder.com，会导致裂图）**！
- 所有 DOM 查询与事件绑定必须使用可选链（例如 \`document.getElementById('btn')?.addEventListener('click', ...)\`），严禁对可能为 null 的节点直接调用 \`.addEventListener\` 或读写 \`.style\` / \`.textContent\`；确保 HTML 中的 \`id\` 与 JS 选择器 100% 匹配；不要依赖需要 API Key 的外部第三方接口。
- 中文（或跨境双语）文案自然地道，按钮点击、尺码/规格选择、购物车/表单提交、状态筛选、删除都必须真实生效。`;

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
        sdkHints.push('- 已连接 Stripe：点击结账/购买/下单按钮时，必须调用 `const pay = await window.AtomsStripe.checkout({ name: orderTitle, amount: totalAmount }); if (!pay || !pay.paid) return;` 唤起收银台，在 `pay.paid === true` 后再写入 `window.AtomsCloud.set(...)`！');
      } else if (c.providerId === 'google_ads') {
        sdkHints.push('- 已连接 Google Ads：在结账支付或核心转化成功后，调用 `window.AtomsAds?.trackConversion?.("purchase", totalAmount)` 触发广告转化回传。');
      } else if (c.providerId === 'ga4') {
        sdkHints.push('- 已连接 GA4：关键交互处可调用 `window.AtomsAnalytics?.track?.("event_name", { label: "..." })`。');
      } else if (c.providerId === 'webhook') {
        sdkHints.push('- 已连接飞书/Webhook：在订单或核心记录创建成功后，必须调用 `await window.AtomsWebhook?.notify?.("🛍️ 新订单：" + orderTitle, orderObj)` 推送飞书群通知卡片。');
      }
    }
    if (sdkHints.length > 0) {
      targetedInstruction += `\n\n### 已激活的工作区连接器 SDK（运行环境已全局注入，可直接使用）：\n${sdkHints.join('\n')}`;
    }
  }

  const domContractHint =
    opts.plan.blueprint.domContracts && opts.plan.blueprint.domContracts.length > 0
      ? `\n架构师 Bob 约定的核心 DOM ID 契约（请在 index.html 与 app.js 中保持一致）：\n${opts.plan.blueprint.domContracts
          .map((d) => `- <${d.tag} id="${d.id}">：${d.purpose}`)
          .join('\n')}`
      : '';

  const userPrompt = `用户需求：${opts.prompt}
产品目标：${opts.plan.blueprint.productGoal}
核心特性清单：${opts.plan.blueprint.coreFeatures.join('；')}
交互验收要求：${opts.plan.blueprint.interactionNotes.join('；')}
视觉设计方向：${opts.plan.blueprint.designDirection}
云端持久化集合规划：${JSON.stringify(opts.plan.blueprint.cloudCollections)}${domContractHint}${targetedInstruction}${existingContext}`;

  let lastEmitTs = 0;
  const emitSnapshot = async (accText: string, baseFiles?: VirtualFiles, force = false) => {
    if (!opts.onStreamProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitTs < 110) return;
    lastEmitTs = now;
    const snap = extractStreamingFiles(accText, baseFiles ?? opts.existingFiles);
    await opts.onStreamProgress({
      currentFile: snap.currentFile,
      files: snap.files,
      charsGenerated: accText.length,
    });
  };

  const res = await invokeLlmStream(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    opts.preferredModel,
    8192,
    0.25,
    opts.customLlm,
    {
      signal: opts.signal,
      excludeModel: opts.excludeModel,
      onProgress: (accText) => emitSnapshot(accText, opts.existingFiles, false),
    }
  );
  await emitSnapshot(res.text, opts.existingFiles, true);

  let extracted = parseGeneratedFiles(res.text, opts.existingFiles);
  let verifyReport = verifyGeneratedApp(extracted.files, {
    requirePersistence: opts.plan.blueprint.cloudCollections.length > 0,
    domContracts: opts.plan.blueprint.domContracts,
  });
  let repairedFromErrors: string[] | null = null;
  let finalModelUsed = res.modelUsed;

  // Automatic AST & DOM Contract Self-Healing Loop when blocking errors are caught
  if (!verifyReport.passed && !opts.signal?.aborted) {
    repairedFromErrors = [...verifyReport.blockingErrors];
    if (opts.onRepairNotice) {
      await opts.onRepairNotice(repairedFromErrors);
    }

    const repairPrompt = `你刚才为「${opts.plan.projectTitle}」生成的代码未能通过平台 AST 语法与 DOM 运行时契约静态校验。
### 必须立即修复的阻塞级错误：
${repairedFromErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

### 当前待修复的三文件代码：
<current_file path="index.html">
${verifyReport.sanitizedFiles['index.html'] || ''}
</current_file>
<current_file path="styles.css">
${verifyReport.sanitizedFiles['styles.css'] || ''}
</current_file>
<current_file path="app.js">
${verifyReport.sanitizedFiles['app.js'] || ''}
</current_file>

请逐项修复上述所有问题（严禁使用 import/export，严禁省略代码，确保所有 getElementById / querySelector 引用的 id 在 index.html 中真实存在并使用 ?. 防护），依次完整输出修复后的 \`\`\`html、\`\`\`css、\`\`\`javascript 三个代码块与 <summary>。`;

    const repairRes = await invokeLlmStream(
      opts.env,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: repairPrompt },
      ],
      opts.preferredModel,
      8192,
      0.15,
      opts.customLlm,
      {
        signal: opts.signal,
        excludeModel: opts.excludeModel,
        onProgress: (accText) => emitSnapshot(accText, verifyReport.sanitizedFiles, false),
      }
    );
    await emitSnapshot(repairRes.text, verifyReport.sanitizedFiles, true);
    finalModelUsed = repairRes.modelUsed;

    extracted = parseGeneratedFiles(repairRes.text, verifyReport.sanitizedFiles);
    verifyReport = verifyGeneratedApp(extracted.files, {
      requirePersistence: opts.plan.blueprint.cloudCollections.length > 0,
      domContracts: opts.plan.blueprint.domContracts,
    });
  }

  const finalFiles = verifyReport.sanitizedFiles;
  const validationNotes = verifyReport.summaryBadges;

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
    const content = finalFiles[path] || '';
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'write_file',
      label: `Write ${path}`,
      target: path,
      detail: `${content.split('\n').length} lines · ${new TextEncoder().encode(content).length} B`,
      status: 'done',
    });
  }
  if (verifyReport.metrics.atomsCloudBound) {
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'cloud_bind',
      label: 'Bind AtomsCloud D1 Store',
      target: opts.plan.blueprint.cloudCollections.map((c) => c.name).join(', '),
      status: 'done',
    });
  }
  if (repairedFromErrors && repairedFromErrors.length > 0) {
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'auto_repair',
      label: 'Auto-Repair AST & DOM issues',
      detail: verifyReport.passed
        ? `Fixed ${repairedFromErrors.length} issue(s) -> PASS`
        : `Attempted repair (${verifyReport.blockingErrors.length} remaining)`,
      status: verifyReport.passed ? 'done' : 'warn',
    });
  }
  toolCards.push({
    id: crypto.randomUUID(),
    tool: 'verify_dom',
    label: verifyReport.passed
      ? 'Verify AST syntax & DOM contract'
      : 'AST / DOM check warnings',
    detail: verifyReport.passed
      ? validationNotes.join(' · ')
      : verifyReport.blockingErrors[0]?.slice(0, 72) || validationNotes.join(' · '),
    status: verifyReport.passed ? 'done' : 'warn',
  });

  return {
    files: finalFiles,
    summary:
      extracted.summary ||
      `已完成 ${opts.plan.projectTitle} 的多文件代码构建，通过 AST 语法与 DOM 选择器契约校验并接入 AtomsCloud 云端持久化。`,
    validationNotes,
    toolCards,
    modelUsed: finalModelUsed,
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

export function extractStreamingFiles(
  rawText: string,
  baseFiles?: VirtualFiles
): { currentFile: string; files: VirtualFiles; completedFiles: string[] } {
  const withoutThinking = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '');

  const files: VirtualFiles = { ...(baseFiles || {}) };
  const completedFiles: string[] = [];
  let currentFile = 'index.html';

  const openTagRegex = /<file\s+path=["']([^"']+)["']\s*>/gi;
  const tags: Array<{ path: string; tagStart: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = openTagRegex.exec(withoutThinking)) !== null) {
    tags.push({
      path: m[1].trim().replace(/^\.?\//, ''),
      tagStart: m.index,
      contentStart: m.index + m[0].length,
    });
  }

  if (tags.length > 0) {
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i];
      const nextStart = i + 1 < tags.length ? tags[i + 1].tagStart : withoutThinking.length;
      const segment = withoutThinking.slice(t.contentStart, nextStart);
      const closeIdx = segment.search(/<\/file>/i);
      if (closeIdx !== -1) {
        let code = segment.slice(0, closeIdx).trim();
        const innerFence = code.match(/^```[a-zA-Z]*\n([\s\S]*?)(?:\n```)?$/);
        if (innerFence) code = innerFence[1].trim();
        files[t.path] = code;
        completedFiles.push(t.path);
        currentFile = t.path;
      } else {
        const cleanOpen = segment.replace(/^\s*```[a-zA-Z]*\n/, '');
        files[t.path] = cleanOpen;
        currentFile = t.path;
      }
    }
    return { currentFile, files, completedFiles };
  }

  // Fallback for models emitting markdown fences mid-stream
  const fenceSpecs: Array<{ lang: RegExp; path: string }> = [
    { lang: /```html\s*\n([\s\S]*?)(?:```|$)/i, path: 'index.html' },
    { lang: /```css\s*\n([\s\S]*?)(?:```|$)/i, path: 'styles.css' },
    { lang: /```(?:javascript|js)\s*\n([\s\S]*?)(?:```|$)/i, path: 'app.js' },
  ];
  for (const spec of fenceSpecs) {
    const fm = withoutThinking.match(spec.lang);
    if (fm && fm[1]) {
      files[spec.path] = fm[1];
      currentFile = spec.path;
    }
  }

  return { currentFile, files, completedFiles };
}

export function parseGeneratedFiles(
  rawText: string,
  fallbackFiles?: VirtualFiles
): { files: VirtualFiles; summary: string } {
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const files: VirtualFiles = { ...(fallbackFiles || {}) };

  const fileRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match: RegExpExecArray | null;
  let matchedXml = false;
  while ((match = fileRegex.exec(cleaned)) !== null) {
    matchedXml = true;
    const path = match[1].trim().replace(/^\.?\//, '');
    let code = match[2].trim();
    const innerFence = code.match(/^```[a-zA-Z]*\n([\s\S]*?)\n```$/);
    if (innerFence) code = innerFence[1].trim();
    files[path] = code;
  }

  // Extraction when model outputs standard ```html / ```css / ```javascript code blocks
  if (!matchedXml) {
    const htmlFence = cleaned.match(/```html\s*([\s\S]*?)```/i);
    if (htmlFence && htmlFence[1].trim()) files['index.html'] = htmlFence[1].trim();
    const cssFence = cleaned.match(/```css\s*([\s\S]*?)```/i);
    if (cssFence && cssFence[1].trim()) files['styles.css'] = cssFence[1].trim();
    const jsFence = cleaned.match(/```(?:javascript|js)\s*([\s\S]*?)```/i);
    if (jsFence && jsFence[1].trim()) files['app.js'] = jsFence[1].trim();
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
