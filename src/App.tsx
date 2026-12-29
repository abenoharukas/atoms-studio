import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Cpu,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileCode,
  FolderKanban,
  Globe,
  History,
  Layers,
  Monitor,
  MousePointerClick,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Send,
  Smartphone,
  Sparkles,
  Tablet,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  activateVersion,
  createProject,
  deleteProject,
  exportStandaloneHtml,
  fetchCloudRecords,
  fetchConnectors,
  fetchProjectDetail,
  fetchProjects,
  getWorkspaceId,
  loadCustomLlm,
  publishProject,
  saveCustomLlm,
  saveManualVersion,
  streamAgentRun,
} from './api.ts';
import type {
  AgentId,
  ChatMessage,
  CloudRecord,
  CustomLlmConfig,
  ProjectDetail,
  ProjectSummary,
  SelectedElementContext,
  ToolCard,
  VirtualFiles,
  WorkspaceConnector,
} from './types.ts';
import { AGENTS, AVAILABLE_MODELS } from './types.ts';
import { ConnectorsModal } from './ConnectorsModal.tsx';

type WorkbenchTab = 'preview' | 'code' | 'blueprint' | 'cloud';
type ViewportSize = 'desktop' | 'tablet' | 'mobile';

interface LiveStage {
  agentId: AgentId;
  statusText: string;
  toolCard?: ToolCard;
}

