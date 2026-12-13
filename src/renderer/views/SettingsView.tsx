import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bell,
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
  Sliders,
  Terminal,
} from 'lucide-react';
import { authModeLabel, tr } from '@shared/i18n';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import type {
  AppStatePayload,
  AuthMode,
  DiagnosticLogEntry,
  GlobalProxyConfig,
  LanguageMode,
  MenuBarWindowChoice,
  ProviderId,
  ProxyTestResult,
  RefreshIntervalMinutes,
  SettingsSection,
  ThemeMode,
} from '@shared/types';
import { ProviderTile } from '../components/Icons';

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

export const SettingsView: React.FC<{
  state: AppStatePayload;
  section: SettingsSection;
  onSelectSection: (s: SettingsSection) => void;
}> = ({ state, section, onSelectSection }) => {
  const { settings, providers, oauthFlows, resolvedLanguage: lang, resolvedTheme } = state;
  const isDark = resolvedTheme === 'dark';

  // Local UI state for modals, drag-and-drop, proxy draft, and diagnostics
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
  const [agyNotice, setAgyNotice] = useState<string | null>(null);
  const [diagLogs, setDiagLogs] = useState<DiagnosticLogEntry[] | null>(null);

  useEffect(() => {
    setProxyDraft(settings.proxy);
  }, [settings.proxy.mode, settings.proxy.type, settings.proxy.host, settings.proxy.port]);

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

  const navItems: Array<{ id: SettingsSection; label: string; icon: React.ReactNode }> = [
    { id: 'services', label: tr(lang, 'Services & Auth', '服务与凭据'), icon: <Layers size={14} /> },
    { id: 'display', label: tr(lang, 'Display', '外观与显示'), icon: <Monitor size={14} /> },
    { id: 'refresh', label: tr(lang, 'Data & Refresh', '刷新与代理'), icon: <RefreshCw size={14} /> },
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
        {/* 4. ALERTS & GENERAL                                              */}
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
    </>
  );
};
