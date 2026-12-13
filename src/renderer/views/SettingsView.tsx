import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  ClipboardPaste,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  GripVertical,
  KeyRound,
  Layers,
  LogIn,
  LogOut,
  Monitor,
  RefreshCw,
  RotateCcw,
  Sliders,
  Terminal,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  CLOUD_SYNC_PROVIDERS,
  DEFAULT_CLOUD_BASE_URL,
  normalizeCloudBaseUrl,
  parseCloudCredentialInput,
} from '@shared/cloud-sync';
import { authModeLabel, formatRelativeAge, tr } from '@shared/i18n';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import type {
  AppStatePayload,
  AuthMode,
  CloudAntigravityData,
  CloudCodexData,
  CloudCommandCodeData,
  CloudCopilotData,
  CloudHeartbeatMinutes,
  CloudQuotaData,
  CloudSyncProviderId,
  DiagnosticLogEntry,
  GlobalProxyConfig,
  LanguageMode,
  MenuBarWindowChoice,
  ProviderId,
  ProxyTestResult,
  RefreshIntervalMinutes,
  ResolvedLanguage,
  SettingsSection,
  ThemeMode,
} from '@shared/types';
import { ProviderTile } from '../components/Icons';

function formatCloudRemoteSummary(
  provider: CloudSyncProviderId,
  data: CloudQuotaData | null | undefined,
  lang: ResolvedLanguage
): string {
  if (data === null) {
    return tr(lang, 'Cleared on cloud', '云端已清除');
  }
  if (!data) {
    return tr(lang, 'No cloud record', '云端暂无记录');
  }
  const parts: string[] = [];
  if (provider === 'codex') {
    const d = data as CloudCodexData;
    if (d.short !== undefined) parts.push(`5H ${Math.round(d.short)}%`);
    if (d.week !== undefined) parts.push(`${tr(lang, 'WK', '周')} ${Math.round(d.week)}%`);
    if (d.passes !== undefined) parts.push(`passes ${d.passes}`);
  } else if (provider === 'antigravity') {
    const d = data as CloudAntigravityData;
    if (d.short !== undefined) parts.push(`Gemini 5H ${Math.round(d.short)}%`);
    if (d.week !== undefined) parts.push(`Gemini ${tr(lang, 'WK', '周')} ${Math.round(d.week)}%`);
    if (d.other_short !== undefined) parts.push(`3P 5H ${Math.round(d.other_short)}%`);
    if (d.other_week !== undefined) parts.push(`3P ${tr(lang, 'WK', '周')} ${Math.round(d.other_week)}%`);
  } else if (provider === 'commandCode') {
    const d = data as CloudCommandCodeData;
    if (d.short !== undefined) parts.push(`5H ${Math.round(d.short)}%`);
    if (d.week !== undefined) parts.push(`${tr(lang, 'WK', '周')} ${Math.round(d.week)}%`);
    if (d.month !== undefined) parts.push(`${tr(lang, 'MO', '月')} ${Math.round(d.month)}%`);
  } else if (provider === 'copilot') {
    const d = data as CloudCopilotData;
    if (d.month !== undefined) parts.push(`${Math.round(d.month)}%`);
    if (d.used !== undefined && d.total !== undefined) {
      parts.push(`${d.used}/${d.total}`);
    } else if (d.used !== undefined) {
      parts.push(tr(lang, `used ${d.used}`, `已用 ${d.used}`));
    }
  }
  return parts.length > 0 ? parts.join(' · ') : tr(lang, 'Synced', '已同步');
}

const ToggleSwitch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}> = ({ checked, onChange, disabled }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    className="toggle"
    data-checked={checked}
    onClick={() => onChange(!checked)}
  >
    <span className="toggle-thumb" />
  </button>
);

let handledCloudConnectNonce = 0;

