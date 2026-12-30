import type {
  CustomLlmConfig,
  DomContractItem,
  FileChangeEntry,
  ProjectBlueprint,
  SelectedElementContext,
  ToolCard,
  VirtualFiles,
  WorkspaceConnector,
} from '../src/types.ts';
import { isReactOrModuleFiles, normalizeVirtualPath } from './compiler.ts';
import {
  computeFileChanges,
  parseModelFileOutput,
  selectRelevantContextFiles,
  type ParsedModelOutput,
  type SelectedContextFile,
} from './file-diff.ts';
import {
  detectBackendEntryFile,
  hasSandboxFrontendProject,
  isSandboxBackendPrompt,
  needsSandboxExecution,
} from './sandbox-client.ts';
import { verifyGeneratedApp } from './verifier.ts';

export {
  computeFileChanges,
  parseModelFileOutput,
  selectRelevantContextFiles,
  type ParsedModelOutput,
  type SelectedContextFile,
};

interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type FrontendFramework = 'react' | 'vue' | 'svelte' | 'vanilla' | 'none';
export type BackendRuntime = 'node' | 'python' | 'go' | 'none';
export type TargetStack = 'react' | 'vanilla' | 'fullstack';

export interface ProjectStackProfile {
  frontendFramework: FrontendFramework;
  backendRuntime: BackendRuntime;
  usesViteSandbox: boolean;
  targetStack: TargetStack;
}

const FALLBACK_MODELS = [
  '@cf/qwen/qwen2.5-coder-32b-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
];

let workersAiQuotaExhaustedUntil = 0;

export interface LlmResult {
  text: string;
  modelUsed: string;
}

function createTimedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Upstream LLM timeout (${timeoutMs}ms)`)), timeoutMs);
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      ctrl.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

export function detectProjectStackProfile(opts: {
  prompt: string;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  sandboxMode?: boolean;
}): ProjectStackProfile {
  const p = opts.prompt || '';
  const files = opts.existingFiles || {};
  const fileKeys = Object.keys(files);
  const existingBackend = detectBackendEntryFile(files);

  // Detect existing project's framework & backend first (preserve on iteration unless user explicitly migrates)
  let existingFrontend: FrontendFramework = 'react';
  if (fileKeys.some((k) => /\.vue$/i.test(k))) existingFrontend = 'vue';
  else if (fileKeys.some((k) => /\.svelte$/i.test(k))) existingFrontend = 'svelte';
  else if (fileKeys.length > 0 && !isReactOrModuleFiles(files)) existingFrontend = 'vanilla';

  let existingBackendRuntime: BackendRuntime = 'none';
  if (existingBackend) {
    if (/\.py$/i.test(existingBackend)) existingBackendRuntime = 'python';
    else if (/\.go$/i.test(existingBackend)) existingBackendRuntime = 'go';
    else existingBackendRuntime = 'node';
  }

  // Detect explicit user framework/language requests, prioritizing migration target phrasing ("改为/改用/迁移到/重构为/升级成 X")
  const migrationTargetPart = Array.from(
    p.matchAll(
      /(?:改用|改为|改成|换成|换用|切换(?:到|为|成)|迁移(?:到|为|成)|重构(?:升级)?(?:成|为)|重写(?:成|为)|升级(?:为|到|成))([^。；\n]{1,140})/gi
    )
  )
    .map((m) => m[1])
    .filter((seg) =>
      /\b(?:vue\s*3?|vue\.js|vuejs|svelte|react|jsx|tsx|vanilla|python|fastapi|flask|golang|go|node)\b|原生\s*(?:HTML|JS)/i.test(
        seg
      )
    )
    .join(' ');
  const signalText = migrationTargetPart || p;

  const wantsVue = /\b(?:vue\s*3?|vue\.js|vuejs)\b|用\s*vue/i.test(signalText);
  const wantsSvelte = /\bsvelte\b/i.test(signalText);
  const wantsVanilla =
    /(?:不要\s*React|不使用\s*React|不用\s*React|不用框架|不使用框架|纯原生|原生\s*(?:HTML|JS|JavaScript)|vanilla\s*js)/i.test(
      signalText
    );
  const wantsReact = /\b(?:react|jsx|tsx)\b/i.test(signalText) && !wantsVanilla;
  const wantsVite = /\bvite\b/i.test(p);
  const wantsPythonBackend = /\b(?:python|fastapi|flask)\b|用\s*python/i.test(signalText);
  const wantsGoBackend = /\b(?:golang|go\s*(?:语言|后端|服务|\+|$))\b|(?:\+|用)\s*go\b/i.test(signalText);
  const wantsNodeBackend = isSandboxBackendPrompt(signalText) || Boolean(opts.sandboxMode);

  let frontendFramework: FrontendFramework =
    opts.isIteration && fileKeys.length > 0 ? existingFrontend : 'react';
  if (wantsReact && (!wantsVue || existingFrontend === 'vue')) frontendFramework = 'react';
  else if (wantsVue) frontendFramework = 'vue';
  else if (wantsSvelte) frontendFramework = 'svelte';
  else if (wantsVanilla) frontendFramework = 'vanilla';
  else if (wantsReact) frontendFramework = 'react';

  let backendRuntime: BackendRuntime = opts.isIteration ? existingBackendRuntime : 'none';
  if (wantsGoBackend && (!wantsPythonBackend || existingBackendRuntime === 'python')) {
    backendRuntime = 'go';
  } else if (wantsPythonBackend) {
    backendRuntime = 'python';
  } else if (wantsGoBackend) {
    backendRuntime = 'go';
  } else if (wantsNodeBackend && backendRuntime === 'none') {
    backendRuntime = 'node';
  }

  const usesViteSandbox =
    frontendFramework === 'vue' ||
    frontendFramework === 'svelte' ||
    wantsVite ||
    Boolean(opts.isIteration && hasSandboxFrontendProject(files));

  const targetStack: TargetStack =
    backendRuntime !== 'none' || usesViteSandbox
      ? 'fullstack'
      : frontendFramework === 'vanilla'
        ? 'vanilla'
        : 'react';

  return {
    frontendFramework,
    backendRuntime,
    usesViteSandbox,
    targetStack,
  };
}

export function detectTargetStack(opts: {
  prompt: string;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  sandboxMode?: boolean;
}): TargetStack {
  return detectProjectStackProfile(opts).targetStack;
}

export function isExplicitNoExternalServices(prompt: string): boolean {
  return /(?:不要|不接入|无需|不用|禁止|仅做|不引入)[^。；\n]{0,26}(?:外部服务|外部通知|支付|付费|通知|广告|统计|连接器|webhook|stripe)/i.test(
    prompt
  );
}

function isCommerceOrNotificationDomain(prompt: string): boolean {
  return /(?:商城|电商|独立站|购买|下单|支付|结账|收银|订单|预约|点单|咖啡|店铺|订阅|定价|飞书|群通知|机器人通知|webhook|stripe|checkout|shop|store|order|booking)/i.test(
    prompt
  );
}

export function filterRelevantConnectors(
  prompt: string,
  activeConnectors?: WorkspaceConnector[]
): WorkspaceConnector[] {
  if (!activeConnectors || activeConnectors.length === 0) return [];
  if (isExplicitNoExternalServices(prompt)) return [];
  if (!isCommerceOrNotificationDomain(prompt)) return [];
  return activeConnectors.filter((c) => c.enabled);
}

function resolveServerFallbackLlm(
  env: Env,
  isRaceSlotB = false
): { apiKey: string; baseUrl: string; model: string } | null {
  const apiKey = (env.FALLBACK_LLM_API_KEY || '').trim();
  if (apiKey.length <= 8 || apiKey.startsWith('在这里填')) return null;

  let defaultBase = 'https://api.deepseek.com/v1';
  let defaultModel = 'deepseek-chat';
  let defaultRaceModel = 'deepseek-chat';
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
    const timed = createTimedSignal(opts?.signal, 95_000);
    try {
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
        signal: timed.signal,
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`自定义模型网关请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
      }
      if (resp.body && (resp.headers.get('content-type') || '').includes('text/event-stream')) {
        const text = (
          await consumeSseStream(resp.body, {
            onProgress: opts?.onProgress,
            signal: timed.signal,
          })
        ).trim();
        return { text, modelUsed: `custom:${model}` };
      }
      const json = (await resp.json()) as unknown;
      const text = extractResponseText(json);
      if (opts?.onProgress) await opts.onProgress(text);
      return { text, modelUsed: `custom:${model}` };
    } finally {
      timed.cleanup();
    }
  }

  const errors: string[] = [];
  if (Date.now() > workersAiQuotaExhaustedUntil) {
    const candidates = [
      preferredModel.startsWith('@cf/') ? preferredModel : FALLBACK_MODELS[0],
      ...FALLBACK_MODELS,
    ]
      .filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx && m !== opts?.excludeModel);

    for (const modelId of candidates) {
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
        if (msg.includes('4006') || msg.includes('10,000 neurons') || msg.includes('quota')) {
          workersAiQuotaExhaustedUntil = Date.now() + 10 * 60 * 1000;
          break;
        }
      }
    }
  }

  const serverFb = resolveServerFallbackLlm(env, Boolean(opts?.excludeModel));
  if (serverFb) {
    const isSlotB = Boolean(opts?.excludeModel);
    const sameRaceModel =
      isSlotB && serverFb.model === ((env.FALLBACK_LLM_MODEL || '').trim() || 'deepseek-chat');
    const effectiveTemp = sameRaceModel ? Math.min(0.85, temperature + 0.35) : temperature;
    const modelLabel =
      sameRaceModel && serverFb.model === 'deepseek-chat'
        ? 'deepseek-chat#creative'
        : serverFb.model;
    const timed = createTimedSignal(opts?.signal, 95_000);
    try {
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
        signal: timed.signal,
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`服务端备用模型请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
      }
      if (resp.body && (resp.headers.get('content-type') || '').includes('text/event-stream')) {
        const text = (
          await consumeSseStream(resp.body, {
            onProgress: opts?.onProgress,
            signal: timed.signal,
          })
        ).trim();
        return { text, modelUsed: modelLabel };
      }
      const json = (await resp.json()) as unknown;
      const text = extractResponseText(json).trim();
      if (opts?.onProgress) await opts.onProgress(text);
      return { text, modelUsed: modelLabel };
    } finally {
      timed.cleanup();
    }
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
  if (customLlm?.apiKey && customLlm.apiKey.trim().length > 8) {
    const baseUrl = (customLlm.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = customLlm.model?.trim() || 'gpt-4.1';
    const timed = createTimedSignal(undefined, 35_000);
    try {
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
        signal: timed.signal,
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`自定义模型网关请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
      }
      const json = (await resp.json()) as unknown;
      return { text: extractResponseText(json), modelUsed: `custom:${model}` };
    } finally {
      timed.cleanup();
    }
  }

  const errors: string[] = [];
  if (Date.now() > workersAiQuotaExhaustedUntil) {
    const candidates = [
      preferredModel.startsWith('@cf/') ? preferredModel : FALLBACK_MODELS[0],
      ...FALLBACK_MODELS,
    ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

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
        if (msg.includes('4006') || msg.includes('10,000 neurons') || msg.includes('quota')) {
          workersAiQuotaExhaustedUntil = Date.now() + 10 * 60 * 1000;
          break;
        }
      }
    }
  }

  const serverFb = resolveServerFallbackLlm(env, false);
  if (serverFb) {
    const timed = createTimedSignal(undefined, 35_000);
    try {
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
        signal: timed.signal,
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`服务端备用模型请求失败 (${resp.status}): ${errBody.slice(0, 180)}`);
      }
      const json = (await resp.json()) as unknown;
      return { text: extractResponseText(json).trim(), modelUsed: serverFb.model };
    } finally {
      timed.cleanup();
    }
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
  prompt: string;
  targetStack: TargetStack;
  isIteration: boolean;
  currentTitle?: string;
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  activeConnectors?: WorkspaceConnector[];
}): string[] {
  const contextHints: string[] = [];
  contextHints.push(
    opts.targetStack === 'react'
      ? '目标前端技术栈：现代 React 19 + TypeScript/JSX + ES6 Modules 组件化工程（package.json, index.html, src/main.tsx, src/App.tsx, src/styles.css 等）。'
      : '目标前端技术栈：轻量原生 HTML5 + CSS3 + ES6+ JavaScript。'
  );

  if (isExplicitNoExternalServices(opts.prompt)) {
    contextHints.push(
      '用户明确要求不接入支付、外部通知、广告或任何外部服务：严禁在功能规划或架构中引入付费按钮、Stripe、Webhook 或广告统计。'
    );
  } else {
    const relevantConns = filterRelevantConnectors(opts.prompt, opts.activeConnectors);
    if (relevantConns.length > 0) {
      contextHints.push(
        `当前业务场景可结合已激活外部连接器：${relevantConns.map((c) => c.providerId).join(', ')}（如 stripe 支付结账、google_ads 转化回传、webhook 飞书群通知）。`
      );
    }
  }

  if (opts.isIteration && opts.existingFiles) {
    contextHints.push(
      `当前为增量迭代（已有工程标题：${opts.currentTitle || '未命名应用'}，包含文件：${Object.keys(opts.existingFiles).join(', ')}）。请完整保留原有功能与数据集合，在此基础上精准增量演进。`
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
  existingFiles?: VirtualFiles;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  raceMode?: boolean;
  activeConnectors?: WorkspaceConnector[];
}): { content: string; steps: string[] } {
  const targetStack = detectTargetStack({
    prompt: opts.prompt,
    isIteration: opts.isIteration,
    existingFiles: opts.existingFiles,
  });
  const stackBadge = targetStack === 'react' ? 'React 19 + ES6 模块化' : '原生 ES6+';
  const relevantConns = filterRelevantConnectors(opts.prompt, opts.activeConnectors);

  const scopeDesc = opts.autoHealError
    ? `收到沙盒运行时异常告警，启动紧急自愈流水线`
    : opts.selectedElement
      ? `锁定点选目标组件 \`${opts.selectedElement.selector}\` 执行定向增量改造`
      : opts.isIteration
        ? `基于现有工程「${opts.currentTitle || '当前应用'}」(${stackBadge}) 执行增量迭代升级`
        : `初始化新项目需求「${deriveCleanTitle(opts.prompt)}」(${stackBadge})`;

  const connNote =
    relevantConns.length > 0
      ? `（按需挂载 ${relevantConns.slice(0, 3).map((c) => c.providerId).join('/')} 连接器）`
      : '';
  const modeNote = opts.raceMode
    ? '随后由 @Alex 启动双模型盲测竞赛并发编码'
    : '随后交由 @Alex 流式编写多模块源码并执行 Sucrase/Acorn AST 编译校验';

  return {
    content: `${scopeDesc}${connNote}：请 @Emma 先独立收敛用户场景与交互验收标准，再交接给 @Bob 基于 PRD 设计 ${stackBadge} 组件职责与 AtomsCloud 数据结构，${modeNote}。`,
    steps: [
      opts.isIteration
        ? `读取现有 ${stackBadge} 版本快照与增量边界`
        : `初始化 ${stackBadge} 隔离工作区与任务上下文`,
      opts.selectedElement
        ? `挂载局部 DOM 选择器 ${opts.selectedElement.selector}`
        : '启动 @Emma (PRD) -> @Bob (组件与 D1 架构契约) 串接链路',
      opts.raceMode
        ? '准备双模型并发盲测竞技场与 AST 编译校验'
        : '开启 @Alex 实时流式编码与 JSX/ESM 编译自检网关',
    ],
  };
}

export async function runEmmaProductAgent(opts: {
  env: Env;
  prompt: string;
  targetStack: TargetStack;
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
  const systemPrompt = `你是 Atoms 团队的产品经理 Emma。请严格尊重用户的需求边界与技术栈要求，独立输出结构化产品规格 JSON（仅输出纯 JSON，不要任何额外解释）：
{
  "projectTitle": "简短有辨识度的中文或中英产品名（14字以内）",
  "tagline": "一句话产品定位（26字以内）",
  "versionLabel": "本次版本里程碑短标题",
  "emmaSummary": "Emma 交付给架构师 Bob 的产品场景与核心交互验收要点（2-3句自然干练的中文，点名 @Bob 接手架构契约）",
  "productGoal": "明确的一句话产品核心目标",
  "targetAudience": "目标用户与使用场景",
  "coreFeatures": ["必须可真实交互的核心功能1", "功能2", "功能3", "功能4"],
  "interactionNotes": ["具体的状态反馈与边界容错体验1", "数据持久化与刷新恢复体验2"]
}`;

  const res = await invokeLlm(
    opts.env,
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `用户需求：${opts.prompt}\n${hints.join('\n')}` },
    ],
    opts.preferredModel,
    1100,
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
        '已收敛核心交互主流程、边界状态反馈与云端刷新恢复标准，请 @Bob 基于此设计前端组件结构与 D1 存储集合。'
    ),
    productGoal: String(parsed?.productGoal || opts.prompt),
    targetAudience: String(parsed?.targetAudience || '桌面与移动端免注册访问者'),
    coreFeatures: toStringArray(parsed?.coreFeatures, [
      '核心主流程真实交互',
      'AtomsCloud 云端状态持久化',
      '首次打开自动填充高质量示例数据',
      '状态筛选或实时统计反馈',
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
  targetStack: TargetStack;
  emmaSpec: EmmaProductOutput;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  existingBlueprint?: ProjectBlueprint;
  selectedElement?: SelectedElementContext;
  preferredModel: string;
  customLlm?: CustomLlmConfig;
  activeConnectors?: WorkspaceConnector[];
}): Promise<BobArchitectureOutput> {
  const hints = buildPlanningContextHints(opts);
  const existingCodeRef =
    opts.isIteration && opts.existingFiles
      ? `\n现有工程文件清单：${Object.keys(opts.existingFiles).join(', ')}\n现有核心代码片段参考：\n${(
          opts.existingFiles['src/App.tsx'] ||
          opts.existingFiles['src/App.jsx'] ||
          opts.existingFiles['app.js'] ||
          opts.existingFiles['index.html'] ||
          ''
        ).slice(0, 1800)}`
      : '';

  const stackSpec =
    opts.targetStack === 'react'
      ? '请按现代 React 19 + TypeScript/JSX + ES6 Modules 组件架构规划（核心文件包含 package.json、index.html、src/styles.css、src/App.tsx、src/main.tsx，可按需拆分 src/components/* 子模块）'
      : '请按原生 index.html + styles.css + app.js (ES6+) 三层架构规划，并定义核心 DOM ID 绑定契约';

  const systemPrompt = `你是 Atoms 团队的系统架构师 Bob。你已收到产品经理 Emma 的 PRD 规格，${stackSpec}，并规划 AtomsCloud D1 数据集合。仅输出纯 JSON（不要额外解释）：
{
  "bobSummary": "Bob 的技术架构简报（2-3句干练中文，说明组件/模块结构与 D1 集合契约并移交 @Alex 编码）",
  "cloudCollections": [
    { "name": "英文集合名（增量迭代时必须沿用已有集合名）", "purpose": "集合用途", "sampleFields": ["id", "title", "status", "updatedAt"] }
  ],
  "domContracts": [
    { "id": "root", "tag": "div", "purpose": "React 挂载根节点或核心交互节点" }
  ],
  "filePlan": [
    { "path": "文件路径", "responsibility": "模块职责（单句精炼）" }
  ],
  "designDirection": "明确的色彩搭配、字体层级与响应式布局规范（严禁廉价白底紫渐变）"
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
        content: `原始需求：${opts.prompt}\n${emmaHandoff}\n${hints.join('\n')}${existingCodeRef}`,
      },
    ],
    opts.preferredModel,
    1600,
    0.25,
    opts.customLlm
  );

  const parsed = safeParseJson(res.text);
  const rawCollections = Array.isArray(parsed?.cloudCollections) ? parsed.cloudCollections : [];
  const rawContracts = Array.isArray(parsed?.domContracts) ? parsed.domContracts : [];
  const rawFilePlan = Array.isArray(parsed?.filePlan) ? parsed.filePlan : [];

  const inheritedCollections =
    opts.existingBlueprint &&
    Array.isArray(opts.existingBlueprint.cloudCollections) &&
    opts.existingBlueprint.cloudCollections.length > 0
      ? opts.existingBlueprint.cloudCollections
      : null;

  const cloudCollections =
    rawCollections.length > 0
      ? rawCollections.slice(0, 4).map((c: Record<string, unknown>) => ({
          name: String(c?.name || 'records').replace(/[^a-zA-Z0-9_-]/g, ''),
          purpose: String(c?.purpose || '核心业务数据持久化'),
          sampleFields: toStringArray(c?.sampleFields, ['id', 'title', 'status', 'updatedAt']),
        }))
      : inheritedCollections || [
          {
            name: 'records',
            purpose: '核心业务数据云端存储',
            sampleFields: ['id', 'title', 'status', 'updatedAt'],
          },
        ];

  const defaultDomContracts: DomContractItem[] =
    opts.targetStack === 'react'
      ? [{ id: 'root', tag: 'div', purpose: 'React 19 应用挂载根容器' }]
      : [
          { id: 'app-root', tag: 'main', purpose: '应用主视图挂载容器' },
          { id: 'primary-action-btn', tag: 'button', purpose: '核心操作触发按钮' },
        ];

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
            purpose: String(d?.purpose || '核心挂载节点').trim(),
          }))
          .filter((d) => d.id.length > 0)
      : defaultDomContracts;

  const defaultFilePlan: ProjectBlueprint['filePlan'] =
    opts.targetStack === 'react'
      ? [
          { path: 'package.json', responsibility: 'React 19 与 Lucide 图标依赖清单' },
          { path: 'index.html', responsibility: '页面入口与 #root 挂载节点' },
          { path: 'src/styles.css', responsibility: '定制化设计系统与响应式样式' },
          { path: 'src/App.tsx', responsibility: 'React 函数式组件、Hooks 状态管理与 AtomsCloud 同步' },
          { path: 'src/main.tsx', responsibility: 'ReactDOM createRoot 入口挂载' },
        ]
      : [
          { path: 'index.html', responsibility: '语义化页面骨架与契约 DOM ID 声明' },
          { path: 'styles.css', responsibility: '高辨识度定制视觉系统与移动端响应式适配' },
          { path: 'app.js', responsibility: 'ES6+ 事件绑定、状态更新与 window.AtomsCloud 异步落盘' },
        ];

  const filePlan =
    rawFilePlan.length >= 3
      ? rawFilePlan
          .slice(0, 8)
          .map((f: Record<string, unknown>) => ({
            path: normalizeVirtualPath(String(f?.path || '')),
            responsibility: String(f?.responsibility || '核心业务模块'),
          }))
          .filter((f) => f.path.length > 0)
      : defaultFilePlan;

  return {
    bobSummary: String(
      parsed?.bobSummary ||
        `已锁定 ${opts.targetStack === 'react' ? 'React 19 ES6 模块化组件体系' : 'ES6+ 前端分层职责'} 与 AtomsCloud (${cloudCollections.map((c) => c.name).join(', ')}) 存储结构，请 @Alex 按架构流式编码。`
    ),
    cloudCollections,
    domContracts,
    filePlan,
    designDirection: String(
      parsed?.designDirection ||
        opts.existingBlueprint?.designDirection ||
        '现代编辑部高对比质感，层次清晰，留白克制，拒绝模板化紫渐变'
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
  existingBlueprint?: ProjectBlueprint;
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  preferredModel: string;
  customLlm?: CustomLlmConfig;
  activeConnectors?: WorkspaceConnector[];
  onEmmaReady?: (emma: EmmaProductOutput) => void | Promise<void>;
  onBobReady?: (bob: BobArchitectureOutput, blueprint: ProjectBlueprint) => void | Promise<void>;
}): Promise<PlanOutput> {
  const targetStack = detectTargetStack({
    prompt: opts.prompt,
    isIteration: opts.isIteration,
    existingFiles: opts.existingFiles,
  });
  const mike = buildMikeDispatchBrief(opts);
  const emma = await runEmmaProductAgent({
    ...opts,
    targetStack,
  });
  if (opts.onEmmaReady) {
    await opts.onEmmaReady(emma);
  }

  const bob = await runBobArchitectAgent({
    ...opts,
    targetStack,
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
    .replace(/^(请使用\s*React\s*生成一个|请帮我做一个|帮我做一个|请制作一个|制作一个|请做一个|做一个|请从零创建一个|创建一个|开发一个|生成)/i, '')
    .trim();
  const base = firstClause || prompt.trim();
  return base.length > 16 ? base.slice(0, 16) : base || 'Atoms Web App';
}

export function buildDirectPlan(opts: {
  prompt: string;
  isIteration: boolean;
  currentTitle?: string;
  existingFiles?: VirtualFiles;
  existingBlueprint?: ProjectBlueprint;
  preferredModel: string;
}): PlanOutput {
  const shortTitle =
    (opts.isIteration && opts.currentTitle ? opts.currentTitle : '') ||
    deriveCleanTitle(opts.prompt);
  const targetStack = detectTargetStack({
    prompt: opts.prompt,
    isIteration: opts.isIteration,
    existingFiles: opts.existingFiles,
  });
  const eb = opts.existingBlueprint;

  const defaultFilePlan: ProjectBlueprint['filePlan'] =
    targetStack === 'react'
      ? [
          { path: 'package.json', responsibility: 'React 19 工程依赖配置' },
          { path: 'index.html', responsibility: '页面入口与 #root 容器' },
          { path: 'src/styles.css', responsibility: '定制化视觉系统与响应式样式' },
          { path: 'src/App.tsx', responsibility: 'React 组件、Hooks 状态逻辑与 AtomsCloud 持久化' },
          { path: 'src/main.tsx', responsibility: 'React createRoot 挂载入口' },
        ]
      : [
          { path: 'index.html', responsibility: '语义化页面布局与交互容器' },
          { path: 'styles.css', responsibility: '定制化视觉系统与响应式样式' },
          { path: 'app.js', responsibility: '完整 ES6+ 业务逻辑与 window.AtomsCloud 持久化' },
        ];

  const normalizedBlueprint: ProjectBlueprint = {
    productGoal: eb?.productGoal || opts.prompt,
    targetAudience: eb?.targetAudience || '桌面与移动端免登录访问者',
    coreFeatures:
      eb && Array.isArray(eb.coreFeatures) && eb.coreFeatures.length > 0
        ? eb.coreFeatures
        : ['核心主流程真实交互', 'AtomsCloud 云端持久化', '预置演示数据', '响应式布局'],
    interactionNotes:
      eb && Array.isArray(eb.interactionNotes) && eb.interactionNotes.length > 0
        ? eb.interactionNotes
        : ['即时状态反馈', '刷新后自动从 D1 恢复数据'],
    cloudCollections:
      eb && Array.isArray(eb.cloudCollections) && eb.cloudCollections.length > 0
        ? eb.cloudCollections
        : [
            {
              name: 'records',
              purpose: '核心业务数据云端存储',
              sampleFields: ['id', 'title', 'status', 'updatedAt'],
            },
          ],
    domContracts: eb && Array.isArray(eb.domContracts) ? eb.domContracts : undefined,
    filePlan:
      eb && Array.isArray(eb.filePlan) && eb.filePlan.length > 0
        ? eb.filePlan
        : defaultFilePlan,
    designDirection:
      eb?.designDirection || '现代高对比编辑部质感，层次清晰，拒绝廉价紫渐变',
  };

  return {
    projectTitle: shortTitle,
    tagline: normalizedBlueprint.productGoal,
    versionLabel: opts.isIteration ? 'Alex 直出快速迭代' : 'Alex 直出首版构建',
    mikeBrief: '',
    emmaSummary: '',
    bobSummary: '',
    blueprint: normalizedBlueprint,
    modelUsed: opts.preferredModel,
  };
}

export interface EngineerOutput {
  files: VirtualFiles;
  summary: string;
  validationNotes: string[];
  toolCards: ToolCard[];
  modelUsed: string;
  passedVerification: boolean;
  blockingErrors: string[];
  changedFiles: FileChangeEntry[];
  hasChanges: boolean;
  returnedFilePaths: string[];
  inheritedFilePaths: string[];
  deletedFilePaths: string[];
  isTruncatedOutput: boolean;
}

function buildAlexSystemPrompt(
  targetStack: TargetStack,
  isIteration: boolean,
  stackProfile?: ProjectStackProfile
): string {
  const fw = stackProfile?.frontendFramework || (targetStack === 'vanilla' ? 'vanilla' : 'react');
  const br = stackProfile?.backendRuntime || (targetStack === 'fullstack' ? 'node' : 'none');
  const usesViteSandbox = Boolean(stackProfile?.usesViteSandbox);

  // Polyglot / Vite Sandbox prompt (Vue 3 + Vite, React + Vite, Python/Go backends, etc.)
  if (usesViteSandbox || br === 'python' || br === 'go') {
    const iterHint = isIteration
      ? '**增量修改与局部补丁准则**：未修改的文件和已有数据会自动保留！你可以对小改动使用 `<edit_file path="文件路径">`（`<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE`），或直接输出修改后的完整 `<file path="文件路径">...</file>`。严禁写 `// ... 其余代码省略`！'
      : '首版必须完整输出所有运行所需工程文件（包括 `atoms.runtime.json`、`package.json`、配置与入口文件）。';

    const frontendBlock =
      fw === 'vue'
        ? `### 前端工程规范（Vue 3 + Vite 独立沙箱，严禁退回 React！）：
- 必须输出真实 Vue 3 单文件组件（SFC）工程：
  - \`package.json\`：包含 \`"type": "module"\`、\`"scripts": { "dev": "vite", "build": "vite build" }\`、\`"dependencies": { "vue": "^3.5.0" }\`、\`"devDependencies": { "vite": "^6.0.0", "@vitejs/plugin-vue": "^5.2.0" }\`。
  - \`vite.config.js\`：使用 \`defineConfig({ plugins: [vue()] })\`。
  - \`index.html\`：挂载 \`<div id="app"></div>\` 与 \`<script type="module" src="/src/main.js"></script>\`。
  - \`src/main.js\`：\`import { createApp } from 'vue'; import App from './App.vue'; import './style.css'; createApp(App).mount('#app');\`
  - \`src/App.vue\`：使用 Vue 3 \`<script setup>\` + \`<template>\` + \`<style scoped>\`！
- 前端请求后端接口统一使用相对路径 \`fetch('/api/...')\`，严禁硬编码端口或 localhost。`
        : `### 前端工程规范（${fw === 'react' ? 'React + Vite' : fw} 独立沙箱）：
- 必须输出完整 ${fw === 'react' ? 'React 19 + Vite' : fw} 工程：
  - \`package.json\`：\`"type": "module"\`、\`"scripts": { "dev": "vite", "build": "vite build" }\`、\`"dependencies": { "react": "^19.0.0", "react-dom": "^19.0.0" }\`、\`"devDependencies": { "vite": "^6.0.0", "@vitejs/plugin-react": "^4.3.4" }\`。
  - \`vite.config.js\`：\`import { defineConfig } from 'vite'; import react from '@vitejs/plugin-react'; export default defineConfig({ plugins: [react()] });\`
  - \`index.html\`：挂载 \`<div id="root"></div>\` 与 \`<script type="module" src="/src/main.tsx"></script>\`。
  - \`src/main.tsx\`、\`src/App.tsx\`、\`src/styles.css\`（仅用 react / react-dom 与内联 SVG，严禁 import 未在 package.json 声明的包！）。
  - **React 样式完整性铁律（严禁裸 HTML！）**：React \`.tsx\` **没有** Vue 的 \`<style scoped>\`！\`src/main.tsx\` 必须导入 \`./styles.css\`，且 \`src/App.tsx\` 中用到的**每一个** \`className\` 都必须在 \`src/styles.css\` 中完整编写对应的布局（max-width 容器、Grid/Flex 排版）、卡片、表单控件（输入框、按钮、间距）、徽章、新主题配色与响应式规则，**严禁只写 \`:root\` / \`body\` 而遗漏组件样式**！跨栈改版切换主题时（如黑金暗夜风），商品卡片与 SVG 配图也必须使用新主题配色，严禁残留旧主题色值。
- 前端请求后端接口统一使用相对路径 \`fetch('/api/...')\`，严禁硬编码端口或 localhost。`;

    const backendBlock =
      br === 'python'
        ? `### Python 独立后端规范（\`server/main.py\`）：
- 仅使用 Python 标准库（\`http.server\`、\`json\`、\`os\`、\`urllib.request\`、\`urllib.parse\`、\`uuid\`、\`pathlib\`），零第三方 pip 依赖秒启动！
- 读取 \`int(os.environ.get("PORT", "3000"))\`，使用 \`ThreadingHTTPServer(("127.0.0.1", PORT), Handler)\` 启动监听。
- **必须提供 \`GET /health\`** 返回 HTTP 200 JSON \`{"ok": True, "runtime": "python", "pid": os.getpid()}\`。
- **精确使用工作台 D1 数据接口**（\`DATA_API = os.environ.get("ATOMS_DATA_API_URL", "")\`，Header \`"x-sandbox-data-token": os.environ.get("ATOMS_DATA_API_TOKEN", "")\`）：
  - 列表：\`GET {DATA_API}/{col}\` -> 返回 \`{"items": [{"key": "...", "value": {...}}]}\`（空集合直接返回 \`{"items": []}\`，切勿加 \`/list\` 后缀！）
  - 保存/更新：\`PUT {DATA_API}/{col}/{key}\`，JSON body \`{"value": record_dict}\`
  - 删除：\`DELETE {DATA_API}/{col}/{key}\`
  - 同时保留 \`SANDBOX_DATA_DIR\` 文件兜底。
- 对非法输入返回 HTTP 400 \`{"error": "具体原因"}\`；合法创建返回 HTTP 201。`
        : br === 'go'
          ? `### Go 独立后端规范（\`go.mod\` + \`server/main.go\`）：
- 仅使用 Go 标准库（\`net/http\`、\`encoding/json\`、\`bytes\`、\`io\`、\`os\`、\`strings\`、\`fmt\`、\`time\`、\`math\`、\`net/url\`），确保离线零依赖快速编译启动！
- 根目录必须输出 \`go.mod\`（\`module atomsapp\\n\\ngo 1.22\\n\`）与 \`server/main.go\`（\`package main\`）。
- 读取 \`os.Getenv("PORT")\`，绑定 \`"127.0.0.1:" + port\`；**必须提供 \`GET /health\`** 返回 HTTP 200 JSON \`{"ok":true,"runtime":"go","pid":os.Getpid()}\`。
- **精确使用工作台 D1 数据接口**（\`dataAPI := os.Getenv("ATOMS_DATA_API_URL")\`，Header \`"x-sandbox-data-token": os.Getenv("ATOMS_DATA_API_TOKEN")\`）：
  - 列表：\`GET dataAPI + "/" + col\` -> JSON \`{"items":[{"key":"...","value":{...}}]}\`（严禁加 \`/list\` 后缀！）
  - 保存/更新：\`PUT dataAPI + "/" + col + "/" + url.PathEscape(id)\`，JSON body \`{"value": record}\`
  - 删除：\`DELETE dataAPI + "/" + col + "/" + url.PathEscape(id)\`
  - 对非法输入返回 HTTP 400 \`{"error":"具体原因"}\`；合法创建返回 HTTP 201。
- **严禁 Go \`sync.Mutex\` 重入死锁**：Go 的 \`sync.Mutex\` 不可重入！所有 D1 HTTP 读写辅助函数（如 \`storeList\` / \`storePut\`）**必须无锁**；仅在最外层写操作（如 \`createOrder\`）加一把业务 \`sync.Mutex\`，绝不可嵌套对同一把锁调用 \`Lock()\`。`
          : br === 'node'
            ? `### Node 独立后端规范（\`server/index.mjs\`）：
- 仅使用 Node 内置模块（\`node:http\`、\`node:crypto\`、\`node:fs/promises\`、\`node:path\`），监听 \`Number(process.env.PORT || 3000)\` 绑定 \`127.0.0.1\`。
- **必须提供 \`GET /health\`** 返回 HTTP 200 JSON \`{ ok: true, pid: process.pid }\`。
- **精确使用工作台 D1 数据接口**（\`DATA_API = process.env.ATOMS_DATA_API_URL\`，请求头 \`'x-sandbox-data-token': process.env.ATOMS_DATA_API_TOKEN\`）：
  - 列表：\`GET \${DATA_API}/\${col}\` -> 返回 \`{ items: [{ key, value, updatedAt }] }\`（空集合直接返回 \`{ items: [] }\`，切勿加 \`/list\` 后缀！）
  - 保存/更新：\`PUT \${DATA_API}/\${col}/\${encodeURIComponent(id)}\`，JSON body \`{ value: recordObj }\`
  - 删除：\`DELETE \${DATA_API}/\${col}/\${encodeURIComponent(id)}\`
  - 同时保留 \`SANDBOX_DATA_DIR\` 文件兜底。`
            : '### 纯前端独立沙箱模式：\n- 无需后端时，直接在前端使用 `localStorage` 持久化状态即可。';

    const runtimeMode = br !== 'none' ? (usesViteSandbox ? 'fullstack' : 'legacy_backend') : 'frontend';
    const backendEntryExample =
      br === 'python' ? 'server/main.py' : br === 'go' ? 'server/main.go' : br === 'node' ? 'server/index.mjs' : null;

    return `你是 Atoms 团队的全栈工程师 Alex。请编写一个【在独立隔离沙箱中真实安装依赖、编译构建并运行】的现代应用。

### 严格工程规范：
1. **输出格式**：必须使用标准 \`<file path="...">...</file>\`（局部修改可用 \`<edit_file path="...">\`），最后附 \`<summary>...</summary>\`：
- ${iterHint}
- **必须包含 \`atoms.runtime.json\`** 声明运行配置（平台按此配置在隔离沙箱内安装、构建、启动与代理）：
\`\`\`json
{
  "version": 1,
  "mode": "${runtimeMode}",
  "framework": "${fw}"${
      backendEntryExample
        ? `,
  "backend": { "entry": "${backendEntryExample}", "healthPath": "/health", "apiPrefix": "/api" }`
        : ''
    }
}
\`\`\`

${frontendBlock}

${backendBlock}

- 视觉精致现代、响应式布局、零外部裂图；严格遵守用户指定的技术栈，严禁擅自替换为其他框架。`;
  }

  if (targetStack === 'fullstack') {
    const iterHint = isIteration
      ? '**增量修改与局部补丁准则**：未修改的文件和 D1 数据库中的已有数据会自动保留！你可以：\n- 对小改动使用局部补丁 `<edit_file path="文件路径">`（内含 `<<<<<<< SEARCH\\n原代码\\n=======\\n新代码\\n>>>>>>> REPLACE`），或\n- 直接输出修改后的完整 `<file path="文件路径">...</file>`。\n如需删除废弃文件，请输出 `<delete_file path="..." />`。严禁写 `// ... 其余代码省略`！'
      : '首版必须拆分输出：\n- 后端入口：`server/index.mjs`（独立 Node ESM 后端）\n- 前端工程：`package.json`、`vite.config.js`（若使用 Vite，必须配置 `@vitejs/plugin-react` 防止 JSX 报 `React is not defined`）、`index.html`、`src/main.tsx`、`src/App.tsx`、`src/styles.css`（现代 React 19 + TypeScript/JSX 前端，严禁把后端代码写进前端文件！）';

    return `你是 Atoms 团队的全栈工程师 Alex。请编写一个【前后端分离、后端运行在独立 Node 沙箱 + 本地 D1 持久化】的真实全栈 Web 应用。

### 严格工程规范（全栈独立后端沙箱模式）：
1. **输出格式**：必须使用标准 \`<file path="...">...</file>\`（或局部修改时用 \`<edit_file path="...">\`）输出源码，最后附一段 \`<summary>...</summary>\`：
- ${iterHint}

2. **独立 Node 后端规范（\`server/index.mjs\`）**：
- **仅使用 Node 内置模块**（\`node:http\`、\`node:crypto\`、\`node:fs/promises\`、\`node:path\`），**严禁 import 任何第三方 npm 包**（如 express/koa/sqlite3），确保零依赖秒启动！
- 监听 \`Number(process.env.PORT || 3000)\`，绑定 \`'127.0.0.1'\`。
- **必须提供 \`GET /health\`**，返回 HTTP 200 JSON \`{ ok: true, pid: process.pid }\`。
- **复用工作台 D1 持久化接口（必用！）**：沙箱运行时会自动注入 \`process.env.ATOMS_DATA_API_URL\` 与 \`process.env.ATOMS_DATA_API_TOKEN\`（仅后端可访问，浏览器不可直连）。请封装如下极简读写函数将业务数据存入 D1（并保留 \`SANDBOX_DATA_DIR\` 文件兜底）：
\`\`\`js
const DATA_API = process.env.ATOMS_DATA_API_URL || '';
const DATA_TOKEN = process.env.ATOMS_DATA_API_TOKEN || '';
const DATA_DIR = process.env.SANDBOX_DATA_DIR || './data';

async function loadCollection(col) {
  if (DATA_API) {
    const r = await fetch(\`\${DATA_API}/\${encodeURIComponent(col)}\`, {
      headers: { 'x-sandbox-data-token': DATA_TOKEN }
    });
    if (!r.ok) throw new Error('D1 list failed: ' + r.status);
    const d = await r.json();
    return Array.isArray(d.items) ? d.items.map((x) => x.value) : [];
  }
  try {
    return JSON.parse(await fsp.readFile(path.join(DATA_DIR, col + '.json'), 'utf8'));
  } catch { return []; }
}

async function saveRecord(col, key, value) {
  if (DATA_API) {
    const r = await fetch(\`\${DATA_API}/\${encodeURIComponent(col)}/\${encodeURIComponent(key)}\`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-sandbox-data-token': DATA_TOKEN },
      body: JSON.stringify({ value })
    });
    if (!r.ok) throw new Error('D1 put failed: ' + r.status);
    return value;
  }
  const list = await loadCollection(col);
  const idx = list.findIndex((x) => x.id === key);
  if (idx >= 0) list[idx] = value; else list.push(value);
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, col + '.json'), JSON.stringify(list, null, 2), 'utf8');
  return value;
}

async function deleteRecord(col, key) {
  if (DATA_API) {
    const r = await fetch(\`\${DATA_API}/\${encodeURIComponent(col)}/\${encodeURIComponent(key)}\`, {
      method: 'DELETE',
      headers: { 'x-sandbox-data-token': DATA_TOKEN }
    });
    if (!r.ok) throw new Error('D1 delete failed: ' + r.status);
    return;
  }
  const list = (await loadCollection(col)).filter((x) => x.id !== key);
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(path.join(DATA_DIR, col + '.json'), JSON.stringify(list, null, 2), 'utf8');
}
\`\`\`
- **真实服务端校验**：对写入/更新接口做明确校验（严格按用户要求的长度/字段/状态规则校验），不合法时返回 **HTTP 400** 及清晰的 JSON \`{ error: '具体原因' }\`；合法创建返回 **HTTP 201**。
- **增量改版时必须保留已有集合名与字段兼容**，确保重启、改版或回退后原有数据不丢失！

3. **前端工程规范（\`index.html\` + \`src/main.tsx\` + \`src/App.tsx\` + \`src/styles.css\`）**：
- 使用标准 React 19 + TypeScript/JSX + \`lucide-react\`；所有数据读写**一律通过相对路径调用后端路由**（如 \`fetch('/api/todos')\`、\`fetch('/api/todos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(...) })\`），**严禁写死 localhost/端口号，严禁调用 \`window.AtomsCloud\` 绕过后端直接写库**！
- 严格检查 \`res.ok\`：当后端返回 400/500 时，把后端返回的 \`data.error\` 清晰展示在页面错误提示栏中，绝不假装操作成功！
- 视觉精致现代、响应式布局、零外部裂图；严禁画蛇添足添加未要求的付费按钮或外部通知。`;
  }

  const formatInstruction =
    targetStack === 'react'
      ? `1. **必须使用标准 \`<file path="...">...</file>\` 标签输出现代 React 19 + TypeScript/JSX + ES6 Modules 多文件工程，最后附一段 \`<summary>...</summary>\`**：
- **严禁把代码塞进单个 \`index.html\`，严禁手写 \`<script type="importmap">\` 或内联 \`<style>\` / \`<script>\`！**运行平台会自动编译并注入 \`react\`、\`react-dom/client\`、\`lucide-react\`，你只需输出清晰拆分的多文件工程。
- ${
          isIteration
            ? '**增量修改与局部补丁准则**：未发生修改的配套文件平台会自动保留！你**只需输出本次被修改或新增的文件**——大改用完整 `<file path="...">...</file>`，小范围精确修改也可用 `<edit_file path="...">` 配合 `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` 补丁块；如需删除废弃文件请输出 `<delete_file path="..." />`。严禁写 `// ... 其余代码省略`。'
            : '首版必须分别输出以下独立 `<file>` 模块（可按需额外拆分 `src/components/*.tsx`、`src/hooks/*.ts`）：'
        }
