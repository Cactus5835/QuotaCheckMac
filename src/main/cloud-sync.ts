import {
  buildCloudQuotaPayload,
  CLOUD_CODE_TO_PROVIDER,
  CLOUD_SYNC_PROVIDERS,
  computeCloudPayloadFingerprint,
  isCloudSyncProvider,
  normalizeCloudBaseUrl,
  PROVIDER_TO_CLOUD_CODE,
} from '../shared/cloud-sync';
import { tr } from '../shared/i18n';
import type {
  CloudAuthSource,
  CloudProviderCode,
  CloudProviderSyncStatus,
  CloudQuotaData,
  CloudQuotaRecord,
  CloudSyncActionResult,
  CloudSyncProviderId,
  CloudSyncRuntimeState,
  CloudSyncSettings,
  GlobalProxyConfig,
  ProviderId,
  QuotaSnapshot,
  ResolvedLanguage,
} from '../shared/types';
import {
  classifyTransportError,
  looksLikeInterceptedHtml,
  resolveGlobalProxy,
  type UnifiedNetworkClient,
} from './network';
import type { DiagnosticLogger } from './storage/diagnostics';
import type { OAuthVaultStore } from './storage/oauth-vault';

export const CLOUD_SESSION_PARTITION = 'persist:quotacheck-cloud';
const CLOUD_COOKIE_PARTITION = 'quotacheck-cloud-cookie';

const TRANSIENT_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000];
const CLOUD_REQUEST_TIMEOUT_MS = 18_000;

export interface CloudHttpRequest {
  url: string;
  origin: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface CloudHttpResponse {
  status: number;
  bodyText: string;
  headers: Record<string, string>;
  redirected?: boolean;
  finalUrl?: string;
}

export interface CloudTransport {
  hasSessionCookies(baseUrl: string): Promise<boolean>;
  requestWithSession(req: CloudHttpRequest): Promise<CloudHttpResponse>;
  requestWithCookie(req: CloudHttpRequest, cookie: string): Promise<CloudHttpResponse>;
  clearSession(baseUrl: string): Promise<void>;
  applyProxyConfig(proxy: GlobalProxyConfig): Promise<void>;
}

export function sanitizeCloudCookieInput(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  let value = (raw ?? '').trim();
  if (!value) {
    return { ok: false, error: 'Cookie cannot be empty' };
  }
  value = value.replace(/^cookie\s*:\s*/i, '').trim();
  if (/[\r\n]/.test(value)) {
    return { ok: false, error: 'Cookie must be a single line without line breaks' };
  }
  if (!value.includes('=') || value.length < 6) {
    return {
      ok: false,
      error: 'Invalid Cookie format (expected name=value pairs copied from your browser)',
    };
  }
  return { ok: true, value };
}

function getElectronModule(): typeof import('electron') | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as typeof import('electron');
    if (electron?.session && typeof electron.session.fromPartition === 'function') {
      return electron;
    }
  } catch {
    // Running outside Electron runtime (e.g. unit tests)
  }
  return undefined;
}

