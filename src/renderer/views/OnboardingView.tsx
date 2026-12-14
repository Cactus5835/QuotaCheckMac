import React, { useState } from 'react';
import { Check, Copy, LogIn } from 'lucide-react';
import { tr } from '@shared/i18n';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import { AppLogoSvg, ProviderTile } from '../components/Icons';
import { useAppState } from '../hooks/useAppState';

export const OnboardingView: React.FC = () => {
  const { state } = useAppState();
  const [step, setStep] = useState<0 | 1>(0);
  const [claudeCodeInput, setClaudeCodeInput] = useState('');

  if (!state) return null;
  const { settings, providers, oauthFlows, resolvedLanguage: lang, resolvedTheme } = state;
  const isDark = resolvedTheme === 'dark';

  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: '34px 28px 22px',
        background: 'var(--bg-window)',
      }}
    >
      {step === 0 ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
          }}
        >
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: 15,
              background: 'var(--accent)',
              color: '#ffffff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 16,
            }}
          >
            <AppLogoSvg size={32} color="#ffffff" />
          </div>
          <h1 style={{ fontSize: 20, fontWeight: 700, letterSpacing: -0.4 }}>
            {tr(lang, 'Welcome to QuotaCheck', '欢迎使用 QuotaCheck')}
          </h1>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', maxWidth: 370, marginTop: 8 }}>
            {tr(
              lang,
              'Monitor real-time AI subscription quotas across macOS, Windows, and Linux. Automatically prefers local CLI credentials with seamless in-app OAuth fallback.',
              '跨平台实时监控 AI 订阅余额与重置倒计时。默认优先复用本机 CLI 登录凭据，同时支持应用内 OAuth 登录兜底。',
            )}
          </p>
        </div>
      ) : (
        <div style={{ flex: 1, overflowY: 'auto' }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>
            {tr(lang, 'Detected Services & Accounts', '已检测到的服务与凭据')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 3 }}>
            {tr(
              lang,
              'Toggle the services you want to monitor. You can configure OAuth or API keys now or anytime in Settings.',
              '勾选需要监控的服务；未检测到本地登录的服务可直接点 OAuth 登录或稍后在设置中配置。',
            )}
          </div>

          <div className="prefs-card" style={{ marginTop: 12 }}>
            {settings.serviceOrder.map((id) => {
              const desc = PROVIDER_DESCRIPTORS[id];
              const rt = providers[id];
              const cfg = settings.providers[id];
              const flow = oauthFlows[id];
              return (
                <div key={id} style={{ borderBottom: '0.5px solid var(--border-subtle)' }}>
                  <div className="prefs-row" style={{ borderBottom: 'none' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      <ProviderTile provider={id} isDark={isDark} size={22} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5 }}>{desc.title}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          {rt.localDetected
                            ? `${tr(lang, 'Local detected', '已检测到本地')} (${rt.localSourceDetail})`
                            : rt.oauthConfigured
                              ? tr(lang, 'OAuth connected', '已连接 OAuth')
                              : tr(lang, 'Not signed in yet', '尚未登录')}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {!rt.localDetected && !rt.oauthConfigured && desc.supportsOAuth && (
                        <button
                          className="btn btn-sm"
                          onClick={() => void window.quotaCheck.startOAuth(id)}
                        >
                          <LogIn size={11} />
                          OAuth
                        </button>
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={cfg.enabled}
                        className="toggle"
                        data-checked={cfg.enabled}
                        onClick={() =>
                          void window.quotaCheck.updateProviderConfig(id, { enabled: !cfg.enabled })
                        }
                      >
                        <span className="toggle-thumb" />
                      </button>
                    </div>
                  </div>
                  {flow && flow.status !== 'idle' && flow.status !== 'success' && (
                    <div
                      style={{
                        margin: '0 14px 10px 45px',
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--bg-fill)',
                        border: '0.5px solid var(--border)',
                        fontSize: 11.5,
                      }}
                    >
                      {flow.status === 'device-code' && flow.userCode && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <code className="mono" style={{ fontWeight: 700, fontSize: 13 }}>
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
                      )}
                      {flow.status === 'awaiting-code' && (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            className="input"
                            style={{ flex: 1 }}
                            placeholder="code#state"
                            value={claudeCodeInput}
                            onChange={(e) => setClaudeCodeInput(e.target.value)}
                          />
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={async () => {
                              const res = await window.quotaCheck.submitOAuthCode(
                                id,
                                claudeCodeInput,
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
                      )}
                      {flow.status === 'pending' && (
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                          }}
                        >
                          <span>
                            {flow.message ||
                              tr(lang, 'Waiting for browser sign-in…', '正在等待浏览器授权…')}
                          </span>
                          <button
                            className="btn btn-sm"
                            onClick={() => void window.quotaCheck.cancelOAuth(id)}
                          >
                            {tr(lang, 'Cancel', '取消')}
                          </button>
                        </div>
                      )}
                      {flow.status === 'error' && (
                        <div style={{ color: 'var(--status-empty)' }}>
                          {flow.message || tr(lang, 'OAuth sign-in failed', 'OAuth 登录失败')}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          paddingTop: 16,
        }}
      >
        {step === 1 ? (
          <button className="btn" onClick={() => setStep(0)}>
            {tr(lang, 'Back', '上一步')}
          </button>
        ) : (
          <span />
        )}
        {step === 0 ? (
          <button className="btn btn-primary" onClick={() => setStep(1)}>
            {tr(lang, 'Continue', '继续')}
          </button>
        ) : (
          <button
            className="btn btn-primary"
            onClick={() => void window.quotaCheck.completeOnboarding()}
          >
            <Check size={13} />
            {tr(lang, 'Start Monitoring', '开始使用')}
          </button>
        )}
      </div>
    </div>
  );
};
