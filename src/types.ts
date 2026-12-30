export type AgentId = 'mike' | 'emma' | 'bob' | 'alex';

export interface AgentProfile {
  id: AgentId;
  name: string;
  role: string;
  roleCn: string;
  accent: string;
  badge: string;
}

export const AGENTS: Record<AgentId, AgentProfile> = {
  mike: {
    id: 'mike',
    name: 'Mike',
    role: 'Team Leader',
    roleCn: '团队负责人',
    accent: '#4267FF',
    badge: 'TL',
  },
  emma: {
    id: 'emma',
    name: 'Emma',
    role: 'Product Manager',
    roleCn: '产品经理',
    accent: '#E11D48',
    badge: 'PM',
  },
  bob: {
    id: 'bob',
    name: 'Bob',
    role: 'System Architect',
    roleCn: '系统架构师',
    accent: '#0284C7',
    badge: 'AR',
  },
  alex: {
    id: 'alex',
    name: 'Alex',
    role: 'Full-Stack Engineer',
    roleCn: '全栈工程师',
    accent: '#059669',
    badge: 'FE',
  },
};

export interface SelectedElementContext {
  selector: string;
  tagName: string;
  textSnippet: string;
  outerHTMLSnippet: string;
}

export interface ToolCard {
  id: string;
  tool:
    | 'read_file'
    | 'write_file'
    | 'plan_prd'
    | 'design_schema'
    | 'verify_dom'
    | 'cloud_bind'
    | 'auto_repair'
    | 'sandbox_boot';
  label: string;
  target?: string;
  detail?: string;
  status: 'running' | 'done' | 'warn';
}

export interface DomContractItem {
  id: string;
  tag: string;
  purpose: string;
}

export interface ProjectBlueprint {
  productGoal: string;
  targetAudience: string;
  coreFeatures: string[];
  interactionNotes: string[];
  cloudCollections: Array<{
    name: string;
    purpose: string;
    sampleFields: string[];
  }>;
  domContracts?: DomContractItem[];
  filePlan: Array<{
    path: string;
    responsibility: string;
  }>;
  designDirection: string;
}

export interface RaceCandidate {
  slot: 'A' | 'B';
  versionId: string;
  versionNum: number;
  label: string;
  summary: string;
  modelUsed: string;
  durationMs: number;
}

export interface MessageMeta {
  steps?: string[];
  toolCards?: ToolCard[];
  briefTo?: AgentId[];
  selectedElement?: SelectedElementContext;
  autoHealError?: string;
  teamMode?: boolean;
  raceMode?: boolean;
  raceId?: string;
  raceCandidates?: RaceCandidate[];
  raceWinnerSlot?: 'A' | 'B';
  interrupted?: boolean;
  versionId?: string;
  versionNum?: number;
  versionLabel?: string;
  blueprint?: ProjectBlueprint;
  modelUsed?: string;
  durationMs?: number;
}

export interface ChatMessage {
  id: string;
  projectId: string;
  seq: number;
  role: 'user' | 'agent';
  agentId?: AgentId;
  content: string;
  meta: MessageMeta;
  createdAt: string;
}

export type VirtualFiles = Record<string, string>;

export type BuildRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'no_change'
  | 'draft_saved'
  | 'stopped';

export interface FileChangeEntry {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  beforeLines: number;
  afterLines: number;
}

export interface VerificationTierStatus {
  compile: 'pass' | 'fail' | 'unverified';
  boot: 'pass' | 'fail' | 'unverified';
  interactive: 'pass' | 'fail' | 'unverified';
  backend?: 'pass' | 'fail' | 'unverified';
  details: string[];
}

export interface SandboxLogEntry {
  ts: string;
  stream: string;
  text: string;
  bytes: number;
}