export const SettingsView: React.FC<{
  state: AppStatePayload;
  section: SettingsSection;
  onSelectSection: (s: SettingsSection) => void;
  nowMs?: number;
}> = ({ state, section, onSelectSection, nowMs = Date.now() }) => {
  const { settings, providers, oauthFlows, cloudSync, resolvedLanguage: lang, resolvedTheme } =
    state;
  const isDark = resolvedTheme === 'dark';

  // Local UI state for modals, drag-and-drop, proxy draft, cloud sync, and diagnostics
  const [draggedId, setDraggedId] = useState<ProviderId | null>(null);
  const [claudeCodeInput, setClaudeCodeInput] = useState('');
  const [manualModal, setManualModal] = useState<{
    provider: ProviderId;
    kind: 'apiKey' | 'cookie' | 'token';
    value: string;
    error?: string;
  } | null>(null);
  const [proxyDraft, setProxyDraft] = useState<GlobalProxyConfig>(settings.proxy);
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<ProxyTestResult | null>(null);
  const [cloudUrlDraft, setCloudUrlDraft] = useState<string>(settings.cloudSync.baseUrl);
  const [cloudUrlError, setCloudUrlError] = useState<string | null>(null);
  const [cloudNotice, setCloudNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudCookieModal, setCloudCookieModal] = useState<{
    value: string;
    error?: string;
  } | null>(null);
  const [clearCloudConfirmOpen, setClearCloudConfirmOpen] = useState(false);
  const [agyNotice, setAgyNotice] = useState<string | null>(null);
  const [diagLogs, setDiagLogs] = useState<DiagnosticLogEntry[] | null>(null);

  useEffect(() => {
    setProxyDraft(settings.proxy);
  }, [settings.proxy.mode, settings.proxy.type, settings.proxy.host, settings.proxy.port]);

  useEffect(() => {
    setCloudUrlDraft(settings.cloudSync.baseUrl);
    setCloudUrlError(null);
  }, [settings.cloudSync.baseUrl]);

  useEffect(() => {
    if (
      section === 'cloud' &&
      state.cloudConnectPrompt &&
      state.cloudConnectNonce > 0 &&
      state.cloudConnectNonce !== handledCloudConnectNonce
    ) {
      handledCloudConnectNonce = state.cloudConnectNonce;
      setCloudCookieModal((prev) => prev ?? { value: '' });
    }
  }, [section, state.cloudConnectPrompt, state.cloudConnectNonce]);

  const moveService = (id: ProviderId, direction: -1 | 1) => {
    const order = [...settings.serviceOrder];
    const idx = order.indexOf(id);
    const target = idx + direction;
    if (idx < 0 || target < 0 || target >= order.length) return;
    [order[idx], order[target]] = [order[target], order[idx]];
    void window.quotaCheck.reorderServices(order);
  };

  const handleDropOn = (targetId: ProviderId) => {
    if (!draggedId || draggedId === targetId) {
      setDraggedId(null);
      return;
    }
    const order = settings.serviceOrder.filter((x) => x !== draggedId);
    const targetIdx = order.indexOf(targetId);
    order.splice(targetIdx, 0, draggedId);
    setDraggedId(null);
    void window.quotaCheck.reorderServices(order);
  };

  const handleSaveManual = async () => {
    if (!manualModal) return;
    const res = await window.quotaCheck.saveManualCredential(
      manualModal.provider,
      manualModal.value,
      manualModal.kind
    );
    if (!res.ok) {
      setManualModal({ ...manualModal, error: res.error || 'Failed to save credential' });
      return;
    }
    setManualModal(null);
  };

  const handleSaveProxy = async (next: GlobalProxyConfig) => {
    setProxyDraft(next);
    setProxyTestResult(null);
    await window.quotaCheck.updateSettings({ proxy: next });
  };

  const handleTestProxy = async () => {
    setProxyTesting(true);
    setProxyTestResult(null);
    const res = await window.quotaCheck.testProxy(proxyDraft);
    setProxyTestResult(res);
    setProxyTesting(false);
  };

  const handleSaveCloudUrl = async (rawUrl: string) => {
    const normalized = normalizeCloudBaseUrl(rawUrl);
    if (!normalized.ok) {
      setCloudUrlError(
        tr(lang, normalized.error, '云端地址无效，请输入有效的 HTTPS 网站地址')
      );
      return;
    }
    setCloudUrlError(null);
    setCloudUrlDraft(normalized.baseUrl);
    if (normalized.baseUrl !== settings.cloudSync.baseUrl) {
      await window.quotaCheck.updateSettings({
        cloudSync: { ...settings.cloudSync, baseUrl: normalized.baseUrl },
      });
    }
  };

  const handleSaveCloudCookie = async () => {
    if (!cloudCookieModal) return;
    setCloudBusy(true);
    const res = await window.quotaCheck.saveCloudCookie(cloudCookieModal.value);
    setCloudBusy(false);
    if (!res.ok) {
      setCloudCookieModal({
        ...cloudCookieModal,
        error: res.error || tr(lang, 'Invalid cURL or Cookie format', 'cURL 或 Cookie 格式无效'),
      });
      return;
    }
    if (!res.verified) {
      setCloudCookieModal({
        ...cloudCookieModal,
        error:
          res.error ||
          tr(
            lang,
            'Saved Cookie could not be verified — please sign in in your external browser and paste a fresh cURL request.',
            '校验失败：请确认已在外部浏览器完成登录，并重新复制最新的 cURL 或 Cookie。'
          ),
      });
      return;
    }
    setCloudCookieModal(null);
    setCloudNotice({
      ok: true,
      text: tr(
        lang,
        'Cloud connected! Automatic sync is enabled and pushing current quotas.',
        '云端验证成功！已自动开启云端同步并开始推送当前额度。'
      ),
    });
  };

  const handlePasteClipboardToCloudModal = async () => {
    try {
      const text = await window.quotaCheck.readClipboardText();
      if (!text || !text.trim()) {
        setCloudCookieModal((prev) =>
          prev
            ? {
                ...prev,
                error: tr(lang, 'Clipboard is empty.', '剪贴板为空，请先在外部浏览器复制 cURL 或 Cookie。'),
              }
            : prev
        );
        return;
      }
      setCloudCookieModal({ value: text, error: undefined });
    } catch {
      setCloudCookieModal((prev) =>
        prev
          ? {
              ...prev,
              error: tr(lang, 'Could not read clipboard — press ⌘V / Ctrl+V to paste.', '读取剪贴板失败，请直接按 ⌘V / Ctrl+V 粘贴。'),
            }
          : prev
      );
    }
  };

  const handleCloudTest = async () => {
    setCloudBusy(true);
    setCloudNotice(null);
    const res = await window.quotaCheck.testCloudConnection();
    setCloudBusy(false);
    setCloudNotice({
      ok: res.ok,
      text: res.ok
        ? tr(lang, 'Connected to cloud API and loaded remote records.', '云端连接正常，已拉取最新云端记录。')
        : res.error || tr(lang, 'Cloud connection check failed.', '云端连接检测失败。'),
    });
  };

  const handleCloudSyncNow = async (provider?: CloudSyncProviderId) => {
    setCloudBusy(true);
    setCloudNotice(null);
    const res = await window.quotaCheck.syncCloudNow(provider);
    setCloudBusy(false);
    if (res.ok) {
      const synced = res.synced ?? 0;
      const skipped = res.skipped ?? 0;
      setCloudNotice({
        ok: true,
        text:
          synced > 0
            ? tr(
                lang,
                `Synced ${synced} service(s) to cloud${skipped > 0 ? ` (${skipped} waiting for local data)` : ''}.`,
                `已推送 ${synced} 个服务到云端${skipped > 0 ? `（${skipped} 个暂无本地数据已跳过）` : ''}。`
              )
            : tr(
                lang,
                'No local quota snapshots available to push yet — refresh local quotas first.',
                '当前没有可推送的本地额度快照，请先刷新本地额度。'
              ),
      });
    } else {
      setCloudNotice({
        ok: false,
        text: res.error || tr(lang, 'Cloud sync failed.', '云端同步失败。'),
      });
    }
  };

  const handleClearCloudSnapshots = async () => {
    setClearCloudConfirmOpen(false);
    setCloudBusy(true);
    setCloudNotice(null);
    const res = await window.quotaCheck.clearCloudSnapshots();
    setCloudBusy(false);
    setCloudNotice({
      ok: res.ok,
      text: res.ok
        ? tr(lang, 'Cleared all 4 cloud snapshots.', '已清除云端全部 4 个平台的额度快照。')
        : res.error || tr(lang, 'Failed to clear cloud snapshots.', '清除云端快照失败。'),
    });
  };

  const navItems: Array<{ id: SettingsSection; label: string; icon: React.ReactNode }> = [
    { id: 'services', label: tr(lang, 'Services & Auth', '服务与凭据'), icon: <Layers size={14} /> },
    { id: 'display', label: tr(lang, 'Display', '外观与显示'), icon: <Monitor size={14} /> },
    { id: 'refresh', label: tr(lang, 'Data & Refresh', '刷新与代理'), icon: <RefreshCw size={14} /> },
    { id: 'cloud', label: tr(lang, 'Cloud Sync', '云端同步'), icon: <Cloud size={14} /> },
    { id: 'general', label: tr(lang, 'Alerts & General', '提醒与通用'), icon: <Sliders size={14} /> },
  ];

  return (
    <>
      <aside className="sidebar">
        <div className="sidebar-section-label">{tr(lang, 'Preferences', '偏好设置')}</div>
        {navItems.map((item) => (
          <button
            key={item.id}
            className="sidebar-item"
            data-active={section === item.id}
            onClick={() => onSelectSection(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </aside>

      <main className="content-pane">
        {/* ================================================================ */}
        {/* 1. SERVICES & AUTH                                               */}
        {/* ================================================================ */}
        {section === 'services' && (
          <div>
            <div className="page-title">{tr(lang, 'Services & Accounts', '服务与凭据')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'Drag rows to reorder services globally. Local credentials are preferred by default, with OAuth / in-app credentials as automatic fallback.',
                '拖拽行可调整全局展示顺序。默认采用「本地优先，OAuth 自动兜底」，也可按服务手动指定登录来源。'
              )}
            </div>

            {agyNotice && (
              <div className="block-error-hint" style={{ marginTop: 10 }}>
                {agyNotice}
              </div>
            )}

            <div className="prefs-card">
              {settings.serviceOrder.map((id, idx) => {
                const desc = PROVIDER_DESCRIPTORS[id];
                const cfg = settings.providers[id];
                const rt = providers[id];
                const flow = oauthFlows[id];

                return (
                  <div
                    key={id}
                    draggable
                    onDragStart={() => setDraggedId(id)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleDropOn(id)}
                    style={{
                      padding: '12px 14px',
                      borderBottom: '0.5px solid var(--border-subtle)',
                      opacity: draggedId === id ? 0.5 : 1,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span
                        style={{ color: 'var(--text-tertiary)', cursor: 'grab', display: 'inline-flex' }}
                        title={tr(lang, 'Drag to reorder', '拖拽排序')}
                      >
                        <GripVertical size={14} />
                      </span>

                      <ProviderTile provider={id} isDark={isDark} size={24} />

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: 13 }}>{desc.title}</span>
                          {rt.localDetected ? (
                            <span className="auth-pill" data-cat="local">
                              {tr(lang, 'Local', '本地')}: {rt.localSourceDetail || 'OK'}
                            </span>
                          ) : (
                            <span className="auth-pill" data-cat="none">
                              {tr(lang, 'No Local', '未检测到本地')}
                            </span>
                          )}
                          {rt.oauthConfigured && (
                            <span className="auth-pill" data-cat="oauth">
                              OAuth{rt.oauthEmail && !settings.privacyMode ? ` · ${rt.oauthEmail}` : ''}
                            </span>
                          )}
                          {rt.manualKeyConfigured && (
                            <span className="auth-pill" data-cat="manual">
                              {tr(lang, 'Saved Key', '已保存密钥')}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                          {id === 'antigravity'
                            ? tr(
                                lang,
                                'Queries official `agy` CLI at low frequency (5m min). Never extracts Google secrets.',
                                '仅通过官方 `agy` CLI 低频查询（最短 5 分钟），不提取 Google 密钥。'
                              )
                            : id === 'claude'
                              ? tr(
                                  lang,
                                  'Local CLI/Desktop is strictly read-only. In-app OAuth uses an independent refreshable session.',
                                  '本地 CLI/桌面版严格只读；应用内 OAuth 使用独立会话，可安全自动续期不挤下线。'
                                )
                              : `${desc.vendor}`}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <button
                          className="icon-btn"
                          disabled={idx === 0}
                          onClick={() => moveService(id, -1)}
                          title={tr(lang, 'Move up', '上移')}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          className="icon-btn"
                          disabled={idx === settings.serviceOrder.length - 1}
                          onClick={() => moveService(id, 1)}
                          title={tr(lang, 'Move down', '下移')}
                        >
                          <ArrowDown size={12} />
                        </button>
                        <ToggleSwitch
                          checked={cfg.enabled}
                          onChange={(enabled) =>
                            void window.quotaCheck.updateProviderConfig(id, { enabled })
                          }
                        />
                      </div>
                    </div>

                    {/* Auth Mode & Sign-In Action Bar */}
                    <div
                      style={{
                        marginTop: 9,
                        paddingLeft: 48,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      {id !== 'antigravity' && (
                        <select
                          className="select"
                          style={{ fontSize: 11.5, padding: '3px 7px' }}
                          value={cfg.authMode}
                          onChange={(e) =>
                            void window.quotaCheck.updateProviderConfig(id, {
                              authMode: e.target.value as AuthMode,
                            })
                          }
                        >
                          <option value="auto">{authModeLabel('auto', lang)}</option>
                          <option value="local">{authModeLabel('local', lang)}</option>
                          <option value="oauth">{authModeLabel('oauth', lang)}</option>
                        </select>
                      )}

                      {/* OAuth Sign-In / Disconnect */}
                      {desc.supportsOAuth && (
                        <>
                          {!rt.oauthConfigured ? (
                            <button
                              className="btn btn-sm"
                              onClick={() => void window.quotaCheck.startOAuth(id)}
                            >
                              <LogIn size={12} />
                              {tr(lang, 'Sign in with OAuth', 'OAuth 登录')}
                            </button>
                          ) : (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => void window.quotaCheck.disconnectOAuth(id)}
                            >
                              <LogOut size={12} />
                              {tr(lang, 'Sign out OAuth', '退出 OAuth')}
                            </button>
                          )}
                        </>
                      )}

                      {/* Antigravity CLI login helper */}
                      {id === 'antigravity' && (
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            const res = await window.quotaCheck.launchAgyLogin();
                            setAgyNotice(res.message);
                          }}
                        >
                          <Terminal size={12} />
                          {tr(lang, 'Run agy auth login', '运行 agy 登录')}
                        </button>
                      )}

                      {/* Manual API Key / Token / Cookie */}
                      {(desc.supportsManualKey || desc.supportsCookieImport) && (
                        <>
                          <button
                            className="btn btn-sm"
                            onClick={() =>
                              setManualModal({
                                provider: id,
                                kind: desc.supportsCookieImport
                                  ? 'cookie'
                                  : id === 'codex' || id === 'copilot'
                                    ? 'token'
                                    : 'apiKey',
                                value: '',
                              })
                            }
                          >
                            <KeyRound size={12} />
                            {desc.supportsCookieImport
                              ? tr(lang, 'Import Cookie / Token', '导入 Cookie / Token')
                              : id === 'codex'
                                ? tr(lang, 'Set PAT', '设置 PAT')
                                : id === 'copilot'
                                  ? tr(lang, 'Set GitHub Token', '设置 GitHub Token')
                                  : tr(lang, 'Manual API Key', '手动 API Key')}
                          </button>
                          {rt.manualKeyConfigured && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => void window.quotaCheck.clearManualCredential(id)}
                            >
                              {tr(lang, 'Clear Key', '清除密钥')}
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    {/* Interactive OAuth Flow Feedback (Claude code paste / Copilot device code / pending) */}
                    {flow && flow.status !== 'idle' && flow.status !== 'success' && (
                      <div
                        style={{
                          marginTop: 8,
                          marginLeft: 48,
                          padding: '9px 11px',
                          borderRadius: 8,
                          background: 'var(--bg-fill)',
                          border: '0.5px solid var(--border)',
                          fontSize: 11.5,
                        }}
                      >
                        {flow.status === 'device-code' && flow.userCode && (
                          <div>
                            <div style={{ marginBottom: 6 }}>
                              {tr(
                                lang,
                                'Enter this one-time code on GitHub to authorize:',
                                '请在打开的 GitHub 页面输入此一次性设备码：'
                              )}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <code
                                className="mono"
                                style={{
                                  fontSize: 15,
                                  fontWeight: 700,
                                  letterSpacing: 1.5,
                                  padding: '3px 8px',
                                  borderRadius: 6,
                                  background: 'var(--bg-card-solid)',
                                  border: '0.5px solid var(--border)',
                                }}
                              >
                                {flow.userCode}
                              </code>
                              <button
                                className="btn btn-sm"
                                onClick={() => {
                                  void navigator.clipboard.writeText(flow.userCode!);
                                  if (flow.verificationUri) {
                                    void window.quotaCheck.openExternal(flow.verificationUri);
                                  }
                                }}
                              >
                                <Copy size={11} />
                                {tr(lang, 'Copy & Open', '复制并打开')}
                              </button>
                              <button
                                className="btn btn-sm"
                                onClick={() => void window.quotaCheck.cancelOAuth(id)}
                              >
                                {tr(lang, 'Cancel', '取消')}
                              </button>
                            </div>
                          </div>
                        )}

                        {flow.status === 'awaiting-code' && (
                          <div>
                            <div style={{ marginBottom: 6 }}>
                              {tr(
                                lang,
                                'Paste the authorization code shown in your browser after approving Claude access:',
                                '在浏览器确认授权后，将页面显示的授权码粘贴到下方：'
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <input
                                className="input"
                                style={{ flex: 1 }}
                                placeholder="code#state"
                                value={claudeCodeInput}
                                onChange={(e) => setClaudeCodeInput(e.target.value)}
                              />
                              <button
                                className="btn btn-primary btn-sm"
                                onClick={async () => {
                                  const res = await window.quotaCheck.submitOAuthCode(
                                    id,
                                    claudeCodeInput
                                  );
                                  if (res.status === 'success') setClaudeCodeInput('');
                                }}
                              >
                                {tr(lang, 'Submit', '提交')}
                              </button>
                              <button
                                className="btn btn-sm"
                                onClick={() => void window.quotaCheck.cancelOAuth(id)}
                              >
                                {tr(lang, 'Cancel', '取消')}
                              </button>
                            </div>
                          </div>
                        )}

                        {flow.status === 'pending' && (
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <span>{flow.message || tr(lang, 'Waiting for browser sign-in…', '等待浏览器完成授权…')}</span>
                            <div style={{ display: 'flex', gap: 6 }}>
                              {flow.authorizeUrl && (
                                <button
                                  className="btn btn-sm"
                                  onClick={() => void window.quotaCheck.openExternal(flow.authorizeUrl!)}
                                >
                                  <ExternalLink size={11} />
                                  {tr(lang, 'Re-open', '重新打开')}
                                </button>
                              )}
                              <button
                                className="btn btn-sm"
                                onClick={() => void window.quotaCheck.cancelOAuth(id)}
                              >
                                {tr(lang, 'Cancel', '取消')}
                              </button>
                            </div>
                          </div>
                        )}

                        {flow.status === 'error' && (
                          <div style={{ color: 'var(--danger)' }}>
                            {flow.message}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Optional Custom GitHub App Client ID for Copilot Device Flow */}
            <div className="prefs-card">
              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">
                    {tr(lang, 'GitHub Copilot Custom OAuth Client ID', 'GitHub Copilot 自定义 OAuth Client ID')}
                  </div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Optional. Leave blank to use the built-in Device Flow client ID, or supply your own GitHub App Client ID.',
                      '可选。留空则使用内置 Device Flow Client ID，或填写你自己的 GitHub App Client ID。'
                    )}
                  </div>
                </div>
                <input
                  className="input"
                  style={{ width: 210 }}
                  placeholder="Iv1.…"
                  value={settings.copilotCustomClientId}
                  onChange={(e) =>
                    void window.quotaCheck.updateSettings({ copilotCustomClientId: e.target.value })
                  }
                />
              </div>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* 2. DISPLAY                                                       */}
        {/* ================================================================ */}
        {section === 'display' && (
          <div>
            <div className="page-title">{tr(lang, 'Display', '外观与显示')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'Configure macOS status bar badges, Popover fields, Floating HUD, and theme.',
                '配置 macOS 状态栏显示项、Popover 内容、桌面悬浮窗 HUD 与深浅色主题。'
              )}
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Menu Bar Quota Window', '状态栏额度窗口')}</div>
                  <div className="prefs-row-sub">
                    {tr(lang, 'Choose which window appears next to each icon in the macOS menu bar.', '选择 macOS 状态栏图标旁显示的额度窗口。')}
                  </div>
                </div>
                <div className="segmented">
                  {(
                    [
                      ['primary', tr(lang, 'Primary', '主额度')],
                      ['weekly', tr(lang, 'Weekly', '周额度')],
                      ['both', tr(lang, 'Both', '两者')],
                    ] as Array<[MenuBarWindowChoice, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      className="segmented-item"
                      data-active={settings.menuBarWindow === val}
                      onClick={() => void window.quotaCheck.updateSettings({ menuBarWindow: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Theme', '界面主题')}</div>
                </div>
                <div className="segmented">
                  {(
                    [
                      ['system', tr(lang, 'System', '跟随系统')],
                      ['light', tr(lang, 'Light', '浅色')],
                      ['dark', tr(lang, 'Dark', '深色')],
                    ] as Array<[ThemeMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      className="segmented-item"
                      data-active={settings.theme === val}
                      onClick={() => void window.quotaCheck.updateSettings({ theme: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Show Email in Popover', '弹出面板显示邮箱')}</div>
                </div>
                <ToggleSwitch
                  checked={settings.popoverShowsEmail}
                  onChange={(popoverShowsEmail) =>
                    void window.quotaCheck.updateSettings({ popoverShowsEmail })
                  }
                />
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Show Official Service Status Dots', '显示官方服务状态圆点')}</div>
                  <div className="prefs-row-sub">
                    {tr(lang, 'OpenAI, Anthropic, and Cursor Statuspage indicators.', '显示 OpenAI、Anthropic、Cursor 官方状态页状态点。')}
                  </div>
                </div>
                <ToggleSwitch
                  checked={settings.showServiceStatus}
                  onChange={(showServiceStatus) =>
                    void window.quotaCheck.updateSettings({ showServiceStatus })
                  }
                />
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Desktop Floating HUD', '桌面悬浮窗（HUD）')}</div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Always-on-top compact pill that snaps to screen edges and never steals focus.',
                      '始终置顶、不抢焦点的迷你浮条，拖动靠近屏幕边缘自动吸附。'
                    )}
                  </div>
                </div>
                <ToggleSwitch
                  checked={settings.floatingHudEnabled}
                  onChange={(floatingHudEnabled) =>
                    void window.quotaCheck.updateSettings({ floatingHudEnabled })
                  }
                />
              </div>
            </div>

            {/* Per-service visibility matrix */}
            <div className="prefs-card">
              <div className="prefs-row" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 600 }}>
                <span style={{ flex: 1 }}>{tr(lang, 'Per-Service Visibility', '各服务展示位开关')}</span>
                <span style={{ width: 68, textAlign: 'center' }}>{tr(lang, 'Status Bar', '状态栏')}</span>
                <span style={{ width: 68, textAlign: 'center' }}>{tr(lang, 'Popover', '弹出面板')}</span>
                <span style={{ width: 68, textAlign: 'center' }}>{tr(lang, 'HUD', '悬浮窗')}</span>
              </div>
              {settings.serviceOrder.map((id) => {
                const cfg = settings.providers[id];
                const desc = PROVIDER_DESCRIPTORS[id];
                return (
                  <div className="prefs-row" key={id} style={{ opacity: cfg.enabled ? 1 : 0.45 }}>
                    <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ProviderTile provider={id} isDark={isDark} size={18} />
                      <span style={{ fontWeight: 500 }}>{desc.title}</span>
                    </div>
                    <div style={{ width: 68, display: 'flex', justifyContent: 'center' }}>
                      <ToggleSwitch
                        disabled={!cfg.enabled}
                        checked={cfg.menuBar}
                        onChange={(menuBar) =>
                          void window.quotaCheck.updateProviderConfig(id, { menuBar })
                        }
                      />
                    </div>
                    <div style={{ width: 68, display: 'flex', justifyContent: 'center' }}>
                      <ToggleSwitch
                        disabled={!cfg.enabled}
                        checked={cfg.popover}
                        onChange={(popover) =>
                          void window.quotaCheck.updateProviderConfig(id, { popover })
                        }
                      />
                    </div>
                    <div style={{ width: 68, display: 'flex', justifyContent: 'center' }}>
                      <ToggleSwitch
                        disabled={!cfg.enabled || !settings.floatingHudEnabled}
                        checked={cfg.floatingHud}
                        onChange={(floatingHud) =>
                          void window.quotaCheck.updateProviderConfig(id, { floatingHud })
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* 3. DATA & REFRESH (UNIFIED GLOBAL PROXY — NO CLAUDE ROUTING!)    */}
        {/* ================================================================ */}
        {section === 'refresh' && (
          <div>
            <div className="page-title">{tr(lang, 'Data & Refresh', '刷新与网络代理')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'All providers (including Claude) share one unified global network configuration.',
                '所有服务（包含 Claude）统一使用同一套全局网络代理设置，不再单独强制分流。'
              )}
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Auto Refresh Interval', '自动刷新间隔')}</div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Automatically slows down ×4 while locked, pauses during sleep, and backs off 10m on HTTP 429.',
                      '锁屏时自动 4 倍降频、休眠期间暂停，遇到 429 自动退避 10 分钟。'
                    )}
                  </div>
                </div>
                <div className="segmented">
                  {([1, 2, 3, 5, 10] as RefreshIntervalMinutes[]).map((m) => (
                    <button
                      key={m}
                      className="segmented-item tabular"
                      data-active={settings.refreshIntervalMinutes === m}
                      onClick={() =>
                        void window.quotaCheck.updateSettings({ refreshIntervalMinutes: m })
                      }
                    >
                      {m}m
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Global Network Proxy', '全局网络代理')}</div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Follow OS system proxy or configure a manual HTTP / SOCKS5 proxy for all services.',
                      '默认跟随系统代理，或为全部服务配置统一的手动 HTTP / SOCKS5 代理。'
                    )}
                  </div>
                </div>
                <div className="segmented">
                  <button
                    className="segmented-item"
                    data-active={proxyDraft.mode === 'system'}
                    onClick={() => void handleSaveProxy({ ...proxyDraft, mode: 'system' })}
                  >
                    {tr(lang, 'System', '跟随系统')}
                  </button>
                  <button
                    className="segmented-item"
                    data-active={proxyDraft.mode === 'manual'}
                    onClick={() => void handleSaveProxy({ ...proxyDraft, mode: 'manual' })}
                  >
                    {tr(lang, 'Manual', '手动代理')}
                  </button>
                </div>
              </div>

              {proxyDraft.mode === 'manual' && (
                <div className="prefs-row" style={{ flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
                    <select
                      className="select"
                      value={proxyDraft.type}
                      onChange={(e) =>
                        void handleSaveProxy({
                          ...proxyDraft,
                          type: e.target.value as 'http' | 'socks5',
                        })
                      }
                    >
                      <option value="http">HTTP</option>
                      <option value="socks5">SOCKS5</option>
                    </select>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 140 }}
                      placeholder="127.0.0.1"
                      value={proxyDraft.host}
                      onChange={(e) => setProxyDraft({ ...proxyDraft, host: e.target.value })}
                      onBlur={() => void handleSaveProxy(proxyDraft)}
                    />
                    <input
                      className="input tabular"
                      style={{ width: 84 }}
                      type="number"
                      min={1}
                      max={65535}
                      value={proxyDraft.port || ''}
                      onChange={(e) =>
                        setProxyDraft({ ...proxyDraft, port: Number(e.target.value) || 0 })
                      }
                      onBlur={() => void handleSaveProxy(proxyDraft)}
                    />
                  </div>
                </div>
              )}

              <div className="prefs-row">
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {proxyTestResult && (
                    <span style={{ color: proxyTestResult.ok ? 'var(--status-live)' : 'var(--danger)' }}>
                      {proxyTestResult.ok
                        ? tr(
                            lang,
                            `Connected (${proxyTestResult.latencyMs}ms)`,
                            `连接成功（${proxyTestResult.latencyMs}ms）`
                          )
                        : tr(
                            lang,
                            `Connection failed: ${proxyTestResult.error}`,
                            `连接失败：${proxyTestResult.error}`
                          )}
                    </span>
                  )}
                </div>
                <button className="btn" disabled={proxyTesting} onClick={() => void handleTestProxy()}>
                  {proxyTesting
                    ? tr(lang, 'Testing…', '测试中…')
                    : tr(lang, 'Test Connection', '测试连通性')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* 4. CLOUD SYNC                                                    */}
        {/* ================================================================ */}
        {section === 'cloud' && (
          <div>
            <div className="page-title">{tr(lang, 'Cloud Sync', '云端同步')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'Push fresh local quota snapshots to your private cloud dashboard via /api/quota. Uses the unified global network proxy.',
                '通过 /api/quota 将本地采集到的额度快照自动推送至你的私人云端看板，复用统一全局代理配置。'
              )}
            </div>

            {cloudNotice && (
              <div
                className="cloud-banner"
                data-tone={cloudNotice.ok ? 'ok' : 'warn'}
                style={{ marginTop: 10 }}
              >
                {cloudNotice.text}
              </div>
            )}

            {(cloudSync.pausedForAuth || cloudSync.lastError) && (
              <div className="cloud-banner" data-tone="danger" style={{ marginTop: 10 }}>
                {cloudSync.lastError ||
                  tr(
                    lang,
                    'Cloud sign-in expired — background sync is paused. Sign in again to resume.',
                    '云端登录已过期，后台推送已暂停，请重新登录恢复同步。'
                  )}
              </div>
            )}

            {/* Connection & Auth Card */}
            <div className="prefs-card">
              <div className="prefs-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <span className="prefs-row-title">
                      {tr(lang, 'Automatic Cloud Push', '开启云端自动推送')}
                    </span>
                    <span className="cloud-status-pill" data-status={cloudSync.authStatus}>
                      {cloudSync.authStatus === 'connected'
                        ? tr(lang, 'Connected', '已连接')
                        : cloudSync.authStatus === 'expired'
                          ? tr(lang, 'Sign-in Expired', '登录已过期')
                          : cloudSync.authStatus === 'checking'
                            ? tr(lang, 'Checking…', '检测中…')
                            : cloudSync.authStatus === 'error'
                              ? tr(lang, 'Error', '异常')
                              : tr(lang, 'Signed Out', '未登录')}
                    </span>
                    {cloudSync.authSource !== 'none' && (
                      <span className="auth-pill" data-cat="manual">
                        {tr(lang, 'External Browser Cookie', '外部浏览器 Cookie')}
                      </span>
                    )}
                  </div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Pushes immediately when a supported service changes, throttles unchanged snapshots by heartbeat, and never overwrites cloud on local error.',
                      '支持的平台额度变化时立即推送；无变化时按心跳间隔刷新时间戳；本地刷新失败绝不覆盖云端。'
                    )}
                  </div>
                </div>
                <ToggleSwitch
                  checked={settings.cloudSync.enabled}
                  onChange={(enabled) =>
                    void window.quotaCheck.updateSettings({
                      cloudSync: { ...settings.cloudSync, enabled },
                    })
                  }
                />
              </div>

              <div className="prefs-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={cloudBusy}
                    onClick={async () => {
                      setCloudNotice(null);
                      const res = await window.quotaCheck.openCloudLogin();
                      if (!res.ok && res.error) {
                        setCloudNotice({ ok: false, text: res.error });
                      }
                    }}
                  >
                    <ExternalLink size={12} />
                    {cloudSync.authStatus === 'expired'
                      ? tr(lang, 'Re-sign in in External Browser', '在外部浏览器重新登录')
                      : tr(lang, 'Sign in in External Browser', '在外部浏览器登录')}
                  </button>

                  <button
                    className="btn btn-sm"
                    disabled={cloudBusy}
                    onClick={() => setCloudCookieModal({ value: '' })}
                  >
                    <KeyRound size={12} />
                    {cloudSync.manualCookieConfigured
                      ? tr(lang, 'Update cURL / Cookie', '更新 cURL / Cookie')
                      : tr(lang, 'Paste cURL / Cookie', '粘贴 cURL / Cookie')}
                  </button>

                  <button
                    className="btn btn-sm"
                    disabled={cloudBusy || cloudSync.authStatus === 'checking'}
                    onClick={() => void handleCloudTest()}
                  >
                    <RefreshCw
                      size={12}
                      className={cloudSync.authStatus === 'checking' ? 'spin' : undefined}
                    />
                    {tr(lang, 'Check Status', '检测连接')}
                  </button>

                  {cloudSync.manualCookieConfigured && (
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={cloudBusy}
                      onClick={() => void window.quotaCheck.clearCloudCookie()}
                    >
                      <LogOut size={12} />
                      {tr(lang, 'Disconnect', '断开连接')}
                    </button>
                  )}
                </div>

                <button
                  className="btn btn-sm"
                  onClick={() => {
                    const normalized = normalizeCloudBaseUrl(settings.cloudSync.baseUrl);
                    if (normalized.ok) {
                      void window.quotaCheck.openExternal(normalized.baseUrl);
                    }
                  }}
                >
                  <ExternalLink size={12} />
                  {tr(lang, 'Open Dashboard', '打开看板')}
                </button>
              </div>

              <div className="prefs-row" style={{ flexWrap: 'wrap' }}>
                <div style={{ minWidth: 160 }}>
                  <div className="prefs-row-title">{tr(lang, 'Cloud Server URL', '云端服务地址')}</div>
                  <div className="prefs-row-sub">
                    {tr(lang, 'Endpoint /api/quota will be appended automatically.', '自动请求该域名下的 /api/quota 接口。')}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 260 }}>
                  <input
                    className="input mono"
                    style={{ flex: 1, fontSize: 11.5 }}
                    value={cloudUrlDraft}
                    onChange={(e) => {
                      setCloudUrlDraft(e.target.value);
                      setCloudUrlError(null);
                    }}
                    onBlur={() => void handleSaveCloudUrl(cloudUrlDraft)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void handleSaveCloudUrl(cloudUrlDraft);
                      }
                    }}
                  />
                  {settings.cloudSync.baseUrl !== DEFAULT_CLOUD_BASE_URL && (
                    <button
                      className="icon-btn"
                      title={tr(lang, 'Reset to default URL', '恢复默认地址')}
                      onClick={() => void handleSaveCloudUrl(DEFAULT_CLOUD_BASE_URL)}
                    >
                      <RotateCcw size={13} />
                    </button>
                  )}
                </div>
                {cloudUrlError && (
                  <div style={{ width: '100%', fontSize: 11, color: 'var(--danger)' }}>
                    {cloudUrlError}
                  </div>
                )}
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">
                    {tr(lang, 'Unchanged Snapshot Heartbeat', '数据无变化时的心跳间隔')}
                  </div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Quota changes always push right away; unchanged data refreshes cloud timestamp at this cadence.',
                      '额度数值有变化时立即推送；无变化时按此间隔刷新云端时间戳。'
                    )}
                  </div>
                </div>
                <div className="segmented">
                  {([5, 10, 15, 30] as CloudHeartbeatMinutes[]).map((m) => (
                    <button
                      key={m}
                      className="segmented-item tabular"
                      data-active={settings.cloudSync.heartbeatMinutes === m}
                      onClick={() =>
                        void window.quotaCheck.updateSettings({
                          cloudSync: { ...settings.cloudSync, heartbeatMinutes: m },
                        })
                      }
                    >
                      {m}m
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 4 Cloud-Supported Providers Card */}
            <div className="prefs-card">
              <div className="prefs-row" style={{ background: 'var(--bg-fill)' }}>
                <div>
                  <div className="prefs-row-title" style={{ fontSize: 12 }}>
                    {tr(lang, 'Synced Services (4 API Platforms)', '同步平台（云端 API 支持 4 个平台）')}
                  </div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Claude Code, Cursor, and OpenCode Go remain local-only until the cloud API adds support.',
                      '云端接口当前支持编号 0–3 四个平台；Claude Code、Cursor、OpenCode Go 仅保留在本地显示。'
                    )}
                  </div>
                </div>
              </div>

              {CLOUD_SYNC_PROVIDERS.map((id) => {
                const desc = PROVIDER_DESCRIPTORS[id];
                const enabled = settings.cloudSync.providers[id];
                const status = cloudSync.providers[id];
                const hasLocalSnap = Boolean(providers[id]?.snapshot);
                const pushedAge = status.lastPushedAt
                  ? formatRelativeAge(Date.parse(status.lastPushedAt), lang, nowMs)
                  : undefined;
                const remoteAge =
                  status.remoteAt !== undefined
                    ? formatRelativeAge(status.remoteAt, lang, nowMs)
                    : undefined;

                return (
                  <div className="prefs-row" key={id} style={{ opacity: enabled ? 1 : 0.55 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
                      <ProviderTile provider={id} isDark={isDark} size={22} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{desc.title}</span>
                          <span className="auth-pill mono" data-cat="none">
                            #{status.providerCode}
                          </span>
                          {pushedAge && (
                            <span className="auth-pill" data-cat="local">
                              {tr(lang, `Pushed ${pushedAge}`, `${pushedAge}已推送`)}
                            </span>
                          )}
                          {!hasLocalSnap && (
                            <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                              {tr(lang, 'Waiting for local snapshot', '等待本地数据')}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                          {tr(lang, 'Cloud', '云端')}:{' '}
                          {formatCloudRemoteSummary(id, status.remoteData, lang)}
                          {remoteAge ? ` · ${remoteAge}` : ''}
                        </div>
                        {status.lastError && (
                          <div style={{ fontSize: 11, color: 'var(--danger)', marginTop: 2 }}>
                            {status.lastError}
                          </div>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <button
                        className="icon-btn"
                        disabled={
                          cloudBusy ||
                          status.inFlight ||
                          !hasLocalSnap ||
                          !cloudSync.manualCookieConfigured
                        }
                        title={tr(lang, 'Push this service now', '立即推送该平台')}
                        onClick={() => void handleCloudSyncNow(id)}
                      >
                        <Upload size={13} className={status.inFlight ? 'spin' : undefined} />
                      </button>
                      <ToggleSwitch
                        checked={enabled}
                        onChange={(nextVal) =>
                          void window.quotaCheck.updateSettings({
                            cloudSync: {
                              ...settings.cloudSync,
                              providers: {
                                ...settings.cloudSync.providers,
                                [id]: nextVal,
                              },
                            },
                          })
                        }
                      />
                    </div>
                  </div>
                );
              })}

              <div className="prefs-row">
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {cloudSync.lastSyncedAt
                    ? tr(
                        lang,
                        `Last pushed ${formatRelativeAge(Date.parse(cloudSync.lastSyncedAt), lang, nowMs)}`,
                        `最近推送：${formatRelativeAge(Date.parse(cloudSync.lastSyncedAt), lang, nowMs)}`
                      )
                    : cloudSync.lastCheckedAt
                      ? tr(
                          lang,
                          `Checked ${formatRelativeAge(Date.parse(cloudSync.lastCheckedAt), lang, nowMs)}`,
                          `最近检测：${formatRelativeAge(Date.parse(cloudSync.lastCheckedAt), lang, nowMs)}`
                        )
                      : tr(lang, 'Ready to sync once signed in.', '登录云端后即可开始同步。')}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={cloudBusy || cloudSync.syncing || !cloudSync.manualCookieConfigured}
                    onClick={() => setClearCloudConfirmOpen(true)}
                  >
                    <Trash2 size={12} />
                    {tr(lang, 'Clear Cloud…', '清除云端快照…')}
                  </button>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={cloudBusy || cloudSync.syncing || !cloudSync.manualCookieConfigured}
                    onClick={() => void handleCloudSyncNow()}
                  >
                    <Upload size={12} className={cloudSync.syncing ? 'spin' : undefined} />
                    {cloudSync.syncing
                      ? tr(lang, 'Syncing…', '同步中…')
                      : tr(lang, 'Sync Now', '立即同步')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================================================================ */}
        {/* 5. ALERTS & GENERAL                                              */}
        {/* ================================================================ */}
        {section === 'general' && (
          <div>
            <div className="page-title">{tr(lang, 'Alerts & General', '提醒与通用')}</div>
            <div className="page-desc">
              {tr(
                lang,
                'Low-quota desktop alerts, language, privacy mode, startup, and redacted logs.',
                '低额度系统通知、界面语言、截图隐私模式、开机自启与本地脱敏诊断日志。'
              )}
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Bell size={15} style={{ color: 'var(--text-secondary)' }} />
                  <div>
                    <div className="prefs-row-title">{tr(lang, 'Low Quota Notifications', '低额度系统提醒')}</div>
                    <div className="prefs-row-sub">
                      {tr(lang, 'Notifies once per reset cycle when remaining quota falls below threshold.', '剩余额度低于阈值时，每个重置周期仅提醒一次。')}
                    </div>
                  </div>
                </div>
                <ToggleSwitch
                  checked={settings.alerts.enabled}
                  onChange={(enabled) =>
                    void window.quotaCheck.updateSettings({
                      alerts: { ...settings.alerts, enabled },
                    })
                  }
                />
              </div>

              {settings.alerts.enabled && (
                <>
                  <div className="prefs-row">
                    <div className="prefs-row-title">{tr(lang, '5-Hour Window Threshold', '5 小时窗口提醒阈值')}</div>
                    <select
                      className="select tabular"
                      value={settings.alerts.fiveHourThreshold}
                      onChange={(e) =>
                        void window.quotaCheck.updateSettings({
                          alerts: {
                            ...settings.alerts,
                            fiveHourThreshold: Number(e.target.value),
                          },
                        })
                      }
                    >
                      {[5, 10, 15, 20, 25, 30].map((v) => (
                        <option key={v} value={v}>
                          ≤ {v}%
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="prefs-row">
                    <div className="prefs-row-title">{tr(lang, 'Weekly / Cycle Threshold', '周 / 计费周期提醒阈值')}</div>
                    <select
                      className="select tabular"
                      value={settings.alerts.weeklyThreshold}
                      onChange={(e) =>
                        void window.quotaCheck.updateSettings({
                          alerts: {
                            ...settings.alerts,
                            weeklyThreshold: Number(e.target.value),
                          },
                        })
                      }
                    >
                      {[5, 10, 15, 20, 25, 30].map((v) => (
                        <option key={v} value={v}>
                          ≤ {v}%
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div className="prefs-row-title">{tr(lang, 'Language', '界面语言')}</div>
                <div className="segmented">
                  {(
                    [
                      ['auto', tr(lang, 'Auto', '自动')],
                      ['zh', '简体中文'],
                      ['en', 'English'],
                    ] as Array<[LanguageMode, string]>
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      className="segmented-item"
                      data-active={settings.language === val}
                      onClick={() => void window.quotaCheck.updateSettings({ language: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Screenshot Privacy Mode', '截图隐私模式')}</div>
                  <div className="prefs-row-sub">
                    {tr(lang, 'Replaces account emails with solid placeholders for safe sharing.', '隐藏界面中的账号邮箱以便安全截图分享。')}
                  </div>
                </div>
                <ToggleSwitch
                  checked={settings.privacyMode}
                  onChange={(privacyMode) =>
                    void window.quotaCheck.updateSettings({ privacyMode })
                  }
                />
              </div>

              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Launch at Login', '开机自动启动')}</div>
                </div>
                <ToggleSwitch
                  checked={settings.launchAtLogin}
                  onChange={(launchAtLogin) =>
                    void window.quotaCheck.updateSettings({ launchAtLogin })
                  }
                />
              </div>
            </div>

            <div className="prefs-card">
              <div className="prefs-row">
                <div>
                  <div className="prefs-row-title">{tr(lang, 'Local Diagnostics', '本地诊断日志')}</div>
                  <div className="prefs-row-sub">
                    {tr(
                      lang,
                      'Tokens, keys, and emails are automatically redacted. Zero external telemetry.',
                      '所有令牌、密钥和邮箱均自动脱敏，零遥测上报。'
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      const logs = await window.quotaCheck.getDiagnostics();
                      setDiagLogs(logs.slice(-40).reverse());
                    }}
                  >
                    {tr(lang, 'View Recent', '查看最近日志')}
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => void window.quotaCheck.exportDiagnostics()}
                  >
                    <Download size={12} />
                    {tr(lang, 'Export…', '导出…')}
                  </button>
                </div>
              </div>
              {diagLogs && (
                <div
                  className="mono"
                  style={{
                    maxHeight: 170,
                    overflowY: 'auto',
                    padding: '8px 12px',
                    fontSize: 10.5,
                    background: 'var(--bg-fill)',
                    color: 'var(--text-secondary)',
                    userSelect: 'text',
                  }}
                >
                  {diagLogs.length === 0
                    ? tr(lang, 'No diagnostic entries yet.', '暂无日志。')
                    : diagLogs.map((e, i) => (
                        <div key={i}>
                          [{e.timestamp.slice(11, 19)}] [{e.level}] [{e.scope}] {e.message}
                        </div>
                      ))}
                </div>
              )}
            </div>

            <div style={{ marginTop: 14, fontSize: 11, color: 'var(--text-tertiary)' }}>
              QuotaCheck v{state.appVersion} · {state.platform}
            </div>
          </div>
        )}
      </main>

      {/* Manual API Key / Cookie / Token Modal */}
      {manualModal && (
        <div className="modal-backdrop" onClick={() => setManualModal(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 14.5, fontWeight: 600 }}>
              {PROVIDER_DESCRIPTORS[manualModal.provider].title} —{' '}
              {manualModal.kind === 'cookie'
                ? tr(lang, 'Session Cookie / Access Token', '导入 Session Cookie / Token')
                : manualModal.kind === 'token'
                  ? tr(lang, 'Access Token / PAT', '设置访问令牌 / PAT')
                  : tr(lang, 'Manual API Key', '手动 API Key')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
              {tr(
                lang,
                'Stored encrypted using your operating system credential vault (safeStorage). Never modifies local CLI config files.',
                '通过操作系统级加密凭据库（safeStorage）本地保存，绝不修改原有 CLI 配置文件。'
              )}
            </div>
            <input
              className="input mono"
              type="password"
              autoFocus
              style={{ width: '100%', marginTop: 12 }}
              placeholder={
                manualModal.kind === 'cookie'
                  ? 'WorkosCursorSessionToken=… or JWT'
                  : 'Paste secret token or key…'
              }
              value={manualModal.value}
              onChange={(e) =>
                setManualModal({ ...manualModal, value: e.target.value, error: undefined })
              }
            />
            {manualModal.error && (
              <div style={{ color: 'var(--danger)', fontSize: 11.5, marginTop: 6 }}>
                {manualModal.error}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="btn" onClick={() => setManualModal(null)}>
                {tr(lang, 'Cancel', '取消')}
              </button>
              <button className="btn btn-primary" onClick={() => void handleSaveManual()}>
                {tr(lang, 'Save Securely', '加密保存')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* External Browser Cloud Connect Modal */}
      {cloudCookieModal && (() => {
        const preview = cloudCookieModal.value.trim()
          ? parseCloudCredentialInput(cloudCookieModal.value)
          : null;
        const configuredUrl = normalizeCloudBaseUrl(settings.cloudSync.baseUrl);
        const hostMismatch =
          preview?.ok &&
          preview.detectedOrigin &&
          configuredUrl.ok &&
          preview.detectedOrigin !== configuredUrl.origin;

        const formatLabel = preview?.ok
          ? preview.format === 'curl'
            ? 'Copy as cURL'
            : preview.format === 'fetch'
              ? 'Copy as fetch'
              : preview.format === 'headers'
                ? tr(lang, 'Request Headers', '请求头')
                : 'Cookie'
          : '';

        return (
          <div className="modal-backdrop" onClick={() => setCloudCookieModal(null)}>
            <div
              className="modal-card"
              style={{ width: 520, maxWidth: '94vw' }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ fontSize: 14.5, fontWeight: 600 }}>
                  {tr(lang, 'Connect Cloud via External Browser', '通过外部浏览器连接云端')}
                </div>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    if (configuredUrl.ok) {
                      void window.quotaCheck.openExternal(configuredUrl.loginUrl);
                    }
                  }}
                >
                  <ExternalLink size={11} />
                  {tr(lang, 'Open Login Page', '重新打开登录页')}
                </button>
              </div>

              <div className="cloud-connect-steps">
                <div>
                  <strong>1.</strong>{' '}
                  {tr(
                    lang,
                    'Complete sign-in in your default browser and wait until you are back on the QuotaCheck dashboard.',
                    '在系统默认浏览器中完成登录，等待返回 QuotaCheck 看板。'
                  )}
                </div>
                <div>
                  <strong>2.</strong>{' '}
                  {tr(
                    lang,
                    'On the dashboard, open DevTools (⌘⌥I / F12) → Network and reload. Copy the page or /api/quota request as cURL (or copy its Cookie header), then paste it below.',
                    '在看板打开开发者工具（⌘⌥I / F12）→ Network 并刷新。对看板页面或 /api/quota 请求选择「Copy as cURL」（或复制该请求的 Cookie 头），粘贴到下方。'
                  )}
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  marginTop: 12,
                  marginBottom: 6,
                }}
              >
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {tr(lang, 'Paste cURL, fetch (Node.js), Request Headers, or Cookie:', '支持粘贴 cURL / fetch (Node.js) / 请求头 / 原始 Cookie：')}
                </span>
                <button
                  className="btn btn-sm"
                  type="button"
                  disabled={cloudBusy}
                  onClick={() => void handlePasteClipboardToCloudModal()}
                >
                  <ClipboardPaste size={12} />
                  {tr(lang, 'Paste from Clipboard', '从剪贴板填充')}
                </button>
              </div>

              <textarea
                className="cloud-textarea mono"
                rows={4}
                autoFocus
                spellCheck={false}
                placeholder={tr(
                  lang,
                  "curl 'https://.../api/quota' -b '...'  OR  Cookie: name=value; ...",
                  "curl 'https://.../api/quota' -b '...'  或  Cookie: name=value; ..."
                )}
                value={cloudCookieModal.value}
                onChange={(e) =>
                  setCloudCookieModal({ value: e.target.value, error: undefined })
                }
              />

              {preview?.ok && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                  <span className="auth-pill" data-cat="local">
                    ✓{' '}
                    {tr(
                      lang,
                      `Parsed ${preview.cookieCount} cookie(s) from ${formatLabel}`,
                      `已从 ${formatLabel} 提取 ${preview.cookieCount} 项 Cookie`
                    )}
                  </span>
                  {hostMismatch && (
                    <span style={{ fontSize: 11, color: 'var(--status-low)' }}>
                      {tr(
                        lang,
                        `Note: cURL host (${preview.detectedOrigin}) differs from configured URL`,
                        `提示：粘贴的请求域名（${preview.detectedOrigin}）与当前配置的云端地址不同`
                      )}
                    </span>
                  )}
                </div>
              )}

              {preview && !preview.ok && !cloudCookieModal.error && (
                <div style={{ color: 'var(--status-low)', fontSize: 11.5, marginTop: 6 }}>
                  {preview.reason === 'missingCookieInFetch'
                    ? tr(
                        lang,
                        preview.error,
                        '浏览器的「Copy as fetch」默认隐藏 HttpOnly Cookie，请改用「Copy as cURL」或「Copy as fetch (Node.js)」。'
                      )
                    : preview.reason === 'missingCookieInCurl'
                      ? tr(
                          lang,
                          preview.error,
                          '未在 cURL 中找到 Cookie，请确认已在外部浏览器登录并复制 /api/quota 或页面请求。'
                        )
                      : tr(lang, preview.error, '未识别到有效 Cookie，请尝试右键请求「Copy as cURL」。')}
                </div>
              )}

              {cloudCookieModal.error && (
                <div style={{ color: 'var(--danger)', fontSize: 11.5, marginTop: 6 }}>
                  {cloudCookieModal.error}
                </div>
              )}

              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 8 }}>
                {tr(
                  lang,
                  'Stored encrypted locally via OS safeStorage and automatically redacted from diagnostic logs.',
                  '仅保存在本机系统 safeStorage 加密凭据库，诊断日志中自动脱敏。'
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
                <button className="btn" onClick={() => setCloudCookieModal(null)}>
                  {tr(lang, 'Cancel', '取消')}
                </button>
                <button
                  className="btn btn-primary"
                  disabled={cloudBusy || !cloudCookieModal.value.trim()}
                  onClick={() => void handleSaveCloudCookie()}
                >
                  {cloudBusy
                    ? tr(lang, 'Verifying…', '验证中…')
                    : tr(lang, 'Verify & Enable Sync', '验证并开启同步')}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Confirm DELETE /api/quota Modal */}
      {clearCloudConfirmOpen && (
        <div className="modal-backdrop" onClick={() => setClearCloudConfirmOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--danger)' }}>
              {tr(lang, 'Clear All Cloud Snapshots?', '确认清除云端全部快照？')}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 6, lineHeight: 1.5 }}>
              {tr(
                lang,
                'This sends DELETE /api/quota and removes cloud snapshots for all 4 platforms (Codex, Antigravity, Command Code, GitHub Copilot). Local history on this computer is not affected, and newer local refreshes will upload again.',
                '此操作将调用 DELETE /api/quota，清空云端所有 4 个平台（Codex、Antigravity、Command Code、GitHub Copilot）的最新快照。本机历史记录不受影响，之后产生的新本地采集结果仍可重新推送。'
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button className="btn" onClick={() => setClearCloudConfirmOpen(false)}>
                {tr(lang, 'Cancel', '取消')}
              </button>
              <button
                className="btn btn-danger"
                style={{ borderColor: 'var(--danger)' }}
                disabled={cloudBusy}
                onClick={() => void handleClearCloudSnapshots()}
              >
                <Trash2 size={12} />
                {tr(lang, 'Confirm Clear All', '确认清除全部')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