const STARTER_BLUEPRINTS = [
  {
    title: '极简番茄钟与每日深度工作复盘台',
    desc: '25/5 分钟专注计时器 + 任务专注统计 + AtomsCloud 云端每日复盘记录',
    prompt:
      '做一个高质感深色工业风的「番茄专注与每日复盘工作台」：包含可开始/暂停/重置的 25 分钟专注倒计时、当前专注目标绑定、今日完成番茄数卡片，以及自动持久化到 AtomsCloud 的专注历史清单（支持新增与删除记录）。',
  },
  {
    title: '自由设计师报价单与项目里程碑计算器',
    desc: '交互式服务项勾选 + 实时税费总价试算 + 云端客户报价单归档',
    prompt:
      '做一个给独立设计师用的「项目报价单生成与归档工具」：支持勾选品牌设计、网页开发、动效设计等模块并调节工时滑块，实时算出总报价与首尾款比例，点击保存可将客户报价单持久化到 AtomsCloud 列表并随时查看或删除。',
  },
  {
    title: '团队灵感投票墙与排期路线图',
    desc: '免登录提交产品点子 + 一键点赞排序 + 状态流转云端同步',
    prompt:
      '做一个免登录的产品功能投票墙（Feature Voting Board）：访客可提交新点子并选择分类标签，点击投票按钮实时累加票数并自动按热度排序，所有点子和票数通过 AtomsCloud 实时持久化。',
  },
  {
    title: '个人订阅账单管家与月度支出看板',
    desc: 'AI / 流媒体 / 云服务月度与年度折算 + 分类占比条形图',
    prompt:
      '做一个「数字订阅账单管家」Web 应用：支持录入订阅名称、金额、按月或按年计费、分类标签（AI 工具 / 开发云服务 / 影音娱乐），顶部自动折算每月固定总支出与分类占比进度条，数据保存在 AtomsCloud。',
  },
];

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [showLaunchpad, setShowLaunchpad] = useState<boolean>(false);

  const [selectedModel, setSelectedModel] = useState<string>(AVAILABLE_MODELS[0].id);
  const [customLlm, setCustomLlm] = useState<CustomLlmConfig>(() => loadCustomLlm());
  const [showModelModal, setShowModelModal] = useState<boolean>(false);
  const [showConnectorsModal, setShowConnectorsModal] = useState<boolean>(false);
  const [connectors, setConnectors] = useState<WorkspaceConnector[]>([]);
  const [showPublishModal, setShowPublishModal] = useState<boolean>(false);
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
  const [isBuilding, setIsBuilding] = useState<boolean>(false);
  const [liveStage, setLiveStage] = useState<LiveStage | null>(null);
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);

  const [activeCodeFile, setActiveCodeFile] = useState<string>('index.html');
  const [draftFiles, setDraftFiles] = useState<VirtualFiles>({});
  const [isCodeDirty, setIsCodeDirty] = useState<boolean>(false);
  const [isSavingCode, setIsSavingCode] = useState<boolean>(false);

  const [cloudRecords, setCloudRecords] = useState<CloudRecord[]>([]);
  const [toastError, setToastError] = useState<string | null>(null);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  const activeVersion = useMemo(() => {
    if (!detail) return null;
    return (
      detail.versions.find((v) => v.id === detail.project.activeVersionId) ||
      detail.versions[0] ||
      null
    );
  }, [detail]);

  const loadProject = useCallback(async (projectId: string) => {
    try {
      const d = await fetchProjectDetail(projectId);
      setDetail(d);
      setActiveProjectId(projectId);
      setSelectedModel(d.project.modelId || AVAILABLE_MODELS[0].id);
      setPublishSlugInput(d.project.publishedSlug || '');
      setRuntimeError(null);
      setSelectedElement(null);
      setInspectMode(false);
      const ver =
        d.versions.find((v) => v.id === d.project.activeVersionId) || d.versions[0] || null;
      if (ver) {
        setDraftFiles(ver.files);
        setIsCodeDirty(false);
      } else {
        setDraftFiles({});
      }
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '加载项目失败');
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [list, connData] = await Promise.all([
          fetchProjects(),
          fetchConnectors().catch(() => ({ specs: [], connectors: [] })),
        ]);
        setProjects(list);
        setConnectors(connData.connectors);
        if (list.length > 0) {
          await loadProject(list[0].id);
        } else {
          setShowLaunchpad(true);
        }
      } catch (err) {
        setToastError(err instanceof Error ? err.message : '初始化工作台失败');
      }
    })();
  }, [loadProject]);

  // Listen to Preview Sandbox Bridge Messages (Inspect Element / Runtime Error / AtomsCloud Mutation)
  useEffect(() => {
    function handleMessage(ev: MessageEvent) {
      const data = ev.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'ATOMS_ELEMENT_SELECTED' && data.element) {
        setSelectedElement(data.element as SelectedElementContext);
        setInspectMode(false);
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'ATOMS_INSPECT_TOGGLE', enabled: false },
          '*'
        );
        composerInputRef.current?.focus();
      } else if (data.type === 'ATOMS_RUNTIME_ERROR' && data.message) {
        setRuntimeError(String(data.message));
      } else if (data.type === 'ATOMS_CLOUD_MUTATED' && activeProjectId) {
        fetchCloudRecords(activeProjectId).then((recs) => {
          setCloudRecords(recs);
          setDetail((prev) =>
            prev ? { ...prev, cloudRecordCount: recs.length } : prev
          );
        });
      }
    }
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [activeProjectId]);

  useEffect(() => {
    if (workbenchTab === 'cloud' && activeProjectId) {
      fetchCloudRecords(activeProjectId).then(setCloudRecords);
    }
  }, [workbenchTab, activeProjectId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.length, liveStage]);

  const toggleInspect = () => {
    const next = !inspectMode;
    setInspectMode(next);
    if (workbenchTab !== 'preview') setWorkbenchTab('preview');
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'ATOMS_INSPECT_TOGGLE', enabled: next },
      '*'
    );
  };

  const executeAgentBuild = useCallback(
    async (
      targetProjectId: string,
      promptText: string,
      opts?: { element?: SelectedElementContext | null; healError?: string }
    ) => {
      setIsBuilding(true);
      setRuntimeError(null);
      setLiveStage({
        agentId: 'mike',
        statusText: 'Mike 正在接手任务并组建多智能体流水线...',
      });

      try {
        await streamAgentRun({
          projectId: targetProjectId,
          prompt: promptText,
          modelId: selectedModel,
          selectedElement: opts?.element,
          autoHealError: opts?.healError,
          customLlm,
          onEvent: (ev) => {
            if (ev.type === 'run_started') {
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
            } else if (ev.type === 'message_committed') {
              setDetail((prev) => {
                if (!prev || prev.project.id !== targetProjectId) return prev;
                const exists = prev.messages.some((m) => m.id === ev.message.id);
                return exists
                  ? prev
                  : { ...prev, messages: [...prev.messages, ev.message] };
              });
            } else if (ev.type === 'version_created') {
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
              setIsCodeDirty(false);
              setWorkbenchTab('preview');
              setPreviewNonce((n) => n + 1);
            } else if (ev.type === 'run_error') {
              setToastError(`构建异常：${ev.error}`);
            }
          },
        });
      } catch (err) {
        setToastError(err instanceof Error ? err.message : 'Agent 执行失败');
      } finally {
        setIsBuilding(false);
        setLiveStage(null);
      }
    },
    [selectedModel, customLlm]
  );

  // Auto-drain Follow-up Queue when current build completes
  useEffect(() => {
    if (!isBuilding && queuedPrompts.length > 0 && activeProjectId) {
      const [nextPrompt, ...rest] = queuedPrompts;
      setQueuedPrompts(rest);
      void executeAgentBuild(activeProjectId, nextPrompt);
    }
  }, [isBuilding, queuedPrompts, activeProjectId, executeAgentBuild]);

  const handleLaunchNewProject = async (initialPrompt: string) => {
    const trimmed = initialPrompt.trim();
    if (!trimmed) return;
    try {
      const shortTitle = trimmed.slice(0, 18);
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
      setLaunchpadInput('');
      await executeAgentBuild(created.id, trimmed);
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '创建项目失败');
    }
  };

  const handleSendChat = async () => {
    const trimmed = chatInput.trim();
    if (!trimmed || !activeProjectId) return;
    setChatInput('');

    if (isBuilding) {
      // Queue follow-up message without interrupting running agents!
      setQueuedPrompts((prev) => [...prev, trimmed]);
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

  const handleSwitchVersion = async (versionId: string) => {
    if (!activeProjectId) return;
    try {
      const res = await activateVersion(activeProjectId, versionId);
      setDetail((prev) => (prev ? { ...prev, project: res.project } : prev));
      setDraftFiles(res.version.files);
      setIsCodeDirty(false);
      setRuntimeError(null);
      setPreviewNonce((n) => n + 1);
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '版本切换失败');
    }
  };

  const handleSaveManualCode = async () => {
    if (!activeProjectId || !isCodeDirty) return;
    setIsSavingCode(true);
    try {
      const res = await saveManualVersion(activeProjectId, draftFiles, '源码手动微调');
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              project: res.project,
              versions: [res.version, ...prev.versions],
            }
          : prev
      );
      setIsCodeDirty(false);
      setPreviewNonce((n) => n + 1);
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '保存代码失败');
    } finally {
      setIsSavingCode(false);
    }
  };

  const handlePublish = async () => {
    if (!activeProjectId) return;
    try {
      const res = await publishProject(activeProjectId, publishSlugInput.trim() || undefined);
      setDetail((prev) => (prev ? { ...prev, project: res.project } : prev));
      setProjects((prev) => prev.map((p) => (p.id === res.project.id ? res.project : p)));
      setPublishSlugInput(res.project.publishedSlug || '');
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '发布失败');
    }
  };

  const handleDeleteProject = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await deleteProject(id);
      const remaining = projects.filter((p) => p.id !== id);
      setProjects(remaining);
      if (activeProjectId === id) {
        if (remaining.length > 0) {
          await loadProject(remaining[0].id);
        } else {
          setDetail(null);
          setActiveProjectId(null);
          setShowLaunchpad(true);
        }
      }
    } catch (err) {
      setToastError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const viewportWidth =
    viewport === 'desktop' ? '100%' : viewport === 'tablet' ? '768px' : '390px';

  const currentModelMeta =
    AVAILABLE_MODELS.find((m) => m.id === selectedModel) || AVAILABLE_MODELS[0];

  const fullPublishedUrl = detail?.project.publishedSlug
    ? `${window.location.origin}/app/${detail.project.publishedSlug}`
    : '';

  return (
    <div className="studio-root">
      {/* Top Global Bar */}
      <header className="studio-topbar">
        <div className="topbar-left">
          <div className="brand-mark" onClick={() => setShowLaunchpad(false)}>
            <div className="brand-orb">A</div>
            <span className="brand-name">ATOMS STUDIO</span>
            <span className="brand-tag">MULTI-AGENT</span>
          </div>

          {detail && !showLaunchpad && (
            <>
              <div className="divider-v" />
              <div className="active-proj-pill">
                <span className={`status-dot ${isBuilding ? 'building' : ''}`} />
                <span>{detail.project.title}</span>
                {activeVersion && (
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                    v{activeVersion.versionNum}
                  </span>
                )}
              </div>
            </>
          )}
        </div>

        <div className="topbar-right">
          <button
            className={`pill-btn ${connectors.some((c) => c.enabled) ? 'active' : ''}`}
            onClick={() => setShowConnectorsModal(true)}
            title="管理 GitHub / Supabase / Stripe / GA4 / Google Ads 等连接器"
          >
            <Plug size={14} color="var(--amber)" />
            <span>
              连接器
              {connectors.filter((c) => c.enabled).length > 0
                ? ` (${connectors.filter((c) => c.enabled).length})`
                : ''}
            </span>
          </button>

          <button
            className="pill-btn"
            onClick={() => setShowModelModal(true)}
            title="切换底层推理模型或自定义 API Key"
          >
            <Cpu size={14} color="var(--amber)" />
            <span>{customLlm.apiKey ? `Custom · ${customLlm.model || 'BYOK'}` : currentModelMeta.label}</span>
          </button>

          {detail && !showLaunchpad && activeVersion && (
            <>
              <button
                className="pill-btn"
                onClick={() => exportStandaloneHtml(detail.project.title, activeVersion.files)}
                title="下载可离线运行的单文件 HTML"
              >
                <Download size={14} />
                <span>导出</span>
              </button>

              <button
                className="pill-btn primary"
                onClick={() => {
                  setPublishSlugInput(
                    detail.project.publishedSlug ||
                      `app-${detail.project.id.replace(/^proj_/, '').slice(0, 8)}`
                  );
                  setShowPublishModal(true);
                }}
              >
                <Rocket size={14} />
                <span>{detail.project.publishedSlug ? '已发布 · 更新' : '发布上线'}</span>
              </button>
            </>
          )}
        </div>
      </header>

      {toastError && (
        <div className="issue-report-banner" style={{ zIndex: 50 }}>
          <span>⚠️ {toastError}</span>
          <button className="icon-btn" onClick={() => setToastError(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* Main Studio Body */}
      <div className="studio-body">
        {/* Left Project Switcher Rail */}
        <aside className="project-rail">
          <button
            className="new-proj-btn"
            onClick={() => {
              setShowLaunchpad(true);
              setRuntimeError(null);
            }}
          >
            <Plus size={15} />
            <span>新建智能体应用</span>
          </button>

          <button
            className="pill-btn"
            style={{ width: '100%', justifyContent: 'space-between', height: 34 }}
            onClick={() => setShowConnectorsModal(true)}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Plug size={13} color="var(--amber)" />
              <span>连接器 (Connectors)</span>
            </span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--emerald)' }}>
              {connectors.filter((c) => c.enabled).length} 已启用
            </span>
          </button>

          <div className="rail-section-label">Workspace & Showcase</div>
          <div className="project-list">
            {projects.map((p) => (
              <div
                key={p.id}
                className={`project-item ${!showLaunchpad && p.id === activeProjectId ? 'selected' : ''}`}
                onClick={() => {
                  setShowLaunchpad(false);
                  void loadProject(p.id);
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="project-item-title">{p.title}</div>
                  <div className="project-item-sub">
                    {p.isFeatured ? (
                      <span style={{ color: 'var(--amber-bright)' }}>★ 官方示例</span>
                    ) : (
                      <span>我的项目</span>
                    )}
                    {p.publishedSlug && (
                      <span style={{ color: 'var(--emerald)' }}>· 已发布</span>
                    )}
                  </div>
                </div>
                {!p.isFeatured && (
                  <button
                    className="del-proj-btn"
                    title="删除该项目"
                    onClick={(e) => handleDeleteProject(e, p.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>

          {/* 4-Agent Specialist Team Roster */}
          <div>
            <div className="rail-section-label" style={{ marginBottom: 6 }}>
              Active AI Team
            </div>
            <div className="agent-roster-box">
              {Object.values(AGENTS).map((ag) => (
                <div key={ag.id} className="roster-chip">
                  <span className="roster-dot" style={{ background: ag.accent }} />
                  <div>
                    <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{ag.name}</div>
                    <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{ag.roleCn}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </aside>

        {/* Launchpad Overlay OR Active Project Split Studio */}
        {showLaunchpad || !detail ? (
          <main className="launchpad-overlay">
            <div className="launchpad-card">
              <div className="launchpad-eyebrow">
                <Sparkles size={13} />
                <span>MIKE · EMMA · BOB · ALEX 多智能体实时协同</span>
              </div>
              <h1 className="launchpad-title">一句话想法，直接交付可交互、带云数据库的 Web 应用</h1>
              <p className="launchpad-sub">
                无需注册配置。输入你的业务需求，Mike 拆解任务简报，Emma 收敛产品规格，Bob 设计 AtomsCloud (D1) 持久化结构，Alex 编写多文件应用并支持可视化点选局部修改与一键独立 URL 发布。
              </p>

              <div className="launchpad-composer">
                <textarea
                  value={launchpadInput}
                  onChange={(e) => setLaunchpadInput(e.target.value)}
                  placeholder="描述你想构建的应用，例如：帮我做一个极简个人记账本，支持按餐饮/交通/数码分类记一笔，顶部显示本月总支出卡片，数据持久化保存..."
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void handleLaunchNewProject(launchpadInput);
                    }
                  }}
                />
                <div className="launchpad-composer-foot">
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    当前模型：<strong style={{ color: 'var(--amber-bright)' }}>{currentModelMeta.label}</strong> · 按 ⌘/Ctrl + Enter 立即启动
                  </span>
                  <button
                    className="pill-btn primary"
                    disabled={!launchpadInput.trim() || isBuilding}
                    onClick={() => void handleLaunchNewProject(launchpadInput)}
                  >
                    <Sparkles size={14} />
                    <span>启动智能体团队构建</span>
                  </button>
                </div>
              </div>

              <div className="rail-section-label" style={{ marginTop: 22 }}>
                或者点选一个场景蓝图一键体验实时生成：
              </div>
              <div className="starter-grid">
                {STARTER_BLUEPRINTS.map((item) => (
                  <button
                    key={item.title}
                    className="starter-card"
                    onClick={() => void handleLaunchNewProject(item.prompt)}
                  >
                    <div className="starter-card-title">{item.title}</div>
                    <div className="starter-card-desc">{item.desc}</div>
                  </button>
                ))}
              </div>
            </div>
          </main>
        ) : (
          <>
            {/* Left Chat & Multi-Agent Activity Stream */}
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
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, color: AGENTS[liveStage.agentId].accent }}>
                        {AGENTS[liveStage.agentId].name} · {AGENTS[liveStage.agentId].roleCn}
                      </div>
                      <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 2 }}>
                        {liveStage.statusText}
                      </div>
                    </div>
                  </div>
                )}
                <div ref={chatEndRef} />
              </div>

              {/* Follow-up Queue & Point-to-Edit Chip & Input */}
              <div className="chat-composer-wrap">
                {queuedPrompts.length > 0 && (
                  <div className="queue-box">
                    <div style={{ fontWeight: 700, color: 'var(--sky)' }}>
                      排队中的追加指令 ({queuedPrompts.length}) · 当前任务完成后自动执行
                    </div>
                    {queuedPrompts.map((qp, idx) => (
                      <div key={idx} className="queue-item">
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {idx + 1}. {qp}
                        </span>
                        <button
                          style={{ background: 'none', border: 0, color: 'var(--text-muted)', cursor: 'pointer' }}
                          onClick={() => setQueuedPrompts((prev) => prev.filter((_, i) => i !== idx))}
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
                      🎯 已锁定元素: <strong>{selectedElement.selector}</strong>
                      {selectedElement.textSnippet ? ` "${selectedElement.textSnippet.slice(0, 22)}"` : ''}
                    </div>
                    <button
                      style={{ background: 'none', border: 0, color: 'var(--amber-bright)', cursor: 'pointer' }}
                      onClick={() => setSelectedElement(null)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                )}

                <div className="composer-box">
                  <textarea
                    ref={composerInputRef}
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder={
                      selectedElement
                        ? `告诉 Alex 如何修改 ${selectedElement.selector}（例如：改成深琥珀渐变并加大字号）...`
                        : isBuilding
                          ? '智能体正在构建中，现在发送的消息会自动进入排队队列...'
                          : '继续迭代需求（例如：增加按关键词搜索过滤，或者把配色改成深色黑金风）...'
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSendChat();
                      }
                    }}
                  />
                  <div className="composer-actions">
                    <button
                      type="button"
                      className={`pill-btn ${inspectMode ? 'active' : ''}`}
                      style={{ height: 27, fontSize: 11.5 }}
                      onClick={toggleInspect}
                      title="在右侧预览画面上直接点击任意按钮或卡片进行局部修改"
                    >
                      <MousePointerClick size={13} />
                      <span>{inspectMode ? '请点击右侧画面元素...' : '点选改元素'}</span>
                    </button>

                    <button
                      type="button"
                      className="send-btn"
                      disabled={!chatInput.trim()}
                      onClick={() => void handleSendChat()}
                    >
                      <Send size={12} />
                      <span>{isBuilding ? '加入队列' : '发送'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </section>

            {/* Right Multi-Mode Engineering Workbench */}
            <main className="workbench-pane">
              <div className="workbench-toolbar">
                <div className="tab-group">
                  <button
                    className={`tab-btn ${workbenchTab === 'preview' ? 'active' : ''}`}
                    onClick={() => setWorkbenchTab('preview')}
                  >
                    <Eye size={13} />
                    <span>App Viewer</span>
                  </button>
                  <button
                    className={`tab-btn ${workbenchTab === 'code' ? 'active' : ''}`}
                    onClick={() => setWorkbenchTab('code')}
                  >
                    <Code2 size={13} />
                    <span>Code {isCodeDirty ? '●' : ''}</span>
                  </button>
                  <button
                    className={`tab-btn ${workbenchTab === 'blueprint' ? 'active' : ''}`}
                    onClick={() => setWorkbenchTab('blueprint')}
                  >
                    <Layers size={13} />
                    <span>Blueprint</span>
                  </button>
                  <button
                    className={`tab-btn ${workbenchTab === 'cloud' ? 'active' : ''}`}
                    onClick={() => setWorkbenchTab('cloud')}
                  >
                    <Database size={13} />
                    <span>Atoms Cloud ({detail.cloudRecordCount})</span>
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {workbenchTab === 'preview' && (
                    <div className="tab-group">
                      <button
                        className={`tab-btn ${viewport === 'desktop' ? 'active' : ''}`}
                        onClick={() => setViewport('desktop')}
                        title="桌面端视口"
                      >
                        <Monitor size={13} />
                      </button>
                      <button
                        className={`tab-btn ${viewport === 'tablet' ? 'active' : ''}`}
                        onClick={() => setViewport('tablet')}
                        title="平板端视口 (768px)"
                      >
                        <Tablet size={13} />
                      </button>
                      <button
                        className={`tab-btn ${viewport === 'mobile' ? 'active' : ''}`}
                        onClick={() => setViewport('mobile')}
                        title="手机端视口 (390px)"
                      >
                        <Smartphone size={13} />
                      </button>
                    </div>
                  )}

                  {detail.versions.length > 0 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <History size={13} color="var(--text-muted)" />
                      <select
                        value={activeVersion?.id || ''}
                        onChange={(e) => void handleSwitchVersion(e.target.value)}
                        style={{
                          height: 30,
                          borderRadius: 7,
                          background: 'var(--bg-elevated)',
                          color: 'var(--text-primary)',
                          border: '1px solid var(--line-subtle)',
                          padding: '0 8px',
                          fontSize: 12,
                          maxWidth: 210,
                        }}
                      >
                        {detail.versions.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <button
                    className="icon-btn"
                    onClick={() => setPreviewNonce((n) => n + 1)}
                    title="强制刷新预览沙盒"
                  >
                    <RefreshCw size={13} />
                  </button>
                </div>
              </div>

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
                    <button className="pill-btn primary" style={{ height: 28 }} onClick={handleAutoHeal}>
                      <Wrench size={12} />
                      <span>让 Alex 一键修复</span>
                    </button>
                    <button className="icon-btn" style={{ height: 28 }} onClick={() => setRuntimeError(null)}>
                      <X size={12} />
                    </button>
                  </div>
                </div>
              )}

              {/* Tab 1: Live App Viewer */}
              {workbenchTab === 'preview' && (
                <div className="preview-stage">
                  <div className="preview-frame-shell" style={{ width: viewportWidth }}>
                    <div className="preview-url-bar">
                      <div className="traffic-dots">
                        <span />
                        <span />
                        <span />
                      </div>
                      <div>
                        {detail.project.publishedSlug
                          ? `/app/${detail.project.publishedSlug}`
                          : `studio://preview/${detail.project.id}`}
                        {inspectMode ? ' · [点选元素模式开启]' : ''}
                      </div>
                      <div>
                        {detail.project.publishedSlug && (
                          <a
                            href={`/app/${detail.project.publishedSlug}`}
                            target="_blank"
                            rel="noreferrer"
                            style={{ color: 'var(--amber-bright)', display: 'inline-flex', alignItems: 'center', gap: 4, textDecoration: 'none' }}
                          >
                            <span>新窗口打开</span>
                            <ExternalLink size={11} />
                          </a>
                        )}
                      </div>
                    </div>
                    <iframe
                      ref={iframeRef}
                      title="Atoms App Viewer"
                      className="preview-iframe"
                      src={`/api/projects/${encodeURIComponent(detail.project.id)}/preview?versionId=${encodeURIComponent(activeVersion?.id || '')}&workspaceId=${encodeURIComponent(getWorkspaceId())}&n=${previewNonce}`}
                      onLoad={() => {
                        if (inspectMode) {
                          iframeRef.current?.contentWindow?.postMessage(
                            { type: 'ATOMS_INSPECT_TOGGLE', enabled: true },
                            '*'
                          );
                        }
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Tab 2: Multi-File Code Editor */}
              {workbenchTab === 'code' && (
                <div className="code-workbench">
                  <div className="file-tree">
                    <div className="rail-section-label" style={{ marginBottom: 6 }}>
                      Project Files
                    </div>
                    {Object.keys(draftFiles).map((path) => (
                      <button
                        key={path}
                        className={`file-tree-btn ${activeCodeFile === path ? 'active' : ''}`}
                        onClick={() => setActiveCodeFile(path)}
                      >
                        <FileCode size={14} />
                        <span>{path}</span>
                      </button>
                    ))}
                  </div>
                  <div className="code-editor-area">
                    <div className="code-editor-head">
                      <span>{activeCodeFile}</span>
                      <div style={{ display: 'flex', gap: 8 }}>
                        {isCodeDirty && (
                          <button
                            className="pill-btn primary"
                            style={{ height: 26, fontSize: 11.5 }}
                            disabled={isSavingCode}
                            onClick={handleSaveManualCode}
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
                          <FolderKanban size={15} />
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
                          <Sparkles size={15} />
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
                          <Database size={15} />
                          <span>Bob · AtomsCloud (D1) 数据集合规划</span>
                        </h3>
                        {activeVersion.blueprint.cloudCollections.map((col, i) => (
                          <div key={i} style={{ marginBottom: 10 }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--emerald)' }}>
                              collection("{col.name}")
                            </div>
                            <p style={{ margin: '4px 0' }}>{col.purpose}</p>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                              Fields: {col.sampleFields.join(', ')}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <p style={{ color: 'var(--text-muted)', textAlign: 'center' }}>等待生成首个架构蓝图...</p>
                  )}
                </div>
              )}

              {/* Tab 4: Live AtomsCloud D1 Database Inspector */}
              {workbenchTab === 'cloud' && (
                <div className="panel-scroll">
                  <div style={{ maxWidth: 960, margin: '0 auto' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                      <div>
                        <h3 style={{ margin: 0, fontSize: 16 }}>Atoms Cloud · 子应用实时云端数据库 (Cloudflare D1)</h3>
                        <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          右侧预览应用通过 <code>window.AtomsCloud</code> 写入的所有业务数据均持久化在此表中，刷新页面或跨设备打开已发布链接数据永久保留。
                        </p>
                      </div>
                      <button
                        className="pill-btn"
                        onClick={() => activeProjectId && fetchCloudRecords(activeProjectId).then(setCloudRecords)}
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
                              <td style={{ fontFamily: 'var(--font-mono)', color: 'var(--amber-bright)' }}>
                                {rec.collection}
                              </td>
                              <td style={{ fontFamily: 'var(--font-mono)' }}>{rec.key}</td>
                              <td style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: '#d1d5db', wordBreak: 'break-all' }}>
                                {JSON.stringify(rec.value)}
                              </td>
                              <td style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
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
            </main>
          </>
        )}
      </div>

      {/* Publish & Live URL Modal */}
      {showPublishModal && detail && (
        <div className="modal-backdrop" onClick={() => setShowPublishModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>🚀 发布独立在线应用 (Publish to Live URL)</h3>
              <button className="icon-btn" onClick={() => setShowPublishModal(false)}>
                <X size={14} />
              </button>
            </div>
            <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: '6px 0 14px' }}>
              发布后将生成免登录独立访问地址，访客可直接体验完整交互与 AtomsCloud 云端持久化。后续在编辑器中的草稿改动不会影响线上，直到你点击「更新线上版本」。
            </p>

            <div className="modal-field">
              <label>自定义短路径 Slug（仅限小写字母、数字与连字符）</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  value={publishSlugInput}
                  onChange={(e) => setPublishSlugInput(e.target.value)}
                  placeholder="例如：amber-roastery"
                />
                <button className="pill-btn primary" style={{ height: 36 }} onClick={handlePublish}>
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
                  borderRadius: 10,
                  background: 'rgba(16,185,129,0.1)',
                  border: '1px solid rgba(16,185,129,0.35)',
                }}
              >
                <div style={{ fontSize: 11.5, color: 'var(--emerald)', fontWeight: 700, marginBottom: 6 }}>
                  ✓ 线上地址已就绪（当前绑定版本：{detail.versions.find((v) => v.id === detail.project.publishedVersionId)?.label || '最新版'}）
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <a
                    href={fullPublishedUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 12,
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {fullPublishedUrl}
                  </a>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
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
      />

      {/* Model Router & Optional BYOK Gateway Modal */}
      {showModelModal && (
        <div className="modal-backdrop" onClick={() => setShowModelModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3>⚡ Atoms Router · 多模型网关配置</h3>
              <button className="icon-btn" onClick={() => setShowModelModal(false)}>
                <X size={14} />
              </button>
            </div>
            <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: '6px 0 12px' }}>
              默认内置 Cloudflare Workers AI 多模型自动故障转移网关（免配置开箱即用）。你也可以按需切换主力模型或填入自定义 OpenAI 兼容端点。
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
              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--amber-bright)' }}>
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

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              {customLlm.apiKey && (
                <button
                  className="pill-btn"
                  onClick={() => {
                    setCustomLlm({});
                    saveCustomLlm({});
                  }}
                >
                  清除自定义 Key
                </button>
              )}
              <button className="pill-btn primary" onClick={() => setShowModelModal(false)}>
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
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)' }}>
              {(msg.meta.durationMs / 1000).toFixed(1)}s
            </span>
          )}
        </div>

        <div className="agent-content">{msg.content}</div>

        {/* Expandable Activity Steps (Mike's Processed N steps) */}
        {msg.meta.steps && msg.meta.steps.length > 0 && (
          <details className="activity-steps">
            <summary>Processed {msg.meta.steps.length} activity steps</summary>
            <ul>
              {msg.meta.steps.map((s, idx) => (
                <li key={idx}>{s}</li>
              ))}
            </ul>
          </details>
        )}

        {/* Tool Execution Cards */}
        {msg.meta.toolCards && msg.meta.toolCards.length > 0 && (
          <div className="tool-cards-list">
            {msg.meta.toolCards.map((tc) => (
              <div key={tc.id} className="tool-card-row">
                <div className="tool-card-left">
                  <span style={{ color: 'var(--emerald)' }}>✓</span>
                  <span>{tc.label}</span>
                </div>
                {tc.detail && <span className="tool-card-detail">{tc.detail}</span>}
              </div>
            ))}
          </div>
        )}

        {/* Clickable Version Milestone Card */}
        {msg.meta.versionId && msg.meta.versionLabel && (
          <div
            className="version-milestone-card"
            onClick={() => onSelectVersion(msg.meta.versionId!)}
            title="点击切换到此版本"
          >
            <div>
              <div className="version-milestone-title">{msg.meta.versionLabel}</div>
              <div className="version-milestone-sub">
                {activeVersionId === msg.meta.versionId ? '● 当前预览版本' : '点击回退/预览该里程碑'}
              </div>
            </div>
            <Eye size={15} color="var(--emerald)" />
          </div>
        )}
      </div>
    </div>
  );
}

export default App;