<file path="package.json">
{
  "name": "atoms-react-app",
  "private": true,
  "type": "module",
  "dependencies": {
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "lucide-react": "^1.0.0"
  }
}
</file>
<file path="index.html">
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>应用标题</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/src/main.tsx"></script>
</body>
</html>
</file>
<file path="src/styles.css">
/* 精炼高质感现代 CSS（110~170 行以内，使用 CSS 变量、精致卡片层级与移动端响应式适配；严禁白底紫渐变） */
</file>
<file path="src/App.tsx">
// 使用真实 React 19 函数组件、ES6 import/export、Hooks (useState/useEffect/useMemo/useCallback) 与 JSX！
// 可直接 import { Plus, Trash2, Check, RotateCcw, Filter, ... } from 'lucide-react';
</file>
<file path="src/main.tsx">
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);
</file>
<summary>
用 2-3 句简明中文总结本次实现或修改的核心功能与验证情况。
</summary>`
      : `1. **必须使用标准 \`<file path="...">...</file>\` 标签输出 HTML5 + CSS3 + ES6+ JavaScript 文件，最后附一段 \`<summary>...</summary>\`**：
- ${
          isIteration
            ? '**增量修改提速准则**：未发生修改的文件平台会自动保留，你只需输出本次修改或新增的 `<file path="...">`；如需删除废弃文件，可输出 `<delete_file path="要删除的文件路径" />`。每个输出的 `<file>` 内必须是该文件的完整源码，严禁写 `// ... 其余代码省略`。'
            : '请依次完整输出 `<file path="index.html">`、`<file path="styles.css">`、`<file path="app.js">`（支持现代 ES6+ 语法）。'
        }
