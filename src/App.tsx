import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Compass,
  Copy,
  Cpu,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileCode,
  FolderKanban,
  Gamepad2,
  Globe,
  History,
  Home,
  Layers,
  LayoutGrid,
  Mic,
  Monitor,
  MousePointerClick,
  PanelLeft,
  Plug,
  Plus,
  Presentation,
  RefreshCw,
  Rocket,
  Save,
  Server,
  Settings,
  Smartphone,
  Sparkles,
  Square,
  Tablet,
  Terminal,
  Trash2,
  Trophy,
  Users,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  activateVersion,
  adoptRaceWinner,
  createProject,
  deleteProject,
  exportStandaloneHtml,
  fetchBuildRun,
  fetchCloudRecords,
  fetchConnectorLogs,
  fetchConnectors,
  fetchPreviewSession,
  fetchProjectDetail,
  fetchProjectRuns,
  fetchProjects,
  fetchSandboxStatus,
  getWorkspaceId,
  loadCustomLlm,
  publishProject,
  restartProjectSandboxApi,
  saveCustomLlm,
  saveManualVersion,
  stopProjectRun,
  stopProjectSandboxApi,
  streamAgentRun,
  syncProjectSandbox,
} from './api.ts';
import type {
  AgentId,
  ChatMessage,
  CloudRecord,
  ConnectorExecutionLog,
  CustomLlmConfig,
  ProjectDetail,
  ProjectSummary,
  SandboxPreviewSession,
  SandboxStatusSnapshot,
  SelectedElementContext,
  ToolCard,
  VirtualFiles,
  WorkspaceConnector,
} from './types.ts';
import { AGENTS, AVAILABLE_MODELS } from './types.ts';
import { ConnectorLogStream, ConnectorsModal } from './ConnectorsModal.tsx';

type WorkbenchTab = 'preview' | 'code' | 'blueprint' | 'cloud' | 'sandbox' | 'logs';
type ViewportSize = 'desktop' | 'tablet' | 'mobile';
type HomeSectionTab = 'discover' | 'projects' | 'templates';
type CoverTheme =
  | 'roastery'
  | 'kanban'
  | 'mirabelle'
  | 'windfall'
  | 'ridge'
  | 'pomodoro'
  | 'quote'
  | 'sub';

interface LiveStage {
  agentId: AgentId;
  statusText: string;
  toolCard?: ToolCard;
}

interface LiveCodeStreamState {
  currentFile: string;
  files: VirtualFiles;
  charsA: number;
  charsB: number;
}

function formatModelShort(modelId?: string): string {
  if (!modelId) return 'Atoms Router';
  if (modelId.startsWith('custom:')) return modelId.slice(7);
  if (modelId === 'deepseek-flash') return 'DeepSeek Flash';
  if (modelId === 'deepseek-v4-pro') return 'DeepSeek V4 Pro';
  if (modelId === 'deepseek-chat') return 'DeepSeek Flash';
  if (modelId === 'deepseek-chat#creative') return 'DeepSeek V4 Pro';
  if (modelId === 'deepseek-reasoner') return 'DeepSeek R1';
  const found = AVAILABLE_MODELS.find((m) => m.id === modelId);
  return found ? found.label : modelId.split('/').pop() || modelId;
}

function pickPrimaryCodeFile(files: VirtualFiles): string {
  const preferred = [
    'src/App.tsx',
    'src/App.jsx',
    'App.tsx',
    'App.jsx',
    'index.html',
    'src/main.tsx',
    'app.js',
  ];
  for (const cand of preferred) {
    if (files[cand] !== undefined) return cand;
  }
  return Object.keys(files)[0] || 'index.html';
}

