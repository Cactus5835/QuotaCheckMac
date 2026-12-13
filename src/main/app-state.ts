import { spawn } from 'node:child_process';
import { normalizeCloudBaseUrl } from '../shared/cloud-sync';
import { resolveLanguage, tr } from '../shared/i18n';
import {
  DEFAULT_SERVICE_ORDER,
  isProviderQuotaActive,
  PROVIDER_DESCRIPTORS,
} from '../shared/providers';
import type {
  AppSettings,
  AppStatePayload,
  CloudSyncActionResult,
  CloudSyncProviderId,
  DiagnosticLogEntry,
  GlobalProxyConfig,
  MainTab,
  OAuthFlowState,
  ProviderDisplayConfig,
  ProviderId,
  ProviderRuntimeState,
  ProxyResolution,
  QuotaFailure,
  QuotaSnapshot,
  ResolvedLanguage,
  ServiceStatusSnapshot,
  SettingsSection,
} from '../shared/types';
import { findExecutable, sanitizeApiKey } from './auth/local-credentials';
import { OAuthFlowManager, type BrowserOpener } from './auth/oauth-flows';
import {
  CloudSyncManager,
  ElectronCloudTransport,
  type CloudTransport,
} from './cloud-sync';
import { UnifiedNetworkClient } from './network';
import { PROVIDER_ADAPTERS } from './providers/registry';
import { fetchServiceStatuses } from './providers/service-status';
import {
  computeFailureCooldownMs,
  decideRefreshGate,
  QuotaScheduler,
  RATE_LIMIT_BACKOFF_MS,
  type RefreshReason,
} from './scheduler';
import { QuotaAlertStore } from './storage/alert-store';
import { cleanupLeftoverTempFiles } from './storage/atomic-fs';
import { DiagnosticLogger } from './storage/diagnostics';
import { QuotaHistoryStore } from './storage/history-store';
import { OAuthVaultStore } from './storage/oauth-vault';
import { QuotaCacheStore } from './storage/quota-cache';
import { SettingsStore } from './storage/settings-store';

export interface AppStateHooks {
  getSystemLocale: () => string;
  getSystemDarkMode: () => boolean;
  getAppVersion: () => string;
  openExternal: BrowserOpener;
  openCloudLoginWindow?: (
    targetUrl: string,
    callbacks: {
      onCheckLogin: (url: string) => Promise<boolean>;
      onClosed: () => void;
    }
  ) => void;
  sendNotification: (
    title: string,
    body: string,
    target?: { tab: MainTab; section?: SettingsSection }
  ) => void;
  setLaunchAtLogin: (enabled: boolean) => void;
  onStateBroadcast: (payload: AppStatePayload) => void;
}