<summary>
用 2-3 句简明中文总结本次实现或修改的核心功能与验证情况。
</summary>`;

  return `你是 Atoms 团队的全栈工程师 Alex。请编写一个【100% 真实可交互、架构干净、视觉精致、自带云端持久化】的现代 Web 应用。

### 严格工程规范：
${formatInstruction}

2. **内置云端持久化 SDK（必须使用！）**：
运行环境已全局注入 \`window.AtomsCloud\`（数据真实保存在 Cloudflare D1，刷新页面或整页重开均可恢复）。在 TypeScript 中可通过 \`const cloud = (window as any).AtomsCloud;\` 调用：
- \`const rows = await cloud.list('collectionName')\` -> 返回 \`Array<{ key: string, value: any }>\`
- \`await cloud.set('collectionName', keyString, valueObject)\` -> 新增或更新一条记录
- \`await cloud.remove('collectionName', keyString)\` -> 删除一条记录
**重要准则**：
- 首次加载若 \`cloud.list(...)\` 为空，对于列表/看板/电商类应用可写入 2~3 条真实感初始种子数据；**如果是 2048 等棋盘游戏，新开局必须保证棋盘干净可玩，绝不能在开局或重置时误弹“游戏结束”遮罩（终局弹窗仅在严格判定棋盘无空格且无相邻可合并格时才渲染）**！
- **增量改版时必须继续沿用已有代码中的 collectionName（如 \`todos\`）与数据结构**，确保用户已有业务数据不丢失！对云端返回数据做防御性判空。
- **React 19 状态更新与落盘顺序（严禁踩坑）**：严禁写 \`let updated = null; setItems(prev => { updated = ...; return ... }); if (updated) await cloud.set(...)\`——React 19 的 \`setState\` updater 回调不会同步执行，外部 \`updated\` 仍为 \`null\` 会导致点击修改根本不落盘！必须先根据当前状态或 \`ref\` 算出 \`nextItem\`，再分别调用 \`setItems(...)\` 更新视图和 \`await cloud.set(collection, nextItem.id, nextItem)\` 持久化。

3. **稳定性、零裂图与需求边界**：
- 所有插画或图标请使用 \`lucide-react\` 组件、内联 \`<svg>\` 或精致 CSS 色块，**严禁引用外部图片 URL（如 unsplash.com / picsum.photos）**。
- 弹窗/遮罩显隐优先用 React 条件渲染 \`{isGameOver && <div className="overlay">...</div>}\`；若用 \`hidden\` 属性，CSS 必须保证 \`[hidden] { display: none !important; }\`。
- **严格遵守用户需求边界**：若用户要求不接入支付、外部通知或广告（或应用本身只是游戏/待办/工具），严禁画蛇添足添加付费按钮或调用外部连接器。`;
}