export interface SandboxMetrics {
  id: string;
  projectId: string;
  state: string;
  pid: number | null;
  lastPid?: number | null;
  port: number | null;
  url: string | null;
  frontendPid?: number | null;
  frontendPort?: number | null;
  frontendUrl?: string | null;
  entryFile?: string | null;
  memoryLimitMb: number;
  rssLimitMb?: number;
  diskLimitMb?: number;
  isolationMode?: string;
  createdAt: number;
  createdAtIso: string;
  installDurationMs?: number | null;
  buildDurationMs: number | null;
  bootDurationMs: number | null;
  frontendBootDurationMs?: number | null;
  restartDurationMs: number | null;
  cleanupMs: number | null;
  buildRuns: number;
  restartCount: number;
  lastRssMb?: number | null;
  lastDiskMb?: number | null;
}

export interface SandboxPreviewSession {
  mode: 'sandbox_origin' | 'worker_preview';
  previewUrl: string;
  previewOrigin?: string | null;
  expiresAt?: number | null;
  instanceId?: string | null;
  versionId?: string | null;
  runId?: string | null;
  framework?: string | null;
  runtimeMode?: string | null;
}

export interface SandboxStatusSnapshot {
  daemonAvailable: boolean;
  hasBackendFiles: boolean;
  hasSandboxProject?: boolean;
  entryFile: string | null;
  exists: boolean;
  projectId: string;
  sandboxId?: string;
  state: string;
  pid: number | null;
  port: number | null;
  url: string | null;
  frontendPid?: number | null;
  frontendPort?: number | null;
  frontendUrl?: string | null;
  previewOrigin?: string | null;
  previewPort?: number | null;
  mode?: string | null;
  framework?: string | null;
  backendRuntime?: string | null;
  versionId: string | null;
  lastSyncedAt: string | null;
  lastBuild: {
    ok: boolean;
    stage: string;
    mode?: string;
    framework?: string;
    installDurationMs?: number | null;
    installCacheHit?: boolean;
    buildDurationMs: number | null;
    bootDurationMs: number | null;
    healthStatus?: number;
    rootStatus?: number;
    at: string;
  } | null;
  lastError: string | null;
  metrics: SandboxMetrics | null;
  logs: {
    entries: SandboxLogEntry[];
    totalBytes?: number;
    maxBytes?: number;
    droppedEntries?: number;
  };
}

