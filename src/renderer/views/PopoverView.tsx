import React, { useEffect, useRef } from 'react';
import { BarChart3, Cloud, LogIn, Power, RefreshCw, Settings, Upload } from 'lucide-react';
import {
  authSourceBadgeLabel,
  formatRelativeAge,
  tr,
} from '@shared/i18n';
import { PROVIDER_DESCRIPTORS } from '@shared/providers';
import {
  computeHeaderStatus,
  getQuotaStatusColor,
  getServiceStatusColor,
  getShortLimitTag,
} from '@shared/status';
import type {
  AppStatePayload,
  ProviderId,
  ProviderRuntimeState,
  QuotaLimit,
} from '@shared/types';
import { ProviderTile } from '../components/Icons';
import { PrivacyText } from '../components/PrivacyText';
import { ProgressBar } from '../components/ProgressBar';
import { ResetTimeText } from '../components/ResetTimeText';
import { useAppState } from '../hooks/useAppState';

const CompactLimitRow: React.FC<{
  provider: ProviderId;
  limit: QuotaLimit;
  isDark: boolean;
  lang: AppStatePayload['resolvedLanguage'];
  nowMs: number;
}> = ({ provider, limit, isDark, lang, nowMs }) => {
  const remaining = Math.round(Math.max(0, Math.min(100, limit.window.remainingPercent)));
  const color = getQuotaStatusColor(remaining, isDark);
  const tag = getShortLimitTag(provider, limit);

  return (
    <div className="compact-limit-row">
      <div className="compact-limit-label" title={limit.displayName}>
        {tag}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <ProgressBar remainingPercent={remaining} isDark={isDark} height={3} />
      </div>
      <div className="compact-limit-pct tabular" style={{ color }}>
        {remaining}%
      </div>
      <ResetTimeText
        resetsAt={limit.window.resetsAt}
        lang={lang}
        nowMs={nowMs}
        className="compact-limit-reset"
      />
    </div>
  );
};

const ProviderBlock: React.FC<{
  state: AppStatePayload;
  runtime: ProviderRuntimeState;
  nowMs: number;
}> = ({ state, runtime, nowMs }) => {
  const { settings, resolvedLanguage: lang, resolvedTheme, serviceStatuses } = state;
  const isDark = resolvedTheme === 'dark';
  const desc = PROVIDER_DESCRIPTORS[runtime.provider];
  const snap = runtime.snapshot;
  const account = runtime.account;
  const status = settings.showServiceStatus ? serviceStatuses[runtime.provider] : undefined;

  const plan = snap?.planType || account?.planType || desc.vendor;
  const showEmail = settings.popoverShowsEmail && Boolean(account?.email);
  const sourceCategory = account?.sourceCategory ?? (runtime.localDetected ? 'local' : runtime.oauthConfigured ? 'oauth' : runtime.manualKeyConfigured ? 'manual' : 'none');

  const primary = snap?.primaryLimit;
  const isUnlimited = snap?.isUnlimited === true;
  const primaryRemaining = primary
    ? Math.round(Math.max(0, Math.min(100, primary.window.remainingPercent)))
    : undefined;
  const primaryColor =
    primaryRemaining !== undefined ? getQuotaStatusColor(primaryRemaining, isDark) : 'var(--text-secondary)';

  const secondaryRows: QuotaLimit[] = [];
  if (snap?.secondaryLimit && snap.secondaryLimit.id !== primary?.id) {
    secondaryRows.push(snap.secondaryLimit);
  }
  for (const aux of snap?.auxiliaryLimits ?? []) {
    if (!secondaryRows.some((r) => r.id === aux.id) && aux.id !== primary?.id) {
      secondaryRows.push(aux);
    }
  }
  for (const mod of snap?.modelLimits ?? []) {
    if (!secondaryRows.some((r) => r.id === mod.id) && mod.id !== primary?.id) {
      secondaryRows.push(mod);
    }
  }

  return (
    <div className="popover-block">
      <div className="service-header-row">
        <ProviderTile provider={runtime.provider} isDark={isDark} size={22} />
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0, flex: 1 }}>
          <span className="service-title">{desc.title}</span>
          <div className="service-meta">
            <span style={{ flexShrink: 0 }}>{plan}</span>
            {showEmail && (
              <>
                <span>·</span>
                <PrivacyText
                  text={account?.email}
                  privacyMode={settings.privacyMode}
                  className="truncate"
                />
              </>
            )}
          </div>
        </div>
        <span
          className="auth-pill"
          data-cat={sourceCategory}
          title={account?.sourceDetail ?? authSourceBadgeLabel(sourceCategory, lang)}
        >
          {authSourceBadgeLabel(sourceCategory, lang)}
        </span>
        {status && (
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              backgroundColor: getServiceStatusColor(status.indicator),
              flexShrink: 0,
            }}
            title={
              status.failed
                ? tr(lang, 'Status check failed', '官方状态获取失败')
                : status.description || status.indicator
            }
          />
        )}
      </div>

      {/* Primary quota body row */}
      <div className="quota-body-row">
        <div className="quota-left-col">
          {isUnlimited ? (
            <>
              <div className="quota-big-num tabular" style={{ color: 'var(--status-normal)' }}>
                ∞
              </div>
              <div className="quota-window-tag">UNLIMITED</div>
            </>
          ) : (
            <>
              <div className="tabular" style={{ color: primaryColor }}>
                <span className="quota-big-num">
                  {primaryRemaining !== undefined ? primaryRemaining : '--'}
                </span>
                {primaryRemaining !== undefined && <span className="quota-big-pct">%</span>}
              </div>
              <div className="quota-window-tag">
                {primary ? getShortLimitTag(runtime.provider, primary) : '5HOUR'}
              </div>
            </>
          )}
        </div>

        <div className="quota-right-col">
          {!isUnlimited && (
            <ProgressBar
              remainingPercent={primaryRemaining ?? 0}
              isDark={isDark}
              height={7}
            />
          )}
          <div className="quota-meta-row">
            <div>
              <ResetTimeText
                resetsAt={primary?.window.resetsAt}
                lang={lang}
                nowMs={nowMs}
                className="quota-reset-val"
              />
              <div className="quota-reset-caption">{tr(lang, 'reset', '重置')}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              {primary?.window.count !== undefined && primary?.window.total !== undefined ? (
                <>
                  <div className="quota-reset-val tabular">
                    {Math.round(primary.window.count)}/{Math.round(primary.window.total)}
                  </div>
                  <div className="quota-reset-caption">{tr(lang, 'left', '剩余次数')}</div>
                </>
              ) : primary?.window.usedCount !== undefined ? (
                <>
                  <div className="quota-reset-val tabular">{primary.window.usedCount}</div>
                  <div className="quota-reset-caption">{tr(lang, 'credits used', '本月已用')}</div>
                </>
              ) : (
                <>
                  <div className="quota-reset-val" style={{ color: 'var(--text-secondary)', fontSize: 11 }}>
                    {account?.sourceDetail ??
                      (runtime.localDetected
                        ? runtime.localSourceDetail
                        : runtime.oauthConfigured
                          ? 'OAuth'
                          : '—')}
                  </div>
                  <div className="quota-reset-caption">{tr(lang, 'source', '凭据来源')}</div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Compact secondary / auxiliary / model limits */}
      {secondaryRows.map((limit) => (
        <CompactLimitRow
          key={limit.id}
          provider={runtime.provider}
          limit={limit}
          isDark={isDark}
          lang={lang}
          nowMs={nowMs}
        />
      ))}

      {runtime.lastError && (
        <div className="block-error-hint">
          {runtime.lastError}
        </div>
      )}
    </div>
  );
};