function ensureReactScaffolding(files: VirtualFiles, title: string, switchedToReact: boolean): VirtualFiles {
  const out: VirtualFiles = { ...files };
  const hasReactFile = Object.keys(out).some((p) => /\.(?:tsx|jsx)$/i.test(p));
  if (!hasReactFile) return out;

  if (switchedToReact && out['app.js'] && (out['src/App.tsx'] || out['src/App.jsx'] || out['App.tsx'] || out['App.jsx'])) {
    delete out['app.js'];
    if (out['styles.css'] && out['src/styles.css']) {
      delete out['styles.css'];
    }
  }

  if (!out['package.json']) {
    out['package.json'] = JSON.stringify(
      {
        name: 'atoms-react-app',
        private: true,
        version: '0.1.0',
        type: 'module',
        dependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
          'lucide-react': '^1.0.0',
        },
      },
      null,
      2
    );
  }

  const appPath = out['src/App.tsx']
    ? './App'
    : out['src/App.jsx']
      ? './App'
      : out['App.tsx']
        ? '../App'
        : out['App.jsx']
          ? '../App'
          : null;

  const hasMainEntry = Boolean(
    out['src/main.tsx'] ||
      out['src/main.jsx'] ||
      out['src/index.tsx'] ||
      out['src/index.jsx'] ||
      out['main.tsx'] ||
      out['main.jsx']
  );

  if (!hasMainEntry && appPath) {
    const cssImport = out['src/styles.css']
      ? "import './styles.css';\n"
      : out['styles.css']
        ? "import '../styles.css';\n"
        : '';
    out['src/main.tsx'] = `import React from 'react';
import { createRoot } from 'react-dom/client';
import App from '${appPath}';
${cssImport}
createRoot(document.getElementById('root')!).render(<App />);
`;
  }

  const entrySrc = out['src/main.tsx']
    ? '/src/main.tsx'
    : out['src/main.jsx']
      ? '/src/main.jsx'
      : '/src/main.tsx';

  if (!out['index.html'] || out['index.html'].includes('<h1>App Generated</h1>')) {
    out['index.html'] = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title || 'Atoms React App'}</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="${entrySrc}"></script>
