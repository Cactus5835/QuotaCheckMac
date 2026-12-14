import {
  buildCloudQuotaPayload,
  isCloudRecord,
  CLOUD_SYNC_PROVIDERS,
  computeCloudPayloadFingerprint,
  isCloudSyncProvider,
  normalizeCloudBaseUrl,
  parseCloudCredentialInput,
} from '../shared/cloud-sync';
import { tr } from '../shared/i18n';
import type {
  CloudAuthSource,
  CloudProviderSyncStatus,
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

const CLOUD_COOKIE_PARTITION = 'quotacheck-cloud-cookie';

const TRANSIENT_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000];
const CLOUD_REQUEST_TIMEOUT_MS = 18_000;

export interface CloudHttpRequest {
  url: string;
  origin: string;
  method: 'GET' | 'POST';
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
  requestWithCookie(req: CloudHttpRequest, cookie: string): Promise<CloudHttpResponse>;
  applyProxyConfig(proxy: GlobalProxyConfig): Promise<void>;
}

export function sanitizeCloudCookieInput(
  raw: string
): { ok: true; value: string } | { ok: false; error: string } {
  const parsed = parseCloudCredentialInput(raw);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  return { ok: true, value: parsed.cookie };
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

export class ElectronCloudTransport implements CloudTransport {
  private readonly fallbackNetwork: UnifiedNetworkClient;
  private proxyConfig: GlobalProxyConfig;
  private cookieSession?: Electron.Session;
  private appliedProxyKey = '';
  private hookInstalled = false;

  constructor(fallbackNetwork: UnifiedNetworkClient, initialProxy: GlobalProxyConfig) {
    this.fallbackNetwork = fallbackNetwork;
    this.proxyConfig = { ...initialProxy };
  }

  private getOrCreateCookieSession(): Electron.Session | undefined {
    const electron = getElectronModule();
    if (!electron) return undefined;

    if (!this.cookieSession) {
      this.cookieSession = electron.session.fromPartition(CLOUD_COOKIE_PARTITION);
    }
    this.installHeaderHook(this.cookieSession);
    return this.cookieSession;
  }

  private installHeaderHook(sess: Electron.Session): void {
    if (this.hookInstalled) return;
    this.hookInstalled = true;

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
        if (details.method === 'POST') {
          deleteHeaderCI('Origin');
          reqHeaders.Origin = targetOrigin;
        }
      }
      const targetCookie = reqHeaders['X-QC-Cookie'] ?? reqHeaders['x-qc-cookie'];
      if (targetCookie) {
        deleteHeaderCI('X-QC-Cookie');
        deleteHeaderCI('Cookie');
        reqHeaders.Cookie = targetCookie;
      }
      callback({ requestHeaders: reqHeaders });
    });
  }

  private async syncSessionProxy(sess: Electron.Session): Promise<void> {
    const resolution = resolveGlobalProxy(this.proxyConfig);
    if (resolution.kind === 'unavailable') {
      throw new Error(`ProxyUnavailable:${resolution.reason}`);
    }
    const key = resolution.kind === 'proxy' ? `proxy:${resolution.url}` : 'system';
    if (this.appliedProxyKey === key) return;

    if (resolution.kind === 'proxy') {
      await sess.setProxy({
        mode: 'fixed_servers',
        proxyRules: resolution.url,
        proxyBypassRules: '<local>',
      });
    } else {
      await sess.setProxy({ mode: 'system' });
    }
    this.appliedProxyKey = key;
  }

  async applyProxyConfig(proxy: GlobalProxyConfig): Promise<void> {
    this.proxyConfig = { ...proxy };
    this.appliedProxyKey = '';
    const resolution = resolveGlobalProxy(this.proxyConfig);
    if (resolution.kind === 'unavailable') return;
    if (this.cookieSession) {
      await this.syncSessionProxy(this.cookieSession);
    }
  }

  async requestWithCookie(req: CloudHttpRequest, cookie: string): Promise<CloudHttpResponse> {
    const sess = this.getOrCreateCookieSession();
    if (sess) {
      await this.syncSessionProxy(sess);
      const headers: Record<string, string> = {
        ...req.headers,
        'X-QC-Origin': req.origin,
        'X-QC-Cookie': cookie,
      };
      return this.executeSessionFetch(sess, req, headers);
    }

    // Fallback outside Electron runtime
    const fallbackHeaders: Record<string, string> = {
      ...req.headers,
      Referer: `${req.origin}/`,
      Cookie: cookie,
    };
    if (req.method === 'POST') {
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

  private async executeSessionFetch(
    sess: Electron.Session,
    req: CloudHttpRequest,
    headers: Record<string, string>
  ): Promise<CloudHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? CLOUD_REQUEST_TIMEOUT_MS);
    try {
      const res = await sess.fetch(req.url, {
        method: req.method,
        headers,
        body: req.body,
        credentials: 'omit',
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
        inFlight: false,
      };
    }
    const hasCookie = Boolean(this.deps.vault.getCloudCookie());
    return {
      authStatus: 'signedOut',
      authSource: hasCookie ? 'cookie' : 'none',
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
    this.state.manualCookieConfigured = Boolean(this.deps.vault.getCloudCookie());

    if (settings.enabled || this.state.manualCookieConfigured) {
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
      for (const id of CLOUD_SYNC_PROVIDERS) {
        this.state.providers[id].remoteAt = undefined;
        this.state.providers[id].remoteData = undefined;
        this.state.providers[id].lastError = undefined;
      }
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

  async saveManualCookie(
    rawInput: string
  ): Promise<{ ok: boolean; verified?: boolean; error?: string }> {
    const lang = this.deps.getLanguage();
    const parsed = parseCloudCredentialInput(rawInput);
    if (!parsed.ok) {
      const zhMsg =
        parsed.reason === 'missingCookieInFetch'
          ? '浏览器的「Copy as fetch」默认隐藏 HttpOnly Cookie，请改用「Copy as cURL」或「Copy as fetch (Node.js)」。'
          : parsed.reason === 'missingCookieInCurl'
            ? '粘贴的 cURL 中未检测到 Cookie，请确认已在外部浏览器登录并复制 /api/quota 或页面请求。'
            : parsed.reason === 'empty'
              ? '请粘贴从外部浏览器复制的 cURL 或 Cookie 内容。'
              : '未识别到有效的 Cookie 格式，请粘贴浏览器 DevTools 中的「Copy as cURL」或请求头 Cookie。';
      return { ok: false, verified: false, error: tr(lang, parsed.error, zhMsg) };
    }

    this.deps.vault.setCloudCookie(parsed.cookie);
    this.state.manualCookieConfigured = true;
    this.state.pausedForAuth = false;
    this.authExpiryNotified = false;
    this.transientFailures = 0;
    this.transientCooldownUntilMs = 0;
    this.deps.logger.info(
      'cloud',
      `Saved encrypted external-browser cloud Cookie (${parsed.format}, ${parsed.cookieCount} pairs)`
    );
    this.emit();

    const check = await this.testConnection({ silentOnAuthFailure: true });
    if (!check.ok) {
      return {
        ok: true,
        verified: false,
        error: this.state.lastError,
      };
    }
    return { ok: true, verified: true };
  }

  async clearManualCookie(): Promise<void> {
    this.deps.vault.deleteCloudCookie();
    this.state.manualCookieConfigured = false;
    this.state.authStatus = 'signedOut';
    this.state.authSource = 'none';
    this.state.pausedForAuth = false;
    this.authExpiryNotified = false;
    this.state.lastError = undefined;
    this.state.lastErrorCode = undefined;
    this.lastPushedFingerprint = {};
    this.lastPushedWallMs = {};
    for (const id of CLOUD_SYNC_PROVIDERS) {
      this.state.providers[id].remoteAt = undefined;
      this.state.providers[id].remoteData = undefined;
      this.state.providers[id].lastError = undefined;
    }
    this.deps.logger.info('cloud', 'Cleared cloud session Cookie');
    this.emit();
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

    if (!this.state.manualCookieConfigured) {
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
      if (!Array.isArray(exec.json.records)) {
        this.state.authStatus = 'error';
        this.handleNonAuthFailure('clientError', 'Missing records');
        return { ok: false, error: this.state.lastError };
      }
      this.applyRemoteRecords(exec.json.records);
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
          'Cloud sign-in expired — please sign in in your external browser and paste a fresh cURL / Cookie.',
          '云端登录已过期，请在外部浏览器重新登录后粘贴最新 cURL / Cookie。'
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
    if (this.now() < this.transientCooldownUntilMs || !this.deps.vault.getCloudCookie()) return;

    const result = await this.pushProviderSnapshot(provider, snapshot, false);
    if (result === 'synced') await this.queueReadback();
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
    if (!this.state.manualCookieConfigured) {
      this.state.authStatus = 'signedOut';
      this.state.authSource = 'none';
      this.emit();
      return {
        ok: false,
        synced: 0,
        skipped: 0,
        failed: 0,
        error: tr(
          lang,
          'Please sign in in your external browser and paste cURL / Cookie first',
          '请先在外部浏览器登录云端并粘贴 cURL / Cookie'
        ),
      };
    }

    // Manual sync intentionally clears transient backoff & retries auth
    this.state.pausedForAuth = false;
    this.transientCooldownUntilMs = 0;

    const snapshots = this.deps.getSnapshots();
    const targets: CloudSyncProviderId[] = targetProvider
      ? [targetProvider]
      : CLOUD_SYNC_PROVIDERS.filter((id) => settings.providers[id]);

    let synced = 0;
    let unchanged = 0;
    let skipped = 0;
    const errors: string[] = [];
    const pending = new Map<CloudSyncProviderId, { at: number; previous: number }>();
    for (const id of targets) {
      const snap = snapshots[id];
      if (!snap) {
        skipped++;
        continue;
      }
      const status = this.state.providers[id];
      const previous = status.remoteAt ?? 0;
      const outcome = await this.pushProviderSnapshot(id, snap, true);
      if (outcome === 'synced') pending.set(id, { at: Date.parse(snap.fetchedAt), previous });
      else if (outcome === 'skipped') skipped++;
      else {
        errors.push(id + ': ' + status.lastError);
        if (this.state.pausedForAuth) break;
      }
    }

    if (pending.size) {
      const check = this.state.pausedForAuth
        ? { ok: false, error: this.state.lastError }
        : await this.testConnection();
      for (const [id, { at, previous }] of pending) {
        const status = this.state.providers[id];
        if (!check.ok || status.remoteAt === undefined || status.remoteAt < at) {
          status.lastError = check.error || tr(lang, 'Snapshot missing or older after upload', '回读时快照缺失或时间较早');
          errors.push(id + ': ' + status.lastError);
        } else if (status.remoteAt > at || previous >= at) {
          unchanged++;
        } else {
          synced++;
        }
      }
      this.emit();
    }
    return {
      ok: !errors.length && !this.state.pausedForAuth,
      synced, unchanged, skipped, failed: errors.length,
      error: errors.length ? errors.join(' · ') : undefined,
    };
  }

  private readback?: Promise<void>;

  private queueReadback(): Promise<void> {
    if (!this.readback) {
      this.readback = (async () => {
        await new Promise(resolve => setTimeout(resolve, 150));
        this.readback = undefined;
        if (!this.state.pausedForAuth && this.deps.vault.getCloudCookie() &&
            this.now() >= this.transientCooldownUntilMs) {
          await this.testConnection();
        }
      })();
    }
    return this.readback;
  }

  private async pushProviderSnapshot(
    provider: CloudSyncProviderId,
    snapshot: QuotaSnapshot,
    force: boolean
  ): Promise<'synced' | 'skipped' | 'failed'> {
    const providerState = this.state.providers[provider];
    if (providerState.inFlight) {
      // Coalesce concurrent updates into one trailing push of the newest snapshot
      const queued = this.queuedSnapshot[provider];
      if (!queued || Date.parse(snapshot.fetchedAt) >= Date.parse(queued.fetchedAt)) {
        this.queuedSnapshot[provider] = snapshot;
      }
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
    let payload;
    try {
      if (snapshot.provider !== provider) throw new Error('provider');
      payload = buildCloudQuotaPayload([snapshot], nowMs);
    } catch (err) {
      const field = err instanceof Error ? err.message : 'snapshot';
      providerState.lastError = tr(this.deps.getLanguage(), 'Invalid snapshot', '快照无效') + ': ' + field;
      this.state.lastErrorCode = 'payload';
      this.state.lastError = provider + ': ' + providerState.lastError;
      this.emit();
      return 'failed';
    }

    const at = Date.parse(snapshot.fetchedAt);
    const fingerprint = computeCloudPayloadFingerprint(payload.snapshots[0]);
    if (!force) {
      const prevFingerprint = this.lastPushedFingerprint[provider];
      const prevWallMs = this.lastPushedWallMs[provider] ?? 0;
      const prevDataAt = providerState.lastPushedDataAt ?? 0;
      const heartbeatMs = settings.heartbeatMinutes * 60_000;

      if (at <= prevDataAt) {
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
        url: urlInfo.uploadUrl,
        origin: urlInfo.origin,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-QuotaCheck': 'QuotaCheckMac/1',
        },
        body: JSON.stringify(payload),
      });

      if (exec.kind === 'ok' && exec.json.ok === true) {
        const finishedMs = this.now();
        providerState.lastPushedAt = new Date(finishedMs).toISOString();
        providerState.lastPushedDataAt = at;
        providerState.lastError = undefined;
        this.lastPushedFingerprint[provider] = fingerprint;
        this.lastPushedWallMs[provider] = finishedMs;
        this.state.lastSyncedAt = providerState.lastPushedAt;
        if (!this.state.pausedForAuth) this.markAuthConnected(exec.source);
        this.deps.logger.info(
          'cloud',
          `Uploaded ${provider} (at=${at})`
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
        providerState.lastError = this.formatFailureMessage(exec.kind, exec.message);
        this.state.lastErrorCode = 'payload';
        this.state.lastError = `${provider}: ${providerState.lastError}`;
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
    delete this.queuedSnapshot[provider];
    if (trailing && !this.state.pausedForAuth) {
      void this.onProviderSnapshotUpdated(provider, trailing);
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
    if (!manualCookie) {
      return { kind: 'auth', message: 'No cloud Cookie configured' };
    }

    try {
      const res = await this.deps.transport.requestWithCookie(req, manualCookie);
      const classified = classifyCloudResponse(res);
      if (classified.kind === 'ok') {
        return { kind: 'ok', json: classified.json, source: 'cookie' };
      }
      return { kind: classified.kind, message: classified.message };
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

  private applyRemoteRecords(rawRecords: unknown[]): void {
    const seen = new Set<CloudSyncProviderId>();
    for (const rec of rawRecords) {
      if (!isCloudRecord(rec)) continue;
      const status = this.state.providers[rec.provider];
      if (seen.has(rec.provider) && (status.remoteAt ?? 0) >= rec.at) continue;
      seen.add(rec.provider);
      status.remoteAt = rec.at;
      status.remoteData = rec.data;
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
    if (this.now() >= this.transientCooldownUntilMs) {
      this.transientFailures = 0;
      this.transientCooldownUntilMs = 0;
    }
    this.authExpiryNotified = false;
  }

  private handleAuthExpired(): void {
    const lang = this.deps.getLanguage();
    this.state.authStatus = 'expired';
    this.state.pausedForAuth = true;
    this.state.lastErrorCode = 'auth';
    this.state.lastError = tr(
      lang,
      'Cloud sign-in expired — background sync paused. Sign in via external browser and paste a fresh cURL / Cookie.',
      '云端登录已过期，后台推送已暂停，请在外部浏览器重新登录后粘贴最新 cURL / Cookie。'
    );
    this.deps.logger.warn('cloud', 'Cloud Cookie expired; pausing background sync');

    if (!this.authExpiryNotified) {
      this.authExpiryNotified = true;
      this.deps.sendExpiryNotification(
        tr(lang, 'QuotaCheck Cloud Sign-In Expired', 'QuotaCheck 云端登录已过期'),
        tr(
          lang,
          'Background quota sync is paused. Click to open Settings and update credentials.',
          '云端额度后台同步已暂停，点击打开「设置 → 云端同步」重新连接。'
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
    if (kind === 'clientError') {
      const hints: Record<string, string> = {
        'HTTP 400': tr(lang, 'Check snapshot fields and timestamps', '请检查快照字段和时间'),
        'HTTP 405': tr(lang, 'Check POST /api/quota/mac', '请检查上传路径 POST /api/quota/mac'),
        'HTTP 413': tr(lang, 'Reduce snapshot size to 128 KiB', '请将快照缩小至 128 KiB 以内'),
        'HTTP 415': tr(lang, 'Use Content-Type application/json', '请使用 application/json 类型'),
      };
      if (hints[rawMessage]) return rawMessage + ' — ' + hints[rawMessage];
    }
    if (kind === 'forbidden') {
      return tr(
        lang,
        'Cloud request rejected (HTTP 403) — check Origin, X-QuotaCheck and site access',
        '云端拒绝请求（HTTP 403），请检查 Origin、X-QuotaCheck 和访问权限'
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