export function getCloudUserAgent(baseUserAgent: string): string {
  return baseUserAgent
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*QuotaCheck\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export class ElectronCloudTransport implements CloudTransport {
  private readonly fallbackNetwork: UnifiedNetworkClient;
  private proxyConfig: GlobalProxyConfig;
  private loginSession?: Electron.Session;
  private cookieSession?: Electron.Session;
  private appliedProxyByPartition = new Map<string, string>();
  private hookedPartitions = new Set<string>();

  constructor(fallbackNetwork: UnifiedNetworkClient, initialProxy: GlobalProxyConfig) {
    this.fallbackNetwork = fallbackNetwork;
    this.proxyConfig = { ...initialProxy };
  }

  private getOrCreateSession(partition: string): Electron.Session | undefined {
    const electron = getElectronModule();
    if (!electron) return undefined;

    if (partition === CLOUD_SESSION_PARTITION) {
      if (!this.loginSession) {
        this.loginSession = electron.session.fromPartition(CLOUD_SESSION_PARTITION);
      }
      this.installHeaderHook(this.loginSession, CLOUD_SESSION_PARTITION);
      return this.loginSession;
    }

    if (!this.cookieSession) {
      this.cookieSession = electron.session.fromPartition(CLOUD_COOKIE_PARTITION);
    }
    this.installHeaderHook(this.cookieSession, CLOUD_COOKIE_PARTITION);
    return this.cookieSession;
  }

  private installHeaderHook(sess: Electron.Session, partition: string): void {
    if (this.hookedPartitions.has(partition)) return;
    this.hookedPartitions.add(partition);

    sess.webRequest.onBeforeSendHeaders((details, callback) => {
      const reqHeaders = { ...details.requestHeaders };
      const deleteHeaderCI = (name: string) => {
        const lower = name.toLowerCase();
        for (const key of Object.keys(reqHeaders)) {
          if (key.toLowerCase() === lower) {
            delete reqHeaders[key];
          }
        }
      };

      const targetOrigin = reqHeaders['X-QC-Origin'] ?? reqHeaders['x-qc-origin'];
      if (targetOrigin) {
        deleteHeaderCI('X-QC-Origin');
        deleteHeaderCI('Referer');
        reqHeaders.Referer = `${targetOrigin}/`;
        if (details.method === 'POST' || details.method === 'DELETE') {
          deleteHeaderCI('Origin');
          reqHeaders.Origin = targetOrigin;
        }
      }
      if (partition === CLOUD_COOKIE_PARTITION) {
        const targetCookie = reqHeaders['X-QC-Cookie'] ?? reqHeaders['x-qc-cookie'];
        if (targetCookie) {
          deleteHeaderCI('X-QC-Cookie');
          deleteHeaderCI('Cookie');
          reqHeaders.Cookie = targetCookie;
        }
      }
      callback({ requestHeaders: reqHeaders });
    });
  }

  private async syncSessionProxy(sess: Electron.Session, partition: string): Promise<void> {
    const resolution = resolveGlobalProxy(this.proxyConfig);
    if (resolution.kind === 'unavailable') {
      throw new Error(`ProxyUnavailable:${resolution.reason}`);
    }
    const key = resolution.kind === 'proxy' ? `proxy:${resolution.url}` : 'system';
    if (this.appliedProxyByPartition.get(partition) === key) return;

    if (resolution.kind === 'proxy') {
      await sess.setProxy({
        mode: 'fixed_servers',
        proxyRules: resolution.url,
        proxyBypassRules: '<local>',
      });
    } else {
      await sess.setProxy({ mode: 'system' });
    }
    this.appliedProxyByPartition.set(partition, key);
  }

  async applyProxyConfig(proxy: GlobalProxyConfig): Promise<void> {
    this.proxyConfig = { ...proxy };
    this.appliedProxyByPartition.clear();
    const resolution = resolveGlobalProxy(this.proxyConfig);
    if (resolution.kind === 'unavailable') return;
    if (this.loginSession) {
      await this.syncSessionProxy(this.loginSession, CLOUD_SESSION_PARTITION);
    }
    if (this.cookieSession) {
      await this.syncSessionProxy(this.cookieSession, CLOUD_COOKIE_PARTITION);
    }
  }

  async hasSessionCookies(baseUrl: string): Promise<boolean> {
    const sess = this.getOrCreateSession(CLOUD_SESSION_PARTITION);
    if (!sess) return false;
    try {
      const cookies = await sess.cookies.get({ url: baseUrl });
      return cookies.length > 0;
    } catch {
      return false;
    }
  }

  async requestWithSession(req: CloudHttpRequest): Promise<CloudHttpResponse> {
    const sess = this.getOrCreateSession(CLOUD_SESSION_PARTITION);
    if (!sess) {
      throw new Error('Electron session unavailable');
    }
    await this.syncSessionProxy(sess, CLOUD_SESSION_PARTITION);

    const headers: Record<string, string> = {
      ...req.headers,
      'X-QC-Origin': req.origin,
    };
    return this.executeSessionFetch(sess, req, headers, 'include');
  }

  async requestWithCookie(req: CloudHttpRequest, cookie: string): Promise<CloudHttpResponse> {
    const sess = this.getOrCreateSession(CLOUD_COOKIE_PARTITION);
    if (sess) {
      await this.syncSessionProxy(sess, CLOUD_COOKIE_PARTITION);
      const headers: Record<string, string> = {
        ...req.headers,
        'X-QC-Origin': req.origin,
        'X-QC-Cookie': cookie,
      };
      return this.executeSessionFetch(sess, req, headers, 'omit');
    }

    // Fallback outside Electron runtime
    const fallbackHeaders: Record<string, string> = {
      ...req.headers,
      Referer: `${req.origin}/`,
      Cookie: cookie,
    };
    if (req.method === 'POST' || req.method === 'DELETE') {
      fallbackHeaders.Origin = req.origin;
    }
    return this.fallbackNetwork.request({
      url: req.url,
      method: req.method,
      headers: fallbackHeaders,
      body: req.body,
      timeoutMs: req.timeoutMs ?? CLOUD_REQUEST_TIMEOUT_MS,
      redirect: 'manual',
    });
  }

  async clearSession(_baseUrl: string): Promise<void> {
    const sess = this.getOrCreateSession(CLOUD_SESSION_PARTITION);
    if (!sess) return;
    await sess.clearStorageData({
      storages: ['cookies', 'localstorage', 'cachestorage', 'serviceworkers'],
    });
    await sess.clearAuthCache();
  }

  private async executeSessionFetch(
    sess: Electron.Session,
    req: CloudHttpRequest,
    headers: Record<string, string>,
    credentials: 'include' | 'omit'
  ): Promise<CloudHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? CLOUD_REQUEST_TIMEOUT_MS);
    try {
      const res = await sess.fetch(req.url, {
        method: req.method,
        headers,
        body: req.body,
        credentials,
        redirect: 'manual',
        signal: controller.signal,
      });
      const bodyText = await res.text();
      const responseHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      return {
        status: res.status,
        bodyText,
        headers: responseHeaders,
        redirected: res.redirected,
        finalUrl: res.url,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

type ClassifiedResponse =
  | { kind: 'ok'; json: Record<string, unknown> }
  | { kind: 'auth'; status: number; message: string }
  | { kind: 'forbidden'; status: number; message: string }
  | { kind: 'clientError'; status: number; message: string }
  | { kind: 'transient'; status: number; message: string };

function classifyCloudResponse(res: CloudHttpResponse): ClassifiedResponse {
  if (res.status >= 300 && res.status < 400) {
    return { kind: 'auth', status: res.status, message: `HTTP ${res.status} login redirect` };
  }
  if (res.status === 401) {
    return { kind: 'auth', status: 401, message: 'HTTP 401 sign-in required' };
  }
  if (res.status === 403) {
    if (looksLikeInterceptedHtml(res.bodyText)) {
      return { kind: 'auth', status: 403, message: 'HTTP 403 access gateway login required' };
    }
    return {
      kind: 'forbidden',
      status: 403,
      message: 'HTTP 403 forbidden (Origin / X-QuotaCheck or access control rejected)',
    };
  }
  if (res.status === 200) {
    if (looksLikeInterceptedHtml(res.bodyText)) {
      return { kind: 'auth', status: 200, message: 'Login page HTML returned instead of JSON' };
    }
    try {
      const parsed = JSON.parse(res.bodyText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { kind: 'ok', json: parsed as Record<string, unknown> };
      }
      return { kind: 'clientError', status: 200, message: 'Unexpected JSON shape from cloud API' };
    } catch {
      return { kind: 'clientError', status: 200, message: 'Unable to parse cloud JSON response' };
    }
  }
  if (res.status === 400 || res.status === 405 || res.status === 413 || res.status === 415) {
    return { kind: 'clientError', status: res.status, message: `HTTP ${res.status}` };
  }
  return { kind: 'transient', status: res.status, message: `HTTP ${res.status}` };
}

export interface CloudSyncManagerDeps {
  getSettings: () => CloudSyncSettings;
  getLanguage: () => ResolvedLanguage;
  getSnapshots: () => Partial<Record<ProviderId, QuotaSnapshot>>;
  vault: OAuthVaultStore;
  transport: CloudTransport;
  logger: DiagnosticLogger;
  sendExpiryNotification: (title: string, body: string) => void;
  onStateChange: () => void;
  now?: () => number;
}

export class CloudSyncManager {
  private readonly deps: CloudSyncManagerDeps;
  private readonly now: () => number;
  private state: CloudSyncRuntimeState;

  private lastPushedFingerprint: Partial<Record<CloudSyncProviderId, string>> = {};
  private lastPushedWallMs: Partial<Record<CloudSyncProviderId, number>> = {};
  private queuedSnapshot: Partial<Record<CloudSyncProviderId, QuotaSnapshot>> = {};
  private transientFailures = 0;
  private transientCooldownUntilMs = 0;
  private authExpiryNotified = false;

  constructor(deps: CloudSyncManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.state = this.createInitialState();
  }

  private createInitialState(): CloudSyncRuntimeState {
    const providers = {} as Record<CloudSyncProviderId, CloudProviderSyncStatus>;
    for (const id of CLOUD_SYNC_PROVIDERS) {
      providers[id] = {
        provider: id,
        providerCode: PROVIDER_TO_CLOUD_CODE[id],
        inFlight: false,
      };
    }
    const hasCookie = Boolean(this.deps.vault.getCloudCookie());
    return {
      authStatus: 'signedOut',
      authSource: hasCookie ? 'cookie' : 'none',
      sessionAvailable: false,
      manualCookieConfigured: hasCookie,
      pausedForAuth: false,
      syncing: false,
      providers,
    };
  }

  getState(): CloudSyncRuntimeState {
    return structuredClone(this.state);
  }

  async bootstrap(): Promise<void> {
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());
    if (urlInfo.ok) {
      this.state.sessionAvailable = await this.deps.transport.hasSessionCookies(urlInfo.baseUrl);
    } else {
      this.state.sessionAvailable = false;
    }

    if (settings.enabled || this.state.sessionAvailable || this.state.manualCookieConfigured) {
      await this.testConnection({ silentOnAuthFailure: !settings.enabled });
    } else {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.emit();
    }
  }

  async onProxyChanged(proxy: GlobalProxyConfig): Promise<void> {
    await this.deps.transport.applyProxyConfig(proxy);
  }

  async onSettingsChanged(prev: CloudSyncSettings, next: CloudSyncSettings): Promise<void> {
    const urlChanged = prev.baseUrl.trim() !== next.baseUrl.trim();
    if (urlChanged) {
      this.lastPushedFingerprint = {};
      this.lastPushedWallMs = {};
      this.state.pausedForAuth = false;
      this.authExpiryNotified = false;
      this.transientFailures = 0;
      this.transientCooldownUntilMs = 0;
      this.state.lastClearedAt = undefined;
      for (const id of CLOUD_SYNC_PROVIDERS) {
        this.state.providers[id].remoteAt = undefined;
        this.state.providers[id].remoteData = undefined;
        this.state.providers[id].lastError = undefined;
      }
      const urlInfo = normalizeCloudBaseUrl(next.baseUrl);
      this.state.sessionAvailable = urlInfo.ok
        ? await this.deps.transport.hasSessionCookies(urlInfo.baseUrl)
        : false;
      this.emit();
    }

    if (!prev.enabled && next.enabled) {
      this.state.pausedForAuth = false;
      this.transientCooldownUntilMs = 0;
      const check = await this.testConnection({ silentOnAuthFailure: false });
      if (check.ok) {
        await this.syncNow();
      }
    }
  }

  async probeSessionFromLoginWindow(currentUrl: string): Promise<boolean> {
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (!urlInfo.ok) return false;

    try {
      const parsed = new URL(currentUrl);
      if (parsed.origin !== urlInfo.origin) {
        return false;
      }
    } catch {
      return false;
    }

    try {
      const res = await this.deps.transport.requestWithSession({
        url: urlInfo.apiUrl,
        origin: urlInfo.origin,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-store',
        },
        timeoutMs: 10_000,
      });
      const classified = classifyCloudResponse(res);
      if (classified.kind === 'ok' && Array.isArray(classified.json.records)) {
        this.applyRemoteRecords(classified.json.records);
        this.markAuthConnected('session');
        this.state.sessionAvailable = true;
        this.state.lastCheckedAt = new Date(this.now()).toISOString();
        this.deps.logger.info('cloud', 'Cloud login completed via embedded browser session');
        this.emit();
        return true;
      }
    } catch {
      // Login page still navigating or offline; keep waiting quietly
    }
    return false;
  }

  async onLoginWindowClosed(): Promise<void> {
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (urlInfo.ok) {
      this.state.sessionAvailable = await this.deps.transport.hasSessionCookies(urlInfo.baseUrl);
    }
    const wasPausedOrDisconnected =
      this.state.pausedForAuth || this.state.authStatus !== 'connected';
    const check = await this.testConnection({ silentOnAuthFailure: !settings.enabled });
    if (check.ok && settings.enabled && wasPausedOrDisconnected) {
      void this.syncNow();
    }
  }

  async logoutSession(): Promise<void> {
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (urlInfo.ok) {
      await this.deps.transport.clearSession(urlInfo.baseUrl);
    }
    this.state.sessionAvailable = false;
    this.state.pausedForAuth = false;
    this.authExpiryNotified = false;
    this.lastPushedFingerprint = {};
    this.lastPushedWallMs = {};
    for (const id of CLOUD_SYNC_PROVIDERS) {
      this.state.providers[id].remoteAt = undefined;
      this.state.providers[id].remoteData = undefined;
      this.state.providers[id].lastError = undefined;
    }
    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());
    if (this.state.manualCookieConfigured) {
      this.state.authSource = 'cookie';
      await this.testConnection({ silentOnAuthFailure: true });
    } else {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.state.lastError = undefined;
      this.state.lastErrorCode = undefined;
      this.emit();
    }
    this.deps.logger.info('cloud', 'Signed out of cloud browser session');
  }

  async saveManualCookie(rawCookie: string): Promise<{ ok: boolean; error?: string }> {
    const sanitized = sanitizeCloudCookieInput(rawCookie);
    if (!sanitized.ok) {
      return { ok: false, error: sanitized.error };
    }
    this.deps.vault.setCloudCookie(sanitized.value);
    this.state.manualCookieConfigured = true;
    this.state.pausedForAuth = false;
    this.authExpiryNotified = false;
    this.transientFailures = 0;
    this.transientCooldownUntilMs = 0;
    this.deps.logger.info('cloud', 'Saved encrypted manual cloud Cookie');
    this.emit();

    const check = await this.testConnection({ silentOnAuthFailure: true });
    if (!check.ok && this.state.authStatus === 'expired') {
      return {
        ok: true,
        error: this.state.lastError,
      };
    }
    return { ok: true };
  }

  async clearManualCookie(): Promise<void> {
    this.deps.vault.deleteCloudCookie();
    this.state.manualCookieConfigured = false;
    this.deps.logger.info('cloud', 'Cleared manual cloud Cookie');
    if (this.state.sessionAvailable) {
      await this.testConnection({ silentOnAuthFailure: true });
    } else {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.state.pausedForAuth = false;
      this.state.lastError = undefined;
      this.state.lastErrorCode = undefined;
      this.emit();
    }
  }

  async testConnection(
    opts: { silentOnAuthFailure?: boolean } = {}
  ): Promise<CloudSyncActionResult> {
    const lang = this.deps.getLanguage();
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (!urlInfo.ok) {
      this.state.authStatus = 'error';
      this.state.lastErrorCode = 'invalidUrl';
      this.state.lastError = tr(lang, urlInfo.error, '云端服务地址格式无效（需使用 HTTPS）');
      this.emit();
      return { ok: false, status: 'error', error: this.state.lastError };
    }

    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());
    this.state.sessionAvailable = await this.deps.transport.hasSessionCookies(urlInfo.baseUrl);

    if (!this.state.sessionAvailable && !this.state.manualCookieConfigured) {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.state.pausedForAuth = false;
      this.state.lastError = undefined;
      this.state.lastErrorCode = undefined;
      this.state.lastCheckedAt = new Date(this.now()).toISOString();
      this.emit();
      return {
        ok: false,
        status: 'signedOut',
        error: tr(lang, 'Not signed in to cloud', '尚未登录云端'),
      };
    }

    this.state.authStatus = 'checking';
    this.emit();

    const exec = await this.executeAuthenticatedRequest({
      url: urlInfo.apiUrl,
      origin: urlInfo.origin,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-store',
      },
    });

    this.state.lastCheckedAt = new Date(this.now()).toISOString();

    if (exec.kind === 'ok') {
      if (Array.isArray(exec.json.records)) {
        this.applyRemoteRecords(exec.json.records);
      }
      this.markAuthConnected(exec.source);
      this.emit();
      return { ok: true, status: 'connected' };
    }

    if (exec.kind === 'auth') {
      if (opts.silentOnAuthFailure) {
        this.state.authStatus = 'expired';
        this.state.lastErrorCode = 'auth';
        this.state.lastError = tr(
          lang,
          'Cloud sign-in expired — please sign in again',
          '云端登录已过期，请重新登录'
        );
        this.emit();
      } else {
        this.handleAuthExpired();
      }
      return { ok: false, status: 'expired', error: this.state.lastError };
    }

    this.handleNonAuthFailure(exec.kind, exec.message);
    return { ok: false, status: this.state.authStatus, error: this.state.lastError };
  }

  async onProviderSnapshotUpdated(provider: ProviderId, snapshot: QuotaSnapshot): Promise<void> {
    if (!isCloudSyncProvider(provider)) return;
    const settings = this.deps.getSettings();
    if (!settings.enabled || !settings.providers[provider]) return;
    if (this.state.pausedForAuth) return;
    if (this.now() < this.transientCooldownUntilMs) return;

    await this.pushProviderSnapshot(provider, snapshot, false);
  }

  async syncNow(targetProvider?: CloudSyncProviderId): Promise<CloudSyncActionResult> {
    const lang = this.deps.getLanguage();
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (!urlInfo.ok) {
      this.state.authStatus = 'error';
      this.state.lastErrorCode = 'invalidUrl';
      this.state.lastError = tr(lang, urlInfo.error, '云端服务地址格式无效（需使用 HTTPS）');
      this.emit();
      return { ok: false, synced: 0, skipped: 0, failed: 0, error: this.state.lastError };
    }

    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());
    this.state.sessionAvailable = await this.deps.transport.hasSessionCookies(urlInfo.baseUrl);
    if (!this.state.sessionAvailable && !this.state.manualCookieConfigured) {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.emit();
      return {
        ok: false,
        synced: 0,
        skipped: 0,
        failed: 0,
        error: tr(lang, 'Please sign in to cloud first', '请先登录云端或配置 Cookie'),
      };
    }

    // Manual sync intentionally clears transient backoff & tries auth again
    this.state.pausedForAuth = false;
    this.transientCooldownUntilMs = 0;

    const snapshots = this.deps.getSnapshots();
    const targets: CloudSyncProviderId[] = targetProvider
      ? [targetProvider]
      : CLOUD_SYNC_PROVIDERS.filter((id) => settings.providers[id]);

    let synced = 0;
    let skipped = 0;
    let failed = 0;

    for (const id of targets) {
      const snap = snapshots[id];
      if (!snap) {
        skipped += 1;
        continue;
      }
      const outcome = await this.pushProviderSnapshot(id, snap, true);
      if (outcome === 'synced') synced += 1;
      else if (outcome === 'skipped') skipped += 1;
      else {
        failed += 1;
        if (this.state.pausedForAuth) {
          break;
        }
      }
    }

    return {
      ok: failed === 0 && !this.state.pausedForAuth,
      synced,
      skipped,
      failed,
      error: failed > 0 ? this.state.lastError : undefined,
    };
  }

  async clearCloudSnapshots(): Promise<CloudSyncActionResult> {
    const lang = this.deps.getLanguage();
    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (!urlInfo.ok) {
      return { ok: false, error: tr(lang, urlInfo.error, '云端服务地址格式无效') };
    }

    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());
    this.state.sessionAvailable = await this.deps.transport.hasSessionCookies(urlInfo.baseUrl);
    if (!this.state.sessionAvailable && !this.state.manualCookieConfigured) {
      return { ok: false, error: tr(lang, 'Not signed in to cloud', '尚未登录云端') };
    }

    this.state.syncing = true;
    this.emit();

    const exec = await this.executeAuthenticatedRequest({
      url: urlInfo.apiUrl,
      origin: urlInfo.origin,
      method: 'DELETE',
      headers: {
        Accept: 'application/json',
        'X-QuotaCheck': '1',
      },
    });

    this.recomputeSyncingFlag();

    if (exec.kind === 'ok') {
      const clearedAt =
        typeof exec.json.at === 'number' && Number.isSafeInteger(exec.json.at)
          ? exec.json.at
          : this.now();
      this.state.lastClearedAt = clearedAt;
      this.lastPushedFingerprint = {};
      this.lastPushedWallMs = {};
      for (const id of CLOUD_SYNC_PROVIDERS) {
        this.state.providers[id].remoteAt = clearedAt;
        this.state.providers[id].remoteData = null;
        this.state.providers[id].lastError = undefined;
      }
      this.markAuthConnected(exec.source);
      this.deps.logger.info('cloud', `Cleared all cloud snapshots at ${clearedAt}`);
      this.emit();
      return { ok: true, at: clearedAt };
    }

    if (exec.kind === 'auth') {
      this.handleAuthExpired();
      return { ok: false, error: this.state.lastError };
    }

    this.handleNonAuthFailure(exec.kind, exec.message);
    return { ok: false, error: this.state.lastError };
  }

  private async pushProviderSnapshot(
    provider: CloudSyncProviderId,
    snapshot: QuotaSnapshot,
    force: boolean
  ): Promise<'synced' | 'skipped' | 'failed'> {
    const providerState = this.state.providers[provider];
    if (providerState.inFlight) {
      // Coalesce concurrent updates into one trailing push of the newest snapshot
      this.queuedSnapshot[provider] = snapshot;
      return 'skipped';
    }

    const settings = this.deps.getSettings();
    const urlInfo = normalizeCloudBaseUrl(settings.baseUrl);
    if (!urlInfo.ok) {
      providerState.lastError = urlInfo.error;
      this.state.lastErrorCode = 'invalidUrl';
      this.state.lastError = urlInfo.error;
      this.emit();
      return 'failed';
    }

    const nowMs = this.now();
    const payload = buildCloudQuotaPayload(provider, snapshot, nowMs);
    if (!payload) {
      return 'skipped';
    }

    const fingerprint = computeCloudPayloadFingerprint(payload.data);
    if (!force) {
      const prevFingerprint = this.lastPushedFingerprint[provider];
      const prevWallMs = this.lastPushedWallMs[provider] ?? 0;
      const prevDataAt = providerState.lastPushedDataAt ?? 0;
      const heartbeatMs = settings.heartbeatMinutes * 60_000;

      if (payload.at <= prevDataAt) {
        return 'skipped';
      }
      if (prevFingerprint === fingerprint && nowMs - prevWallMs < heartbeatMs) {
        return 'skipped';
      }
    }

    providerState.inFlight = true;
    this.recomputeSyncingFlag();
    this.emit();

    let outcome: 'synced' | 'skipped' | 'failed' = 'failed';
    try {
      const exec = await this.executeAuthenticatedRequest({
        url: urlInfo.apiUrl,
        origin: urlInfo.origin,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-QuotaCheck': '1',
        },
        body: JSON.stringify(payload),
      });

      if (exec.kind === 'ok' && exec.json.ok === true) {
        const finishedMs = this.now();
        providerState.lastPushedAt = new Date(finishedMs).toISOString();
        providerState.lastPushedDataAt = payload.at;
        providerState.lastError = undefined;
        if (providerState.remoteAt === undefined || payload.at > providerState.remoteAt) {
          providerState.remoteAt = payload.at;
          providerState.remoteData = payload.data;
        }
        this.lastPushedFingerprint[provider] = fingerprint;
        this.lastPushedWallMs[provider] = finishedMs;
        this.state.lastSyncedAt = providerState.lastPushedAt;
        this.markAuthConnected(exec.source);
        this.deps.logger.info(
          'cloud',
          `Synced ${provider} (provider=${payload.provider}, at=${payload.at}) via ${exec.source}`
        );
        outcome = 'synced';
      } else if (exec.kind === 'auth') {
        providerState.lastError = tr(
          this.deps.getLanguage(),
          'Cloud sign-in expired',
          '云端登录已过期'
        );
        this.handleAuthExpired();
        outcome = 'failed';
      } else if (exec.kind === 'ok') {
        // 200 JSON without { ok: true }
        providerState.lastError = tr(
          this.deps.getLanguage(),
          'Unexpected cloud response',
          '云端返回格式异常'
        );
        this.deps.logger.warn('cloud', `POST ${provider} returned 200 without ok:true`);
        outcome = 'failed';
      } else if (exec.kind === 'clientError') {
        providerState.lastError = exec.message;
        this.state.lastErrorCode = 'payload';
        this.state.lastError = `${provider}: ${exec.message}`;
        this.deps.logger.warn('cloud', `POST ${provider} rejected: ${exec.message}`);
        outcome = 'failed';
      } else {
        providerState.lastError = this.formatFailureMessage(exec.kind, exec.message);
        this.handleNonAuthFailure(exec.kind, exec.message);
        outcome = 'failed';
      }
    } finally {
      providerState.inFlight = false;
      this.recomputeSyncingFlag();
      this.emit();
    }

    const trailing = this.queuedSnapshot[provider];
    if (trailing && !this.state.pausedForAuth) {
      delete this.queuedSnapshot[provider];
      void this.pushProviderSnapshot(provider, trailing, false);
    }

    return outcome;
  }

  private async executeAuthenticatedRequest(
    req: CloudHttpRequest
  ): Promise<
    | { kind: 'ok'; json: Record<string, unknown>; source: CloudAuthSource }
    | { kind: 'auth'; message: string }
    | { kind: 'forbidden'; message: string }
    | { kind: 'clientError'; message: string }
    | { kind: 'transient'; message: string }
    | { kind: 'network'; message: string }
  > {
    const manualCookie = this.deps.vault.getCloudCookie()?.cookie;
    const hasSession = this.state.sessionAvailable;

    // Build candidate auth order: embedded Electron session first, manual Cookie automatic fallback
    const candidates: Array<{ source: CloudAuthSource; run: () => Promise<CloudHttpResponse> }> =
      [];
    if (hasSession) {
      candidates.push({
        source: 'session',
        run: () => this.deps.transport.requestWithSession(req),
      });
    }
    if (manualCookie) {
      candidates.push({
        source: 'cookie',
        run: () => this.deps.transport.requestWithCookie(req, manualCookie),
      });
    }

    if (candidates.length === 0) {
      return { kind: 'auth', message: 'No cloud session or cookie configured' };
    }

    let lastFailure:
      | { kind: 'auth' | 'forbidden' | 'clientError' | 'transient' | 'network'; message: string }
      | undefined;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      try {
        const res = await candidate.run();
        const classified = classifyCloudResponse(res);
        if (classified.kind === 'ok') {
          return { kind: 'ok', json: classified.json, source: candidate.source };
        }
        lastFailure = { kind: classified.kind, message: classified.message };
        // Only fall back to manual Cookie when the embedded session is unauthorized
        if (classified.kind !== 'auth') {
          return lastFailure;
        }
      } catch (err) {
        const netKind = classifyTransportError(err);
        return {
          kind: 'network',
          message:
            netKind === 'proxyUnavailable'
              ? 'ProxyUnavailable'
              : `${netKind}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return lastFailure ?? { kind: 'auth', message: 'Cloud authentication failed' };
  }

  private applyRemoteRecords(rawRecords: unknown[]): void {
    const seen = new Set<CloudSyncProviderId>();
    for (const item of rawRecords) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<CloudQuotaRecord>;
      const code = rec.provider;
      if (code !== 0 && code !== 1 && code !== 2 && code !== 3) continue;
      const providerId = CLOUD_CODE_TO_PROVIDER[code as CloudProviderCode];
      if (!providerId) continue;
      seen.add(providerId);
      if (typeof rec.at === 'number' && Number.isFinite(rec.at)) {
        this.state.providers[providerId].remoteAt = rec.at;
      }
      if (rec.data === null) {
        this.state.providers[providerId].remoteData = null;
      } else if (rec.data && typeof rec.data === 'object') {
        this.state.providers[providerId].remoteData = rec.data as CloudQuotaData;
      }
    }

    for (const id of CLOUD_SYNC_PROVIDERS) {
      if (!seen.has(id)) {
        this.state.providers[id].remoteAt = undefined;
        this.state.providers[id].remoteData = undefined;
      }
    }
  }

  private markAuthConnected(source: CloudAuthSource): void {
    this.state.authStatus = 'connected';
    this.state.authSource = source;
    this.state.pausedForAuth = false;
    this.state.lastError = undefined;
    this.state.lastErrorCode = undefined;
    this.transientFailures = 0;
    this.transientCooldownUntilMs = 0;
    this.authExpiryNotified = false;
  }

  private handleAuthExpired(): void {
    const lang = this.deps.getLanguage();
    this.state.authStatus = 'expired';
    this.state.pausedForAuth = true;
    this.state.lastErrorCode = 'auth';
    this.state.lastError = tr(
      lang,
      'Cloud sign-in expired — background sync paused. Please sign in again.',
      '云端登录已过期，后台推送已暂停，请重新登录。'
    );
    this.deps.logger.warn('cloud', 'Cloud session expired; pausing background sync');

    if (!this.authExpiryNotified) {
      this.authExpiryNotified = true;
      this.deps.sendExpiryNotification(
        tr(lang, 'QuotaCheck Cloud Sign-In Expired', 'QuotaCheck 云端登录已过期'),
        tr(
          lang,
          'Background quota sync is paused. Click to open Settings and sign in again.',
          '云端额度后台同步已暂停，点击打开「设置 → 云端同步」重新登录。'
        )
      );
    }
    this.emit();
  }

  private handleNonAuthFailure(
    kind: 'forbidden' | 'clientError' | 'transient' | 'network',
    rawMessage: string
  ): void {
    const formatted = this.formatFailureMessage(kind, rawMessage);
    this.state.lastError = formatted;
    if (kind === 'forbidden') {
      this.state.authStatus = 'error';
      this.state.lastErrorCode = 'forbidden';
    } else if (kind === 'clientError') {
      this.state.lastErrorCode = 'payload';
    } else {
      this.state.lastErrorCode = kind === 'network' ? 'network' : 'http';
      this.transientFailures += 1;
      const delay =
        TRANSIENT_BACKOFF_MS[Math.min(this.transientFailures - 1, TRANSIENT_BACKOFF_MS.length - 1)];
      this.transientCooldownUntilMs = this.now() + delay;
      if (this.state.authStatus === 'checking') {
        this.state.authStatus = 'error';
      }
    }
    this.deps.logger.warn('cloud', `Cloud request failed (${kind}): ${rawMessage}`);
    this.emit();
  }

  private formatFailureMessage(
    kind: 'forbidden' | 'clientError' | 'transient' | 'network',
    rawMessage: string
  ): string {
    const lang = this.deps.getLanguage();
    if (kind === 'forbidden') {
      return tr(
        lang,
        'Cloud request rejected (HTTP 403) — check site access permission or URL',
        '云端拒绝请求（HTTP 403），请确认账号访问权限与云端地址'
      );
    }
    if (kind === 'network') {
      if (rawMessage.includes('ProxyUnavailable')) {
        return tr(
          lang,
          'Proxy configuration invalid — check Settings → Data & Refresh',
          '全局代理配置无效，请到「刷新与代理」检查'
        );
      }
      return tr(
        lang,
        'Network error reaching cloud — will retry automatically',
        '连接云端失败，请检查网络或代理（稍后自动重试）'
      );
    }
    if (kind === 'transient') {
      return tr(
        lang,
        `Cloud service temporarily unavailable (${rawMessage}) — retrying later`,
        `云端服务暂不可用（${rawMessage}），稍后自动重试`
      );
    }
    return tr(lang, `Cloud rejected payload (${rawMessage})`, `云端拒绝数据格式（${rawMessage}）`);
  }

  private recomputeSyncingFlag(): void {
    this.state.syncing = CLOUD_SYNC_PROVIDERS.some((id) => this.state.providers[id].inFlight);
  }

  private emit(): void {
    this.deps.onStateChange();
  }
}