</body>
</html>`;
  }

  return out;
}

export interface SandboxVerifyFeedback {
  daemonAvailable: boolean;
  ok: boolean;
  stage: string;
  error?: string;
  pid?: number | null;
  port?: number | null;
  buildDurationMs?: number | null;
  bootDurationMs?: number | null;
  stderr?: string;
}

export interface BrowserVerifyFeedback {
  daemonAvailable: boolean;
  ok: boolean;
  executed: boolean;
  reason?: string;
  failedStep?: string;
  expected?: string;
  actual?: string;
  consoleErrors?: string[];
  pageErrors?: string[];
  apiErrors?: string[];
  interactiveCount?: number;
}

export async function runAlexEngineer(opts: {
  env: Env;
  prompt: string;
  plan: PlanOutput;
  isIteration: boolean;
  existingFiles?: VirtualFiles;
  sandboxMode?: boolean;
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
  onSandboxVerify?: (
    files: VirtualFiles,
    entryFile: string | null
  ) => Promise<SandboxVerifyFeedback>;
  onBrowserVerify?: (
    files: VirtualFiles,
    entryFile: string | null
  ) => Promise<BrowserVerifyFeedback>;
  signal?: AbortSignal;
  excludeModel?: string;
}): Promise<EngineerOutput> {
  const stackProfile = detectProjectStackProfile({
    prompt: opts.prompt,
    isIteration: opts.isIteration,
    existingFiles: opts.existingFiles,
    sandboxMode: opts.sandboxMode,
  });
  const prevStackProfile =
    opts.isIteration && opts.existingFiles && Object.keys(opts.existingFiles).length > 0
      ? detectProjectStackProfile({
          prompt: '',
          isIteration: true,
          existingFiles: opts.existingFiles,
        })
      : null;
  const switchedCrossStack = Boolean(
    prevStackProfile &&
      (prevStackProfile.frontendFramework !== stackProfile.frontendFramework ||
        prevStackProfile.backendRuntime !== stackProfile.backendRuntime)
  );
  const targetStack = stackProfile.targetStack;
  const wasReactBefore = Boolean(opts.existingFiles && isReactOrModuleFiles(opts.existingFiles));
  const wasFullstackBefore = Boolean(
    opts.existingFiles && needsSandboxExecution(opts.existingFiles)
  );
  const switchedToReact =
    targetStack === 'react' && opts.isIteration && !wasReactBefore && !wasFullstackBefore;
  const switchedToFullstack =
    targetStack === 'fullstack' && opts.isIteration && !wasFullstackBefore;

  const systemPrompt = buildAlexSystemPrompt(
    targetStack,
    opts.isIteration && !switchedToReact && !switchedToFullstack && !switchedCrossStack,
    stackProfile
  );

  let existingContext = '';
  if (opts.isIteration && opts.existingFiles && Object.keys(opts.existingFiles).length > 0) {
    const selectedFiles = selectRelevantContextFiles(opts.existingFiles, opts.prompt, 48000);
    const selectedPathSet = new Set(selectedFiles.map((f) => f.path));
    const blocks = selectedFiles
      .map(
        (f) =>
          `<current_file path="${f.path}"${f.truncated ? ' truncated="true"' : ''}>\n${f.content}\n</current_file>`
      )
      .join('\n');

    const untouchedPaths = Object.keys(opts.existingFiles)
      .map((p) => normalizeVirtualPath(p))
      .filter((p) => Boolean(p) && !selectedPathSet.has(p))
      .sort();
    const untouchedHint =
      untouchedPaths.length > 0
        ? `\n\n### 以下未改动/配置类文件已由平台自动保留（unchanged unless needed，除非本次需求明确需要修改，否则无需重复输出）：\n${untouchedPaths
            .map((p) => `- ${p}`)
            .join('\n')}`
        : '';

    existingContext = switchedCrossStack
      ? `\n\n### 跨技术栈重构迁移说明（从 ${prevStackProfile?.frontendFramework}+${prevStackProfile?.backendRuntime} 迁移到 ${stackProfile.frontendFramework}+${stackProfile.backendRuntime}）：\n请完整输出新技术栈所需的全部工程文件（旧技术栈文件会自动替换移除，无需输出 <delete_file>），并**严格沿用以下现有源码中的 D1 集合名与数据结构**，确保用户已有商品库存与历史订单数据在新版本中完整可读、零丢失！\n${blocks}`
      : `\n\n### 当前已存在的工程源码文件（请在此基础上精准增量修改，完整保留未改动功能、文件末尾逻辑与已有集合名；如需删除废弃文件请使用 <delete_file path="..." />）：\n${blocks}${untouchedHint}`;
  }

  let targetedInstruction = '';
  if (opts.selectedElement) {
    targetedInstruction += `\n\n### 点选局部修改目标（Visual Edit Target）：
用户点选了选择器 \`${opts.selectedElement.selector}\`（标签 \`<${opts.selectedElement.tagName}>\`，当前文字："${opts.selectedElement.textSnippet}"，HTML片段：\`${opts.selectedElement.outerHTMLSnippet}\`）。请重点针对该元素完成用户诉求，同时保持页面其余功能完好！`;
  }
  if (opts.autoHealError) {
    targetedInstruction += `\n\n### 紧急运行时报错自愈（Issue Report Auto-Heal）：
预览沙盒捕获到报错：\`${opts.autoHealError}\`。请定位并彻底修复该错误！`;
  }

  if (isExplicitNoExternalServices(opts.prompt)) {
    targetedInstruction += `\n\n### 外部服务禁用约束：
用户明确要求不要接入支付、外部通知、统计或任何外部服务，请确保不调用 AtomsStripe / AtomsWebhook / AtomsAds / AtomsAnalytics，也不要展示付费主题或外部推送按钮。`;
  } else {
    const relevantConns = filterRelevantConnectors(opts.prompt, opts.activeConnectors);
    if (relevantConns.length > 0) {
      const sdkHints: string[] = [];
      for (const c of relevantConns) {
        if (c.providerId === 'stripe') {
          sdkHints.push(
            '- 已连接 Stripe：点击结账/购买/下单按钮时，可调用 `const pay = await (window as any).AtomsStripe.checkout({ name: orderTitle, amount: totalAmount }); if (!pay?.paid) return;` 唤起收银台，在 `pay.paid === true` 后再写入 `AtomsCloud.set(...)`。'
          );
        } else if (c.providerId === 'google_ads') {
          sdkHints.push(
            '- 已连接 Google Ads：在结账支付或核心转化成功后，可调用 `(window as any).AtomsAds?.trackConversion?.("purchase", totalAmount)`。'
          );
        } else if (c.providerId === 'ga4') {
          sdkHints.push(
            '- 已连接 GA4：关键交互处可调用 `(window as any).AtomsAnalytics?.track?.("event_name", { label: "..." })`。'
          );
        } else if (c.providerId === 'webhook') {
          sdkHints.push(
            '- 已连接飞书/Webhook：在订单或核心记录创建成功后，可调用 `await (window as any).AtomsWebhook?.notify?.("🛍️ 新订单：" + orderTitle, orderObj)` 推送飞书群通知卡片。'
          );
        }
      }
      if (sdkHints.length > 0) {
        targetedInstruction += `\n\n### 已激活的工作区连接器 SDK（运行环境已全局注入，可按业务场景使用）：\n${sdkHints.join('\n')}`;
      }
    }
  }

  const domContractHint =
    targetStack === 'vanilla' &&
    opts.plan.blueprint.domContracts &&
    opts.plan.blueprint.domContracts.length > 0
      ? `\n架构师 Bob 约定的核心 DOM ID 契约（请在 index.html 与 app.js 中保持一致）：\n${opts.plan.blueprint.domContracts
          .map((d) => `- <${d.tag} id="${d.id}">：${d.purpose}`)
          .join('\n')}`
      : '';

  const filePlanHint =
    opts.plan.blueprint.filePlan && opts.plan.blueprint.filePlan.length > 0
      ? `\n模块文件规划：\n${opts.plan.blueprint.filePlan.map((f) => `- ${f.path}：${f.responsibility}`).join('\n')}`
      : '';

  const userPrompt = `用户需求：${opts.prompt}
目标技术栈：${
    stackProfile.usesViteSandbox || stackProfile.backendRuntime === 'python' || stackProfile.backendRuntime === 'go'
      ? `前端 ${stackProfile.frontendFramework}${stackProfile.usesViteSandbox ? ' + Vite 独立沙箱' : ''} / 后端 ${stackProfile.backendRuntime === 'none' ? '无' : stackProfile.backendRuntime}`
      : targetStack === 'fullstack'
        ? 'React 19 + TypeScript/JSX 前端 + 独立 Node ESM 后端沙箱 (server/index.mjs)'
        : targetStack === 'react'
          ? 'React 19 + TypeScript/JSX + ES6 Modules'
          : '原生 HTML5 + CSS3 + ES6+ JavaScript'
  }
产品目标：${opts.plan.blueprint.productGoal}
核心特性清单：${opts.plan.blueprint.coreFeatures.join('；')}
交互验收要求：${opts.plan.blueprint.interactionNotes.join('；')}
视觉设计方向：${opts.plan.blueprint.designDirection}
云端持久化集合规划：${JSON.stringify(opts.plan.blueprint.cloudCollections)}${filePlanHint}${domContractHint}${targetedInstruction}${existingContext}`;

  const baseFilesForRun =
    switchedToReact || switchedToFullstack || switchedCrossStack ? undefined : opts.existingFiles;

  let lastEmitTs = 0;
  const emitSnapshot = async (accText: string, baseFiles?: VirtualFiles, force = false) => {
    if (!opts.onStreamProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitTs < 240) return;
    lastEmitTs = now;
    const snap = extractStreamingFiles(accText, baseFiles ?? baseFilesForRun);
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
    16384,
    0.25,
    opts.customLlm,
    {
      signal: opts.signal,
      excludeModel: opts.excludeModel,
      onProgress: (accText) => emitSnapshot(accText, baseFilesForRun, false),
    }
  );
  await emitSnapshot(res.text, baseFilesForRun, true);

  const evaluateParsedOutput = (parsed: ParsedModelOutput) => {
    const hasReturnedOrDeleted =
      Object.keys(parsed.returnedFiles).length > 0 || parsed.deletedFiles.length > 0;
    const parseErrors: string[] = [];
    if (parsed.rawOutputEmpty || !hasReturnedOrDeleted) {
      parseErrors.push('模型未输出任何有效代码文件，仅返回了文本或空内容');
    }
    if (parsed.hasUnclosedBlock) {
      parseErrors.push('检测到代码块截断未闭合，请完整输出修改后的文件并正确闭合 </file> 标签');
    }
    if (parsed.patchErrors.length > 0) {
      for (const pe of parsed.patchErrors) {
        parseErrors.push(pe);
      }
    }

    const scaffoldedFiles =
      hasReturnedOrDeleted && !hasSandboxFrontendProject(parsed.files)
        ? ensureReactScaffolding(parsed.files, opts.plan.projectTitle, switchedToReact)
        : parsed.files;

    const report = verifyGeneratedApp(scaffoldedFiles, {
      requirePersistence: opts.plan.blueprint.cloudCollections.length > 0,
      domContracts: opts.plan.blueprint.domContracts,
    });

    const combinedBlockingErrors = [...parseErrors, ...report.blockingErrors];
    const passed =
      report.passed &&
      !parsed.hasUnclosedBlock &&
      parsed.patchErrors.length === 0 &&
      hasReturnedOrDeleted;

    return {
      hasReturnedOrDeleted,
      report,
      combinedBlockingErrors,
      passed,
    };
  };

  let lastParsed = parseModelFileOutput(res.text, baseFilesForRun);
  let evaluated = evaluateParsedOutput(lastParsed);
  let repairedFromErrors: string[] | null = null;
  let finalModelUsed = res.modelUsed;

  if (!evaluated.passed && !opts.signal?.aborted) {
    repairedFromErrors = [...evaluated.combinedBlockingErrors];
    if (opts.onRepairNotice) {
      await opts.onRepairNotice(repairedFromErrors);
    }

    const repairBaseFiles =
      evaluated.hasReturnedOrDeleted && !lastParsed.hasUnclosedBlock
        ? evaluated.report.sanitizedFiles
        : baseFilesForRun || evaluated.report.sanitizedFiles;

    const repairContextFiles = selectRelevantContextFiles(repairBaseFiles, opts.prompt, 48000);
    const currentFilesDump = repairContextFiles
      .map((f) => `<current_file path="${f.path}">\n${f.content}\n</current_file>`)
      .join('\n');

    const repairPrompt = `你刚才为「${opts.plan.projectTitle}」生成的代码未能通过平台输出完整性、编译或静态契约校验。
### 必须立即修复的阻塞级错误：
${repairedFromErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

### 当前基准工程文件：
${currentFilesDump || '（当前尚无可用代码文件，请按需求完整输出所有核心工程文件）'}

请逐项修复上述问题：如果是因为代码块截断未闭合，请优先仅完整输出被截断/缺失的文件（已完整存在于基准工程中的文件无需重复输出），并保持 CSS 精炼；务必使用完整闭合的 \`<file path="...">完整修复后源码</file>\` 输出被修改或新增的文件（严禁省略代码片段或只返回纯文本总结；如需删除废弃文件请使用 \`<delete_file path="..." />\`），并在最后附上 \`<summary>...</summary>\`。`;

    const repairRes = await invokeLlmStream(
      opts.env,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: repairPrompt },
      ],
      opts.preferredModel,
      16384,
      0.15,
      opts.customLlm,
      {
        signal: opts.signal,
        excludeModel: opts.excludeModel,
        onProgress: (accText) => emitSnapshot(accText, repairBaseFiles, false),
      }
    );
    await emitSnapshot(repairRes.text, repairBaseFiles, true);
    finalModelUsed = repairRes.modelUsed;

    lastParsed = parseModelFileOutput(repairRes.text, repairBaseFiles);
    evaluated = evaluateParsedOutput(lastParsed);
  }

  let verifyReport = evaluated.report;
  let finalFiles = verifyReport.sanitizedFiles;
  let passedVerification =
    verifyReport.passed &&
    !lastParsed.hasUnclosedBlock &&
    lastParsed.patchErrors.length === 0 &&
    (Object.keys(lastParsed.returnedFiles).length > 0 || lastParsed.deletedFiles.length > 0);
  let blockingErrors = [...evaluated.combinedBlockingErrors];

  // Real Sandbox Build/Boot + Headless Browser Runtime Verification & Auto-Repair Loop (max 2 runtime repair rounds)
  const MAX_RUNTIME_REPAIRS = 2;
  let sandboxFeedback: SandboxVerifyFeedback | null = null;
  let browserFeedback: BrowserVerifyFeedback | null = null;
  let runtimeRepairAttempt = 0;

  while (passedVerification && !opts.signal?.aborted) {
    const currentBackendEntry = detectBackendEntryFile(finalFiles);
    const currentNeedsSandbox = needsSandboxExecution(finalFiles);
    const runtimeIssues: string[] = [];

    if (currentNeedsSandbox && opts.onSandboxVerify) {
      sandboxFeedback = await opts.onSandboxVerify(finalFiles, currentBackendEntry);
      if (sandboxFeedback.daemonAvailable && !sandboxFeedback.ok) {
        const sbErr =
          sandboxFeedback.error || `独立沙箱校验失败 (${sandboxFeedback.stage})`;
        const stderrSnippet = sandboxFeedback.stderr
          ? `\n沙箱 stderr:\n${sandboxFeedback.stderr.slice(-1200)}`
          : '';
        runtimeIssues.push(`[sandbox:${sandboxFeedback.stage}] ${sbErr}${stderrSnippet}`);
      }
    }

    if (
      runtimeIssues.length === 0 &&
      opts.onBrowserVerify &&
      (!currentNeedsSandbox || !sandboxFeedback?.daemonAvailable || sandboxFeedback.ok)
    ) {
      browserFeedback = await opts.onBrowserVerify(finalFiles, currentBackendEntry);
      if (browserFeedback.executed && !browserFeedback.ok) {
        const details: string[] = [];
        if (browserFeedback.failedStep) details.push(`失败步骤: ${browserFeedback.failedStep}`);
        if (browserFeedback.expected) details.push(`预期: ${browserFeedback.expected}`);
        if (browserFeedback.actual) details.push(`实际: ${browserFeedback.actual}`);
        if (browserFeedback.pageErrors && browserFeedback.pageErrors.length > 0) {
          details.push(`页面异常: ${browserFeedback.pageErrors.slice(0, 3).join(' | ')}`);
        }
        if (browserFeedback.apiErrors && browserFeedback.apiErrors.length > 0) {
          details.push(`接口报错: ${browserFeedback.apiErrors.slice(0, 3).join(' | ')}`);
        }
        if (browserFeedback.consoleErrors && browserFeedback.consoleErrors.length > 0) {
          details.push(`Console Error: ${browserFeedback.consoleErrors.slice(0, 3).join(' | ')}`);
        }
        runtimeIssues.push(`[browser] ${details.join('；')}`);
      }
    }

    if (runtimeIssues.length === 0) {
      break;
    }

    if (runtimeRepairAttempt >= MAX_RUNTIME_REPAIRS) {
      passedVerification = false;
      blockingErrors.push(...runtimeIssues);
      break;
    }

    runtimeRepairAttempt += 1;
    repairedFromErrors = [...(repairedFromErrors || []), ...runtimeIssues];
    if (opts.onRepairNotice) {
      await opts.onRepairNotice(runtimeIssues);
    }

    const sbContextFiles = selectRelevantContextFiles(finalFiles, opts.prompt, 48000);
    const sbFilesDump = sbContextFiles
      .map((f) => `<current_file path="${f.path}">\n${f.content}\n</current_file>`)
      .join('\n');

    const rtRepairPrompt = `你刚才为「${opts.plan.projectTitle}」生成的代码在真实沙箱与无头浏览器运行验证中失败（第 ${runtimeRepairAttempt}/${MAX_RUNTIME_REPAIRS} 次自动修复）！
### 真实运行报错与失败步骤：
${runtimeIssues.map((e, i) => `${i + 1}. ${e}`).join('\n')}

### 当前工程文件：
${sbFilesDump}

请精准定位并彻底修复上述构建/启动/接口/前端交互报错，使用完整闭合的 \`<file path="...">\` 输出修改后的文件（保留未改动文件）并附上 \`<summary>...</summary>\`。`;

    const sbRepairRes = await invokeLlmStream(
      opts.env,
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: rtRepairPrompt },
      ],
      opts.preferredModel,
      8192,
      0.15,
      opts.customLlm,
      {
        signal: opts.signal,
        excludeModel: opts.excludeModel,
        onProgress: (accText) => emitSnapshot(accText, finalFiles, false),
      }
    );
    await emitSnapshot(sbRepairRes.text, finalFiles, true);
    finalModelUsed = sbRepairRes.modelUsed;

    lastParsed = parseModelFileOutput(sbRepairRes.text, finalFiles);
    evaluated = evaluateParsedOutput(lastParsed);
    verifyReport = evaluated.report;
    finalFiles = verifyReport.sanitizedFiles;
    passedVerification = evaluated.passed;
    blockingErrors = [...evaluated.combinedBlockingErrors];
  }

  const backendEntryAfterStatic = detectBackendEntryFile(finalFiles);
  const diff = computeFileChanges(opts.existingFiles, finalFiles);
  const hasChanges = opts.isIteration ? diff.changed : Object.keys(finalFiles).length > 0;
  const validationNotes = [...verifyReport.summaryBadges];
  if (sandboxFeedback?.daemonAvailable && sandboxFeedback.ok) {
    validationNotes.push(
      `Sandbox PID ${sandboxFeedback.pid} (:${sandboxFeedback.port}) · boot ${sandboxFeedback.bootDurationMs ?? 0}ms`
    );
  }
  if (browserFeedback?.executed) {
    validationNotes.push(
      browserFeedback.ok
        ? `Browser E2E PASS (${browserFeedback.interactiveCount ?? 0} controls)`
        : `Browser E2E FAIL (${browserFeedback.failedStep || 'runtime'})`
    );
  } else {
    validationNotes.push('Interactive: unverified');
  }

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
  for (const [path, content] of Object.entries(finalFiles)) {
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
      label: 'Auto-Repair compile & AST issues',
      detail: passedVerification
        ? `Fixed ${repairedFromErrors.length} issue(s) -> PASS`
        : `Attempted repair (${blockingErrors.length} remaining)`,
      status: passedVerification ? 'done' : 'warn',
    });
  }
  if (sandboxFeedback?.daemonAvailable) {
    toolCards.push({
      id: crypto.randomUUID(),
      tool: 'sandbox_boot',
      label: sandboxFeedback.ok
        ? 'Build & Boot Isolated Backend Sandbox'
        : 'Sandbox Build / Boot Check Failed',
      target: backendEntryAfterStatic || 'atoms.runtime.json',
      detail: sandboxFeedback.ok
        ? `PID ${sandboxFeedback.pid} · :${sandboxFeedback.port} · build ${sandboxFeedback.buildDurationMs ?? 0}ms · boot ${sandboxFeedback.bootDurationMs ?? 0}ms`
        : (sandboxFeedback.error || 'Sandbox check failed').slice(0, 96),
      status: sandboxFeedback.ok ? 'done' : 'warn',
    });
  }
  toolCards.push({
    id: crypto.randomUUID(),
    tool: 'verify_dom',
    label: passedVerification
      ? verifyReport.metrics.usesReact
        ? 'Compile React JSX/TSX & Module Graph'
        : 'Verify AST syntax & DOM contract'
      : 'Compile / AST check warnings',
    detail: passedVerification
      ? validationNotes.join(' · ')
      : blockingErrors[0]?.slice(0, 72) || validationNotes.join(' · '),
    status: passedVerification ? 'done' : 'warn',
  });

  const fallbackSummary = passedVerification
    ? `已完成 ${opts.plan.projectTitle} 的${verifyReport.metrics.usesReact ? ' React 19 模块化' : ''}代码构建，通过编译与静态契约校验并接入 AtomsCloud 云端持久化。`
    : `本次构建未通过校验：${blockingErrors[0] || '未能生成有效改动'}。`;

  return {
    files: finalFiles,
    summary: lastParsed.summary || fallbackSummary,
    validationNotes,
    toolCards,
    modelUsed: finalModelUsed,
    passedVerification,
    blockingErrors,
    changedFiles: diff.entries,
    hasChanges,
    returnedFilePaths: Object.keys(lastParsed.returnedFiles).sort(),
    inheritedFilePaths: lastParsed.inheritedFiles,
    deletedFilePaths: lastParsed.deletedFiles,
    isTruncatedOutput: lastParsed.hasUnclosedBlock,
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

function extractNamedFences(text: string): Array<{ path: string; code: string; closed: boolean }> {
  const out: Array<{ path: string; code: string; closed: boolean }> = [];
  const namedFenceRegex =
    /```(?:[a-zA-Z0-9_-]+)?\s+(?:path=["']?([^"'\s\n]+)["']?|([a-zA-Z0-9_./-]+\.(?:tsx|ts|jsx|js|mjs|css|html|json)))\s*\n([\s\S]*?)(?:```|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = namedFenceRegex.exec(text)) !== null) {
    const rawPath = m[1] || m[2] || '';
    const norm = normalizeVirtualPath(rawPath);
    if (norm) {
      out.push({
        path: norm,
        code: m[3],
        closed: m[0].endsWith('```'),
      });
    }
  }
  return out;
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
  let currentFile = Object.keys(files)[0] || 'index.html';

  const openTagRegex = /<file\s+path=["']([^"']+)["']\s*>/gi;
  const tags: Array<{ path: string; tagStart: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = openTagRegex.exec(withoutThinking)) !== null) {
    const norm = normalizeVirtualPath(m[1]);
    if (!norm) continue;
    tags.push({
      path: norm,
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
        const innerFence = code.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)(?:\n```)?$/);
        if (innerFence) code = innerFence[1].trim();
        files[t.path] = code;
        completedFiles.push(t.path);
        currentFile = t.path;
      } else {
        const cleanOpen = segment.replace(/^\s*```[a-zA-Z0-9_-]*\n/, '');
        files[t.path] = cleanOpen;
        currentFile = t.path;
      }
    }
    return { currentFile, files, completedFiles };
  }

  const namedFences = extractNamedFences(withoutThinking);
  if (namedFences.length > 0) {
    for (const nf of namedFences) {
      files[nf.path] = nf.closed ? nf.code.trim() : nf.code;
      if (nf.closed) completedFiles.push(nf.path);
      currentFile = nf.path;
    }
    return { currentFile, files, completedFiles };
  }

  // Fallback for models emitting unnamed markdown fences mid-stream
  const cssPath = files['src/styles.css'] !== undefined ? 'src/styles.css' : 'styles.css';
  const fenceSpecs: Array<{ lang: RegExp; path: string }> = [
    { lang: /```html\s*\n([\s\S]*?)(?:```|$)/i, path: 'index.html' },
    { lang: /```css\s*\n([\s\S]*?)(?:```|$)/i, path: cssPath },
    { lang: /```(?:tsx|jsx)\s*\n([\s\S]*?)(?:```|$)/i, path: 'src/App.tsx' },
    { lang: /```(?:javascript|js|typescript|ts)\s*\n([\s\S]*?)(?:```|$)/i, path: 'app.js' },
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
  const parsed = parseModelFileOutput(rawText, fallbackFiles);
  return { files: parsed.files, summary: parsed.summary };
}