export const PopoverView: React.FC = () => {
  const { state, nowMs } = useAppState();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const notifyHeight = () => {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        window.quotaCheck.resizePopover(Math.ceil(rect.height));
      }
    };
    notifyHeight();
    const ro = new ResizeObserver(notifyHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [state]);

  if (!state) {
    return (
      <div className="popover-shell" ref={rootRef} style={{ padding: 18 }}>
        <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>Loading…</div>
      </div>
    );
  }

  const { settings, resolvedLanguage: lang, providers, cloudSync, isRefreshing } = state;
  const visibleIds = settings.serviceOrder.filter((id) => {
    const cfg = settings.providers[id];
    return Boolean(cfg?.enabled && cfg.popover);
  });

  const headerStatus = computeHeaderStatus(settings, providers, nowMs);
  const ageText = formatRelativeAge(headerStatus.latestSuccessAt, lang, nowMs);

  let subtitle: string;
  if (headerStatus.allErrorsAreNetwork) {
    subtitle = headerStatus.latestSuccessAt
      ? tr(lang, `network unavailable · ${ageText}`, `网络不可用 · ${ageText}的数据`)
      : tr(lang, 'network unavailable', '网络不可用');
  } else if (headerStatus.hasAnyError) {
    subtitle = headerStatus.latestSuccessAt
      ? tr(lang, `refresh failed · ${ageText}`, `刷新失败 · ${ageText}的数据`)
      : tr(lang, 'refresh failed', '刷新失败');
  } else if (headerStatus.latestSuccessAt) {
    subtitle = tr(lang, `refreshed ${ageText}`, `${ageText}已刷新`);
  } else {
    subtitle = tr(lang, 'waiting…', '等待数据…');
  }

  const healthColor =
    headerStatus.health === 'live'
      ? 'var(--status-live)'
      : headerStatus.health === 'stale'
        ? 'var(--status-low)'
        : 'var(--status-empty)';

  const cloudConfigured = cloudSync.sessionAvailable || cloudSync.manualCookieConfigured;
  const cloudExpired = cloudSync.pausedForAuth || cloudSync.authStatus === 'expired';
  const cloudDotColor = !settings.cloudSync.enabled
    ? 'var(--text-tertiary)'
    : cloudSync.syncing
      ? 'var(--accent)'
      : cloudExpired
        ? 'var(--status-empty)'
        : cloudSync.authStatus === 'error' || Boolean(cloudSync.lastError)
          ? 'var(--status-low)'
          : cloudSync.authStatus === 'connected'
            ? 'var(--status-live)'
            : 'var(--text-tertiary)';

  let cloudFooterLabel: string;
  if (!settings.cloudSync.enabled) {
    cloudFooterLabel = tr(lang, 'Cloud Sync off', '云端同步未开启');
  } else if (cloudSync.syncing) {
    cloudFooterLabel = tr(lang, 'Syncing to cloud…', '正在同步云端…');
  } else if (cloudExpired) {
    cloudFooterLabel = tr(lang, 'Cloud sign-in expired', '云端登录已过期');
  } else if (!cloudConfigured || cloudSync.authStatus === 'signedOut') {
    cloudFooterLabel = tr(lang, 'Cloud not signed in', '云端未登录');
  } else if (cloudSync.lastError) {
    cloudFooterLabel = tr(lang, 'Cloud sync issue', '云端同步异常');
  } else if (cloudSync.lastSyncedAt) {
    const cloudAge = formatRelativeAge(Date.parse(cloudSync.lastSyncedAt), lang, nowMs);
    cloudFooterLabel = tr(lang, `Cloud · ${cloudAge}`, `云端 · ${cloudAge}同步`);
  } else {
    cloudFooterLabel = tr(lang, 'Cloud connected', '云端已连接');
  }

  return (
    <div className="popover-shell" ref={rootRef}>
      <div className="popover-header">
        <div style={{ minWidth: 0 }}>
          <div className="popover-title">{tr(lang, 'Quota', '额度')}</div>
          <div className="popover-subtitle truncate">{subtitle}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              backgroundColor: healthColor,
              marginRight: 4,
            }}
            title={
              headerStatus.health === 'live'
                ? tr(lang, 'Live', '在线')
                : headerStatus.health === 'stale'
                  ? tr(lang, 'Stale / Refresh issue', '数据延迟或部分刷新失败')
                  : tr(lang, 'Offline', '离线')
            }
          />
          <button
            className="icon-btn"
            title={tr(lang, 'Refresh Now (⌘R)', '立即刷新')}
            onClick={() => void window.quotaCheck.refreshNow()}
          >
            <RefreshCw size={13} className={isRefreshing ? 'spin' : undefined} />
          </button>
          <button
            className="icon-btn"
            title={tr(lang, 'Quota History', '额度历史')}
            onClick={() => void window.quotaCheck.openMainWindow('history')}
          >
            <BarChart3 size={13} />
          </button>
          <button
            className="icon-btn"
            title={tr(lang, 'Settings', '设置')}
            onClick={() => void window.quotaCheck.openMainWindow('settings', 'services')}
          >
            <Settings size={13} />
          </button>
          <button
            className="icon-btn"
            title={tr(lang, 'Quit QuotaCheck', '退出')}
            onClick={() => void window.quotaCheck.quitApp()}
          >
            <Power size={13} />
          </button>
        </div>
      </div>

      <div className="popover-scroll">
        {visibleIds.length === 0 ? (
          <div style={{ padding: '26px 18px', textAlign: 'center' }}>
            <div style={{ fontSize: 13, fontWeight: 500 }}>
              {tr(lang, 'No services enabled', '未启用任何服务')}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>
              {tr(
                lang,
                'Enable services or sign in with OAuth in Settings.',
                '请前往「设置 → 服务与凭据」开启服务或进行 OAuth 登录。'
              )}
            </div>
            <button
              className="btn btn-primary"
              style={{ marginTop: 12 }}
              onClick={() => void window.quotaCheck.openMainWindow('settings', 'services')}
            >
              {tr(lang, 'Open Settings', '打开设置')}
            </button>
          </div>
        ) : (
          visibleIds.map((id) => (
            <ProviderBlock
              key={id}
              state={state}
              runtime={providers[id]}
              nowMs={nowMs}
            />
          ))
        )}
      </div>

      <div className="popover-footer">
        <button
          className="popover-cloud-status"
          title={cloudSync.lastError || tr(lang, 'Open Cloud Sync Settings', '打开云端同步设置')}
          onClick={() => void window.quotaCheck.openMainWindow('settings', 'cloud')}
        >
          <span
            className="cloud-dot"
            style={{ backgroundColor: cloudDotColor }}
          />
          <Cloud size={12} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
          <span className="truncate">{cloudFooterLabel}</span>
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
          {(cloudExpired || (settings.cloudSync.enabled && !cloudConfigured)) && (
            <button
              className="btn btn-sm"
              style={{ padding: '2px 7px', fontSize: 10.5 }}
              onClick={() => void window.quotaCheck.openCloudLogin()}
            >
              <LogIn size={11} />
              {tr(lang, 'Sign in', '登录')}
            </button>
          )}
          {settings.cloudSync.enabled && cloudConfigured && !cloudExpired && (
            <button
              className="icon-btn"
              disabled={cloudSync.syncing}
              title={tr(lang, 'Sync to Cloud Now', '立即推送到云端')}
              onClick={() => void window.quotaCheck.syncCloudNow()}
            >
              <Upload size={12} className={cloudSync.syncing ? 'spin' : undefined} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
