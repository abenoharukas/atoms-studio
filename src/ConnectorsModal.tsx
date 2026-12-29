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
  Search,
  UploadCloud,
  Webhook,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  disconnectConnector,
  fetchSupabaseMigrationSql,
  fetchWebhookLogs,
  getWorkspaceId,
  pushProjectToGithub,
  saveConnector,
  testConnector,
} from './api.ts';
import type { WebhookLogItem } from './api.ts';
import type { ConnectorId, WorkspaceConnector } from './types.ts';
import { CONNECTOR_SPECS } from './types.ts';

interface Props {
  open: boolean;
  onClose: () => void;
  connectors: WorkspaceConnector[];
  onConnectorsChange: (next: WorkspaceConnector[]) => void;
  activeProjectId: string | null;
}

export function ConnectorsModal({
  open,
  onClose,
  connectors,
  onConnectorsChange,
  activeProjectId,
}: Props) {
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
            padding: '20px 24px 16px',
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
            <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
              选择要连接的外部服务提供方。启用后会自动注入预览与发布运行时，并同步给 Mike、Bob 与 Alex 智能体协同调用。
            </p>
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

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
                          <button
                            type="button"
                            className="pill-btn"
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
                              } finally {
                                setTesting(false);
                              }
                            }}
                          >
                            <Webhook size={13} />
                            <span>一键启用内置联调接收器并实测</span>
                          </button>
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
      </div>
    </div>
  );
}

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