function buildProgressivePreviewHtml(files: VirtualFiles): string {
  const rawHtml = files['index.html'] || '';
  const reactSource =
    files['src/App.tsx'] || files['src/App.jsx'] || files['App.tsx'] || files['App.jsx'] || '';
  let safeHtml = rawHtml
    .replace(/<link\b[^>]*href=["'](?!https?:\/\/)[^"']+\.css["'][^>]*>/gi, '')
    .replace(/<link[^>]+fonts\.(?:googleapis|gstatic)\.com[^>]*>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<script[\s\S]*$/gi, '')
    .replace(/\bclass="([^"]*?)\s+id=([a-zA-Z0-9_-]+)"/gi, 'class="$1" id="$2"');
  const rawCss = files['src/styles.css'] || files['styles.css'] || '';
  const css = rawCss
    .replace(/@import\s+url\([^)]*fonts\.googleapis\.com[^)]*\)\s*;?/gi, '')
    .replace(/<\/?style[^>]*>/gi, '');
  const styleTag = `<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; transition: background-color 0.2s, color 0.2s; }
  [hidden] { display: none !important; }
  ${css}
</style>`;

  if (reactSource && (!safeHtml.trim() || /<div\s+id=["']root["']\s*>\s*<\/div>/i.test(safeHtml))) {
    const lineCount = reactSource.split('\n').length;
    const previewNotice = `<div style="min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;">
      <div style="max-width:440px;width:100%;padding:22px 24px;border-radius:16px;background:rgba(15,20,28,0.88);color:#F3F1EC;border:1px solid rgba(245,158,11,0.35);box-shadow:0 18px 40px rgba(0,0,0,0.22);font-family:system-ui,-apple-system,sans-serif;">
        <div style="font-size:12px;font-weight:700;color:#F59E0B;letter-spacing:0.08em;margin-bottom:6px;">REACT 19 · TSX COMPILING LIVE</div>
        <div style="font-size:15px;font-weight:600;margin-bottom:6px;">正在流式编写并编译 React 组件树 (${lineCount} 行)...</div>
        <div style="font-size:12.5px;color:#94A3B8;line-height:1.5;">样式表已同步就绪，待 JSX 模块闭合后立即通过 Sucrase 编译挂载可交互沙盒。</div>
      </div>
    </div>`;
    safeHtml = safeHtml.trim()
      ? safeHtml.replace(/<div\s+id=["']root["']\s*>\s*<\/div>/i, `<div id="root">${previewNotice}</div>`)
      : previewNotice;
  }

  if (/<html[\s>]/i.test(safeHtml)) {
    if (/<\/head>/i.test(safeHtml)) {
      return safeHtml.replace(/<\/head>/i, () => `${styleTag}\n</head>`);
    }
    return `${styleTag}\n${safeHtml}`;
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${styleTag}
</head>
<body>
${safeHtml}
</body>
</html>`;
}

function renderRichAgentContent(content: string) {
  const parts = content.split(/(@(?:Mike|Emma|Bob|Alex))\b/g);
  return parts.map((part, idx) =>
    /^@(?:Mike|Emma|Bob|Alex)$/.test(part) ? (
      <span key={idx} className="agent-mention-pill">
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    )
  );
}

interface TemplateItem {
  id: string;
  title: string;
  author: string;
  likes: number;
  avatarBg: string;
  theme: CoverTheme;
  desc: string;
  prompt: string;
}

const CURATED_TEMPLATES: TemplateItem[] = [
  {
    id: 'tpl-mirabelle',
    title: '室内色彩工作室',
    author: 'Mirabelle Studio',
    likes: 184,
    avatarBg: '#6D4C7D',
    theme: 'mirabelle',
    desc: '色彩情绪板试色搭配 + 空间墙面预览 + AtomsCloud 云端灵感色卡收藏',
    prompt:
      '做一个法式现代建筑感的「Mirabelle 室内色彩工作室」交互网站：支持点击切换客厅/书房墙面主色与软装撞色搭配、实时预览空间色块效果，并可将喜欢的配色方案保存到 AtomsCloud 云端灵感库（支持新增备注与删除）。',
  },
  {
    id: 'tpl-windfall',
    title: '手工冰淇淋与季节菜单预订',
    author: 'Windfall Gelato',
    likes: 142,
    avatarBg: '#C97A3E',
    theme: 'windfall',
    desc: '奶油杂志感排版 + 当季果味雪葩口味混搭选盒 + 云端自提预约单',
    prompt:
      '做一个温暖奶油杂志排版的「Windfall 手工冰淇淋与雪葩工坊」应用：展示当季限定口味（秋李雪葩、焦糖海盐、开心果），支持顾客自由挑选 3 球装盒组合、填写到店自提时间并提交订单持久化到 AtomsCloud。',
  },
  {
    id: 'tpl-ridge',
    title: '山地越野赛报名与配速计算台',
    author: 'Highday Trail',
    likes: 219,
    avatarBg: '#D97706',
    theme: 'ridge',
    desc: '海拔爬升分段配速推算 + 装备必带核对清单 + 选手报名持久化',
    prompt:
      '做一个琥珀户外海报风格的「山地越野赛配速计算与报名站」：支持切换 25km / 50km 组别、拖动目标完赛时间实时推算各补给站关门配速，内置强制装备勾选清单，并支持提交选手报名记录到 AtomsCloud。',
  },
  {
    id: 'tpl-pomodoro',
    title: '极简番茄钟与每日深度工作复盘台',
    author: 'Atoms Official',
    likes: 268,
    avatarBg: '#4267FF',
    theme: 'pomodoro',
    desc: '25/5 分钟专注计时器 + 任务专注统计 + AtomsCloud 云端每日复盘记录',
    prompt:
      '做一个极简现代风格的「番茄专注与每日复盘工作台」：包含可开始/暂停/重置的 25 分钟专注倒计时、当前专注目标绑定、今日完成番茄数卡片，以及自动持久化到 AtomsCloud 的专注历史清单（支持新增与删除记录）。',
  },
  {
    id: 'tpl-quote',
    title: '自由设计师报价单与里程碑计算器',
    author: 'Lillian Sanders',
    likes: 126,
    avatarBg: '#059669',
    theme: 'quote',
    desc: '交互式服务项勾选 + 实时税费总价试算 + 云端客户报价单归档',
    prompt:
      '做一个给独立设计师用的「项目报价单生成与归档工具」：支持勾选品牌设计、网页开发、动效设计等模块并调节工时滑块，实时算出总报价与首尾款比例，点击保存可将客户报价单持久化到 AtomsCloud 列表并随时查看或删除。',
  },
  {
    id: 'tpl-sub',
    title: '个人订阅账单管家与月度支出看板',
    author: 'Felix Chen',
    likes: 205,
    avatarBg: '#0C0C0C',
    theme: 'sub',
    desc: 'AI / 流媒体 / 云服务月度与年度折算 + 分类占比条形图',
    prompt:
      '做一个清爽浅色卡片风「数字订阅账单管家」Web 应用：支持录入订阅名称、金额、按月或按年计费、分类标签（AI 工具 / 开发云服务 / 影音娱乐），顶部自动折算每月固定总支出与分类占比进度条，数据保存在 AtomsCloud。',
  },
];

const QUICK_SHORTCUTS = [
  {
    label: '幻灯片',
    icon: Presentation,
    prompt:
      '做一个可键盘左右翻页的「AI 产品发布会交互式幻灯片」Web 应用：包含封面、核心痛点、产品架构图、增长数据动态图表与现场观众投票页（投票结果通过 AtomsCloud 实时持久化）。',
  },
  {
    label: '游戏',
    icon: Gamepad2,
    prompt:
      '做一个手感丝滑的「2048 极简数字合成小游戏」：支持方向键与点击操作、步数与最高分实时记录，并支持玩家提交昵称将高分战绩保存到 AtomsCloud 云端排行榜。',
  },
  {
    label: '全栈看板',
    icon: LayoutGrid,
    prompt:
      '做一个支持优先级筛选与状态流转的「产品研发需求看板（待办 / 进行中 / 已上线）」，所有卡片新增、状态推进与删除均通过 AtomsCloud 实时持久化。',
  },
  {
    label: '跨境独立站',
    icon: Sparkles,
    prompt:
      '做一个海外跨境极简服装定制独立站（VALEN STUDIO）：展示设计师亚麻衬衫、重磅廓形卫衣与羊毛风衣（支持 S/M/L 尺码选择、内联 SVG 版型图与购物袋实时算价）；点击结账调用 Stripe 收银台支付、回传 Google Ads 购买转化并推送飞书跨境订单卡片，所有直邮订单持久化到 AtomsCloud。',
  },
];

function parseProjectIdFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/(?:zh\/)?chat\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [showLaunchpad, setShowLaunchpad] = useState<boolean>(
    () => !parseProjectIdFromPath(window.location.pathname)
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => Boolean(parseProjectIdFromPath(window.location.pathname))
  );
  const [foldersExpanded, setFoldersExpanded] = useState<boolean>(true);
  const [recentExpanded, setRecentExpanded] = useState<boolean>(true);

  const [homeTab, setHomeTab] = useState<HomeSectionTab>('discover');
  const [showTemplateModal, setShowTemplateModal] = useState<boolean>(false);
  const [showConnectorBanner, setShowConnectorBanner] = useState<boolean>(true);

  const [selectedModel, setSelectedModel] = useState<string>(AVAILABLE_MODELS[0].id);
  const [customLlm, setCustomLlm] = useState<CustomLlmConfig>(() => loadCustomLlm());
  const [showModelModal, setShowModelModal] = useState<boolean>(false);
  const [showConnectorsModal, setShowConnectorsModal] = useState<boolean>(false);
  const [connectors, setConnectors] = useState<WorkspaceConnector[]>([]);
  const [showPublishModal, setShowPublishModal] = useState<boolean>(false);
  const [publishTargetVersionId, setPublishTargetVersionId] = useState<string | null>(null);
  const [publishTargetVersionLabel, setPublishTargetVersionLabel] = useState<string>('');
  const [publishStaleNotice, setPublishStaleNotice] = useState<string | null>(null);
  const [publishSlugInput, setPublishSlugInput] = useState<string>('');
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);

  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>('preview');
  const [viewport, setViewport] = useState<ViewportSize>('desktop');
  const [inspectMode, setInspectMode] = useState<boolean>(false);
  const [selectedElement, setSelectedElement] = useState<SelectedElementContext | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [previewNonce, setPreviewNonce] = useState<number>(1);

  const [chatInput, setChatInput] = useState<string>('');
  const [launchpadInput, setLaunchpadInput] = useState<string>('');
  const [teamMode, setTeamMode] = useState<boolean>(true);
  const [raceMode, setRaceMode] = useState<boolean>(false);
  const [sandboxMode, setSandboxMode] = useState<boolean>(false);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatusSnapshot | null>(null);
  const [previewSession, setPreviewSession] = useState<SandboxPreviewSession | null>(null);
  const [previewSessionReadyForVersion, setPreviewSessionReadyForVersion] = useState<string | null>(null);
  const expiredRefreshGuardRef = useRef<string | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState<boolean>(false);
  const [isBuilding, setIsBuilding] = useState<boolean>(false);
  const [liveStage, setLiveStage] = useState<LiveStage | null>(null);
  const [liveStream, setLiveStream] = useState<LiveCodeStreamState | null>(null);
  const [streamingSrcDoc, setStreamingSrcDoc] = useState<string | null>(null);
  const [hudCollapsed, setHudCollapsed] = useState<boolean>(false);
  const [peekRaceModels, setPeekRaceModels] = useState<boolean>(false);
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);

  const [activeCodeFile, setActiveCodeFile] = useState<string>('index.html');
  const [draftFiles, setDraftFiles] = useState<VirtualFiles>({});
  const [editorBaseVersionId, setEditorBaseVersionId] = useState<string | null>(null);
  const [isCodeDirty, setIsCodeDirty] = useState<boolean>(false);
  const [isSavingCode, setIsSavingCode] = useState<boolean>(false);
  const [isSwitchingVersion, setIsSwitchingVersion] = useState<boolean>(false);
  const [previewLoadError, setPreviewLoadError] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState<{
    message: string;
    currentActiveVersionId: string | null;
    latestVersionLabel: string | null;
    latestFiles: VirtualFiles | null;
    loadingLatest: boolean;
    copied: boolean;
  } | null>(null);
  const [pendingVersionSwitch, setPendingVersionSwitch] = useState<{
    targetVersionId: string;
    targetLabel: string;
    busy: boolean;
  } | null>(null);

  const [cloudRecords, setCloudRecords] = useState<CloudRecord[]>([]);
  const [connectorLogs, setConnectorLogs] = useState<ConnectorExecutionLog[]>([]);
  const [toastError, setToastError] = useState<string | null>(null);
  const [feishuCardPreview, setFeishuCardPreview] = useState<{ title: string; body: string; time: string } | null>(null);
  const [smokeReport, setSmokeReport] = useState<{
    ok: boolean;
    elementCount: number;
    interactiveCount: number;
    suspiciousInitialOverlay?: boolean;
    tiers?: { compile: string; boot: string; interactive: string; backend?: string };
  } | null>(null);

  const refreshSandboxStatus = useCallback(async (projId?: string | null) => {
    const targetId = projId ?? activeProjectId;
    if (!targetId) return;
    try {
      const snap = await fetchSandboxStatus(targetId);
      setSandboxStatus(snap);
    } catch {
      setSandboxStatus(null);
    }
  }, [activeProjectId]);

  const handleSandboxSync = useCallback(async () => {
    if (!activeProjectId || sandboxBusy) return;
    setSandboxBusy(true);
    try {
      const res = await syncProjectSandbox(activeProjectId);
      if (res.sandbox) {
        setSandboxStatus(res.sandbox);
      } else {
        await refreshSandboxStatus(activeProjectId);
      }
      if (!res.ok) {
        setToastError(res.error || '沙箱构建或启动失败');
      } else {
        setPreviewNonce((n) => n + 1);
      }
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '沙箱同步失败');
    } finally {
      setSandboxBusy(false);
    }
  }, [activeProjectId, sandboxBusy, refreshSandboxStatus]);

  const handleSandboxRestart = useCallback(async () => {
    if (!activeProjectId || sandboxBusy) return;
    setSandboxBusy(true);
    try {
      const res = await restartProjectSandboxApi(activeProjectId);
      await refreshSandboxStatus(activeProjectId);
      if (!res.ok) {
        setToastError(res.error || '重启沙箱失败');
      } else {
        setPreviewNonce((n) => n + 1);
      }
    } finally {
      setSandboxBusy(false);
    }
  }, [activeProjectId, sandboxBusy, refreshSandboxStatus]);

  const handleSandboxStop = useCallback(async () => {
    if (!activeProjectId || sandboxBusy) return;
    setSandboxBusy(true);
    try {
      const res = await stopProjectSandboxApi(activeProjectId);
      await refreshSandboxStatus(activeProjectId);
      if (!res.ok && res.error) {
        setToastError(res.error);
      }
    } finally {
      setSandboxBusy(false);
    }
  }, [activeProjectId, sandboxBusy, refreshSandboxStatus]);

  const refreshConnectorLogs = useCallback(async () => {
    const list = await fetchConnectorLogs().catch(() => []);
    setConnectorLogs(list);
  }, []);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const homeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const discoverRef = useRef<HTMLElement | null>(null);
  const runAbortRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const lastPreviewPaintRef = useRef<number>(0);
  const queuedPromptsRef = useRef<string[]>([]);

  useEffect(() => {
    queuedPromptsRef.current = queuedPrompts;
  }, [queuedPrompts]);

  const userProjects = useMemo(
    () => projects.filter((p) => !p.isFeatured),
    [projects]
  );

  const activeRaceMessage = useMemo(() => {
    if (!detail) return null;
    for (let i = detail.messages.length - 1; i >= 0; i--) {
      const m = detail.messages[i];
      if (m.meta.raceCandidates && m.meta.raceCandidates.length === 2) {
        return m;
      }
    }
    return null;
  }, [detail]);

  const activeVersion = useMemo(() => {
    if (!detail) return null;
    return (
      detail.versions.find((v) => v.id === detail.project.activeVersionId) ||
      detail.versions[0] ||
      null
    );
  }, [detail]);

  const loadProject = useCallback(
    async (projectId: string, openWorkspace = true, pushHistory = true) => {
      try {
        const d = await fetchProjectDetail(projectId);
        setDetail(d);
        setActiveProjectId(projectId);
        setSelectedModel(d.project.modelId || AVAILABLE_MODELS[0].id);
        setPublishSlugInput(d.project.publishedSlug || '');
        setRuntimeError(null);
        setSmokeReport(null);
        setSelectedElement(null);
        setInspectMode(false);
        const ver =
          d.versions.find((v) => v.id === d.project.activeVersionId) || d.versions[0] || null;
        if (ver) {
          setDraftFiles(ver.files);
          setEditorBaseVersionId(ver.id);
          setActiveCodeFile(pickPrimaryCodeFile(ver.files));
          setIsCodeDirty(false);
        } else {
          setDraftFiles({});
          setEditorBaseVersionId(null);
        }
        setSaveConflict(null);
        setPendingVersionSwitch(null);
        setPreviewLoadError(null);
        if (openWorkspace) {
          setShowLaunchpad(false);
          setSidebarCollapsed(true);
          const targetPath = `/zh/chat/${encodeURIComponent(projectId)}`;
          if (pushHistory && window.location.pathname !== targetPath) {
            window.history.pushState({ view: 'chat', projectId }, '', targetPath);
          }
        }
        // T2 Recovery on page reload mid-build: poll until background run finishes
        if (d.project.status === 'building') {
          setIsBuilding(true);
          setLiveStage({
            agentId: 'alex',
            statusText: '检测到后台仍有进行中的构建任务，正在自动同步状态...',
          });
          void (async () => {
            for (let i = 0; i < 36; i++) {
              await new Promise((r) => setTimeout(r, 2500));
              try {
                const polled = await fetchProjectDetail(projectId);
                setDetail(polled);
                if (polled.project.status !== 'building') {
                  const latestVer =
                    polled.versions.find((v) => v.id === polled.project.activeVersionId) ||
                    polled.versions[0] ||
                    null;
                  if (latestVer) {
                    setDraftFiles(latestVer.files);
                    setEditorBaseVersionId(latestVer.id);
                    setActiveCodeFile(pickPrimaryCodeFile(latestVer.files));
                    setIsCodeDirty(false);
                    setSaveConflict(null);
                    setPreviewNonce((n) => n + 1);
                  }
                  setIsBuilding(false);
                  setLiveStage(null);
                  break;
                }
              } catch {}
            }
          })();
        }
      } catch (err) {
        setToastError(err instanceof Error ? err.message : '加载项目失败');
      }
    },
    []
  );

  useEffect(() => {
    (async () => {
      try {
        const [list, connData, initialLogs] = await Promise.all([
          fetchProjects(),
          fetchConnectors().catch(() => ({ specs: [], connectors: [] })),
          fetchConnectorLogs().catch(() => []),
        ]);
        setProjects(list);
        setConnectors(connData.connectors);
        setConnectorLogs(initialLogs);

        const urlProjectId = parseProjectIdFromPath(window.location.pathname);
        const ownList = list.filter((p) => !p.isFeatured);
        if (urlProjectId && list.some((p) => p.id === urlProjectId)) {
          await loadProject(urlProjectId, true, false);
        } else {
          if (urlProjectId) {
            window.history.replaceState({ view: 'dashboard' }, '', '/zh/dashboard');
            setShowLaunchpad(true);
            setSidebarCollapsed(false);
          }
          if (ownList.length > 0) {
            await loadProject(ownList[0].id, false, false);
          }
        }
      } catch (err) {
        setToastError(err instanceof Error ? err.message : '初始化工作台失败');
      }
    })();
  }, [loadProject]);

  // Support browser native Back / Forward buttons (popstate)
  useEffect(() => {
    const onPopState = () => {
      const pid = parseProjectIdFromPath(window.location.pathname);
      if (pid) {
        void loadProject(pid, true, false);
      } else {
        setShowLaunchpad(true);
        setSidebarCollapsed(false);
        setRuntimeError(null);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [loadProject]);

  useEffect(() => {
    function handleMessage(ev: MessageEvent) {
      if (iframeRef.current?.contentWindow && ev.source !== iframeRef.current.contentWindow) {
        return;
      }
      if (
        previewSession?.mode === 'sandbox_origin' &&
        previewSession.previewOrigin &&
        ev.origin !== previewSession.previewOrigin
      ) {
        return;
      }
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (
        typeof data.projectId === 'string' &&
        data.projectId &&
        activeProjectId &&
        data.projectId !== activeProjectId
      ) {
        return;
      }
      if (
        previewSession?.mode === 'sandbox_origin' &&
        previewSession.runId &&
        typeof data.runId === 'string' &&
        data.runId &&
        data.runId !== previewSession.runId
      ) {
        return;
      }
      if (data.type === 'ATOMS_PREVIEW_EXPIRED' && activeProjectId) {
        const key = `${activeProjectId}:${previewSession?.instanceId || ''}:${previewSession?.runId || ''}`;
        if (expiredRefreshGuardRef.current !== key) {
          expiredRefreshGuardRef.current = key;
          setPreviewNonce((n) => n + 1);
        } else {
          setToastError('预览会话已过期，请点击右上角刷新预览重新签发票据');
        }
        return;
      }
      const targetPostOrigin =
        previewSession?.mode === 'sandbox_origin' && previewSession.previewOrigin
          ? previewSession.previewOrigin
          : '*';
      if (data.type === 'ATOMS_ELEMENT_SELECTED' && data.element) {
        setSelectedElement(data.element as SelectedElementContext);
        setInspectMode(false);
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'ATOMS_INSPECT_TOGGLE', enabled: false },
          targetPostOrigin
        );
        composerInputRef.current?.focus();
      } else if (data.type === 'ATOMS_RUNTIME_ERROR' && data.message) {
        setRuntimeError(String(data.message));
      } else if (data.type === 'ATOMS_SMOKE_REPORT') {
        setSmokeReport({
          ok: Boolean(data.ok),
          elementCount: Number(data.elementCount || 0),
          interactiveCount: Number(data.interactiveCount || 0),
          suspiciousInitialOverlay: Boolean(data.suspiciousInitialOverlay),
          tiers: data.tiers as
            | { compile: string; boot: string; interactive: string; backend?: string }
            | undefined,
        });
        if (data.tiers?.backend === 'pass' && activeProjectId) {
          void refreshSandboxStatus(activeProjectId);
        }
      } else if (data.type === 'ATOMS_CLOUD_STATUS' && data.status === 'error') {
        setToastError(`云端保存失败 (${String(data.collection || '')})：${String(data.error || '网络异常')}`);
      } else if (data.type === 'ATOMS_CLOUD_MUTATED' && activeProjectId) {
        fetchCloudRecords(activeProjectId).then((recs) => {
          setCloudRecords(recs);
          setDetail((prev) =>
            prev ? { ...prev, cloudRecordCount: recs.length } : prev
          );
        });
      } else if (data.type === 'ATOMS_CONNECTOR_EVENT') {
        void refreshConnectorLogs();
        if (data.provider === 'webhook') {
          setFeishuCardPreview({
            title: '🔔 飞书群机器人交互卡片已送达',
            body: String(data.message || '收到新业务通知'),
            time: new Date().toLocaleTimeString(),
          });
        }
      }
    }
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [activeProjectId, previewSession, refreshConnectorLogs, refreshSandboxStatus]);

  useEffect(() => {
    let cancelled = false;
    if (workbenchTab === 'cloud' && activeProjectId) {
      fetchCloudRecords(activeProjectId).then((recs) => {
        if (!cancelled) setCloudRecords(recs);
      });
    } else if (workbenchTab === 'sandbox' && activeProjectId) {
      fetchSandboxStatus(activeProjectId)
        .then((snap) => {
          if (!cancelled) setSandboxStatus(snap);
        })
        .catch(() => {
          if (!cancelled) setSandboxStatus(null);
        });
    } else if (workbenchTab === 'logs') {
      fetchConnectorLogs()
        .then((list) => {
          if (!cancelled) setConnectorLogs(list);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [workbenchTab, activeProjectId]);

  useEffect(() => {
    if (!activeProjectId || !detail?.project.activeVersionId) return;
    let cancelled = false;
    const reqVersionId = detail.project.activeVersionId;
    fetchSandboxStatus(activeProjectId)
      .then((snap) => {
        if (!cancelled) setSandboxStatus(snap);
      })
      .catch(() => {
        if (!cancelled) setSandboxStatus(null);
      });
    fetchPreviewSession(activeProjectId, reqVersionId)
      .then((sess) => {
        if (!cancelled) {
          setPreviewSession(sess);
          setPreviewSessionReadyForVersion(reqVersionId);
          expiredRefreshGuardRef.current = null;
          if (!sess.ok) {
            setPreviewLoadError(sess.error || '预览会话初始化失败，请重试加载预览');
          } else {
            setPreviewLoadError(null);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreviewSession(null);
          setPreviewSessionReadyForVersion(reqVersionId);
          setPreviewLoadError(
            err instanceof Error ? err.message : '预览加载失败，请点击重试预览'
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, detail?.project.activeVersionId, previewNonce]);

  useEffect(() => {
    if (!feishuCardPreview) return;
    const timer = window.setTimeout(() => setFeishuCardPreview(null), 6500);
    return () => window.clearTimeout(timer);
  }, [feishuCardPreview]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.length, liveStage]);

  const toggleInspect = () => {
    const next = !inspectMode;
    setInspectMode(next);
    if (workbenchTab !== 'preview') setWorkbenchTab('preview');
    const targetPostOrigin =
      previewSession?.mode === 'sandbox_origin' && previewSession.previewOrigin
        ? previewSession.previewOrigin
        : '*';
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'ATOMS_INSPECT_TOGGLE', enabled: next },
      targetPostOrigin
    );
  };

  const handleStopBuild = useCallback(async () => {
    const targetRunId = activeRunIdRef.current;
    activeRunIdRef.current = null;
    const stopPromise = activeProjectId
      ? stopProjectRun(activeProjectId, targetRunId)
      : Promise.resolve(null);
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setQueuedPrompts([]);
    queuedPromptsRef.current = [];
    setLiveStream(null);
    setStreamingSrcDoc(null);
    setIsBuilding(false);
    setLiveStage(null);
    const stopRes = await stopPromise;
    if (stopRes?.alreadyCompleted) {
      setToastError('该次生成在停止前已完成，已为你保留最新生效版本。');
    }
    if (activeProjectId) {
      await new Promise((r) => setTimeout(r, 380));
      try {
        const refreshed = await fetchProjectDetail(activeProjectId);
        setDetail(refreshed);
        const ver =
          refreshed.versions.find((v) => v.id === refreshed.project.activeVersionId) ||
          refreshed.versions[0] ||
          null;
        if (ver) {
          setDraftFiles(ver.files);
          setEditorBaseVersionId(ver.id);
          setIsCodeDirty(false);
          setSaveConflict(null);
          setPreviewNonce((n) => n + 1);
        }
      } catch {}
    }
  }, [activeProjectId]);

  const handleAdoptRaceWinner = useCallback(
    async (messageId: string, winnerSlot: 'A' | 'B', versionId: string) => {
      if (!activeProjectId) return;
      try {
        const res = await adoptRaceWinner(activeProjectId, {
          messageId,
          winnerSlot,
          versionId,
        });
        setDetail((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            project: res.project,
            messages: res.message
              ? prev.messages.map((m) => (m.id === res.message!.id ? res.message! : m))
              : prev.messages,
          };
        });
        setDraftFiles(res.version.files);
        setEditorBaseVersionId(res.version.id);
        setIsCodeDirty(false);
        setSaveConflict(null);
        setPreviewNonce((n) => n + 1);
      } catch (err) {
        setToastError(err instanceof Error ? err.message : '采纳方案失败');
      }
    },
    [activeProjectId]
  );

  const executeAgentBuild = useCallback(
    async (
      targetProjectId: string,
      promptText: string,
      opts?: {
        element?: SelectedElementContext | null;
        healError?: string;
        overrideTeamMode?: boolean;
        overrideRaceMode?: boolean;
      }
    ) => {
      const useTeam = opts?.overrideTeamMode ?? teamMode;
      const useRace = opts?.overrideRaceMode ?? raceMode;
      let currentPrompt: string | undefined = promptText;
      let currentOpts = opts;

      setIsBuilding(true);

      while (currentPrompt) {
        const abortCtrl = new AbortController();
        runAbortRef.current = abortCtrl;

        setRuntimeError(null);
        setSmokeReport(null);
        setFeishuCardPreview(null);
        setHudCollapsed(false);
        setPeekRaceModels(false);
        setLiveStream(null);
        setStreamingSrcDoc(null);
        lastPreviewPaintRef.current = 0;

        setLiveStage({
          agentId: useTeam ? 'mike' : 'alex',
          statusText: useTeam
            ? 'Mike 正在接手任务并组建多智能体流水线...'
            : '⚡ Alex 直出模式已启动，正在直接流式编写多文件源码...',
        });

        const baselineVerCount = detail?.versions.length ?? 0;
        const baseVerId = detail?.project.activeVersionId ?? null;
        const idempotencyKey = `idem_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        let sawTerminalEvent = false;
        let runSucceeded = false;
        let activeRunId: string | null = null;

        try {
          const streamRes = await streamAgentRun({
            projectId: targetProjectId,
            prompt: currentPrompt,
            modelId: selectedModel,
            teamMode: useTeam,
            raceMode: useRace,
            sandboxMode,
            idempotencyKey,
            baseVersionId: baseVerId,
            selectedElement: currentOpts?.element,
            autoHealError: currentOpts?.healError,
            customLlm,
            signal: abortCtrl.signal,
            onEvent: (ev) => {
              if (ev.type === 'run_started') {
                activeRunId = ev.runId;
                activeRunIdRef.current = ev.runId;
                setDetail((prev) =>
                  prev && prev.project.id === targetProjectId
                    ? { ...prev, messages: [...prev.messages, ev.userMessage] }
                    : prev
                );
              } else if (ev.type === 'agent_stage') {
                setLiveStage({
                  agentId: ev.agentId,
                  statusText: ev.statusText,
                  toolCard: ev.toolCard,
                });
              } else if (ev.type === 'code_stream') {
                setLiveStream((prev) => ({
                  currentFile: ev.slot === 'B' && prev ? prev.currentFile : ev.currentFile,
                  files: ev.slot === 'B' && prev ? prev.files : ev.files,
                  charsA: ev.slot === 'B' ? prev?.charsA || 0 : ev.charsGenerated,
                  charsB: ev.slot === 'B' ? ev.charsGenerated : prev?.charsB || 0,
                }));
                if (ev.slot !== 'B') {
                  setDraftFiles(ev.files);
                  setActiveCodeFile(ev.currentFile);
                  setIsCodeDirty(false);
                  const hasRenderable =
                    (ev.files['index.html'] || '').trim().length > 20 ||
                    (ev.files['src/App.tsx'] || ev.files['src/App.jsx'] || '').trim().length > 20;
                  const now = Date.now();
                  if (hasRenderable && now - lastPreviewPaintRef.current >= 420) {
                    lastPreviewPaintRef.current = now;
                    setStreamingSrcDoc(buildProgressivePreviewHtml(ev.files));
                  }
                }
              } else if (ev.type === 'message_committed') {
                setDetail((prev) => {
                  if (!prev || prev.project.id !== targetProjectId) return prev;
                  const exists = prev.messages.some((m) => m.id === ev.message.id);
                  return exists
                    ? prev
                    : { ...prev, messages: [...prev.messages, ev.message] };
                });
              } else if (ev.type === 'version_created') {
                sawTerminalEvent = true;
                runSucceeded = true;
                setLiveStream(null);
                setStreamingSrcDoc(null);
                setDetail((prev) => {
                  if (!prev || prev.project.id !== targetProjectId) return prev;
                  return {
                    ...prev,
                    project: ev.project,
                    versions: [ev.version, ...prev.versions.filter((v) => v.id !== ev.version.id)],
                  };
                });
                setProjects((prev) => {
                  const rest = prev.filter((p) => p.id !== ev.project.id);
                  return [ev.project, ...rest];
                });
                setDraftFiles(ev.version.files);
                setEditorBaseVersionId(ev.version.id);
                setActiveCodeFile(pickPrimaryCodeFile(ev.version.files));
                setIsCodeDirty(false);
                setSaveConflict(null);
                setWorkbenchTab('preview');
                setPreviewNonce((n) => n + 1);
              } else if (ev.type === 'race_ready') {
                sawTerminalEvent = true;
                runSucceeded = true;
                setLiveStream(null);
                setStreamingSrcDoc(null);
                const [verA, verB] = ev.versions;
                setDetail((prev) => {
                  if (!prev || prev.project.id !== targetProjectId) return prev;
                  const filtered = prev.versions.filter(
                    (v) => v.id !== verA.id && v.id !== verB.id
                  );
                  return {
                    ...prev,
                    project: ev.project,
                    versions: [verB, verA, ...filtered],
                  };
                });
                setProjects((prev) => {
                  const rest = prev.filter((p) => p.id !== ev.project.id);
                  return [ev.project, ...rest];
                });
                setDraftFiles(verA.files);
                setEditorBaseVersionId(verA.id);
                setActiveCodeFile(pickPrimaryCodeFile(verA.files));
                setIsCodeDirty(false);
                setSaveConflict(null);
                setWorkbenchTab('preview');
                setPreviewNonce((n) => n + 1);
              } else if (ev.type === 'run_no_change') {
                sawTerminalEvent = true;
                runSucceeded = false;
                setLiveStream(null);
                setStreamingSrcDoc(null);
                setToastError(`未产生改动：${ev.reason}`);
              } else if (ev.type === 'draft_saved') {
                sawTerminalEvent = true;
                runSucceeded = false;
                setLiveStream(null);
                setStreamingSrcDoc(null);
                setToastError(`校验未通过（已存草稿、保留原可用版本）：${ev.reason}`);
              } else if (ev.type === 'run_completed') {
                sawTerminalEvent = true;
                runSucceeded = true;
              } else if (ev.type === 'run_error') {
                sawTerminalEvent = true;
                runSucceeded = false;
                setLiveStream(null);
                setStreamingSrcDoc(null);
                setToastError(`构建异常：${ev.error}`);
              }
            },
          });
          if (streamRes.runId) activeRunId = streamRes.runId;
          if (streamRes.sawTerminal && streamRes.sawVersionOrRace) {
            sawTerminalEvent = true;
          } else if (streamRes.terminalType === 'run_completed' && !streamRes.sawVersionOrRace) {
            // Missing version_created event: trigger server recovery query
            sawTerminalEvent = false;
          }
          if (streamRes.parseErrors > 0 || streamRes.handlerErrors.length > 0) {
            console.warn('[Atoms SSE diagnostics]', {
              parseErrors: streamRes.parseErrors,
              handlerErrors: streamRes.handlerErrors,
            });
          }
        } catch (err) {
          if (!abortCtrl.signal.aborted && sawTerminalEvent) {
            setToastError(err instanceof Error ? err.message : 'Agent 执行失败');
          }
        }

        // T2 Recovery: if SSE stream dropped early or missed version_created, query build_run & versions!
        if (!sawTerminalEvent && !abortCtrl.signal.aborted) {
          setLiveStage({
            agentId: 'alex',
            statusText: '流连接波动，正在按任务 ID 查询服务端构建状态...',
          });
          for (let attempt = 0; attempt < 36; attempt++) {
            if (abortCtrl.signal.aborted) break;
            await new Promise((r) => setTimeout(r, 2500));
            try {
              if (activeRunId) {
                const runInfo = await fetchBuildRun(targetProjectId, activeRunId);
                if (runInfo.run.status !== 'running') {
                  const polled = await fetchProjectDetail(targetProjectId);
                  setDetail(polled);
                  setProjects((prev) => [
                    polled.project,
                    ...prev.filter((p) => p.id !== polled.project.id),
                  ]);
                  if (runInfo.run.status === 'completed' && runInfo.version) {
                    runSucceeded = true;
                    setDraftFiles(runInfo.version.files);
                    setEditorBaseVersionId(runInfo.version.id);
                    setActiveCodeFile(pickPrimaryCodeFile(runInfo.version.files));
                    setIsCodeDirty(false);
                    setSaveConflict(null);
                    setWorkbenchTab('preview');
                    setPreviewNonce((n) => n + 1);
                  } else if (runInfo.run.status === 'no_change') {
                    setToastError(
                      `未产生改动：${runInfo.run.errorMessage || '模型输出与原版本一致'}`
                    );
                  } else if (runInfo.run.status === 'draft_saved') {
                    setToastError(
                      `校验未通过（已存草稿、保留原版本）：${runInfo.run.errorMessage || ''}`
                    );
                  } else if (runInfo.run.status === 'failed') {
                    setToastError(`构建失败：${runInfo.run.errorMessage || '未知错误'}`);
                  }
                  break;
                }
              } else {
                const [polled, runs] = await Promise.all([
                  fetchProjectDetail(targetProjectId),
                  fetchProjectRuns(targetProjectId),
                ]);
                const latestRun = runs[0];
                if (latestRun) activeRunId = latestRun.id;
                if (
                  polled.versions.length > baselineVerCount ||
                  polled.project.status !== 'building'
                ) {
                  setDetail(polled);
                  if (polled.versions.length > baselineVerCount) runSucceeded = true;
                  const ver =
                    polled.versions.find((v) => v.id === polled.project.activeVersionId) ||
                    polled.versions[0] ||
                    null;
                  if (ver) {
                    setDraftFiles(ver.files);
                    setEditorBaseVersionId(ver.id);
                    setActiveCodeFile(pickPrimaryCodeFile(ver.files));
                    setIsCodeDirty(false);
                    setSaveConflict(null);
                    setWorkbenchTab('preview');
                    setPreviewNonce((n) => n + 1);
                  }
                  setProjects((prev) => [
                    polled.project,
                    ...prev.filter((p) => p.id !== polled.project.id),
                  ]);
                  break;
                }
              }
            } catch {}
          }
        }

        if (runAbortRef.current === abortCtrl) {
          runAbortRef.current = null;
          activeRunIdRef.current = null;
        }
        setLiveStream(null);
        setStreamingSrcDoc(null);

        // T2: Pause queued follow-up edits if this run failed/no_change/draft_saved so we never silently run on stale version!
        if (!runSucceeded && queuedPromptsRef.current.length > 0 && !abortCtrl.signal.aborted) {
          setToastError('当前轮未生成有效新版本，已暂停后续排队修改，避免基于旧版本继续覆盖。');
          currentPrompt = undefined;
        } else if (!abortCtrl.signal.aborted && queuedPromptsRef.current.length > 0) {
          const [nextPrompt, ...rest] = queuedPromptsRef.current;
          queuedPromptsRef.current = rest;
          setQueuedPrompts(rest);
          currentPrompt = nextPrompt;
          currentOpts = undefined;
        } else {
          currentPrompt = undefined;
        }
      }

      setIsBuilding(false);
      setLiveStage(null);
      void refreshSandboxStatus(targetProjectId);
    },
    [selectedModel, customLlm, teamMode, raceMode, sandboxMode, detail, refreshSandboxStatus]
  );

  const handleLaunchNewProject = async (initialPrompt: string) => {
    const trimmed = initialPrompt.trim();
    if (!trimmed) return;
    try {
      setShowTemplateModal(false);
      const firstClause = trimmed
        .split(/[，,。；;：:\n]/)[0]
        .replace(/^(请帮我做一个|帮我做一个|请制作一个|制作一个|请做一个|做一个|创建一个|开发一个|生成)/, '')
        .trim();
      const shortTitle = (firstClause || trimmed).slice(0, 16);
      const created = await createProject(shortTitle, selectedModel);
      setProjects((prev) => [created, ...prev]);
      setDetail({
        project: created,
        versions: [],
        messages: [],
        cloudRecordCount: 0,
      });
      setActiveProjectId(created.id);
      setShowLaunchpad(false);
      setSidebarCollapsed(true);
      const targetPath = `/zh/chat/${encodeURIComponent(created.id)}`;
      if (window.location.pathname !== targetPath) {
        window.history.pushState({ view: 'chat', projectId: created.id }, '', targetPath);
      }
      setLaunchpadInput('');
      await executeAgentBuild(created.id, trimmed);
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '创建项目失败');
    }
  };

  const handleSendChat = async () => {
    const trimmed = chatInput.trim();
    if (!trimmed || !activeProjectId) return;
    if (isCodeDirty) {
      setToastError('源码编辑器中有未保存的手动改动，请先点击「保存版本」或切回原版本后再发起 AI 修改。');
      return;
    }
    setChatInput('');

    if (isBuilding) {
      setQueuedPrompts((prev) => {
        const next = [...prev, trimmed];
        queuedPromptsRef.current = next;
        return next;
      });
      return;
    }

    const elem = selectedElement;
    setSelectedElement(null);
    await executeAgentBuild(activeProjectId, trimmed, { element: elem });
  };

  const handleAutoHeal = async () => {
    if (!runtimeError || !activeProjectId || isBuilding) return;
    const errText = runtimeError;
    setRuntimeError(null);
    await executeAgentBuild(
      activeProjectId,
      `预览沙盒检测到运行时错误，请定位原因并彻底修复：${errText}`,
      { healError: errText }
    );
  };

  const performSwitchVersion = async (versionId: string): Promise<boolean> => {
    if (!activeProjectId || isSwitchingVersion) return false;
    setIsSwitchingVersion(true);
    try {
      const res = await activateVersion(activeProjectId, versionId);
      setDetail((prev) => (prev ? { ...prev, project: res.project } : prev));
      setDraftFiles(res.version.files);
      setEditorBaseVersionId(res.version.id);
      setActiveCodeFile((curr) =>
        curr && res.version.files[curr] !== undefined ? curr : pickPrimaryCodeFile(res.version.files)
      );
      setIsCodeDirty(false);
      setSaveConflict(null);
      setRuntimeError(null);
      setSmokeReport(null);
      setPreviewLoadError(null);
      setPreviewNonce((n) => n + 1);
      return true;
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '版本切换失败');
      return false;
    } finally {
      setIsSwitchingVersion(false);
    }
  };

  const handleSaveManualCode = async (): Promise<boolean> => {
    if (!activeProjectId || !isCodeDirty || isSavingCode) return false;
    setIsSavingCode(true);
    try {
      // Strictly pass editorBaseVersionId recorded when source was loaded (never fetch/replace with latest first)
      const res = await saveManualVersion(
        activeProjectId,
        draftFiles,
        '源码手动微调',
        editorBaseVersionId
      );
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              project: res.project,
              versions: [res.version, ...prev.versions.filter((v) => v.id !== res.version.id)],
            }
          : prev
      );
      setEditorBaseVersionId(res.version.id);
      setIsCodeDirty(false);
      setSaveConflict(null);
      setPreviewLoadError(null);
      setPreviewNonce((n) => n + 1);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const currentActive =
          typeof err.data?.currentActiveVersionId === 'string'
            ? err.data.currentActiveVersionId
            : null;
        // Preserve draftFiles and isCodeDirty=true; do NOT auto-refresh or retry overwrite
        setSaveConflict({
          message:
            err.message ||
            '检测到最新版本变更：请查看最新版本并手动合并，当前编辑草稿已保留。',
          currentActiveVersionId: currentActive,
          latestVersionLabel: null,
          latestFiles: null,
          loadingLatest: false,
          copied: false,
        });
        setToastError(err.message || '版本冲突（409）：已保留你的草稿，请查看最新版本后合并');
        return false;
      }
      setToastError(err instanceof Error ? err.message : '保存代码失败');
      return false;
    } finally {
      setIsSavingCode(false);
    }
  };

  const handleSwitchVersion = async (versionId: string) => {
    if (!activeProjectId || !versionId || versionId === activeVersion?.id || isSwitchingVersion) {
      return;
    }
    if (isCodeDirty) {
      const targetVer = detail?.versions.find((v) => v.id === versionId);
      setPendingVersionSwitch({
        targetVersionId: versionId,
        targetLabel: targetVer?.label || versionId,
        busy: false,
      });
      return;
    }
    await performSwitchVersion(versionId);
  };

  const handleInspectLatestOnConflict = async () => {
    if (!activeProjectId || !saveConflict) return;
    setSaveConflict((prev) => (prev ? { ...prev, loadingLatest: true } : prev));
    try {
      const latest = await fetchProjectDetail(activeProjectId);
      const latestVer =
        latest.versions.find((v) => v.id === latest.project.activeVersionId) ||
        latest.versions[0] ||
        null;
      setSaveConflict((prev) =>
        prev
          ? {
              ...prev,
              currentActiveVersionId: latest.project.activeVersionId,
              latestVersionLabel: latestVer?.label || latest.project.activeVersionId || null,
              latestFiles: latestVer?.files || null,
              loadingLatest: false,
            }
          : prev
      );
    } catch (err) {
      setSaveConflict((prev) => (prev ? { ...prev, loadingLatest: false } : prev));
      setToastError(err instanceof Error ? err.message : '获取最新版本失败');
    }
  };

  const handleCopyDraftOnConflict = async () => {
    const contentToCopy =
      draftFiles[activeCodeFile] !== undefined
        ? draftFiles[activeCodeFile]
        : JSON.stringify(draftFiles, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(contentToCopy);
      } else {
        const ta = document.createElement('textarea');
        ta.value = contentToCopy;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setSaveConflict((prev) => (prev ? { ...prev, copied: true } : prev));
    } catch {
      setToastError('剪贴板不可用，请手动全选编辑器内容复制');
    }
  };

  const handleAcceptLatestBaseAfterMerge = async () => {
    if (!activeProjectId || !saveConflict) return;
    let targetBaseId = saveConflict.currentActiveVersionId;
    try {
      const latest = await fetchProjectDetail(activeProjectId);
      targetBaseId = latest.project.activeVersionId;
      setDetail(latest);
    } catch {
      // Fall back to known currentActiveVersionId from 409 response
    }
    if (targetBaseId) {
      setEditorBaseVersionId(targetBaseId);
      setSaveConflict(null);
    }
  };

  const handleResolvePendingSwitch = async (action: 'save' | 'discard' | 'cancel') => {
    if (!pendingVersionSwitch) return;
    if (action === 'cancel') {
      setPendingVersionSwitch(null);
      return;
    }
    const targetId = pendingVersionSwitch.targetVersionId;
    if (action === 'save') {
      setPendingVersionSwitch((prev) => (prev ? { ...prev, busy: true } : prev));
      const savedOk = await handleSaveManualCode();
      if (!savedOk) {
        // Save failed (e.g. 409 / 422 / 503): STOP switching and keep current page & draft!
        setPendingVersionSwitch(null);
        return;
      }
      setPendingVersionSwitch(null);
      await performSwitchVersion(targetId);
      return;
    }
    setPendingVersionSwitch(null);
    await performSwitchVersion(targetId);
  };

  const handlePublish = async () => {
    if (!activeProjectId) return;
    if (!publishTargetVersionId) {
      setToastError('缺少待发布版本信息，请先刷新并预览后再发布');
      return;
    }
    try {
      const res = await publishProject(
        activeProjectId,
        publishSlugInput.trim() || undefined,
        publishTargetVersionId
      );
      setPublishStaleNotice(null);
      setDetail((prev) => (prev ? { ...prev, project: res.project } : prev));
      setProjects((prev) => prev.map((p) => (p.id === res.project.id ? res.project : p)));
      setPublishSlugInput(res.project.publishedSlug || '');
      void refreshConnectorLogs();
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.data?.code === 'PUBLISH_VERSION_MISMATCH'
      ) {
        setPublishStaleNotice(
          '当前预览版本已更新，请先关闭弹窗重新预览最新版本，确认后再发布。'
        );
        try {
          const refreshed = await fetchProjectDetail(activeProjectId);
          setDetail(refreshed);
          setPreviewNonce((n) => n + 1);
        } catch {}
      }
      setToastError(err instanceof Error ? err.message : '发布失败');
    }
  };

  const handleDeleteProject = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await deleteProject(id);
      const remaining = projects.filter((p) => p.id !== id);
      const remainingOwn = remaining.filter((p) => !p.isFeatured);
      setProjects(remaining);
      if (activeProjectId === id) {
        if (remainingOwn.length > 0) {
          await loadProject(remainingOwn[0].id, !showLaunchpad, !showLaunchpad);
        } else {
          setDetail(null);
          setActiveProjectId(null);
          setShowLaunchpad(true);
          setSidebarCollapsed(false);
          window.history.pushState({ view: 'dashboard' }, '', '/zh/dashboard');
        }
      }
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const goHome = () => {
    setShowLaunchpad(true);
    setSidebarCollapsed(false);
    setRuntimeError(null);
    if (parseProjectIdFromPath(window.location.pathname)) {
      window.history.pushState({ view: 'dashboard' }, '', '/zh/dashboard');
    }
  };

  const viewportWidth =
    viewport === 'desktop' ? '100%' : viewport === 'tablet' ? '768px' : '390px';

  const currentModelMeta =
    AVAILABLE_MODELS.find((m) => m.id === selectedModel) || AVAILABLE_MODELS[0];

  const enabledConnectorCount = connectors.filter((c) => c.enabled).length;

  const fullPublishedUrl = detail?.project.publishedSlug
    ? `${window.location.origin}/app/${detail.project.publishedSlug}`
    : '';

  return (
    <div className="atoms-app-shell">
      {/* ===================================================================
          Official Atoms Left Collapsible Sidebar (270px / 56px)
          =================================================================== */}
      <aside className={`atoms-sidebar ${sidebarCollapsed ? 'collapsed' : ''}`}>
        <div className="atoms-sidebar-header">
          <button
            type="button"
            className="atoms-logo-trigger"
            onClick={goHome}
            title="Atoms 首页"
          >
            <span className="atoms-logo-rail">
              <AtomsLogoMark size={20} />
            </span>
            <span className="atoms-logo-wordmark atoms-hide-collapsed">
              <AtomsWordmark />
            </span>
          </button>

          <button
            type="button"
            className="atoms-dock-btn atoms-hide-collapsed"
            onClick={() => setSidebarCollapsed(true)}
            title="收起侧边栏"
          >
            <PanelLeft size={17} />
          </button>
        </div>

        {sidebarCollapsed && (
          <button
            type="button"
            className="atoms-dock-btn"
            style={{ margin: '2px auto 4px' }}
            onClick={() => setSidebarCollapsed(false)}
            title="展开侧边栏"
          >
            <PanelLeft size={17} />
          </button>
        )}

        {/* Workspace Selector */}
        <button
          type="button"
          className="atoms-workspace-selector"
          onClick={() => setShowModelModal(true)}
          title="切换工作区与推理网关配置"
        >
          <span className="atoms-ws-avatar">A</span>
          <span className="atoms-ws-title atoms-hide-collapsed">Atoms Studio&apos;s Space</span>
          <ChevronDown size={14} color="var(--ink-55)" className="atoms-hide-collapsed" />
        </button>

        {/* Primary Menu: 首页 / 资源 / 项目 / 定时任务(连接器) */}
        <nav className="atoms-nav-menu">
          <button
            type="button"
            className={`atoms-nav-item ${showLaunchpad && homeTab === 'discover' ? 'active' : ''}`}
            onClick={() => {
              goHome();
              setHomeTab('discover');
            }}
            title="首页"
          >
            <span className="atoms-nav-rail">
              <Home size={18} />
            </span>
            <span className="atoms-hide-collapsed">首页</span>
          </button>

          <button
            type="button"
            className="atoms-nav-item"
            onClick={() => setShowTemplateModal(true)}
            title="资源与现成模板"
          >
            <span className="atoms-nav-rail">
              <Compass size={18} />
            </span>
            <span className="atoms-hide-collapsed">资源</span>
          </button>

          <button
            type="button"
            className={`atoms-nav-item ${showLaunchpad && homeTab === 'projects' ? 'active' : ''}`}
            onClick={() => {
              goHome();
              setHomeTab('projects');
              setTimeout(() => discoverRef.current?.scrollIntoView({ behavior: 'smooth' }), 40);
            }}
            title="我的项目"
          >
            <span className="atoms-nav-rail">
              <FolderKanban size={18} />
            </span>
            <span className="atoms-hide-collapsed">项目</span>
            {userProjects.length > 0 && (
              <span className="atoms-nav-badge atoms-hide-collapsed">{userProjects.length}</span>
            )}
          </button>

          <button
            type="button"
            className="atoms-nav-item"
            onClick={() => setShowConnectorsModal(true)}
            title="连接器与外部自动化 (GitHub / Supabase / Stripe / 飞书)"
          >
            <span className="atoms-nav-rail">
              <Clock size={18} />
            </span>
            <span className="atoms-hide-collapsed">连接器与自动化</span>
            {enabledConnectorCount > 0 && (
              <span className="atoms-nav-badge atoms-hide-collapsed">{enabledConnectorCount}</span>
            )}
          </button>
        </nav>

        {/* Scrollable Folders & Recent Projects */}
        <div className="atoms-sidebar-scroll atoms-hide-collapsed">
          <div>
            <div className="atoms-group-header">
              <button
                type="button"
                className="atoms-group-toggle"
                onClick={() => setFoldersExpanded((v) => !v)}
              >
                <ChevronRight
                  size={12}
                  style={{
                    transform: foldersExpanded ? 'rotate(90deg)' : 'none',
                    transition: 'transform 0.15s',
                  }}
                />
                <span>文件夹</span>
              </button>
              <button
                type="button"
                className="atoms-dock-btn"
                style={{ width: 24, height: 24 }}
                onClick={() => {
                  goHome();
                  setTimeout(() => homeInputRef.current?.focus(), 40);
                }}
                title="新建应用"
              >
                <Plus size={14} />
              </button>
            </div>
            {foldersExpanded && (
              <button
                type="button"
                className="atoms-folder-create-row"
                onClick={() => {
                  goHome();
                  setTimeout(() => homeInputRef.current?.focus(), 40);
                }}
              >
                <Plus size={15} />
                <span>新建应用项目</span>
              </button>
            )}
          </div>

          <div>
            <div className="atoms-group-header">
              <button
                type="button"
                className="atoms-group-toggle"
                onClick={() => setRecentExpanded((v) => !v)}
              >
                <ChevronRight
                  size={12}
                  style={{
                    transform: recentExpanded ? 'rotate(90deg)' : 'none',
                    transition: 'transform 0.15s',
                  }}
                />
                <span>最近</span>
              </button>
            </div>

            {recentExpanded && (
              <div className="atoms-recent-list">
                {userProjects.length === 0 ? (
                  <div style={{ padding: '8px 10px', fontSize: 12.5, color: 'var(--ink-55)' }}>
                    还没有项目，在右侧输入框开始构建。
                  </div>
                ) : (
                  userProjects.map((p) => (
                    <div
                      key={p.id}
                      className={`atoms-recent-item ${!showLaunchpad && p.id === activeProjectId ? 'selected' : ''}`}
                      onClick={() => void loadProject(p.id, true)}
                    >
                      <span
                        className="status-dot"
                        style={{
                          width: 6,
                          height: 6,
                          flexShrink: 0,
                          background: p.publishedSlug ? 'var(--emerald)' : 'rgba(12,12,12,0.28)',
                        }}
                      />
                      <span className="atoms-recent-title">{p.title}</span>
                      <button
                        type="button"
                        className="del-proj-btn"
                        title="删除该项目"
                        onClick={(e) => handleDeleteProject(e, p.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        {/* Bottom AI Team Card & User Settings Bar */}
        <div className="atoms-sidebar-footer">
          <button
            type="button"
            className="atoms-promo-card atoms-hide-collapsed"
            onClick={() => setShowModelModal(true)}
          >
            <div className="atoms-promo-avatars">
              {Object.values(AGENTS).map((ag) => (
                <span
                  key={ag.id}
                  className="atoms-promo-avatar"
                  style={{ background: ag.accent }}
                  title={`${ag.name} · ${ag.roleCn}`}
                >
                  {ag.name[0]}
                </span>
              ))}
            </div>
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink-95)' }}>
              多智能体协同团队在线
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-55)', marginTop: 1 }}>
              Mike · Emma · Bob · Alex
            </div>
          </button>

          <div className="atoms-user-bar">
            <span className="atoms-user-avatar" title="Atoms 免登录体验工作区">
              R
            </span>
            <div className="atoms-hide-collapsed" style={{ display: 'flex', gap: 2 }}>
              <button
                type="button"
                className="atoms-dock-btn"
                onClick={() => setShowModelModal(true)}
                title="模型路由设置"
              >
                <Settings size={16} />
              </button>
              <button
                type="button"
                className="atoms-dock-btn"
                onClick={() => setShowConnectorsModal(true)}
                title="已启用连接器通知"
              >
                <Bell size={16} />
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* ===================================================================
          Main Content Area: Dashboard Home (/zh/dashboard) OR Split Workspace
          =================================================================== */}
      {showLaunchpad || !detail ? (
        <main className="atoms-home-main">
          {toastError && (
            <div className="issue-report-banner">
              <span>⚠️ {toastError}</span>
              <button className="icon-btn" onClick={() => setToastError(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          {/* Top-Right Plan & Credits Bar (Matches atoms.dev/zh/dashboard) */}
          <header className="atoms-home-topbar">
            <div className="atoms-topbar-cluster">
              {detail && (
                <button
                  type="button"
                  className="atoms-credits-pill"
                  onClick={() => {
                    setShowLaunchpad(false);
                    setSidebarCollapsed(true);
                    const targetPath = `/zh/chat/${encodeURIComponent(detail.project.id)}`;
                    if (window.location.pathname !== targetPath) {
                      window.history.pushState(
                        { view: 'chat', projectId: detail.project.id },
                        '',
                        targetPath
                      );
                    }
                  }}
                  title="返回刚才打开的项目工作台"
                >
                  <span className="status-dot" />
                  <span>继续编辑：{detail.project.title}</span>
                  <ArrowRight size={13} />
                </button>
              )}

              <div className="atoms-upgrade-pill">
                <span style={{ fontWeight: 500 }}>Pro · Multi-Agent</span>
                <span className="atoms-upgrade-divider" />
                <button
                  type="button"
                  className="atoms-upgrade-btn"
                  onClick={() => setShowModelModal(true)}
                >
                  {customLlm.apiKey ? `BYOK · ${customLlm.model || 'Custom'}` : currentModelMeta.label}
                </button>
              </div>

              <button
                type="button"
                className="atoms-credits-pill"
                onClick={() => setShowConnectorsModal(true)}
                title="Cloudflare Workers AI + D1 持久化就绪"
              >
                <Zap size={13} color="var(--orange-500)" fill="var(--orange-500)" />
                <span>∞ 免配置就绪</span>
              </button>
            </div>
          </header>

          {/* Hero Greeting + Rounded-24px White Composer + Connector Banner */}
          <section className="atoms-hero-section">
            <h1 className="atoms-greeting-title">你的下一个产品从这里开始。</h1>

            <div className="atoms-composer-stack">
              <div className="atoms-chatbox">
                <textarea
                  ref={homeInputRef}
                  value={launchpadInput}
                  onChange={(e) => setLaunchpadInput(e.target.value)}
                  placeholder="请智能体团队构建一个带云端数据库的网站或应用，例如：海外跨境极简服装定制独立站..."
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleLaunchNewProject(launchpadInput);
                    }
                  }}
                />

                <div className="atoms-chatbox-footer">
                  <div className="atoms-chatbox-tools">
                    <button
                      type="button"
                      className="atoms-circle-action"
                      onClick={() => setShowTemplateModal(true)}
                      title="从现成的模板开始"
                    >
                      <Plus size={16} />
                      <span className="atoms-action-dot" />
                    </button>

                    <button
                      type="button"
                      className={`atoms-mode-trigger ${teamMode ? 'active' : ''}`}
                      onClick={() => setTeamMode((v) => !v)}
                      title={
                        teamMode
                          ? '当前：团队协作模式 (Mike + Emma + Bob + Alex) · 点击切换为 Alex 单人直出'
                          : '当前：Alex 直出模式 (跳过规划秒速编码) · 点击切换为团队协作模式'
                      }
                    >
                      <Users size={13} />
                      <span>{teamMode ? '团队模式' : 'Alex 直出'}</span>
                    </button>

                    <button
                      type="button"
                      className={`atoms-mode-trigger ${raceMode ? 'race-on' : ''}`}
                      onClick={() => setRaceMode((v) => !v)}
                      title="竞赛模式 (Race Mode)：同一需求并发调度双模型盲测对比 A/B 方案"
                    >
                      <Trophy size={13} />
                      <span>{raceMode ? '竞赛模式 · 开' : '竞赛模式'}</span>
                    </button>

                    <button
                      type="button"
                      className={`atoms-mode-trigger ${sandboxMode ? 'active' : ''}`}
                      onClick={() => setSandboxMode((v) => !v)}
                      title="独立后端沙箱模式：生成 Node 独立服务端 (src/server.mjs) + 前端并在本地隔离沙箱构建启动"
                    >
                      <Server size={13} />
                      <span>{sandboxMode ? '后端沙箱 · 开' : '后端沙箱'}</span>
                    </button>

                    {enabledConnectorCount > 0 && (
                      <button
                        type="button"
                        className="atoms-mode-trigger active"
                        onClick={() => setShowConnectorsModal(true)}
                        title="管理已启用的外部工具连接器"
                      >
                        <Plug size={13} />
                        <span>已连接 {enabledConnectorCount} 项</span>
                      </button>
                    )}
                  </div>

                  <div className="atoms-chatbox-actions">
                    <button
                      type="button"
                      className="atoms-mode-trigger"
                      onClick={() => setShowModelModal(true)}
                      title="选择构建模式与推理模型"
                    >
                      <span>构建</span>
                      <ChevronDown size={13} />
                    </button>

                    <button
                      type="button"
                      className="atoms-circle-action"
                      onClick={() => homeInputRef.current?.focus()}
                      title="聚焦输入框"
                    >
                      <Mic size={15} />
                    </button>

                    <button
                      type="button"
                      className="atoms-send-circle"
                      disabled={!launchpadInput.trim() || isBuilding}
                      onClick={() => void handleLaunchNewProject(launchpadInput)}
                      title="开始构建 (Enter)"
                    >
                      <ArrowUp size={16} strokeWidth={2.4} />
                    </button>
                  </div>
                </div>
              </div>

              {showConnectorBanner && (
                <div
                  className="atoms-connector-banner"
                  onClick={() => setShowConnectorsModal(true)}
                  role="button"
                  tabIndex={0}
                >
                  <div className="atoms-connector-banner-left">
                    <Plug size={15} color="var(--ink-55)" />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      将你的工具连接到 Atoms
                      {enabledConnectorCount > 0 ? ` · 已激活 ${enabledConnectorCount} 个集成` : ''}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                    <ConnectorBrandStack />
                    <button
                      type="button"
                      className="atoms-dock-btn"
                      style={{ width: 22, height: 22 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowConnectorBanner(false);
                      }}
                      title="关闭提示"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Quick Creation Shortcuts (幻灯片 / 游戏 / 全栈看板 / 预约点单) */}
            <div className="atoms-shortcuts-row">
              {QUICK_SHORTCUTS.map((sc) => {
                const Icon = sc.icon;
                return (
                  <button
                    key={sc.label}
                    type="button"
                    className="atoms-shortcut-pill"
                    onClick={() => {
                      setLaunchpadInput(sc.prompt);
                      homeInputRef.current?.focus();
                    }}
                  >
                    <Icon size={15} color="var(--ink-55)" />
                    <span>{sc.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Below-the-Fold Tabs (发现 / 项目 / 模板) & 3-Column Visual Cards */}
          <section ref={discoverRef} className="atoms-discover-section">
            <div className="atoms-tabs-row">
              <div className="atoms-tabs-left">
                <button
                  type="button"
                  className={`atoms-workspace-tab ${homeTab === 'discover' ? 'active' : ''}`}
                  onClick={() => setHomeTab('discover')}
                >
                  发现
                </button>
                <button
                  type="button"
                  className={`atoms-workspace-tab ${homeTab === 'projects' ? 'active' : ''}`}
                  onClick={() => setHomeTab('projects')}
                >
                  项目 ({userProjects.length})
                </button>
                <button
                  type="button"
                  className={`atoms-workspace-tab ${homeTab === 'templates' ? 'active' : ''}`}
                  onClick={() => setHomeTab('templates')}
                >
                  模板
                </button>
              </div>

              <button
                type="button"
                className="atoms-view-all-btn"
                onClick={() => setShowTemplateModal(true)}
              >
                <span>查看全部</span>
                <ChevronRight size={15} />
              </button>
            </div>

            <div className="atoms-card-grid">
              {/* User's own generated D1 Projects shown in Discover & Projects tabs */}
              {(homeTab === 'discover' || homeTab === 'projects') &&
                userProjects.map((p, idx) => {
                  const coverTheme: CoverTheme =
                    p.title.includes('看板')
                      ? 'kanban'
                      : idx % 2 === 0
                        ? 'mirabelle'
                        : 'sub';
                  return (
                    <div
                      key={p.id}
                      className="atoms-project-card"
                      onClick={() => void loadProject(p.id, true)}
                    >
                      <div className="atoms-card-cover">
                        <div className="atoms-card-cover-inner">
                          <CardCoverArt theme={coverTheme} title={p.title} />
                        </div>
                      </div>
                      <div className="atoms-card-info">
                        <div className="atoms-card-info-left">
                          <span
                            className="atoms-card-avatar"
                            style={{ background: '#4267FF' }}
                          >
                            R
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div className="atoms-card-title">{p.title}</div>
                            <div className="atoms-card-sub">
                              <span>我的项目</span>
                              <span>·</span>
                              <span style={{ color: p.publishedSlug ? 'var(--emerald)' : 'var(--ink-55)' }}>
                                {p.publishedSlug ? '已发布在线' : '可交互草稿'}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}

              {homeTab === 'projects' && userProjects.length === 0 && (
                <div
                  style={{
                    gridColumn: '1 / -1',
                    padding: '36px 20px',
                    textAlign: 'center',
                    color: 'var(--ink-55)',
                    fontSize: 13.5,
                    background: 'var(--beige-100)',
                    borderRadius: 16,
                    border: '1px dashed var(--line-subtle)',
                  }}
                >
                  当前工作区还没有创建过项目，在上方输入框描述想法或点击快捷模板即可从零生成。
                </div>
              )}

              {/* Curated Prompt Templates shown in Discover & Templates tabs */}
              {(homeTab === 'discover' || homeTab === 'templates') &&
                CURATED_TEMPLATES.slice(0, 6).map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="atoms-project-card"
                    onClick={() => void handleLaunchNewProject(tpl.prompt)}
                  >
                    <div className="atoms-card-cover">
                      <div className="atoms-card-cover-inner">
                        <CardCoverArt theme={tpl.theme} title={tpl.title} />
                      </div>
                    </div>
                    <div className="atoms-card-info">
                      <div className="atoms-card-info-left">
                        <span
                          className="atoms-card-avatar"
                          style={{ background: tpl.avatarBg }}
                        >
                          {tpl.author[0]}
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div className="atoms-card-title">{tpl.title}</div>
                          <div className="atoms-card-sub">
                            <span>{tpl.author}</span>
                            <span>·</span>
                            <span>{tpl.likes}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
            </div>
          </section>
        </main>
      ) : (
        /* ===================================================================
           Split Project Workspace (Chat Left + App Viewer Workbench Right)
           =================================================================== */
        <div className="atoms-workspace-shell">
          <header className="atoms-workspace-topbar">
            <div className="ws-topbar-left">
              <button
                type="button"
                className="ws-back-home-btn"
                onClick={goHome}
                title="返回 Atoms 首页 (/zh/dashboard)"
              >
                <ArrowLeft size={13.5} />
                <span>首页</span>
              </button>
              <span className="ws-topbar-divider" />
              <div className="active-proj-pill">
                <span className={`status-dot ${isBuilding ? 'building' : ''}`} />
                <span>{detail.project.title}</span>
                {activeVersion && (
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 11.5,
                      color: 'var(--ink-55)',
                      background: 'var(--hover-fill)',
                      padding: '1px 7px',
                      borderRadius: 999,
                    }}
                  >
                    v{activeVersion.versionNum}
                  </span>
                )}
              </div>
            </div>

            <div className="ws-topbar-right">
              <button
                type="button"
                className={`pill-btn ${enabledConnectorCount > 0 ? 'active' : ''}`}
                onClick={() => setShowConnectorsModal(true)}
                title="管理 GitHub / Supabase / Stripe / GA4 / Google Ads / 飞书连接器"
              >
                <Plug size={13.5} />
                <span>连接器{enabledConnectorCount > 0 ? ` (${enabledConnectorCount})` : ''}</span>
              </button>

              <button
                type="button"
                className="pill-btn"
                onClick={() => setShowModelModal(true)}
                title="切换底层推理模型或自定义 API Key"
              >
                <Cpu size={13.5} />
                <span>
                  {customLlm.apiKey ? `BYOK · ${customLlm.model || 'Custom'}` : currentModelMeta.label}
                </span>
              </button>

              {activeVersion && (
                <>
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() =>
                      void exportStandaloneHtml(
                        detail.project.title,
                        activeVersion.files,
                        detail.project.id
                      )
                    }
                    title="下载可离线运行的单文件 HTML"
                  >
                    <Download size={13.5} />
                    <span>导出</span>
                  </button>

                  <button
                    type="button"
                    className="pill-btn primary"
                    onClick={() => {
                      const activeVerId = detail.project.activeVersionId || null;
                      const activeVerObj =
                        detail.versions.find((v) => v.id === activeVerId) || null;
                      setPublishTargetVersionId(activeVerId);
                      setPublishTargetVersionLabel(
                        activeVerObj?.label ||
                          (activeVerObj ? `Version ${activeVerObj.versionNum}` : '')
                      );
                      setPublishStaleNotice(null);
                      setPublishSlugInput(
                        detail.project.publishedSlug ||
                          `app-${detail.project.id.replace(/^proj_/, '').slice(0, 8)}`
                      );
                      setShowPublishModal(true);
                    }}
                  >
                    <Rocket size={13.5} />
                    <span>{detail.project.publishedSlug ? '已发布 · 更新' : '发布'}</span>
                  </button>
                </>
              )}
            </div>
          </header>

          {toastError && (
            <div className="issue-report-banner">
              <span>⚠️ {toastError}</span>
              <button className="icon-btn" onClick={() => setToastError(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          <div className="atoms-workspace-body">
            {/* Left Multi-Agent Chat & Activity Stream */}
            <section className="chat-pane">
              <div className="chat-timeline">
                {detail.messages.map((msg) => (
                  <MessageCard
                    key={msg.id}
                    msg={msg}
                    activeVersionId={detail.project.activeVersionId}
                    onSelectVersion={handleSwitchVersion}
                  />
                ))}

                {liveStage && (
                  <div className="live-stage-banner">
                    <div className="spinner" />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 600, color: AGENTS[liveStage.agentId].accent }}>
                        {AGENTS[liveStage.agentId].name} · {AGENTS[liveStage.agentId].roleCn}
                      </div>
                      <div style={{ color: 'var(--ink-80)', fontSize: 12.5, marginTop: 2 }}>
                        {liveStage.statusText}
                      </div>
                      {liveStream && (
                        <div
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: 11,
                            color: 'var(--emerald)',
                            marginTop: 4,
                          }}
                        >
                          ⚡ 正在实时输出 {liveStream.currentFile} · {liveStream.charsA} chars
                          {liveStream.charsB > 0 ? ` | 方案 B: ${liveStream.charsB} chars` : ''}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="atoms-stop-btn"
                      onClick={() => void handleStopBuild()}
                      title="暂停构建并保留当前已生成的半成品"
                    >
                      <Square size={10} fill="currentColor" />
                      <span>停止</span>
                    </button>
                  </div>
                )}
                <div ref={chatEndRef} />
              </div>

              {/* Follow-up Queue + Point-to-Edit Chip + Official Rounded White Composer */}
              <div className="chat-composer-wrap">
                {queuedPrompts.length > 0 && (
                  <div className="queue-box">
                    <div style={{ fontWeight: 600, color: 'var(--sky)' }}>
                      排队中的追加指令 ({queuedPrompts.length}) · 当前任务完成后自动衔接
                    </div>
                    {queuedPrompts.map((qp, idx) => (
                      <div key={idx} className="queue-item">
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {idx + 1}. {qp}
                        </span>
                        <button
                          type="button"
                          style={{ background: 'none', border: 0, color: 'var(--ink-55)', cursor: 'pointer' }}
                          onClick={() =>
                            setQueuedPrompts((prev) => {
                              const next = prev.filter((_, i) => i !== idx);
                              queuedPromptsRef.current = next;
                              return next;
                            })
                          }
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {selectedElement && (
                  <div className="selected-chip-bar">
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      🎯 已点选: <strong>{selectedElement.selector}</strong>
                      {selectedElement.textSnippet ? ` "${selectedElement.textSnippet.slice(0, 22)}"` : ''}
                    </div>
                    <button
                      type="button"
                      style={{ background: 'none', border: 0, color: 'var(--brand-blue-dark)', cursor: 'pointer' }}
                      onClick={() => setSelectedElement(null)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                )}

                <div className="atoms-chatbox" style={{ borderRadius: 20, padding: '12px 14px' }}>
                  <textarea
                    ref={composerInputRef}
                    style={{ fontSize: 14, minHeight: 50 }}
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder={
                      selectedElement
                        ? `告诉 Alex 如何修改 ${selectedElement.selector}（例如：改成圆角卡片并加大字号）...`
                        : isBuilding
                          ? '智能体正在构建中，现在发送的消息会自动进入排队队列...'
                          : '向智能体团队描述修改想法...'
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSendChat();
                      }
                    }}
                  />

                  <div className="atoms-chatbox-footer" style={{ marginTop: 6 }}>
                    <div className="atoms-chatbox-tools" style={{ flexWrap: 'wrap', gap: 5 }}>
                      <button
                        type="button"
                        className={`atoms-mode-trigger ${inspectMode ? 'active' : ''}`}
                        style={{ height: 28, fontSize: 12, padding: '0 9px' }}
                        onClick={toggleInspect}
                        title="在右侧预览画面上直接点击任意组件进行局部修改"
                      >
                        <MousePointerClick size={12.5} />
                        <span>{inspectMode ? '点击元素...' : '点选改'}</span>
                      </button>

                      <button
                        type="button"
                        className={`atoms-mode-trigger ${teamMode ? 'active' : ''}`}
                        style={{ height: 28, fontSize: 12, padding: '0 9px' }}
                        onClick={() => setTeamMode((v) => !v)}
                        title={
                          teamMode
                            ? '团队协作模式：Mike 拆解并协同 Emma / Bob / Alex'
                            : 'Alex 直出模式：跳过规划，直接流式改代码（小修小改更快）'
                        }
                      >
                        <Users size={12.5} />
                        <span>{teamMode ? '团队' : 'Alex直出'}</span>
                      </button>

                      <button
                        type="button"
                        className={`atoms-mode-trigger ${raceMode ? 'race-on' : ''}`}
                        style={{ height: 28, fontSize: 12, padding: '0 9px' }}
                        onClick={() => setRaceMode((v) => !v)}
                        title="竞赛模式：双模型并发生成盲测方案 A / B"
                      >
                        <Trophy size={12.5} />
                        <span>{raceMode ? '竞赛·开' : '竞赛'}</span>
                      </button>

                      <button
                        type="button"
                        className={`atoms-mode-trigger ${sandboxMode ? 'active' : ''}`}
                        style={{ height: 28, fontSize: 12, padding: '0 9px' }}
                        onClick={() => setSandboxMode((v) => !v)}
                        title="独立后端沙箱：生成并运行独立 Node 服务端 (src/server.mjs) 与持久化 API"
                      >
                        <Server size={12.5} />
                        <span>{sandboxMode ? '沙箱·开' : '沙箱'}</span>
                      </button>
                    </div>

                    <div className="atoms-chatbox-actions" style={{ gap: 6 }}>
                      {isBuilding && (
                        <button
                          type="button"
                          className="atoms-stop-btn"
                          onClick={() => void handleStopBuild()}
                          title="停止当前生成并保留已完成内容"
                        >
                          <Square size={10} fill="currentColor" />
                          <span>停止</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="atoms-send-circle"
                        style={{ width: 30, height: 30 }}
                        disabled={!chatInput.trim()}
                        onClick={() => void handleSendChat()}
                        title={isBuilding ? '加入排队队列' : '发送 (Enter)'}
                      >
                        <ArrowUp size={15} strokeWidth={2.4} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Right Multi-Mode Workbench Card */}
            <main className="workbench-pane">
              <div className="workbench-card">
                <div className="workbench-toolbar">
                  <div className="tab-group">
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'preview' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('preview')}
                    >
                      <Eye size={13} />
                      <span>App Viewer</span>
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'code' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('code')}
                    >
                      <Code2 size={13} />
                      <span>Code {isCodeDirty ? '●' : ''}</span>
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'blueprint' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('blueprint')}
                    >
                      <Layers size={13} />
                      <span>Blueprint</span>
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'cloud' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('cloud')}
                    >
                      <Database size={13} />
                      <span>Atoms Cloud ({detail.cloudRecordCount})</span>
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'sandbox' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('sandbox')}
                    >
                      <Terminal size={13} />
                      <span>
                        沙箱后端
                        {sandboxStatus?.state === 'running'
                          ? ` · :${sandboxStatus.port}`
                          : sandboxStatus?.hasBackendFiles
                            ? ' · 未启动'
                            : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${workbenchTab === 'logs' ? 'active' : ''}`}
                      onClick={() => setWorkbenchTab('logs')}
                    >
                      <Activity size={13} />
                      <span>连接器日志 ({connectorLogs.length})</span>
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    {workbenchTab === 'preview' && (
                      <div className="tab-group" style={{ flexShrink: 0 }}>
                        <button
                          type="button"
                          className={`tab-btn ${viewport === 'desktop' ? 'active' : ''}`}
                          style={{ padding: '0 8px' }}
                          onClick={() => setViewport('desktop')}
                          title="桌面端视口"
                        >
                          <Monitor size={13} />
                        </button>
                        <button
                          type="button"
                          className={`tab-btn ${viewport === 'tablet' ? 'active' : ''}`}
                          style={{ padding: '0 8px' }}
                          onClick={() => setViewport('tablet')}
                          title="平板端视口 (768px)"
                        >
                          <Tablet size={13} />
                        </button>
                        <button
                          type="button"
                          className={`tab-btn ${viewport === 'mobile' ? 'active' : ''}`}
                          style={{ padding: '0 8px' }}
                          onClick={() => setViewport('mobile')}
                          title="手机端视口 (390px)"
                        >
                          <Smartphone size={13} />
                        </button>
                      </div>
                    )}

                    {detail.versions.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                        <History size={13} color="var(--ink-55)" style={{ flexShrink: 0 }} />
                        <select
                          aria-label="切换版本"
                          disabled={isSwitchingVersion}
                          value={activeVersion?.id || ''}
                          onChange={(e) => void handleSwitchVersion(e.target.value)}
                          style={{
                            height: 28,
                            borderRadius: 999,
                            background: 'var(--beige-100)',
                            color: 'var(--ink-95)',
                            border: '1px solid var(--line-strong)',
                            padding: '0 10px',
                            fontSize: 12,
                            maxWidth: 168,
                            textOverflow: 'ellipsis',
                            outline: 'none',
                            opacity: isSwitchingVersion ? 0.65 : 1,
                          }}
                        >
                          {detail.versions.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.label}
                            </option>
                          ))}
                        </select>
                        {isSwitchingVersion && (
                          <span style={{ fontSize: 11, color: 'var(--ink-55)' }}>切换中...</span>
                        )}
                      </div>
                    )}

                    <button
                      type="button"
                      className="icon-btn"
                      style={{ height: 28 }}
                      onClick={() => setPreviewNonce((n) => n + 1)}
                      title="刷新预览沙盒"
                    >
                      <RefreshCw size={13} />
                    </button>
                  </div>
                </div>

                {/* Unsaved Edits Guard before Version Switch */}
                {pendingVersionSwitch && (
                  <div
                    role="dialog"
                    aria-label="未保存修改确认"
                    data-testid="unsaved-switch-guard"
                    style={{
                      margin: '8px 16px 0',
                      padding: '10px 14px',
                      borderRadius: 12,
                      background: '#fffbeb',
                      border: '1px solid #f59e0b',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      flexWrap: 'wrap',
                      fontSize: 12.5,
                      color: '#92400e',
                    }}
                  >
                    <span>
                      当前编辑器有未保存修改。切换到 <strong>{pendingVersionSwitch.targetLabel}</strong> 前，请选择处理方式：
                    </span>
                    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ height: 28, fontSize: 12 }}
                        disabled={pendingVersionSwitch.busy}
                        data-testid="switch-guard-save"
                        onClick={() => void handleResolvePendingSwitch('save')}
                      >
                        {pendingVersionSwitch.busy ? '保存中...' : '先保存再切换'}
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ height: 28, fontSize: 12 }}
                        disabled={pendingVersionSwitch.busy}
                        data-testid="switch-guard-discard"
                        onClick={() => void handleResolvePendingSwitch('discard')}
                      >
                        放弃修改并切换
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ height: 28, fontSize: 12 }}
                        disabled={pendingVersionSwitch.busy}
                        data-testid="switch-guard-cancel"
                        onClick={() => void handleResolvePendingSwitch('cancel')}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {/* Preview Load Error Banner (retries ONLY preview iframe, never re-triggers version switch) */}
                {workbenchTab === 'preview' && previewLoadError && (
                  <div
                    data-testid="preview-load-error-banner"
                    style={{
                      margin: '8px 16px 0',
                      padding: '8px 14px',
                      borderRadius: 10,
                      background: '#fef2f2',
                      border: '1px solid #fca5a5',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 12,
                      color: '#991b1b',
                    }}
                  >
                    <span>预览加载失败：{previewLoadError}（当前版本已切换，无需重新切换版本）</span>
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ height: 26, fontSize: 11.5 }}
                      data-testid="retry-preview-only-btn"
                      onClick={() => {
                        setPreviewLoadError(null);
                        setPreviewNonce((n) => n + 1);
                      }}
                    >
                      重试加载预览
                    </button>
                  </div>
                )}

                {/* Runtime Error Auto-Heal Issue Report Banner */}
                {runtimeError && (
                  <div className="issue-report-banner">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <AlertTriangle size={15} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <strong>Issue Report:</strong> 捕获到沙盒运行时异常 <code>{runtimeError}</code>
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ height: 28 }}
                        onClick={handleAutoHeal}
                      >
                        <Wrench size={12} />
                        <span>让 Alex 一键修复</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ height: 28 }}
                        onClick={() => setRuntimeError(null)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                )}

                {/* Race Mode Blind A/B Evaluation Arena */}
                {workbenchTab === 'preview' &&
                  activeRaceMessage?.meta.raceCandidates &&
                  activeRaceMessage.meta.raceCandidates.length === 2 && (() => {
                    const [candA, candB] = activeRaceMessage.meta.raceCandidates!;
                    const winnerSlot = activeRaceMessage.meta.raceWinnerSlot;
                    const showModels = Boolean(winnerSlot) || peekRaceModels;
                    const currentSlot: 'A' | 'B' =
                      activeVersion?.id === candB.versionId ? 'B' : 'A';
                    const currentCand = currentSlot === 'B' ? candB : candA;

                    return (
                      <div className="race-arena-bar">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 700, color: 'var(--ink-95)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Trophy size={14} color="#ea580c" />
                            <span>竞赛盲测对比</span>
                          </span>

                          {[candA, candB].map((cand) => {
                            const isSel = activeVersion?.id === cand.versionId;
                            const isWin = winnerSlot === cand.slot;
                            return (
                              <button
                                key={cand.slot}
                                type="button"
                                className={`race-slot-btn ${isSel ? 'selected' : ''} ${isWin ? 'winner' : ''}`}
                                onClick={() => void handleSwitchVersion(cand.versionId)}
                              >
                                <span>
                                  {isWin ? '🏆 ' : ''}方案 {cand.slot}
                                </span>
                                <span style={{ opacity: 0.78, fontSize: 11 }}>
                                  {showModels
                                    ? formatModelShort(cand.modelUsed)
                                    : `盲测模型 #${cand.slot}`}
                                  {' · '}
                                  {(cand.durationMs / 1000).toFixed(1)}s
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {!winnerSlot && (
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ height: 28, fontSize: 11.5 }}
                              onClick={() => setPeekRaceModels((v) => !v)}
                            >
                              <Eye size={12} />
                              <span>{peekRaceModels ? '隐藏模型名' : '偷看模型'}</span>
                            </button>
                          )}

                          {winnerSlot === currentSlot ? (
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 600,
                                color: 'var(--emerald)',
                                padding: '3px 10px',
                                background: '#ecfdf5',
                                borderRadius: 999,
                              }}
                            >
                              ✓ 已采纳方案 {winnerSlot}（{formatModelShort(currentCand.modelUsed)}）
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="pill-btn primary"
                              style={{ height: 28, fontSize: 12 }}
                              onClick={() =>
                                void handleAdoptRaceWinner(
                                  activeRaceMessage.id,
                                  currentSlot,
                                  currentCand.versionId
                                )
                              }
                            >
                              <Check size={13} />
                              <span>采纳方案 {currentSlot} 并揭晓模型</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                {/* Tab 1: Live App Viewer (with Progressive Streaming Render & Live Code HUD) */}
                {workbenchTab === 'preview' && (
                  <div className={`preview-stage ${viewport !== 'desktop' ? 'framed' : ''}`}>
                    <div className="preview-frame-shell" style={{ width: viewportWidth }}>
                      <div className="preview-url-bar">
                        <div className="traffic-dots">
                          <span />
                          <span />
                          <span />
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span>
                            {detail.project.publishedSlug
                              ? `/app/${detail.project.publishedSlug}`
                              : `atoms://preview/${detail.project.id}`}
                            {inspectMode ? ' · [点选元素模式开启]' : ''}
                          </span>
                          {streamingSrcDoc ? (
                            <span className="streaming-preview-pill">
                              ⚡ 边写边实时渲染中 ({liveStream?.currentFile || 'index.html'})
                            </span>
                          ) : (
                            smokeReport && (
                              <span
                                title="区分编译通过、首屏启动通过与交互验证（未运行端到端用例时诚实标注“交互未验证”）"
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  padding: '1px 8px',
                                  borderRadius: 999,
                                  background: smokeReport.ok
                                    ? 'rgba(5, 150, 105, 0.10)'
                                    : 'rgba(245, 158, 11, 0.14)',
                                  color: smokeReport.ok ? 'var(--emerald)' : '#B45309',
                                }}
                              >
                                {smokeReport.suspiciousInitialOverlay
                                  ? '⚠ 首屏检测到疑似结束遮罩'
                                  : smokeReport.ok
                                    ? smokeReport.tiers?.backend === 'pass'
                                      ? `🐳 后端沙箱运行中 · 启动通过 (${smokeReport.interactiveCount} 控件)`
                                      : `🔒 编译/启动通过 · 交互未验证 (${smokeReport.interactiveCount} 控件)`
                                    : '⚠ 沙盒启动检测异常'}
                              </span>
                            )
                          )}
                        </div>
                        <div>
                          {detail.project.publishedSlug && (
                            <a
                              href={`/app/${detail.project.publishedSlug}`}
                              target="_blank"
                              rel="noreferrer"
                              style={{
                                color: 'var(--brand-blue-dark)',
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                textDecoration: 'none',
                              }}
                            >
                              <span>新窗口打开</span>
                              <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                      </div>
                      {streamingSrcDoc ? (
                        <iframe
                          title="Atoms Progressive Streaming Viewer"
                          className="preview-iframe"
                          sandbox=""
                          srcDoc={streamingSrcDoc}
                        />
                      ) : (
                        (() => {
                          const waitingForSession =
                            Boolean(activeVersion?.id) &&
                            previewSessionReadyForVersion !== activeVersion?.id;
                          if (waitingForSession) {
                            return (
                              <div
                                style={{
                                  flex: 1,
                                  display: 'grid',
                                  placeItems: 'center',
                                  color: 'var(--text-secondary)',
                                  fontSize: 13,
                                }}
                              >
                                正在连接沙箱独立预览源...
                              </div>
                            );
                          }
                          const isVerifiedSandboxOrigin = Boolean(
                            previewSession?.mode === 'sandbox_origin' &&
                              previewSession.previewOrigin &&
                              previewSession.versionId === activeVersion?.id
                          );
                          return (
                            <iframe
                              ref={iframeRef}
                              title="Atoms App Viewer"
                              className="preview-iframe"
                              sandbox={
                                isVerifiedSandboxOrigin
                                  ? 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin'
                                  : 'allow-scripts allow-forms allow-modals allow-popups'
                              }
                              src={
                                isVerifiedSandboxOrigin
                                  ? previewSession!.previewUrl
                                  : `/api/projects/${encodeURIComponent(detail.project.id)}/preview?versionId=${encodeURIComponent(activeVersion?.id || '')}&workspaceId=${encodeURIComponent(getWorkspaceId())}&n=${previewNonce}`
                              }
                              onLoad={() => {
                                setPreviewLoadError(null);
                                if (inspectMode) {
                                  const targetPostOrigin = isVerifiedSandboxOrigin
                                    ? previewSession!.previewOrigin!
                                    : '*';
                                  iframeRef.current?.contentWindow?.postMessage(
                                    { type: 'ATOMS_INSPECT_TOGGLE', enabled: true },
                                    targetPostOrigin
                                  );
                                }
                              }}
                              onError={() => {
                                setPreviewLoadError('预览 iframe 加载失败，请点击重试加载预览');
                              }}
                            />
                          );
                        })()
                      )}
                    </div>

                    {liveStream && (
                      <div className="live-stream-hud">
                        <div className="live-stream-hud-head">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                            <span className="live-stream-pulse" />
                            <span style={{ fontWeight: 600, color: '#f8fafc' }}>
                              Alex 实时编码流 · {liveStream.currentFile}
                            </span>
                            <span style={{ color: '#94a3b8' }}>({liveStream.charsA} chars)</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <button
                              type="button"
                              onClick={() => setWorkbenchTab('code')}
                              style={{
                                background: 'rgba(255,255,255,0.1)',
                                border: 0,
                                color: '#e2e8f0',
                                borderRadius: 6,
                                padding: '2px 7px',
                                fontSize: 10.5,
                                cursor: 'pointer',
                              }}
                            >
                              看完整代码
                            </button>
                            <button
                              type="button"
                              onClick={() => setHudCollapsed((v) => !v)}
                              style={{
                                background: 'transparent',
                                border: 0,
                                color: '#94a3b8',
                                cursor: 'pointer',
                                fontSize: 11,
                              }}
                            >
                              {hudCollapsed ? '展开' : '收起'}
                            </button>
                          </div>
                        </div>

                        {!hudCollapsed && (
                          <>
                            <div className="live-stream-files-row">
                              {Object.keys(liveStream.files).map((fname) => (
                                <span
                                  key={fname}
                                  className={`live-stream-file-pill ${liveStream.currentFile === fname ? 'current' : ''}`}
                                >
                                  {fname}
                                  {liveStream.files[fname]
                                    ? ` · ${liveStream.files[fname].length}`
                                    : ''}
                                </span>
                              ))}
                            </div>
                            <pre className="live-stream-code-tail">
                              {(liveStream.files[liveStream.currentFile] || '正在连接推理流...')
                                .split('\n')
                                .slice(-9)
                                .join('\n')}
                            </pre>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Tab 2: Multi-File Code Editor */}
                {workbenchTab === 'code' && (
                  <div className="code-workbench">
                    <div className="file-tree">
                      <div className="rail-section-label" style={{ marginBottom: 4 }}>
                        Project Files
                      </div>
                      {Object.keys(draftFiles).map((path) => (
                        <button
                          key={path}
                          type="button"
                          className={`file-tree-btn ${activeCodeFile === path ? 'active' : ''}`}
                          onClick={() => setActiveCodeFile(path)}
                        >
                          <FileCode size={14} />
                          <span>{path}</span>
                        </button>
                      ))}
                    </div>
                    <div className="code-editor-area">
                      {saveConflict && (
                        <div
                          role="alert"
                          data-testid="save-conflict-banner"
                          style={{
                            padding: '10px 12px',
                            background: '#fef2f2',
                            borderBottom: '1px solid #fca5a5',
                            color: '#991b1b',
                            fontSize: 12,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                            <span>
                              <strong>保存冲突（409）：</strong>
                              {saveConflict.message}（当前草稿与未保存标记已保留，不会自动覆盖）
                            </span>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ height: 26, fontSize: 11.5 }}
                                data-testid="conflict-view-latest-btn"
                                disabled={saveConflict.loadingLatest}
                                onClick={() => void handleInspectLatestOnConflict()}
                              >
                                {saveConflict.loadingLatest ? '读取中...' : '查看最新版本'}
                              </button>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ height: 26, fontSize: 11.5 }}
                                data-testid="conflict-copy-draft-btn"
                                onClick={() => void handleCopyDraftOnConflict()}
                              >
                                {saveConflict.copied ? '已复制当前草稿' : '复制当前草稿'}
                              </button>
                              <button
                                type="button"
                                className="pill-btn primary"
                                style={{ height: 26, fontSize: 11.5 }}
                                data-testid="conflict-adopt-base-btn"
                                onClick={() => void handleAcceptLatestBaseAfterMerge()}
                              >
                                我已手动合并，更新基准到最新版
                              </button>
                            </div>
                          </div>
                          {saveConflict.latestFiles && (
                            <div
                              data-testid="conflict-latest-preview"
                              style={{
                                background: '#ffffff',
                                border: '1px solid #fecaca',
                                borderRadius: 8,
                                padding: 8,
                                maxHeight: 180,
                                overflow: 'auto',
                                color: '#1e293b',
                              }}
                            >
                              <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 11.5 }}>
                                服务器最新版本（{saveConflict.latestVersionLabel || saveConflict.currentActiveVersionId}）· {activeCodeFile}（只读对照，请手动合并到下方编辑器）
                              </div>
                              <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', fontFamily: 'var(--font-mono)' }}>
                                {saveConflict.latestFiles[activeCodeFile] ?? '（最新版本的该文件为空或已重命名）'}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                      <div className="code-editor-head">
                        <span>{activeCodeFile}</span>
                        <div style={{ display: 'flex', gap: 8 }}>
                          {isCodeDirty && (
                            <button
                              type="button"
                              className="pill-btn primary"
                              style={{ height: 26, fontSize: 11.5 }}
                              disabled={isSavingCode}
                              data-testid="save-manual-code-btn"
                              onClick={() => void handleSaveManualCode()}
                            >
                              <Save size={12} />
                              <span>{isSavingCode ? '保存中...' : '保存为新版本并刷新预览'}</span>
                            </button>
                          )}
                        </div>
                      </div>
                      <textarea
                        className="code-textarea"
                        spellCheck={false}
                        value={draftFiles[activeCodeFile] ?? ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          setDraftFiles((prev) => ({ ...prev, [activeCodeFile]: val }));
                          setIsCodeDirty(true);
                        }}
                      />
                    </div>
                  </div>
                )}

                {/* Tab 3: Emma PRD & Bob Architecture Blueprint */}
                {workbenchTab === 'blueprint' && (
                  <div className="panel-scroll">
                    {activeVersion ? (
                      <div className="blueprint-grid">
                        <div className="bp-card full">
                          <h3>
                            <FolderKanban size={15} color="var(--brand-blue)" />
                            <span>Emma · 产品规格与目标受众 (PRD)</span>
                          </h3>
                          <p>
                            <strong>核心目标：</strong>
                            {activeVersion.blueprint.productGoal || detail.project.tagline}
                          </p>
                          <p>
                            <strong>目标用户：</strong>
                            {activeVersion.blueprint.targetAudience || '桌面与移动端免登录访客'}
                          </p>
                          <p>
                            <strong>视觉设计主张：</strong>
                            {activeVersion.blueprint.designDirection}
                          </p>
                        </div>

                        <div className="bp-card">
                          <h3>
                            <Sparkles size={15} color="var(--brand-blue)" />
                            <span>核心功能验收清单</span>
                          </h3>
                          <ul>
                            {activeVersion.blueprint.coreFeatures.map((f, i) => (
                              <li key={i}>{f}</li>
                            ))}
                          </ul>
                        </div>

                        <div className="bp-card">
                          <h3>
                            <Database size={15} color="var(--emerald)" />
                            <span>Bob · AtomsCloud (D1) 数据集合规划</span>
                          </h3>
                          {activeVersion.blueprint.cloudCollections.map((col, i) => (
                            <div key={i} style={{ marginBottom: 10 }}>
                              <div
                                style={{
                                  fontFamily: 'var(--font-mono)',
                                  fontSize: 12,
                                  color: 'var(--emerald)',
                                  fontWeight: 600,
                                }}
                              >
                                collection(&quot;{col.name}&quot;)
                              </div>
                              <p style={{ margin: '4px 0' }}>{col.purpose}</p>
                              <div
                                style={{
                                  fontFamily: 'var(--font-mono)',
                                  fontSize: 11,
                                  color: 'var(--ink-55)',
                                }}
                              >
                                Fields: {col.sampleFields.join(', ')}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p style={{ color: 'var(--ink-55)', textAlign: 'center' }}>
                        等待生成首个架构蓝图...
                      </p>
                    )}
                  </div>
                )}

                {/* Tab 4: Live AtomsCloud D1 Database Inspector */}
                {workbenchTab === 'cloud' && (
                  <div className="panel-scroll">
                    <div style={{ maxWidth: 960, margin: '0 auto' }}>
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          marginBottom: 14,
                        }}
                      >
                        <div>
                          <h3 style={{ margin: 0, fontSize: 16 }}>
                            Atoms Cloud · 子应用实时云端数据库 (Cloudflare D1)
                          </h3>
                          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--ink-55)' }}>
                            预览应用通过 <code>window.AtomsCloud</code> 写入的所有业务数据均持久化在此表中，刷新或跨设备打开已发布链接永久保留。
                          </p>
                        </div>
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={() =>
                            activeProjectId && fetchCloudRecords(activeProjectId).then(setCloudRecords)
                          }
                        >
                          <RefreshCw size={13} />
                          <span>刷新数据表</span>
                        </button>
                      </div>

                      {cloudRecords.length === 0 ? (
                        <div className="bp-card" style={{ textAlign: 'center', padding: 32 }}>
                          <p>当前应用暂未写入云端记录。去 App Viewer 里提交一条数据试试！</p>
                        </div>
                      ) : (
                        <table className="cloud-table">
                          <thead>
                            <tr>
                              <th>Collection</th>
                              <th>Record Key</th>
                              <th>JSON Payload</th>
                              <th>Updated At</th>
                            </tr>
                          </thead>
                          <tbody>
                            {cloudRecords.map((rec) => (
                              <tr key={`${rec.collection}:${rec.key}`}>
                                <td
                                  style={{
                                    fontFamily: 'var(--font-mono)',
                                    color: 'var(--brand-blue-dark)',
                                    fontWeight: 500,
                                  }}
                                >
                                  {rec.collection}
                                </td>
                                <td style={{ fontFamily: 'var(--font-mono)' }}>{rec.key}</td>
                                <td
                                  style={{
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: 11.5,
                                    color: 'var(--ink-80)',
                                    wordBreak: 'break-all',
                                  }}
                                >
                                  {JSON.stringify(rec.value)}
                                </td>
                                <td
                                  style={{
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: 11,
                                    color: 'var(--ink-55)',
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  {new Date(rec.updatedAt).toLocaleTimeString()}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                )}

                {/* Tab 5: Local Isolated Backend Sandbox Console */}
                {workbenchTab === 'sandbox' && (
                  <div className="panel-scroll">
                    <div style={{ maxWidth: 960, margin: '0 auto', display: 'grid', gap: 16 }}>
                      <div
                        style={{
                          background: 'var(--bg-card)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: 12,
                          padding: 18,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                            flexWrap: 'wrap',
                          }}
                        >
                          <div>
                            <div style={{ fontSize: 15, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
                              <Server size={16} />
                              <span>独立后端运行沙箱（Local Sandbox Daemon）</span>
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  padding: '2px 8px',
                                  borderRadius: 999,
                                  background:
                                    sandboxStatus?.state === 'running'
                                      ? 'rgba(5, 150, 105, 0.12)'
                                      : sandboxStatus?.daemonAvailable
                                        ? 'rgba(245, 158, 11, 0.14)'
                                        : 'rgba(148, 163, 184, 0.18)',
                                  color:
                                    sandboxStatus?.state === 'running'
                                      ? 'var(--emerald)'
                                      : sandboxStatus?.daemonAvailable
                                        ? '#B45309'
                                        : 'var(--text-secondary)',
                                }}
                              >
                                {sandboxStatus?.state === 'running'
                                  ? `运行中 · PID ${sandboxStatus.pid} · :${sandboxStatus.port}`
                                  : sandboxStatus?.daemonAvailable
                                    ? `守护进程在线 · 当前状态: ${sandboxStatus.state}`
                                    : '守护进程未启动'}
                              </span>
                            </div>
                            <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                              macOS Seatbelt 内核隔离沙箱（支持 React/Vue/Vite 多框架与 Node/Python/Go 后端，独立预览源 + 短期作用域数据凭证）。本地一键启动命令：<code>pnpm run dev:all</code>
                            </p>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="tab-btn active"
                              disabled={sandboxBusy || (!sandboxStatus?.hasBackendFiles && !sandboxStatus?.hasSandboxProject)}
                              onClick={() => void handleSandboxSync()}
                            >
                              <RefreshCw size={13} />
                              <span>{sandboxBusy ? '执行中...' : '同步构建并启动'}</span>
                            </button>
                            <button
                              type="button"
                              className="tab-btn"
                              disabled={sandboxBusy || sandboxStatus?.state !== 'running'}
                              onClick={() => void handleSandboxRestart()}
                              title="重启后端进程，保留 SANDBOX_DATA_DIR 中的持久化数据"
                            >
                              <span>重启（保留数据）</span>
                            </button>
                            <button
                              type="button"
                              className="tab-btn"
                              disabled={sandboxBusy || sandboxStatus?.state !== 'running'}
                              onClick={() => void handleSandboxStop()}
                            >
                              <span>停止</span>
                            </button>
                            <button
                              type="button"
                              className="tab-btn"
                              disabled={sandboxBusy}
                              onClick={() => void refreshSandboxStatus(activeProjectId)}
                            >
                              <span>刷新状态</span>
                            </button>
                          </div>
                        </div>

                        <div
                          style={{
                            marginTop: 14,
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                            gap: 10,
                          }}
                        >
                          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>运行架构 / 框架</div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 3 }}>
                              {sandboxStatus?.framework || sandboxStatus?.entryFile || '未检测到（静态前端）'}
                              {sandboxStatus?.mode ? ` · ${sandboxStatus.mode}` : ''}
                            </div>
                          </div>
                          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>独立预览源 / 端口</div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 3 }}>
                              {sandboxStatus?.previewOrigin
                                ? `${sandboxStatus.previewOrigin}${sandboxStatus.frontendPort ? ` (FE:${sandboxStatus.frontendPort})` : ''}${sandboxStatus.port ? ` (BE:${sandboxStatus.port})` : ''}`
                                : sandboxStatus?.port
                                  ? `127.0.0.1:${sandboxStatus.port}`
                                  : '—'}
                            </div>
                          </div>
                          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>最近语法构建耗时</div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 3 }}>
                              {sandboxStatus?.metrics?.buildDurationMs != null
                                ? `${sandboxStatus.metrics.buildDurationMs} ms`
                                : '—'}
                            </div>
                          </div>
                          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>最近启动健康检查</div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 3 }}>
                              {sandboxStatus?.metrics?.bootDurationMs != null
                                ? `${sandboxStatus.metrics.bootDurationMs} ms`
                                : '—'}
                            </div>
                          </div>
                          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)' }}>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>构建 / 重启次数</div>
                            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 3 }}>
                              {sandboxStatus?.metrics
                                ? `${sandboxStatus.metrics.buildRuns} 次构建 / ${sandboxStatus.metrics.restartCount} 次重启`
                                : '—'}
                            </div>
                          </div>
                        </div>

                        {sandboxStatus?.lastError && (
                          <div
                            style={{
                              marginTop: 12,
                              padding: '10px 12px',
                              borderRadius: 8,
                              background: 'rgba(239, 68, 68, 0.08)',
                              border: '1px solid rgba(239, 68, 68, 0.25)',
                              color: '#B91C1C',
                              fontSize: 12.5,
                              whiteSpace: 'pre-wrap',
                            }}
                          >
                            最近错误：{sandboxStatus.lastError}
                          </div>
                        )}
                      </div>

                      <div
                        style={{
                          background: '#0B0D10',
                          color: '#E2E8F0',
                          borderRadius: 12,
                          border: '1px solid #1E293B',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            padding: '10px 14px',
                            borderBottom: '1px solid #1E293B',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            fontSize: 12,
                            color: '#94A3B8',
                          }}
                        >
                          <span>隔离沙箱运行日志（上限 64 KiB 环形缓冲）</span>
                          <span>{sandboxStatus?.logs?.entries?.length ?? 0} 条日志</span>
                        </div>
                        <pre
                          style={{
                            margin: 0,
                            padding: 14,
                            maxHeight: 360,
                            overflow: 'auto',
                            fontSize: 12,
                            lineHeight: 1.55,
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                          }}
                        >
                          {sandboxStatus?.logs?.entries && sandboxStatus.logs.entries.length > 0
                            ? sandboxStatus.logs.entries
                                .map((e) => `[${e.ts.slice(11, 19)}] [${e.stream}] ${e.text.trimEnd()}`)
                                .join('\n')
                            : sandboxStatus?.hasBackendFiles
                              ? '暂无输出日志，点击上方「同步构建并启动」即可在本地隔离沙箱中运行后端。'
                              : '当前项目为前端/React 应用；如需带独立 Node API 后端的应用，请打开左下角「沙箱」开关或在需求中说明“带独立后端/服务端校验”。'}
                        </pre>
                      </div>
                    </div>
                  </div>
                )}

                {/* Tab 6: Live Connector Execution Audit Logs & Feishu Interactive Card Preview */}
                {workbenchTab === 'logs' && (
                  <div className="panel-scroll">
                    <div style={{ maxWidth: 960, margin: '0 auto' }}>
                      <ConnectorLogStream
                        logs={connectorLogs}
                        activeProjectId={activeProjectId}
                        onRefresh={refreshConnectorLogs}
                        onOpenConfig={() => setShowConnectorsModal(true)}
                      />
                    </div>
                  </div>
                )}
              </div>
            </main>
          </div>
        </div>
      )}

      {/* ===================================================================
          Official Atoms "从现成的模板开始" Centered Template Guide Modal
          =================================================================== */}
      {showTemplateModal && (
        <div className="modal-backdrop" onClick={() => setShowTemplateModal(false)}>
          <div className="atoms-template-modal" onClick={(e) => e.stopPropagation()}>
            <header className="atoms-template-modal-header">
              <h2 className="atoms-template-modal-title">从现成的模板开始</h2>
              <button
                type="button"
                className="atoms-template-close"
                aria-label="关闭模板指南"
                onClick={() => setShowTemplateModal(false)}
              >
                <X size={18} />
              </button>
            </header>

            <div className="atoms-template-modal-body">
              <div className="atoms-card-grid">
                {CURATED_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="atoms-project-card"
                    onClick={() => void handleLaunchNewProject(tpl.prompt)}
                  >
                    <div className="atoms-card-cover">
                      <div className="atoms-card-cover-inner">
                        <CardCoverArt theme={tpl.theme} title={tpl.title} />
                      </div>
                    </div>
                    <div className="atoms-card-info">
                      <div className="atoms-card-title">{tpl.title}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="atoms-template-modal-footer">
              <button
                type="button"
                className="atoms-explore-cta"
                onClick={() => {
                  setShowTemplateModal(false);
                  goHome();
                  setHomeTab('templates');
                  setTimeout(() => discoverRef.current?.scrollIntoView({ behavior: 'smooth' }), 40);
                }}
              >
                <span>探索全部模板</span>
                <ArrowRight size={16} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Publish & Live URL Modal */}
      {showPublishModal && detail && (
        <div className="modal-backdrop" onClick={() => setShowPublishModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>发布独立在线应用</h3>
              <button className="icon-btn" onClick={() => setShowPublishModal(false)}>
                <X size={14} />
              </button>
            </div>
            <p style={{ fontSize: 13, color: 'var(--ink-55)', margin: '6px 0 12px' }}>
              发布后将生成免登录独立访问地址，访客可直接体验完整交互与 AtomsCloud 云端持久化。
            </p>

            <div
              style={{
                marginBottom: 12,
                padding: '8px 12px',
                borderRadius: 10,
                background: 'rgba(15, 23, 42, 0.04)',
                border: '1px solid var(--line-subtle)',
                fontSize: 12.5,
                color: 'var(--ink-75)',
              }}
            >
              待发布版本：<strong>{publishTargetVersionLabel || '当前预览版本'}</strong>
            </div>

            {isCodeDirty && (
              <div
                style={{
                  marginBottom: 12,
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: 'rgba(217, 119, 6, 0.1)',
                  border: '1px solid rgba(217, 119, 6, 0.35)',
                  fontSize: 12.5,
                  color: '#92400e',
                }}
              >
                代码编辑器存在未保存修改：本次发布仍会使用已保存的预览版本。如需发布最新改动，请先关闭弹窗并保存代码。
              </div>
            )}

            {publishStaleNotice && (
              <div
                style={{
                  marginBottom: 12,
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: 'rgba(220, 38, 38, 0.08)',
                  border: '1px solid rgba(220, 38, 38, 0.3)',
                  fontSize: 12.5,
                  color: '#991b1b',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span>{publishStaleNotice}</span>
                <button
                  className="pill-btn"
                  style={{ height: 28, fontSize: 12, flexShrink: 0 }}
                  onClick={() => setShowPublishModal(false)}
                >
                  去重新预览
                </button>
              </div>
            )}

            <div className="modal-field">
              <label>自定义短路径 Slug（小写字母、数字与连字符）</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  value={publishSlugInput}
                  onChange={(e) => setPublishSlugInput(e.target.value)}
                  placeholder="例如：amber-roastery"
                />
                <button
                  className="pill-btn primary"
                  style={{ height: 38 }}
                  disabled={Boolean(publishStaleNotice) || !publishTargetVersionId}
                  onClick={handlePublish}
                >
                  <Globe size={14} />
                  <span>{detail.project.publishedSlug ? '更新线上版本' : '立即发布'}</span>
                </button>
              </div>
            </div>

            {fullPublishedUrl && (
              <div
                style={{
                  marginTop: 16,
                  padding: 12,
                  borderRadius: 12,
                  background: 'rgba(5, 150, 105, 0.08)',
                  border: '1px solid rgba(5, 150, 105, 0.28)',
                }}
              >
                <div style={{ fontSize: 12, color: 'var(--emerald)', fontWeight: 600, marginBottom: 6 }}>
                  ✓ 线上地址已就绪（绑定版本：
                  {detail.versions.find((v) => v.id === detail.project.publishedVersionId)?.label || '最新版'}）
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <a
                    href={fullPublishedUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 12,
                      color: 'var(--ink-95)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {fullPublishedUrl}
                  </a>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => {
                        navigator.clipboard.writeText(fullPublishedUrl);
                        setCopiedUrl(true);
                        setTimeout(() => setCopiedUrl(false), 1800);
                      }}
                    >
                      {copiedUrl ? <Check size={13} color="var(--emerald)" /> : <Copy size={13} />}
                    </button>
                    <a
                      href={fullPublishedUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="icon-btn"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLink size={13} />
                    </a>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <ConnectorsModal
        open={showConnectorsModal}
        onClose={() => setShowConnectorsModal(false)}
        connectors={connectors}
        onConnectorsChange={(next) => {
          setConnectors(next);
          setPreviewNonce((n) => n + 1);
        }}
        activeProjectId={activeProjectId}
        logs={connectorLogs}
        onRefreshLogs={refreshConnectorLogs}
      />

      {feishuCardPreview && (
        <div
          style={{
            position: 'fixed',
            right: 20,
            bottom: 20,
            width: 356,
            zIndex: 90,
            borderRadius: 14,
            overflow: 'hidden',
            background: '#FFFFFF',
            border: '1px solid rgba(12, 12, 12, 0.14)',
            boxShadow: '0 20px 48px rgba(12, 12, 12, 0.16)',
          }}
        >
          <div
            style={{
              background: 'linear-gradient(135deg, #FF7D00 0%, #EA580C 100%)',
              color: '#fff',
              padding: '9px 13px',
              fontSize: 12.5,
              fontWeight: 600,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <span>{feishuCardPreview.title}</span>
            <button
              type="button"
              onClick={() => setFeishuCardPreview(null)}
              style={{ background: 'none', border: 0, color: '#fff', cursor: 'pointer', fontSize: 15 }}
            >
              ×
            </button>
          </div>
          <div style={{ padding: '12px 14px', fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-95)' }}>
            <div style={{ whiteSpace: 'pre-wrap' }}>{feishuCardPreview.body.replace(/\*\*/g, '')}</div>
            <div style={{ fontSize: 11, color: 'var(--ink-55)', marginTop: 6 }}>
              送达时间：{feishuCardPreview.time} · 已写入连接器执行日志
            </div>
            <div style={{ marginTop: 10, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {!showLaunchpad && (
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ height: 27, fontSize: 11.5 }}
                  onClick={() => {
                    setFeishuCardPreview(null);
                    setWorkbenchTab('logs');
                  }}
                >
                  查看完整请求日志
                </button>
              )}
              <button
                type="button"
                className="pill-btn"
                style={{ height: 27, fontSize: 11.5 }}
                onClick={() => {
                  setFeishuCardPreview(null);
                  setShowConnectorsModal(true);
                }}
              >
                换绑真实飞书群 Webhook
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Model Router & Optional BYOK Gateway Modal */}
      {showModelModal && (
        <div className="modal-backdrop" onClick={() => setShowModelModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>Atoms Router · 多模型网关配置</h3>
              <button className="icon-btn" onClick={() => setShowModelModal(false)}>
                <X size={14} />
              </button>
            </div>
            <p style={{ fontSize: 13, color: 'var(--ink-55)', margin: '6px 0 12px' }}>
              内置 Cloudflare Workers AI 多模型故障转移网关（免配置即开即用），也可按需切换主力模型或填入自定义 OpenAI 兼容端点。
            </p>

            <div className="modal-field">
              <label>内置云端主力推理模型（免费免 Key 即用）</label>
              <select value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)}>
                {AVAILABLE_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} — {m.badge}
                  </option>
                ))}
              </select>
            </div>

            <div
              style={{
                marginTop: 16,
                paddingTop: 14,
                borderTop: '1px solid var(--line-subtle)',
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--brand-blue-dark)' }}>
                可选：自定义 OpenAI 兼容 API（仅保存在当前浏览器本地）
              </div>
              <div className="modal-field">
                <label>Base URL</label>
                <input
                  value={customLlm.baseUrl || ''}
                  onChange={(e) => {
                    const next = { ...customLlm, baseUrl: e.target.value };
                    setCustomLlm(next);
                    saveCustomLlm(next);
                  }}
                  placeholder="https://api.openai.com/v1 或 https://openrouter.ai/api/v1"
                />
              </div>
              <div className="modal-field">
                <label>API Key（留空则使用内置免费云端模型）</label>
                <input
                  type="password"
                  value={customLlm.apiKey || ''}
                  onChange={(e) => {
                    const next = { ...customLlm, apiKey: e.target.value };
                    setCustomLlm(next);
                    saveCustomLlm(next);
                  }}
                  placeholder="sk-..."
                />
              </div>
              <div className="modal-field">
                <label>Model ID</label>
                <input
                  value={customLlm.model || ''}
                  onChange={(e) => {
                    const next = { ...customLlm, model: e.target.value };
                    setCustomLlm(next);
                    saveCustomLlm(next);
                  }}
                  placeholder="例如：claude-sonnet-4-5 / gpt-4.1 / deepseek-chat"
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
              {customLlm.apiKey && (
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => {
                    setCustomLlm({});
                    saveCustomLlm({});
                  }}
                >
                  清除自定义 Key
                </button>
              )}
              <button type="button" className="pill-btn primary" onClick={() => setShowModelModal(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MessageCard({
  msg,
  activeVersionId,
  onSelectVersion,
}: {
  msg: ChatMessage;
  activeVersionId: string | null;
  onSelectVersion: (versionId: string) => void;
}) {
  if (msg.role === 'user') {
    return (
      <div className="msg-block">
        <div className="msg-user">
          {msg.meta.selectedElement && (
            <div className="element-context-tag">
              🎯 {msg.meta.selectedElement.selector}
            </div>
          )}
          <div>{msg.content}</div>
        </div>
      </div>
    );
  }

  const profile = AGENTS[msg.agentId || 'alex'] || AGENTS.alex;
  const isCurrentVersion = Boolean(msg.meta.versionId && activeVersionId === msg.meta.versionId);

  return (
    <div className="msg-block">
      <div className="msg-agent">
        <div className="agent-header">
          <div className="agent-identity">
            <div className="agent-avatar" style={{ background: profile.accent }}>
              {profile.badge}
            </div>
            <span className="agent-name">{profile.name}</span>
            <span className="agent-role">{profile.roleCn}</span>
          </div>
          {msg.meta.durationMs && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ink-55)' }}>
              {(msg.meta.durationMs / 1000).toFixed(1)}s
            </span>
          )}
        </div>

        <div className="agent-content">{renderRichAgentContent(msg.content)}</div>

        {msg.meta.steps && msg.meta.steps.length > 0 && (
          <details className="activity-steps">
            <summary>Processed {msg.meta.steps.length} activity steps</summary>
            <ul>
              {msg.meta.steps.map((s, idx) => (
                <li key={idx}>{renderRichAgentContent(s)}</li>
              ))}
            </ul>
          </details>
        )}

        {msg.meta.toolCards && msg.meta.toolCards.length > 0 && (
          <div className="tool-cards-list">
            {msg.meta.toolCards.map((tc) => (
              <div key={tc.id} className="tool-card-row">
                <div className="tool-card-left">
                  <span
                    style={{
                      color: tc.status === 'warn' ? '#D97706' : 'var(--emerald)',
                      fontWeight: 700,
                    }}
                  >
                    {tc.status === 'warn' ? '⚠' : tc.tool === 'auto_repair' ? '⚡' : '✓'}
                  </span>
                  <span>{tc.label}</span>
                </div>
                {tc.detail && <span className="tool-card-detail">{tc.detail}</span>}
              </div>
            ))}
          </div>
        )}

        {msg.meta.raceCandidates && msg.meta.raceCandidates.length === 2 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
            {msg.meta.raceCandidates.map((cand) => {
              const isActive = activeVersionId === cand.versionId;
              const isWinner = msg.meta.raceWinnerSlot === cand.slot;
              return (
                <div
                  key={cand.slot}
                  className={`version-milestone-card ${isActive ? 'current' : ''}`}
                  style={{ marginTop: 0 }}
                  onClick={() => onSelectVersion(cand.versionId)}
                  title="点击切换预览此候选方案"
                >
                  <div>
                    <div className="version-milestone-title">
                      {isWinner ? '🏆 ' : '🏁 '}
                      {cand.label}
                    </div>
                    <div className="version-milestone-sub">
                      {isActive ? '● 当前预览中 · ' : '点击预览 · '}
                      {msg.meta.raceWinnerSlot
                        ? `${formatModelShort(cand.modelUsed)} (${(cand.durationMs / 1000).toFixed(1)}s)`
                        : `盲测模型 #${cand.slot} (${(cand.durationMs / 1000).toFixed(1)}s)`}
                    </div>
                  </div>
                  <Eye size={15} color="var(--brand-blue)" />
                </div>
              );
            })}
          </div>
        ) : (
          msg.meta.versionId &&
          msg.meta.versionLabel && (
            <div
              className={`version-milestone-card ${isCurrentVersion ? 'current' : ''}`}
              onClick={() => onSelectVersion(msg.meta.versionId!)}
              title="点击切换到此版本"
            >
              <div>
                <div className="version-milestone-title">{msg.meta.versionLabel}</div>
                <div className="version-milestone-sub">
                  {isCurrentVersion ? '● 当前预览版本' : '点击回退 / 预览该里程碑'}
                  {msg.meta.modelUsed ? ` · ${formatModelShort(msg.meta.modelUsed)}` : ''}
                </div>
              </div>
              <Eye size={15} color="var(--brand-blue)" />
            </div>
          )
        )}
      </div>
    </div>
  );
}

/* =========================================================================
   Official Atoms Vector Logo Mark & Wordmark
   ========================================================================= */
function ConnectorBrandStack() {
  return (
    <div className="atoms-connector-stack" aria-hidden="true">
      {/* Stripe */}
      <span className="atoms-connector-dot-icon" title="Stripe" style={{ zIndex: 5 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
          <rect width="24" height="24" rx="5" fill="#635BFF" />
          <path
            d="M11.3 9.2c0-.7.6-1 1.5-1 1.3 0 2.9.4 4.2 1.1V5.6C15.6 5 14.2 4.7 12.8 4.7c-3.4 0-5.7 1.8-5.7 4.7 0 4.6 6.3 3.9 6.3 5.9 0 .8-.7 1.1-1.7 1.1-1.5 0-3.4-.6-4.9-1.5v3.8c1.6.7 3.3 1 4.9 1 3.5 0 5.9-1.7 5.9-4.7 0-5-6.3-4.1-6.3-5.8z"
            fill="#FFFFFF"
          />
        </svg>
      </span>
      {/* Supabase */}
      <span className="atoms-connector-dot-icon" title="Supabase" style={{ zIndex: 4 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
          <path d="M13.5 2.5L4.8 13.4h6.8l-1.1 8.1 8.7-10.9h-6.8l1.1-8.1z" fill="#3ECF8E" />
        </svg>
      </span>
      {/* GitHub */}
      <span className="atoms-connector-dot-icon" title="GitHub" style={{ zIndex: 3 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="#18181B">
          <path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.34-3.37-1.34-.45-1.15-1.11-1.46-1.11-1.46-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.89 1.52 2.34 1.08 2.91.83.09-.65.35-1.08.63-1.33-2.22-.25-4.56-1.11-4.56-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02a9.56 9.56 0 0 1 5 0c1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.39.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85v2.75c0 .27.18.58.69.48A10 10 0 0 0 12 2z" />
        </svg>
      </span>
      {/* Google Ads */}
      <span className="atoms-connector-dot-icon" title="Google Ads" style={{ zIndex: 2 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
          <path d="M4.2 17.5L11 5.5l3.6 6.2-6.8 12-3.6-6.2z" fill="#FBBC04" />
          <path d="M19.8 17.5L13 5.5 9.4 11.7l6.8 12 3.6-6.2z" fill="#4285F4" />
          <circle cx="6.2" cy="18.2" r="2.8" fill="#34A853" />
        </svg>
      </span>
      {/* Google Analytics 4 */}
      <span className="atoms-connector-dot-icon" title="Google Analytics 4" style={{ zIndex: 1 }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
          <rect x="15.5" y="4" width="4" height="16" rx="2" fill="#F9AB00" />
          <rect x="10" y="10" width="4" height="10" rx="2" fill="#E37400" />
          <circle cx="6.5" cy="17.5" r="2.3" fill="#E37400" />
        </svg>
      </span>
    </div>
  );
}

function AtomsLogoMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14.0658 13.7478"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M3.32306 12.0443C3.37943 11.2398 4.88577 10.69 6.68761 10.8164C8.48946 10.9428 9.90442 11.6974 9.84807 12.5019C9.7917 13.3064 8.28536 13.8561 6.48351 13.7298C4.68167 13.6034 3.26671 12.8488 3.32306 12.0443Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M9.98062 7.43223C10.4043 5.56328 11.63 4.24839 12.7181 4.49532C13.8063 4.74226 14.3449 6.45756 13.9212 8.32651C13.4974 10.1954 12.2718 11.5103 11.1837 11.2634C10.0955 11.0165 9.5569 9.30118 9.98062 7.43223Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M0.753489 3.69218C2.03859 1.06308 4.52097 -0.363429 6.29796 0.505986C8.07494 1.37541 8.47372 4.21151 7.18864 6.8406C5.90354 9.4697 3.42116 10.8962 1.64416 10.0268C-0.132813 9.15736 -0.531592 6.32126 0.753489 3.69218Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M8.24037 0.174442C8.5148 -0.23554 9.73672 0.101818 10.9696 0.927869C12.2025 1.7539 12.9795 2.75583 12.7052 3.16585C12.4307 3.57584 11.2087 3.2386 9.97581 2.41254C8.74292 1.58648 7.96593 0.584427 8.24037 0.174442Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
    </svg>
  );
}

function AtomsWordmark() {
  return (
    <svg width="53" height="24" viewBox="0 0 53 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-label="Atoms">
      <path
        d="M10.0323 17.7553L9.08704 14.769H4.90106L3.97272 17.7553H1.71094L5.66061 6.04492H8.42876L12.3447 17.7553H10.0323ZM7.02781 8.05816H6.94341L5.44118 12.8732H8.54691L7.02781 8.05816Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M16.4501 17.7553C15.7074 17.7553 15.1392 17.5651 14.7453 17.1849C14.3627 16.7934 14.1714 16.2397 14.1714 15.5239V10.7089H12.8718V8.99767H13.5469C13.8732 8.99767 14.0927 8.92497 14.2052 8.77957C14.329 8.62299 14.3909 8.3937 14.3909 8.09172V6.59856H16.3319V8.99767H18.138V10.7089H16.3319V16.044H18.0029V17.7553H16.4501Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M23.4399 17.9566C22.8098 17.9566 22.2415 17.8503 21.7352 17.6378C21.2401 17.4253 20.8125 17.1177 20.4524 16.7151C20.1035 16.3124 19.8335 15.8315 19.6422 15.2723C19.4509 14.7019 19.3552 14.0643 19.3552 13.3597C19.3552 12.6551 19.4509 12.0231 19.6422 11.4639C19.8335 10.9047 20.1035 10.4293 20.4524 10.0378C20.8125 9.6352 21.2401 9.32762 21.7352 9.11511C22.2415 8.9026 22.8098 8.79635 23.4399 8.79635C24.0701 8.79635 24.6384 8.9026 25.1447 9.11511C25.6511 9.32762 26.0787 9.6352 26.4275 10.0378C26.7876 10.4293 27.0633 10.9047 27.2546 11.4639C27.4459 12.0231 27.5415 12.6551 27.5415 13.3597C27.5415 14.0643 27.4459 14.7019 27.2546 15.2723C27.0633 15.8315 26.7876 16.3124 26.4275 16.7151C26.0787 17.1177 25.6511 17.4253 25.1447 17.6378C24.6384 17.8503 24.0701 17.9566 23.4399 17.9566ZM23.4399 16.2286C24.0138 16.2286 24.4639 16.0552 24.7903 15.7085C25.1166 15.3617 25.2798 14.8528 25.2798 14.1818V12.5544C25.2798 11.8945 25.1166 11.3912 24.7903 11.0445C24.4639 10.6977 24.0138 10.5244 23.4399 10.5244C22.8773 10.5244 22.4328 10.6977 22.1065 11.0445C21.7802 11.3912 21.617 11.8945 21.617 12.5544V14.1818C21.617 14.8528 21.7802 15.3617 22.1065 15.7085C22.4328 16.0552 22.8773 16.2286 23.4399 16.2286Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M29.4569 17.7553V8.99767H31.6174V10.4573H31.7018C31.8706 9.9987 32.1407 9.60724 32.512 9.28288C32.8833 8.95853 33.401 8.79635 34.0649 8.79635C34.6725 8.79635 35.1957 8.94175 35.6346 9.23255C36.0734 9.52335 36.3998 9.96515 36.6136 10.5579H36.6473C36.8049 10.0658 37.1143 9.65198 37.5757 9.31644C38.0483 8.96971 38.6391 8.79635 39.348 8.79635C40.2144 8.79635 40.8783 9.09274 41.3397 9.68553C41.8123 10.2783 42.0486 11.1228 42.0486 12.2189V17.7553H39.8881V12.437C39.8881 11.1843 39.4155 10.5579 38.4703 10.5579C38.2565 10.5579 38.0483 10.5915 37.8457 10.6586C37.6544 10.7145 37.48 10.804 37.3225 10.927C37.1762 11.0389 37.0581 11.1843 36.968 11.3632C36.878 11.531 36.833 11.7323 36.833 11.9672V17.7553H34.6725V12.437C34.6725 11.1843 34.1999 10.5579 33.2547 10.5579C33.0521 10.5579 32.8496 10.5915 32.647 10.6586C32.4557 10.7145 32.2813 10.804 32.1238 10.927C31.9775 11.0389 31.8537 11.1843 31.7524 11.3632C31.6624 11.531 31.6174 11.7323 31.6174 11.9672V17.7553H29.4569Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
      <path
        d="M47.3266 17.9566C46.4826 17.9566 45.7737 17.8168 45.1998 17.5372C44.6259 17.2464 44.1196 16.8493 43.6807 16.346L44.9973 15.0709C45.3236 15.44 45.6781 15.7308 46.0606 15.9434C46.4545 16.1559 46.9046 16.2621 47.411 16.2621C47.9286 16.2621 48.2999 16.1726 48.525 15.9937C48.7613 15.8147 48.8794 15.5687 48.8794 15.2555C48.8794 14.9982 48.795 14.7969 48.6263 14.6515C48.4687 14.4949 48.193 14.3887 47.7992 14.3328L46.9215 14.2153C45.965 14.0923 45.2336 13.8239 44.7272 13.41C44.2321 12.985 43.9845 12.3699 43.9845 11.5646C43.9845 11.1395 44.0633 10.7593 44.2208 10.4237C44.3784 10.077 44.6034 9.78619 44.896 9.55132C45.1886 9.30525 45.5374 9.12071 45.9425 8.99767C46.3588 8.86346 46.8202 8.79635 47.3266 8.79635C47.7542 8.79635 48.1311 8.8299 48.4575 8.89701C48.795 8.95294 49.0989 9.04241 49.3689 9.16544C49.639 9.27729 49.8865 9.42269 50.1116 9.60165C50.3367 9.76942 50.5561 9.95956 50.7699 10.1721L49.504 11.4303C49.2451 11.1619 48.9357 10.9382 48.5756 10.7593C48.2155 10.5803 47.8217 10.4908 47.3941 10.4908C46.9215 10.4908 46.5783 10.5747 46.3645 10.7425C46.1619 10.9103 46.0606 11.1284 46.0606 11.3968C46.0606 11.6876 46.1451 11.9113 46.3138 12.0679C46.4939 12.2133 46.7921 12.3195 47.2084 12.3866L48.103 12.5041C50.0047 12.7725 50.9556 13.6337 50.9556 15.0877C50.9556 15.5127 50.8655 15.9042 50.6855 16.2621C50.5167 16.6088 50.2748 16.9108 49.9597 17.1681C49.6446 17.4141 49.262 17.6099 48.8119 17.7553C48.3731 17.8895 47.8779 17.9566 47.3266 17.9566Z"
        fill="currentColor"
        fillOpacity="0.95"
      />
    </svg>
  );
}

/* =========================================================================
   Editorial Webpage Preview Artwork for Dashboard & Template Cards
   ========================================================================= */
function CardCoverArt({ theme, title }: { theme: CoverTheme; title: string }) {
  if (theme === 'mirabelle') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'grid',
          gridTemplateColumns: '1fr 1fr 1fr',
          fontFamily: 'var(--font-serif)',
        }}
      >
        <div style={{ background: '#C5D19B', padding: 14, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 9, letterSpacing: '0.08em', fontFamily: 'var(--font-sans)' }}>MIRABELLE</span>
          <div style={{ display: 'flex', gap: 4 }}>
            <span style={{ width: 18, height: 18, borderRadius: '50%', border: '1px solid rgba(255,255,255,0.75)' }} />
            <span style={{ width: 18, height: 18, borderRadius: '50%', border: '1px solid rgba(255,255,255,0.75)' }} />
          </div>
        </div>
        <div style={{ background: '#61366B', padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ width: 46, height: 26, borderBottom: '1.5px solid #F6F0E6', borderRadius: '0 0 40px 40px' }} />
        </div>
        <div style={{ background: '#DEC353', padding: 14, color: '#241B15', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          <div style={{ fontSize: 15, lineHeight: 1.12, fontWeight: 600 }}>Draw the room, then paint it</div>
          <div style={{ fontSize: 8.5, marginTop: 8, opacity: 0.75, fontFamily: 'var(--font-sans)' }}>BOOK A COLOUR WALK</div>
        </div>
      </div>
    );
  }

  if (theme === 'windfall') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: '#FDF1D2',
          color: '#1A1412',
          padding: '16px 18px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'space-between',
          textAlign: 'center',
        }}
      >
        <span style={{ fontSize: 10, border: '1px solid #1A1412', borderRadius: 999, padding: '1px 10px', fontWeight: 600 }}>
          windfall.
        </span>
        <div style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.18, letterSpacing: '-0.02em', maxWidth: 230 }}>
          WINDFALL PLUMS ARE BECOMING SORBET IN OCTOBER.
        </div>
        <div style={{ display: 'flex', gap: 6, fontSize: 9 }}>
          <span style={{ border: '1px solid rgba(26,20,18,0.35)', borderRadius: 999, padding: '2px 8px' }}>Flavours</span>
          <span style={{ background: '#1A1412', color: '#FDF1D2', borderRadius: 999, padding: '2px 9px' }}>Order a pint</span>
        </div>
      </div>
    );
  }

  if (theme === 'ridge') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: 'linear-gradient(125deg, #F6E6C8 0%, #E7A963 100%)',
          color: '#141311',
          padding: '16px 18px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, fontWeight: 600 }}>
          <span>HIGHDAY TRAIL</span>
          <span style={{ background: '#FACC15', padding: '1px 7px', borderRadius: 999 }}>50KM ULTRA</span>
        </div>
        <div style={{ fontSize: 19, fontWeight: 800, lineHeight: 1.02, letterSpacing: '-0.03em' }}>
          RUN THE RIDGE
          <br />
          WHILE IT&apos;S LIGHT
        </div>
        <div style={{ display: 'flex', gap: 6, fontSize: 8.5 }}>
          <span style={{ border: '1px solid #141311', borderRadius: 999, padding: '2px 8px' }}>04:50 First Light</span>
          <span style={{ border: '1px solid #141311', borderRadius: 999, padding: '2px 8px' }}>See Pace Chart</span>
        </div>
      </div>
    );
  }

  if (theme === 'roastery') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: 'linear-gradient(135deg, #FAF3E8 0%, #EEDAC2 100%)',
          color: '#2A1D15',
          padding: '15px 18px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 9.5 }}>
          <span style={{ fontWeight: 700, letterSpacing: '0.06em' }}>AMBER ROASTERY</span>
          <span style={{ background: '#2A1D15', color: '#FAF3E8', padding: '2px 8px', borderRadius: 999 }}>D1 Live</span>
        </div>
        <div>
          <div style={{ fontFamily: 'var(--font-serif)', fontSize: 17, fontWeight: 600, lineHeight: 1.2 }}>
            单品手冲与秋日特调在线点单
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            <span style={{ background: '#FFFFFF', padding: '4px 8px', borderRadius: 8, fontSize: 9.5, fontWeight: 500 }}>
              埃塞俄比亚花魁 · ¥36
            </span>
            <span style={{ background: '#C26D2D', color: '#FFF', padding: '4px 8px', borderRadius: 8, fontSize: 9.5 }}>
              立即下单
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (theme === 'kanban') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: '#F4F5F8',
          padding: 14,
          display: 'grid',
          gridTemplateColumns: '1fr 1fr 1fr',
          gap: 8,
        }}
      >
        {[
          { col: '待规划', accent: '#64748B', item: '多模型网关路由' },
          { col: '研发中', accent: '#4267FF', item: '可视化点选改元素' },
          { col: '已上线', accent: '#059669', item: 'Cloudflare D1 同步' },
        ].map((c) => (
          <div
            key={c.col}
            style={{
              background: '#FFFFFF',
              borderRadius: 10,
              padding: 9,
              border: '1px solid rgba(12,12,12,0.06)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ fontSize: 9.5, fontWeight: 600, color: c.accent }}>● {c.col}</div>
            <div style={{ background: '#F8FAFC', borderRadius: 6, padding: 6, fontSize: 9.5, color: '#0F172A', fontWeight: 500 }}>
              {c.item}
            </div>
            <div style={{ height: 6, width: '65%', background: '#E2E8F0', borderRadius: 999 }} />
          </div>
        ))}
      </div>
    );
  }

  if (theme === 'pomodoro') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: '#17191E',
          color: '#F6F6F6',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, opacity: 0.7 }}>
          <span>DEEP FOCUS STUDIO</span>
          <span>SESSION #04</span>
        </div>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 28, fontWeight: 600, letterSpacing: '0.04em' }}>
            24:59
          </div>
          <div style={{ fontSize: 10, color: '#94A3B8', marginTop: 2 }}>{title}</div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 6, fontSize: 9 }}>
          <span style={{ background: '#4267FF', padding: '3px 10px', borderRadius: 999 }}>开始专注</span>
          <span style={{ background: 'rgba(255,255,255,0.1)', padding: '3px 10px', borderRadius: 999 }}>复盘归档</span>
        </div>
      </div>
    );
  }

  if (theme === 'quote') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          background: '#EFF3EE',
          color: '#18221A',
          padding: 16,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, fontWeight: 600 }}>
          <span>ESTIMATE STUDIO</span>
          <span style={{ color: '#059669' }}>● Cloud Saved</span>
        </div>
        <div style={{ background: '#FFFFFF', borderRadius: 10, padding: '10px 12px', border: '1px solid rgba(12,12,12,0.06)' }}>
          <div style={{ fontSize: 9.5, color: '#64748B' }}>预计项目总报价</div>
          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 20, fontWeight: 700, marginTop: 2 }}>
            ¥ 28,400
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, color: '#475569' }}>
          <span>✓ 品牌视觉系统</span>
          <span>✓ 响应式全栈站点</span>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        background: '#FFFFFF',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ fontSize: 10, fontWeight: 600, color: '#64748B' }}>MONTHLY SUBSCRIPTIONS</span>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13, fontWeight: 700, color: '#0C0C0C' }}>¥328/mo</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ height: 8, borderRadius: 999, background: '#F1F5F9', overflow: 'hidden', display: 'flex' }}>
          <span style={{ width: '48%', background: '#4267FF' }} />
          <span style={{ width: '30%', background: '#059669' }} />
          <span style={{ width: '22%', background: '#F59E0B' }} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, color: '#475569' }}>
          <span>AI 工具 48%</span>
          <span>云服务 30%</span>
          <span>影音 22%</span>
        </div>
      </div>
      <div style={{ fontSize: 10.5, fontWeight: 500, color: '#0F172A' }}>{title}</div>
    </div>
  );
}

export default App;