export function formatFailureMessage(
  failure: QuotaFailure,
  proxy: ProxyResolution,
  lang: ResolvedLanguage
): string {
  switch (failure.code) {
    case 'missingToken':
      return tr(lang, 'Not signed in', '未登录');
    case 'credentialsExpired':
      return tr(
        lang,
        'Local sign-in expired — renew CLI login or sign in via OAuth',
        '本地登录已过期，请刷新终端登录或改用 OAuth 登录'
      );
    case 'cliMissing':
      return tr(
        lang,
        'Install the official agy CLI to check quota',
        '未检测到官方 agy CLI，安装后可查询额度'
      );
    case 'signedOut':
      return tr(
        lang,
        'Sign in to agy again, then refresh',
        '请在终端运行 agy 重新登录后刷新'
      );
    case 'entitlementError':
      return tr(
        lang,
        'This API key does not have an OpenCode Go subscription',
        '该 API Key 没有 OpenCode Go 订阅'
      );
    case 'tokenRefreshFailed':
      return tr(
        lang,
        'Token refresh failed — please sign in again',
        '令牌续期失败，请重新登录'
      );
    case 'network': {
      switch (failure.networkKind) {
        case 'offline':
          return tr(lang, 'No network connection', '网络未连接');
        case 'cannotConnect':
          if (proxy.kind === 'proxy') {
            return tr(
              lang,
              `Can't reach service — check proxy ${proxy.address}`,
              `连不上服务，请检查代理 ${proxy.address} 是否运行`
            );
          }
          return tr(
            lang,
            "Can't reach service — check your network or proxy",
            '连不上服务，请检查网络或代理'
          );
        case 'timedOut':
          if (proxy.kind === 'proxy') {
            return tr(
              lang,
              `Connection timed out — check proxy ${proxy.address}`,
              `连接超时，请检查代理 ${proxy.address}`
            );
          }
          return tr(lang, 'Connection timed out', '连接超时，请检查网络');
        case 'tls':
          return tr(
            lang,
            'Secure connection failed — check proxy certificates',
            '安全连接失败，请检查代理设置'
          );
        case 'proxyUnavailable':
          return tr(
            lang,
            'Proxy config incomplete — check Settings → Data & Refresh',
            '代理配置不完整或无效，请到「设置 → 数据与刷新」检查'
          );
        default:
          return tr(lang, 'Network connection failed', '网络连接失败');
      }
    }
    case 'http': {
      if (failure.intercepted) {
        return tr(
          lang,
          'Request intercepted by proxy or gateway',
          '请求被代理或网关拦截'
        );
      }
      if (failure.httpStatus === 429) {
        return tr(
          lang,
          'Rate limited — backing off for 10 min',
          '请求频率受限，已暂停 10 分钟'
        );
      }
      if (failure.httpStatus === 401 || failure.httpStatus === 403) {
        return tr(
          lang,
          'Sign-in expired or unauthorized',
          '登录已失效或无权限，请重新登录'
        );
      }
      return tr(
        lang,
        `Service error (HTTP ${failure.httpStatus ?? '?'})`,
        `服务返回异常（HTTP ${failure.httpStatus ?? '?'}）`
      );
    }
    case 'decode':
      return tr(lang, 'Unable to parse quota data', '额度数据解析失败');
    case 'transport':
    default:
      return tr(lang, 'Quota request failed', '额度查询失败');
  }
}

export class AppStateController {
  readonly settingsStore: SettingsStore;
  readonly cacheStore: QuotaCacheStore;
  readonly historyStore: QuotaHistoryStore;
  readonly alertStore: QuotaAlertStore;
  readonly vaultStore: OAuthVaultStore;
  readonly network: UnifiedNetworkClient;
  readonly logger: DiagnosticLogger;
  readonly scheduler: QuotaScheduler;
  readonly oauthManager: OAuthFlowManager;
  readonly cloudSync: CloudSyncManager;

  private readonly hooks: AppStateHooks;
  private providers: Record<ProviderId, ProviderRuntimeState>;
  private accountKeys: Partial<Record<ProviderId, string>> = {};
  private serviceStatuses: Partial<Record<ProviderId, ServiceStatusSnapshot>> = {};
  private mainTab: MainTab = 'history';
  private settingsSection: SettingsSection = 'services';
  private statusGeneration = 0;

  constructor(dataDir: string, hooks: AppStateHooks, cloudTransport?: CloudTransport) {
    this.hooks = hooks;
    cleanupLeftoverTempFiles(dataDir);

    this.logger = new DiagnosticLogger(dataDir);
    this.settingsStore = new SettingsStore(dataDir);
    this.cacheStore = new QuotaCacheStore(dataDir);
    this.historyStore = new QuotaHistoryStore(dataDir);
    this.alertStore = new QuotaAlertStore(dataDir);
    this.vaultStore = new OAuthVaultStore(dataDir);
    this.network = new UnifiedNetworkClient();

    const settings = this.settingsStore.get();
    this.network.setProxyConfig(settings.proxy);

    this.providers = {} as Record<ProviderId, ProviderRuntimeState>;
    for (const id of DEFAULT_SERVICE_ORDER) {
      const cached = this.cacheStore.get(id);
      this.providers[id] = {
        provider: id,
        snapshot: cached?.snapshot,
        localDetected: false,
        oauthConfigured: Boolean(this.vaultStore.getOAuth(id)),
        oauthEmail: this.vaultStore.getOAuth(id)?.email,
        manualKeyConfigured: Boolean(this.vaultStore.getManual(id)),
        lastSuccessAt: cached?.updatedAt,
        consecutiveFailures: 0,
        inFlight: false,
        lastErrorIsNetwork: false,
      };
      if (cached?.accountKey) {
        this.accountKeys[id] = cached.accountKey;
      }
    }

    this.scheduler = new QuotaScheduler(
      {
        onQuotaTick: () => this.refreshActiveProviders('periodic'),
        onServiceStatusTick: () => this.refreshServiceStatuses(),
      },
      settings.refreshIntervalMinutes
    );

    this.oauthManager = new OAuthFlowManager({
      network: this.network,
      vault: this.vaultStore,
      openBrowser: (url) => this.hooks.openExternal(url),
      onFlowUpdate: () => this.broadcast(),
      onCompleted: (provider) => {
        this.logger.info('oauth', `OAuth sign-in completed for ${provider}`);
        void this.probeAllProviders().then(() => this.refreshProvider(provider, 'manual'));
      },
    });

    this.cloudSync = new CloudSyncManager({
      getSettings: () => this.settingsStore.get().cloudSync,
      getLanguage: () =>
        resolveLanguage(this.settingsStore.get().language, this.hooks.getSystemLocale()),
      getSnapshots: () => {
        const result: Partial<Record<ProviderId, QuotaSnapshot>> = {};
        for (const id of DEFAULT_SERVICE_ORDER) {
          if (this.providers[id]?.snapshot) {
            result[id] = this.providers[id].snapshot;
          }
        }
        return result;
      },
      vault: this.vaultStore,
      transport: cloudTransport ?? new ElectronCloudTransport(this.network, settings.proxy),
      logger: this.logger,
      sendExpiryNotification: (title, body) =>
        this.hooks.sendNotification(title, body, { tab: 'settings', section: 'cloud' }),
      onStateChange: () => this.broadcast(),
    });
  }

