import {
  Activity,
  BarChart3,
  Check,
  ChevronRight,
  Copy,
  CreditCard,
  Database,
  ExternalLink,
  GitBranch,
  Globe,
  Plug,
  RefreshCw,
  Search,
  Send,
  Trash2,
  UploadCloud,
  Webhook,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  clearConnectorLogs,
  disconnectConnector,
  fetchConnectorLogs,
  fetchSupabaseMigrationSql,
  fetchWebhookLogs,
  getWorkspaceId,
  pushProjectToGithub,
  saveConnector,
  testConnector,
  triggerFeishuDemoNotify,
} from './api.ts';
import type { WebhookLogItem } from './api.ts';
import type { ConnectorExecutionLog, ConnectorId, WorkspaceConnector } from './types.ts';
import { CONNECTOR_SPECS } from './types.ts';

interface Props {
  open: boolean;
  onClose: () => void;
  connectors: WorkspaceConnector[];
  onConnectorsChange: (next: WorkspaceConnector[]) => void;
  activeProjectId: string | null;
  logs: ConnectorExecutionLog[];
  onRefreshLogs: () => Promise<void>;
}

export function ConnectorsModal({
  open,
  onClose,
  connectors,
  onConnectorsChange,
  activeProjectId,
  logs,
  onRefreshLogs,
}: Props) {
  const [modalTab, setModalTab] = useState<'providers' | 'logs'>('providers');
  const [search, setSearch] = useState<string>('');
  const [expandedId, setExpandedId] = useState<ConnectorId | null>(null);
  const [draftConfig, setDraftConfig] = useState<Record<string, string>>({});
  const [testing, setTesting] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string; url?: string } | null>(null);
  const [sqlPreview, setSqlPreview] = useState<string | null>(null);
  const [copiedSql, setCopiedSql] = useState<boolean>(false);
  const [webhookLogs, setWebhookLogs] = useState<WebhookLogItem[]>([]);

  const connMap = useMemo(() => {
    const m = new Map<ConnectorId, WorkspaceConnector>();
    for (const c of connectors) {
      if (c.enabled) m.set(c.providerId, c);
    }
    return m;
  }, [connectors]);

  useEffect(() => {
    if (open) {
      void onRefreshLogs();
    }
  }, [open, onRefreshLogs]);

  if (!open) return null;

  const filteredSpecs = CONNECTOR_SPECS.filter((s) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.id.toLowerCase().includes(q)
    );
  });

  const openProvider = (id: ConnectorId) => {
    if (expandedId === id) {
      setExpandedId(null);
      setFeedback(null);
      setSqlPreview(null);
      return;
    }
    const existing = connMap.get(id);
    setDraftConfig(existing?.config ? { ...existing.config } : {});
    setExpandedId(id);
    setFeedback(null);
    setSqlPreview(null);
    if (id === 'webhook') {
      void fetchWebhookLogs().then(setWebhookLogs);
    }
  };

  const handleTest = async (id: ConnectorId) => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await testConnector(id, draftConfig);
      setFeedback({ ok: res.ok, text: res.message });
      if (id === 'webhook') {
        setWebhookLogs(await fetchWebhookLogs());
      }
      await onRefreshLogs();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : '测试失败' });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (id: ConnectorId) => {
    setSaving(true);
    setFeedback(null);
    try {
      const next = await saveConnector(id, draftConfig, true);
      onConnectorsChange(next);
      setFeedback({
        ok: true,
        text: '✓ 连接器已保存并激活！后续智能体构建与预览沙盒已自动挂载该集成。',
      });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const handleDisconnect = async (id: ConnectorId) => {
    setSaving(true);
    try {
      const next = await disconnectConnector(id);
      onConnectorsChange(next);
      setDraftConfig({});
      setFeedback({ ok: true, text: '已断开该连接器' });
    } finally {
      setSaving(false);
    }
  };

  const handlePushGithub = async () => {
    if (!activeProjectId) return;
    setTesting(true);
    setFeedback(null);
    try {
      await saveConnector('github', draftConfig, true).then(onConnectorsChange);
      const res = await pushProjectToGithub(activeProjectId);
      if (res.ok && res.repoUrl) {
        setFeedback({
          ok: true,
          text: `✓ 成功推送 ${res.pushedFiles?.join(', ')} 到 GitHub！`,
          url: res.repoUrl,
        });
      } else {
        setFeedback({ ok: false, text: res.error || '推送失败' });
      }
      await onRefreshLogs();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : '推送异常' });
    } finally {
      setTesting(false);
    }
  };

  const handleGenerateSql = async () => {
    if (!activeProjectId) return;
    const sql = await fetchSupabaseMigrationSql(activeProjectId);
    setSqlPreview(sql);
    await onRefreshLogs();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{
          width: 720,
          maxHeight: '86vh',
          display: 'flex',
          flexDirection: 'column',
          padding: 0,
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: '20px 24px 14px',
            borderBottom: '1px solid var(--line-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Plug size={18} color="var(--brand-blue)" />
              <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>将你的工具连接到 Atoms</h3>
              <span className="brand-tag">{connMap.size} 已连接</span>
            </div>
            <p style={{ margin: '6px 0 12px', fontSize: 13, color: 'var(--text-secondary)' }}>
              启用后会自动注入子应用运行时，且每一次飞书卡片投递、Stripe 收银、Google Ads 转化与 GitHub 推送都会写入 D1 审计日志。
            </p>
            <div className="tab-group">
              <button
                type="button"
                className={`tab-btn ${modalTab === 'providers' ? 'active' : ''}`}
                onClick={() => setModalTab('providers')}
              >
                <Plug size={12.5} />
                <span>连接器配置 ({CONNECTOR_SPECS.length})</span>
              </button>
              <button
                type="button"
                className={`tab-btn ${modalTab === 'logs' ? 'active' : ''}`}
                onClick={() => {
                  setModalTab('logs');
                  void onRefreshLogs();
                }}
              >
                <Activity size={12.5} />
                <span>执行审计日志 ({logs.length})</span>
              </button>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        {modalTab === 'logs' ? (
          <div style={{ flex: 1, overflowY: 'auto', padding: '16px 24px 24px', background: 'var(--beige-100)' }}>
            <ConnectorLogStream
              logs={logs}
              activeProjectId={activeProjectId}
              onRefresh={onRefreshLogs}
            />
          </div>
        ) : (
          <>
            {/* Search Input */}
            <div style={{ padding: '12px 24px', borderBottom: '1px solid var(--line-subtle)', background: 'var(--beige-100)' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  background: 'var(--beige-50)',
                  border: '1px solid var(--line-strong)',
                  borderRadius: 999,
                  padding: '8px 14px',
                }}
              >
                <Search size={14} color="var(--text-muted)" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索连接器提供方（GitHub、Supabase、Stripe、Google Ads、飞书...）"
                  style={{
                    flex: 1,
                    background: 'transparent',
                    border: 0,
                    color: 'var(--text-primary)',
                    fontSize: 13,
                    outline: 'none',
                  }}
                />
              </div>
            </div>

            {/* Provider List */}
            <div style={{ flex: 1, overflowY: 'auto', padding: '14px 24px 22px' }}>
          {filteredSpecs.map((spec) => {
            const connected = connMap.has(spec.id);
            const isOpen = expandedId === spec.id;

            return (
              <div
                key={spec.id}
                style={{
                  border: `1px solid ${
                    isOpen
                      ? 'rgba(66, 103, 255, 0.42)'
                      : connected
                        ? 'rgba(5, 150, 105, 0.35)'
                        : 'var(--line-strong)'
                  }`,
                  borderRadius: 16,
                  background: isOpen ? 'var(--beige-50)' : 'var(--beige-50)',
                  boxShadow: isOpen ? '0 8px 24px rgba(12, 12, 12, 0.06)' : 'none',
                  marginBottom: 10,
                  overflow: 'hidden',
                  transition: 'all 0.15s',
                }}
              >
                {/* Row Header */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '14px 16px',
                    gap: 14,
                    cursor: 'pointer',
                  }}
                  onClick={() => openProvider(spec.id)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 13, minWidth: 0 }}>
                    <div
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 10,
                        background: 'var(--beige-100)',
                        border: '1px solid var(--line-subtle)',
                        display: 'grid',
                        placeItems: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <ProviderIcon id={spec.id} color={spec.accent} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontWeight: 600, fontSize: 14, color: 'var(--text-primary)' }}>{spec.name}</span>
                        {connected && (
                          <span
                            style={{
                              fontSize: 11,
                              padding: '1px 8px',
                              borderRadius: 999,
                              background: 'rgba(5, 150, 105, 0.10)',
                              color: 'var(--emerald)',
                              fontWeight: 600,
                            }}
                          >
                            ● 已连接
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 12.5,
                          color: 'var(--text-secondary)',
                          marginTop: 2,
                        }}
                      >
                        {spec.description}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    className={`pill-btn ${connected ? 'active' : ''}`}
                    style={{ borderRadius: 999 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      openProvider(spec.id);
                    }}
                  >
                    <span>{connected ? '配置' : '连接'}</span>
                    <ChevronRight
                      size={13}
                      style={{
                        transform: isOpen ? 'rotate(90deg)' : 'none',
                        transition: 'transform 0.15s',
                      }}
                    />
                  </button>
                </div>

                {/* Expanded Configuration Drawer */}
                {isOpen && (
                  <div
                    style={{
                      padding: '14px 16px 16px',
                      borderTop: '1px solid var(--line-subtle)',
                      background: 'var(--beige-100)',
                    }}
                  >
                    <div
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11.5,
                        color: 'var(--brand-blue)',
                        marginBottom: 10,
                      }}
                    >
                      ⚡ 运行时效果：{spec.runtimeEffect}
                    </div>

                    {spec.fields.map((field) => (
                      <div key={field.key} className="modal-field" style={{ marginTop: 9 }}>
                        <label>{field.label}</label>
                        <input
                          type={field.secret ? 'password' : 'text'}
                          value={draftConfig[field.key] || ''}
                          placeholder={field.placeholder}
                          onChange={(e) =>
                            setDraftConfig((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                        />
                        {field.helper && (
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                            {field.helper}
                          </div>
                        )}
                      </div>
                    ))}

                    {feedback && (
                      <div
                        style={{
                          marginTop: 12,
                          padding: '9px 12px',
                          borderRadius: 10,
                          fontSize: 12.5,
                          background: feedback.ok
                            ? 'rgba(5, 150, 105, 0.09)'
                            : 'rgba(225, 29, 72, 0.08)',
                          border: `1px solid ${
                            feedback.ok ? 'rgba(5, 150, 105, 0.28)' : 'rgba(225, 29, 72, 0.28)'
                          }`,
                          color: feedback.ok ? '#065f46' : '#be123c',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <span>{feedback.text}</span>
                        {feedback.url && (
                          <a
                            href={feedback.url}
                            target="_blank"
                            rel="noreferrer"
                            style={{
                              color: 'var(--brand-blue)',
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <span>查看仓库</span>
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                    )}

                    {sqlPreview && spec.id === 'supabase' && (
                      <div style={{ marginTop: 12 }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginBottom: 4,
                            fontSize: 11.5,
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span>可直接粘贴至 Supabase SQL Editor 执行：</span>
                          <button
                            className="icon-btn"
                            style={{ height: 26 }}
                            onClick={() => {
                              navigator.clipboard.writeText(sqlPreview);
                              setCopiedSql(true);
                              setTimeout(() => setCopiedSql(false), 1600);
                            }}
                          >
                            {copiedSql ? <Check size={12} color="var(--emerald)" /> : <Copy size={12} />}
                            <span>复制 SQL</span>
                          </button>
                        </div>
                        <pre
                          style={{
                            margin: 0,
                            padding: 12,
                            borderRadius: 10,
                            background: 'var(--beige-50)',
                            border: '1px solid var(--line-strong)',
                            fontFamily: 'var(--font-mono)',
                            fontSize: 11.5,
                            color: 'var(--text-primary)',
                            overflowX: 'auto',
                            maxHeight: 160,
                          }}
                        >
                          {sqlPreview}
                        </pre>
                      </div>
                    )}

                    {/* Action Buttons */}
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginTop: 14,
                        flexWrap: 'wrap',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={testing}
                          onClick={() => void handleTest(spec.id)}
                        >
                          <span>{testing ? '校验中...' : '测试连通性'}</span>
                        </button>

                        {spec.id === 'github' && activeProjectId && (
                          <button
                            type="button"
                            className="pill-btn"
                            disabled={testing}
                            onClick={() => void handlePushGithub()}
                          >
                            <UploadCloud size={13} />
                            <span>一键推送当前应用代码到 GitHub</span>
                          </button>
                        )}

                        {spec.id === 'supabase' && activeProjectId && (
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => void handleGenerateSql()}
                          >
                            <Database size={13} />
                            <span>生成当前项目 Postgres 建表 SQL</span>
                          </button>
                        )}

                        {spec.id === 'webhook' && (
                          <>
                            <button
                              type="button"
                              className="pill-btn active"
                              disabled={testing}
                              onClick={async () => {
                                setTesting(true);
                                setFeedback(null);
                                try {
                                  if (draftConfig.webhookUrl?.trim()) {
                                    const next = await saveConnector('webhook', draftConfig, true);
                                    onConnectorsChange(next);
                                  }
                                  const res = await triggerFeishuDemoNotify({
                                    projectId: activeProjectId,
                                    scenario: activeProjectId?.includes('sprint') ? 'sprint_ship' : 'cafe_order',
                                  });
                                  setFeedback({ ok: res.ok, text: res.message });
                                  setWebhookLogs(await fetchWebhookLogs());
                                  await onRefreshLogs();
                                } finally {
                                  setTesting(false);
                                }
                              }}
                            >
                              <Send size={12.5} />
                              <span>发送业务卡片示例到飞书</span>
                            </button>

                            <button
                              type="button"
                              className="pill-btn"
                              disabled={testing}
                              onClick={async () => {
                                const loopbackUrl = `${window.location.origin}/api/webhook-sink/${encodeURIComponent(getWorkspaceId())}`;
                                const cfg = { ...draftConfig, webhookUrl: loopbackUrl };
                                setDraftConfig(cfg);
                                setTesting(true);
                                try {
                                  const next = await saveConnector('webhook', cfg, true);
                                  onConnectorsChange(next);
                                  const res = await testConnector('webhook', cfg);
                                  setFeedback({ ok: res.ok, text: res.message });
                                  setWebhookLogs(await fetchWebhookLogs());
                                  await onRefreshLogs();
                                } finally {
                                  setTesting(false);
                                }
                              }}
                            >
                              <Webhook size={13} />
                              <span>切回内置沙盒接收器</span>
                            </button>
                          </>
                        )}
                      </div>

                      <div style={{ display: 'flex', gap: 8 }}>
                        {connected && (
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ color: 'var(--rose)' }}
                            disabled={saving}
                            onClick={() => void handleDisconnect(spec.id)}
                          >
                            断开
                          </button>
                        )}
                        <button
                          type="button"
                          className="pill-btn primary"
                          disabled={saving}
                          onClick={() => void handleSave(spec.id)}
                        >
                          <span>{saving ? '保存中...' : connected ? '更新配置' : '保存并启用连接'}</span>
                        </button>
                      </div>
                    </div>
                    {spec.id === 'webhook' && webhookLogs.length > 0 && (
                      <div style={{ marginTop: 14 }}>
                        <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--emerald)', marginBottom: 6 }}>
                          ✓ 实时收到的飞书 / Webhook 回调卡片记录（最近 {webhookLogs.length} 条）：
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 160, overflowY: 'auto' }}>
                          {webhookLogs.map((item) => (
                              <div
                                key={item.id}
                                style={{
                                  padding: '8px 10px',
                                  borderRadius: 10,
                                  background: 'var(--beige-50)',
                                  border: '1px solid rgba(5, 150, 105, 0.25)',
                                  fontSize: 11.5,
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-primary)', fontWeight: 600 }}>
                                  <span>{String(item.data.title || '🔔 飞书交互卡片')}</span>
                                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--text-muted)' }}>
                                    {new Date(item.receivedAt).toLocaleTimeString()}
                                  </span>
                                </div>
                              <div style={{ color: 'var(--text-secondary)', marginTop: 3, whiteSpace: 'pre-wrap' }}>
                                {String(item.data.markdown || JSON.stringify(item.data))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
          </>
        )}
      </div>
    </div>
  );
}

const PROVIDER_LABELS: Record<ConnectorId, { label: string; color: string }> = {
  webhook: { label: '飞书群机器人', color: '#00B2A9' },
  stripe: { label: 'Stripe 收银台', color: '#635BFF' },
  google_ads: { label: 'Google Ads', color: '#34A853' },
  ga4: { label: 'Google Analytics 4', color: '#E37400' },
  github: { label: 'GitHub', color: '#0C0C0C' },
  supabase: { label: 'Supabase', color: '#059669' },
  gsc: { label: 'Search Console', color: '#4285F4' },
};

const FEISHU_HEADER_BG: Record<string, string> = {
  orange: 'linear-gradient(135deg, #FF7D00 0%, #EA580C 100%)',
  blue: 'linear-gradient(135deg, #3370FF 0%, #2563EB 100%)',
  green: 'linear-gradient(135deg, #00B42A 0%, #059669 100%)',
  turquoise: 'linear-gradient(135deg, #00B2A9 0%, #0D9488 100%)',
};

export function ConnectorLogStream({
  logs,
  activeProjectId,
  onRefresh,
  onOpenConfig,
}: {
  logs: ConnectorExecutionLog[];
  activeProjectId: string | null;
  onRefresh: () => Promise<void>;
  onOpenConfig?: () => void;
}) {
  const [sendingScenario, setSendingScenario] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const runDemo = async (scenario: 'cafe_order' | 'sprint_ship') => {
    setSendingScenario(scenario);
    setToastMsg(null);
    try {
      const res = await triggerFeishuDemoNotify({ projectId: activeProjectId, scenario });
      setToastMsg(res.message);
      await onRefresh();
    } finally {
      setSendingScenario(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Interactive Feishu Demo & Audit Controls Card */}
      <div
        style={{
          background: 'var(--beige-50)',
          border: '1px solid var(--line-strong)',
          borderRadius: 16,
          padding: '14px 16px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ maxWidth: 680 }}>
            <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--ink-95)' }}>
              连接器实时执行审计日志（飞书交互卡片 / Stripe / Google Ads / GitHub）
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-55)', marginTop: 3, lineHeight: 1.55 }}>
              支持双模式：① 填入真实飞书群自定义机器人 <code>open.feishu.cn/open-apis/bot/v2/hook/...</code>（内置 WebCrypto HMAC-SHA256 签名）直达飞书群；② 默认免配置接入内置飞书卡片接收器，在右侧应用点单、推进任务或点击下方按钮即可查看完整飞书卡片与 HTTP 报文。
            </div>
          </div>

          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button type="button" className="pill-btn" onClick={() => void onRefresh()}>
              <RefreshCw size={12.5} />
              <span>刷新</span>
            </button>
            {logs.length > 0 && (
              <button
                type="button"
                className="pill-btn"
                onClick={async () => {
                  await clearConnectorLogs();
                  await onRefresh();
                }}
              >
                <Trash2 size={12.5} />
                <span>清空</span>
              </button>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="pill-btn primary"
            disabled={Boolean(sendingScenario)}
            onClick={() => void runDemo('cafe_order')}
          >
            <Send size={12.5} />
            <span>
              {sendingScenario === 'cafe_order'
                ? '推送中...'
                : '☕ 模拟例子 1：推送「咖啡馆新订单」飞书卡片'}
            </span>
          </button>

          <button
            type="button"
            className="pill-btn"
            disabled={Boolean(sendingScenario)}
            onClick={() => void runDemo('sprint_ship')}
          >
            <Send size={12.5} />
            <span>
              {sendingScenario === 'sprint_ship'
                ? '推送中...'
                : '🎉 模拟例子 2：推送「冲刺任务上线」飞书卡片'}
            </span>
          </button>

          {onOpenConfig && (
            <button type="button" className="pill-btn active" onClick={onOpenConfig}>
              <Webhook size={12.5} />
              <span>配置真实飞书群 Webhook 地址</span>
            </button>
          )}
        </div>

        {toastMsg && (
          <div
            style={{
              fontSize: 12.5,
              color: 'var(--emerald)',
              background: 'rgba(5, 150, 105, 0.08)',
              border: '1px solid rgba(5, 150, 105, 0.25)',
              padding: '7px 11px',
              borderRadius: 10,
            }}
          >
            {toastMsg}
          </div>
        )}
      </div>

      {/* Audit Log List */}
      {logs.length === 0 ? (
        <div
          style={{
            background: 'var(--beige-50)',
            border: '1px solid var(--line-strong)',
            borderRadius: 16,
            padding: '32px 20px',
            textAlign: 'center',
            color: 'var(--ink-55)',
            fontSize: 13,
          }}
        >
          暂无连接器执行日志。点击上方「模拟例子 1」或在右侧预览应用中提交订单/推进任务即可实时捕获！
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {logs.map((log) => {
            const pMeta = PROVIDER_LABELS[log.providerId] || {
              label: log.providerId,
              color: '#4267FF',
            };
            const isOk = log.status === 'success';

            return (
              <div
                key={log.id}
                style={{
                  background: 'var(--beige-50)',
                  border: '1px solid var(--line-strong)',
                  borderRadius: 14,
                  padding: '12px 15px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                {/* Metadata Top Row */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11,
                        fontWeight: 600,
                        padding: '2px 8px',
                        borderRadius: 999,
                        background: isOk ? 'rgba(5, 150, 105, 0.1)' : 'rgba(225, 29, 72, 0.1)',
                        color: isOk ? 'var(--emerald)' : 'var(--rose)',
                      }}
                    >
                      {isOk ? `${log.httpStatus || 200} OK` : `ERR ${log.httpStatus || ''}`} · {log.durationMs}ms
                    </span>

                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: pMeta.color,
                        background: 'var(--beige-100)',
                        padding: '2px 9px',
                        borderRadius: 999,
                      }}
                    >
                      {pMeta.label}
                    </span>

                    <code
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11.5,
                        color: 'var(--ink-80)',
                      }}
                    >
                      {log.event}
                    </code>

                    {log.projectTitle && (
                      <span style={{ fontSize: 11.5, color: 'var(--ink-55)' }}>
                        · 来源：{log.projectTitle}
                      </span>
                    )}
                  </div>

                  <div
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 11,
                      color: 'var(--ink-55)',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <span>{log.target}</span>
                    <span>·</span>
                    <span>{new Date(log.createdAt).toLocaleTimeString()}</span>
                  </div>
                </div>

                {/* Authentic Visual Feishu Interactive Card Preview */}
                {log.feishuCard ? (
                  <div
                    style={{
                      maxWidth: 520,
                      borderRadius: 12,
                      overflow: 'hidden',
                      border: '1px solid rgba(12, 12, 12, 0.12)',
                      background: '#FFFFFF',
                      boxShadow: '0 2px 10px rgba(12, 12, 12, 0.04)',
                    }}
                  >
                    <div
                      style={{
                        background: FEISHU_HEADER_BG[log.feishuCard.template || 'orange'] || FEISHU_HEADER_BG.orange,
                        color: '#FFFFFF',
                        padding: '9px 13px',
                        fontSize: 13,
                        fontWeight: 600,
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <span>{log.feishuCard.title}</span>
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 500,
                          background: 'rgba(255,255,255,0.2)',
                          padding: '1px 7px',
                          borderRadius: 999,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {log.feishuCard.signed ? '🔒 HMAC-SHA256 已签名' : '飞书消息卡片'}
                      </span>
                    </div>
                    <div
                      style={{
                        padding: '10px 13px',
                        fontSize: 12.5,
                        lineHeight: 1.65,
                        color: 'var(--ink-95)',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {log.feishuCard.markdown.replace(/\*\*/g, '')}
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 13, color: 'var(--ink-95)' }}>{log.summary}</div>
                )}

                {/* Expandable Raw Request / Response Payload Inspector */}
                {(log.requestPayload !== undefined || log.responsePayload !== undefined) && (
                  <details
                    style={{
                      background: 'var(--beige-100)',
                      borderRadius: 9,
                      padding: '6px 10px',
                      fontSize: 11.5,
                    }}
                  >
                    <summary
                      style={{
                        cursor: 'pointer',
                        fontFamily: 'var(--font-mono)',
                        color: 'var(--ink-55)',
                        userSelect: 'none',
                      }}
                    >
                      查看原始请求报文与响应 JSON
                    </summary>
                    <pre
                      style={{
                        margin: '8px 0 2px',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 11,
                        color: 'var(--ink-80)',
                        overflowX: 'auto',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                      }}
                    >
                      {JSON.stringify(
                        {
                          request: log.requestPayload,
                          response: log.responsePayload,
                        },
                        null,
                        2
                      )}
                    </pre>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export { fetchConnectorLogs };

function ProviderIcon({ id, color }: { id: ConnectorId; color: string }) {
  switch (id) {
    case 'github':
      return <GitBranch size={18} color={color} />;
    case 'supabase':
      return <Database size={18} color={color} />;
    case 'stripe':
      return <CreditCard size={18} color={color} />;
    case 'ga4':
      return <BarChart3 size={18} color={color} />;
    case 'gsc':
      return <Globe size={18} color={color} />;
    case 'google_ads':
      return <Activity size={18} color={color} />;
    case 'webhook':
      return <Webhook size={18} color={color} />;
  }
}