export interface BuildRunRecord {
  id: string;
  projectId: string;
  workspaceId: string;
  idempotencyKey?: string | null;
  baseVersionId: string | null;
  prompt: string;
  teamMode: boolean;
  raceMode: boolean;
  stage: string;
  status: BuildRunStatus;
  errorMessage?: string | null;
  resultVersionId?: string | null;
  draftFiles?: VirtualFiles | null;
  diagnostics?: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectVersion {
  id: string;
  projectId: string;
  versionNum: number;
  label: string;
  summary: string;
  blueprint: ProjectBlueprint;
  files: VirtualFiles;
  dataScope?: string;
  isDraft?: boolean;
  createdAt: string;
}

export interface ProjectSummary {
  id: string;
  workspaceId: string;
  title: string;
  tagline: string;
  status: 'building' | 'ready' | 'error';
  activeVersionId: string | null;
  publishedSlug: string | null;
  publishedVersionId: string | null;
  modelId: string;
  isFeatured: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDetail {
  project: ProjectSummary;
  versions: ProjectVersion[];
  messages: ChatMessage[];
  cloudRecordCount: number;
}

export interface CloudRecord {
  collection: string;
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface CustomLlmConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export type StreamEvent =
  | { type: 'run_started'; runId: string; userMessage: ChatMessage; baseVersionId?: string | null }
  | { type: 'agent_stage'; agentId: AgentId; statusText: string; steps?: string[]; toolCard?: ToolCard }
  | { type: 'message_committed'; message: ChatMessage }
  | {
      type: 'code_stream';
      slot?: 'A' | 'B';
      currentFile: string;
      files: VirtualFiles;
      charsGenerated: number;
    }
  | { type: 'file_progress'; path: string; bytes: number }
  | { type: 'version_created'; version: ProjectVersion; project: ProjectSummary; changedFiles?: FileChangeEntry[] }
  | {
      type: 'race_ready';
      raceId: string;
      messageId: string;
      candidates: [RaceCandidate, RaceCandidate];
      versions: [ProjectVersion, ProjectVersion];
      project: ProjectSummary;
    }
  | { type: 'run_no_change'; runId: string; reason: string; diagnostics?: string[] }
  | { type: 'draft_saved'; runId: string; reason: string; draftFiles: VirtualFiles; diagnostics: string[] }
  | { type: 'run_completed'; runId?: string; projectId: string; versionId: string }
  | { type: 'run_error'; runId?: string; error: string };

export const AVAILABLE_MODELS = [
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    label: 'Qwen 2.5 Coder 32B',
    badge: '默认主力 · 代码专精',
    provider: 'Atoms Cloud Router (Workers AI)',
  },
  {
    id: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    label: 'DeepSeek V4.1 Flash',
    badge: '高速推理 · 552B MoE',
    provider: 'Atoms Cloud Router (Workers AI)',
  },
  {
    id: '@cf/zai-org/glm-5.3',
    label: 'GLM-5.3 Agentic',
    badge: '旗舰智能体 · 深度生成',
    provider: 'Atoms Cloud Router (Workers AI)',
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    label: 'Llama 3.3 70B FP8',
    badge: '高稳态通用',
    provider: 'Atoms Cloud Router (Workers AI)',
  },
] as const;

export type ConnectorId =
  | 'github'
  | 'supabase'
  | 'stripe'
  | 'ga4'
  | 'gsc'
  | 'google_ads'
  | 'webhook';

export interface ConnectorFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
  helper?: string;
}

export interface ConnectorSpec {
  id: ConnectorId;
  name: string;
  category: 'code' | 'backend' | 'payments' | 'growth' | 'workflow';
  description: string;
  runtimeEffect: string;
  accent: string;
  fields: ConnectorFieldSpec[];
}

export interface WorkspaceConnector {
  providerId: ConnectorId;
  enabled: boolean;
  config: Record<string, string>;
  updatedAt: string;
}

export interface ConnectorExecutionLog {
  id: string;
  workspaceId: string;
  providerId: ConnectorId;
  event: string;
  status: 'success' | 'error';
  httpStatus: number;
  durationMs: number;
  target: string;
  projectId?: string;
  projectTitle?: string;
  summary: string;
  feishuCard?: {
    title: string;
    template?: string;
    markdown: string;
    signed?: boolean;
  };
  requestPayload?: unknown;
  responsePayload?: unknown;
  createdAt: string;
}

export const CONNECTOR_SPECS: ConnectorSpec[] = [
  {
    id: 'github',
    name: 'GitHub',
    category: 'code',
    description: '连接 GitHub 仓库或个人令牌，支持连通性校验并将当前生成的多文件源码一键推送到 GitHub 仓库。',
    runtimeEffect: '解锁工作台「一键推送代码到 GitHub 仓库」能力',
    accent: '#0C0C0C',
    fields: [
      {
        key: 'repo',
        label: '目标仓库 (owner/repo)',
        placeholder: '例如：abenoharukas/my-atoms-app',
      },
      {
        key: 'token',
        label: 'GitHub Personal Access Token (可选，用于写入推送)',
        placeholder: 'ghp_... 或 github_pat_...',
        secret: true,
        helper: '仅用于向指定仓库提交 index.html / styles.css / app.js',
      },
    ],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'backend',
    description: '连接外部 Supabase 数据库与后端服务，在生成应用中注入 window.AtomsSupabase 客户端并支持一键生成 Postgres 建表 SQL。',
    runtimeEffect: '沙盒注入 window.AtomsSupabase & 自动告知架构师 Bob',
    accent: '#3ECF8E',
    fields: [
      {
        key: 'projectUrl',
        label: 'Supabase Project URL',
        placeholder: 'https://xyzcompany.supabase.co',
      },
      {
        key: 'anonKey',
        label: 'Anon Public Key',
        placeholder: 'eyJhbGciOiJIUzI1NiIsInR5cCI6...',
      },
    ],
  },
  {
    id: 'stripe',
    name: 'Stripe',
    category: 'payments',
    description: '连接 Stripe 以在生成的应用中处理支付结账（支持真实 Payment Link 跳转或内置沙盒收银台弹窗）。',
    runtimeEffect: '注入 window.AtomsStripe.checkout()，Alex 自动为商品/服务接入收款按钮',
    accent: '#635BFF',
    fields: [
      {
        key: 'paymentLink',
        label: 'Stripe Payment Link URL（留空则启用交互式沙盒收银台）',
        placeholder: 'https://buy.stripe.com/test_...',
      },
      {
        key: 'merchantName',
        label: '收款商户显示名称',
        placeholder: '例如：Amber Roastery 琥珀咖啡',
      },
    ],
  },
  {
    id: 'ga4',
    name: 'Google Analytics 4',
    category: 'growth',
    description: '连接 GA4 分析网站流量与用户行为，自动向发布页面注入 gtag.js 与事件上报桥接。',
    runtimeEffect: '发布页自动注入 GA4 Measurement 脚本与 window.AtomsAnalytics.track()',
    accent: '#F9AB00',
    fields: [
      {
        key: 'measurementId',
        label: 'GA4 Measurement ID',
        placeholder: 'G-XXXXXXXXXX',
      },
    ],
  },
  {
    id: 'gsc',
    name: 'Google Search Console',
    category: 'growth',
    description: '连接 GSC 监控搜索表现与索引情况，自动注入站点所有权验证 Meta 标签与 OpenGraph 结构化信息。',
    runtimeEffect: '自动注入 <meta name="google-site-verification"> 与 SEO 元数据',
    accent: '#4285F4',
    fields: [
      {
        key: 'verificationCode',
        label: 'Google Site Verification Meta Content',
        placeholder: '输入 content 属性值，例如：dBw5CvburAxi537...',
      },
    ],
  },
  {
    id: 'google_ads',
    name: 'Google Ads',
    category: 'growth',
    description: '连接 Google Ads 转化跟踪链路，在表单提交或下单完成时回传转化事件并支持联调校验。',
    runtimeEffect: '注入 window.AtomsAds.trackConversion()，支持预览态实时回传校验提示',
    accent: '#34A853',
    fields: [
      {
        key: 'conversionId',
        label: 'Google Ads Conversion ID',
        placeholder: 'AW-123456789',
      },
      {
        key: 'conversionLabel',
        label: 'Conversion Label (可选)',
        placeholder: 'AbC-D_efG-h12_34-567',
      },
    ],
  },
  {
    id: 'webhook',
    name: '飞书群机器人 / Webhook 自动化',
    category: 'workflow',
    description: '连接飞书自定义群机器人或任意 Webhook，在应用发布上线、顾客下单或表单提交时自动推送飞书交互卡片。',
    runtimeEffect: '项目发布与子应用关键事件自动推送飞书卡片 (window.AtomsWebhook.notify)',
    accent: '#00D6B9',
    fields: [
      {
        key: 'webhookUrl',
        label: '飞书机器人或自定义 Webhook 地址',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
        helper: '飞书群右上角「设置 → 群机器人 → 添加自定义机器人」即可复制该地址；也可点击下方「一键使用内置联调接收器」直接测试。',
      },
      {
        key: 'secret',
        label: '飞书签名校验密钥 Secret（如机器人开启了签名校验请填写，未开启留空）',
        placeholder: '例如：SECxxxxxxxxxxxxxxxx',
        secret: true,
      },
    ],
  },
];