  async bootstrap(): Promise<void> {
    this.logger.info('app', 'Bootstrapping QuotaCheck');
    await this.probeAllProviders();
    this.broadcast();
    this.scheduler.start();
    void this.cloudSync.bootstrap();
  }

  shutdown(): void {
    this.scheduler.stop();
    this.historyStore.flush(true);
    this.logger.info('app', 'QuotaCheck shut down cleanly');
  }

  getPayload(): AppStatePayload {
    const settings = this.settingsStore.get();
    const resolvedLanguage = resolveLanguage(settings.language, this.hooks.getSystemLocale());
    const resolvedTheme =
      settings.theme === 'system'
        ? this.hooks.getSystemDarkMode()
          ? 'dark'
          : 'light'
        : settings.theme;
    const isRefreshing = DEFAULT_SERVICE_ORDER.some((id) => this.providers[id].inFlight);

    return {
      settings,
      resolvedLanguage,
      resolvedTheme,
      platform: process.platform,
      appVersion: this.hooks.getAppVersion(),
      providers: structuredClone(this.providers),
      serviceStatuses: structuredClone(this.serviceStatuses),
      cloudSync: this.cloudSync.getState(),
      history: this.historyStore.getData(),
      oauthFlows: this.oauthManager.getStates(),
      mainTab: this.mainTab,
      settingsSection: this.settingsSection,
      isRefreshing,
    };
  }

  setNavigation(tab: MainTab, section?: SettingsSection): void {
    this.mainTab = tab;
    if (section) this.settingsSection = section;
    this.broadcast();
  }

  async probeAllProviders(): Promise<void> {
    const settings = this.settingsStore.get();
    // Probe serially to avoid stacking multiple OS Keychain prompts simultaneously
    for (const id of settings.serviceOrder) {
      const adapter = PROVIDER_ADAPTERS[id];
      const enabled = settings.providers[id]?.enabled ?? false;
      try {
        // Avoid prompting OS keychain for disabled providers on boot
        const info = await adapter.probe({
          vault: this.vaultStore,
          allowKeychain: enabled,
        });
        const current = this.providers[id];
        current.localDetected = info.localDetected;
        current.localSourceDetail = info.localSourceDetail;
        current.oauthConfigured = info.oauthConfigured;
        current.oauthEmail = info.oauthEmail;
        current.manualKeyConfigured = info.manualKeyConfigured;
      } catch (err) {
        this.logger.warn('probe', `Probe failed for ${id}: ${String(err)}`);
      }
    }
    this.broadcast();
  }

  async refreshActiveProviders(reason: RefreshReason): Promise<void> {
    const settings = this.settingsStore.get();
    const targets = settings.serviceOrder.filter((id) => isProviderQuotaActive(settings, id));
    if (targets.length === 0) return;

    await Promise.all(targets.map((id) => this.refreshProvider(id, reason)));
    this.historyStore.flush(false);
    this.broadcast();
  }

  async refreshProvider(provider: ProviderId, reason: RefreshReason): Promise<void> {
    const settings = this.settingsStore.get();
    const state = this.providers[provider];
    const nowMs = Date.now();
    const gate = decideRefreshGate(provider, state, reason, nowMs);
    if (!gate.allow) {
      return;
    }

    state.inFlight = true;
    state.lastAttemptAt = new Date(nowMs).toISOString();
    this.broadcast();

    try {
      const adapter = PROVIDER_ADAPTERS[provider];
      const probe = await adapter.probe({ vault: this.vaultStore, allowKeychain: true });
      state.localDetected = probe.localDetected;
      state.localSourceDetail = probe.localSourceDetail;
      state.oauthConfigured = probe.oauthConfigured;
      state.oauthEmail = probe.oauthEmail;
      state.manualKeyConfigured = probe.manualKeyConfigured;

      const result = await adapter.fetch({
        network: this.network,
        vault: this.vaultStore,
        authMode: settings.providers[provider]?.authMode ?? 'auto',
        allowKeychain: true,
        previousSnapshot: state.snapshot,
        nowMs,
      });

      const finishedAt = Date.now();
      state.inFlight = false;

      if (result.ok) {
        // If account identity switched, clear prior mismatched snapshot
        const prevAccountKey = this.accountKeys[provider];
        if (prevAccountKey && prevAccountKey !== result.accountKey) {
          this.logger.info('quota', `Account switch detected for ${provider}; resetting cache`);
          this.cacheStore.clear(provider);
        }
        this.accountKeys[provider] = result.accountKey;

        state.snapshot = result.snapshot;
        state.account = result.account;
        state.lastSuccessAt = new Date(finishedAt).toISOString();
        state.lastError = undefined;
        state.lastErrorCode = undefined;
        state.lastErrorIsNetwork = false;
        state.backoffUntil = undefined;
        state.failureCooldownUntil = undefined;
        state.consecutiveFailures = 0;

        this.cacheStore.set(provider, result.snapshot, result.accountKey);
        this.historyStore.recordSnapshot(provider, result.accountKey, result.snapshot, finishedAt);

        const triggers = this.alertStore.evaluate(
          provider,
          result.accountKey,
          result.snapshot,
          settings.alerts,
          finishedAt
        );
        if (triggers.length > 0) {
          const lang = resolveLanguage(settings.language, this.hooks.getSystemLocale());
          const desc = PROVIDER_DESCRIPTORS[provider];
          for (const trig of triggers) {
            const title = tr(
              lang,
              `${desc.title} Low Quota (${trig.remainingPercent}%)`,
              `${desc.title} 额度偏低（剩余 ${trig.remainingPercent}%）`
            );
            const body = tr(
              lang,
              `${trig.limit.displayName} remaining quota dropped to ${trig.remainingPercent}% (threshold ${trig.threshold}%).`,
              `${trig.limit.displayName} 剩余额度已降至 ${trig.remainingPercent}%（阈值 ${trig.threshold}%）。`
            );
            this.hooks.sendNotification(title, body, { tab: 'history' });
          }
        }

        void this.cloudSync.onProviderSnapshotUpdated(provider, result.snapshot);
      } else {
        // Keep stale snapshot on error!
        const lang = resolveLanguage(settings.language, this.hooks.getSystemLocale());
        const failure = result.failure;
        if (result.account) {
          state.account = result.account;
        }
        state.lastError = formatFailureMessage(failure, this.network.getProxyResolution(), lang);
        state.lastErrorCode = failure.code;
        state.lastErrorIsNetwork = failure.code === 'network';
        state.consecutiveFailures += 1;

        if (failure.rateLimited) {
          state.backoffUntil = new Date(finishedAt + RATE_LIMIT_BACKOFF_MS).toISOString();
          this.logger.warn('quota', `${provider} hit HTTP 429; backing off 10m`);
        } else {
          const cooldownMs = computeFailureCooldownMs(provider, state.consecutiveFailures);
          if (cooldownMs > 0) {
            state.failureCooldownUntil = new Date(finishedAt + cooldownMs).toISOString();
          }
        }
        this.logger.warn('quota', `${provider} fetch failed: ${failure.code} - ${failure.message}`);
      }
    } catch (err) {
      state.inFlight = false;
      state.consecutiveFailures += 1;
      state.lastError = String(err instanceof Error ? err.message : err);
      state.lastErrorCode = 'transport';
      state.lastErrorIsNetwork = false;
      this.logger.error('quota', `${provider} unexpected error: ${String(err)}`);
    }

    this.broadcast();
  }

  async refreshServiceStatuses(): Promise<void> {
    const settings = this.settingsStore.get();
    if (!settings.showServiceStatus) return;
    const gen = ++this.statusGeneration;
    const next = await fetchServiceStatuses(this.network, this.serviceStatuses);
    if (gen !== this.statusGeneration) return;
    this.serviceStatuses = next;
    this.broadcast();
  }

  async refreshNow(provider?: ProviderId): Promise<void> {
    if (provider) {
      await this.refreshProvider(provider, 'manual');
      this.historyStore.flush(false);
      this.broadcast();
      return;
    }
    await Promise.all([
      this.refreshActiveProviders('manual'),
      this.refreshServiceStatuses(),
    ]);
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const prev = this.settingsStore.get();
    const next = this.settingsStore.update(patch);

    if (
      patch.proxy &&
      JSON.stringify(prev.proxy) !== JSON.stringify(next.proxy)
    ) {
      this.network.setProxyConfig(next.proxy);
      void this.cloudSync.onProxyChanged(next.proxy);
    }

    if (
      patch.cloudSync &&
      JSON.stringify(prev.cloudSync) !== JSON.stringify(next.cloudSync)
    ) {
      void this.cloudSync.onSettingsChanged(prev.cloudSync, next.cloudSync);
    }

    if (
      patch.refreshIntervalMinutes &&
      prev.refreshIntervalMinutes !== next.refreshIntervalMinutes
    ) {
      this.scheduler.updateQuotaIntervalMinutes(next.refreshIntervalMinutes);
    }

    if (patch.launchAtLogin !== undefined && prev.launchAtLogin !== next.launchAtLogin) {
      this.hooks.setLaunchAtLogin(next.launchAtLogin);
    }

    this.broadcast();
    return next;
  }

  updateProviderConfig(
    provider: ProviderId,
    patch: Partial<ProviderDisplayConfig>
  ): AppSettings {
    const prev = this.settingsStore.get();
    const next = this.settingsStore.updateProvider(provider, patch);
    const wasActive = isProviderQuotaActive(prev, provider);
    const isNowActive = isProviderQuotaActive(next, provider);

    if (!isNowActive) {
      this.alertStore.clearProvider(provider);
    }

    const authModeChanged =
      patch.authMode !== undefined && patch.authMode !== prev.providers[provider]?.authMode;

    this.broadcast();

    if ((!wasActive && isNowActive) || (isNowActive && authModeChanged)) {
      void this.refreshProvider(provider, 'manual');
    }
    return next;
  }

  reorderServices(newOrder: ProviderId[]): AppSettings {
    const next = this.settingsStore.reorderServices(newOrder);
    this.broadcast();
    return next;
  }

  async startOAuth(provider: ProviderId): Promise<OAuthFlowState> {
    const settings = this.settingsStore.get();
    return this.oauthManager.start(provider, {
      copilotCustomClientId: settings.copilotCustomClientId,
    });
  }

  async submitOAuthCode(provider: ProviderId, codeOrUrl: string): Promise<OAuthFlowState> {
    return this.oauthManager.submitCode(provider, codeOrUrl);
  }

  cancelOAuth(provider: ProviderId): void {
    this.oauthManager.cancel(provider);
  }

  async disconnectOAuth(provider: ProviderId): Promise<void> {
    this.vaultStore.deleteOAuth(provider);
    this.oauthManager.cancel(provider);
    await this.probeAllProviders();
    if (isProviderQuotaActive(this.settingsStore.get(), provider)) {
      await this.refreshProvider(provider, 'manual');
    } else {
      this.broadcast();
    }
  }

  async saveManualCredential(
    provider: ProviderId,
    rawValue: string,
    kind: 'apiKey' | 'cookie' | 'token' = 'apiKey'
  ): Promise<{ ok: boolean; error?: string }> {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return { ok: false, error: 'Credential cannot be empty' };
    }
    if (kind === 'apiKey' && !sanitizeApiKey(trimmed)) {
      return { ok: false, error: 'Invalid API key format (must be at least 10 printable ASCII characters)' };
    }
    this.vaultStore.setManual({
      provider,
      kind,
      value: trimmed,
      updatedAt: new Date().toISOString(),
    });
    await this.probeAllProviders();
    if (isProviderQuotaActive(this.settingsStore.get(), provider)) {
      void this.refreshProvider(provider, 'manual');
    }
    return { ok: true };
  }

  async clearManualCredential(provider: ProviderId): Promise<void> {
    this.vaultStore.deleteManual(provider);
    await this.probeAllProviders();
    if (isProviderQuotaActive(this.settingsStore.get(), provider)) {
      void this.refreshProvider(provider, 'manual');
    }
  }

  async testProxy(proxy: GlobalProxyConfig) {
    return this.network.testProxy(proxy);
  }

  async openCloudLogin(): Promise<{ ok: boolean; error?: string }> {
    const settings = this.settingsStore.get();
    const urlInfo = normalizeCloudBaseUrl(settings.cloudSync.baseUrl);
    if (!urlInfo.ok) {
      return { ok: false, error: urlInfo.error };
    }
    if (!this.hooks.openCloudLoginWindow) {
      return { ok: false, error: 'Cloud login window is unavailable in this environment' };
    }
    await this.cloudSync.onProxyChanged(settings.proxy);
    this.hooks.openCloudLoginWindow(urlInfo.baseUrl, {
      onCheckLogin: async (currentUrl) => {
        const loggedIn = await this.cloudSync.probeSessionFromLoginWindow(currentUrl);
        if (loggedIn) {
          const latest = this.settingsStore.get();
          if (!latest.cloudSync.enabled) {
            this.settingsStore.update({
              cloudSync: { ...latest.cloudSync, enabled: true },
            });
            this.broadcast();
          }
          void this.cloudSync.syncNow();
        }
        return loggedIn;
      },
      onClosed: () => {
        void this.cloudSync.onLoginWindowClosed();
      },
    });
    return { ok: true };
  }

  async logoutCloudSession(): Promise<void> {
    await this.cloudSync.logoutSession();
  }

  async saveCloudCookie(rawCookie: string): Promise<{ ok: boolean; error?: string }> {
    return this.cloudSync.saveManualCookie(rawCookie);
  }

  async clearCloudCookie(): Promise<void> {
    await this.cloudSync.clearManualCookie();
  }

  async testCloudConnection(): Promise<CloudSyncActionResult> {
    return this.cloudSync.testConnection({ silentOnAuthFailure: false });
  }

  async syncCloudNow(provider?: CloudSyncProviderId): Promise<CloudSyncActionResult> {
    return this.cloudSync.syncNow(provider);
  }

  async clearCloudSnapshots(): Promise<CloudSyncActionResult> {
    return this.cloudSync.clearCloudSnapshots();
  }

  async launchAgyLogin(): Promise<{ ok: boolean; message: string }> {
    const agyPath = findExecutable('agy');
    if (!agyPath) {
      return {
        ok: false,
        message: 'Official `agy` CLI not found in PATH. Please install agy CLI first.',
      };
    }
    try {
      const child = spawn(agyPath, ['auth', 'login'], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return {
        ok: true,
        message: 'Launched `agy auth login`. Complete sign-in in your browser, then click Refresh.',
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  getDiagnostics(): DiagnosticLogEntry[] {
    return this.logger.getEntries();
  }

  formatDiagnosticReport(): string {
    const settings = this.settingsStore.get();
    const cloud = this.cloudSync.getState();
    return this.logger.formatReport([
      `EnabledProviders: ${settings.serviceOrder.filter((id) => settings.providers[id]?.enabled).join(', ')}`,
      `ProxyMode: ${settings.proxy.mode}`,
      `RefreshInterval: ${settings.refreshIntervalMinutes}m`,
      `CloudSync: enabled=${settings.cloudSync.enabled}, status=${cloud.authStatus}, source=${cloud.authSource}`,
    ]);
  }

  broadcast(): void {
    this.hooks.onStateBroadcast(this.getPayload());
  }
}
