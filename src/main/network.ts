import net from 'node:net';
import type {
  GlobalProxyConfig,
  NetworkFailureKind,
  ProxyResolution,
  ProxyTestResult,
  QuotaFailure,
} from '../shared/types';

export interface HttpRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  redirect?: 'follow' | 'manual';
}

export interface HttpResponseResult {
  status: number;
  bodyText: string;
  headers: Record<string, string>;
  redirected?: boolean;
  finalUrl?: string;
}

export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<{
  status: number;
  redirected?: boolean;
  url?: string;
  text: () => Promise<string>;
  headers: { forEach: (cb: (val: string, key: string) => void) => void };
}>;

export function resolveGlobalProxy(config: GlobalProxyConfig): ProxyResolution {
  if (config.mode === 'system') {
    return { kind: 'system' };
  }
  const host = (config.host ?? '').trim();
  const port = Number(config.port);

  if (!host || !port) {
    return { kind: 'unavailable', reason: 'manualIncomplete' };
  }
  if (
    host.includes('/') ||
    /\s/.test(host) ||
    (host.includes(':') && net.isIPv6(host) === false)
  ) {
    return { kind: 'unavailable', reason: 'invalidHost' };
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { kind: 'unavailable', reason: 'invalidPort' };
  }

  const address = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  const scheme = config.type === 'socks5' ? 'socks5' : 'http';
  return {
    kind: 'proxy',
    type: config.type,
    host,
    port,
    address,
    url: `${scheme}://${address}`,
  };
}

export function buildSubprocessProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolution: ProxyResolution
): NodeJS.ProcessEnv | null {
  if (resolution.kind === 'unavailable') {
    return null;
  }
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (resolution.kind === 'system') {
    return env;
  }
  env.HTTP_PROXY = resolution.url;
  env.HTTPS_PROXY = resolution.url;
  env.http_proxy = resolution.url;
  env.https_proxy = resolution.url;
  delete env.ALL_PROXY;
  delete env.all_proxy;
  return env;
}

export function looksLikeInterceptedHtml(bodyText: string): boolean {
  const head = bodyText.trim().slice(0, 240).toLowerCase();
  if (!head) return false;
  return head.startsWith('<') || head.includes('<html') || head.includes('<!doctype');
}

export function classifyTransportError(error: unknown): NetworkFailureKind {
  const msg = String(error instanceof Error ? `${error.name}: ${error.message}` : error).toLowerCase();
  if (msg.includes('proxyunavailable') || msg.includes('proxy_unavailable')) {
    return 'proxyUnavailable';
  }
  if (msg.includes('abort') || msg.includes('timed out') || msg.includes('etimedout') || msg.includes('err_timed_out')) {
    return 'timedOut';
  }
  if (
    msg.includes('cert') ||
    msg.includes('ssl') ||
    msg.includes('tls') ||
    msg.includes('unable_to_verify_leaf_signature') ||
    msg.includes('err_cert_')
  ) {
    return 'tls';
  }
  if (
    msg.includes('err_internet_disconnected') ||
    msg.includes('offline') ||
    msg.includes('enetunreach')
  ) {
    return 'offline';
  }
  if (
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('econnreset') ||
    msg.includes('err_proxy_connection_failed') ||
    msg.includes('err_connection_refused') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('err_tunnel_connection_failed')
  ) {
    return 'cannotConnect';
  }
  return 'other';
}

export function makeHttpFailure(status: number, bodyText: string): QuotaFailure {
  const intercepted = looksLikeInterceptedHtml(bodyText);
  return {
    code: 'http',
    httpStatus: status,
    intercepted,
    rateLimited: status === 429,
    authFailure: !intercepted && (status === 401 || status === 403),
    message: intercepted
      ? `HTTP ${status} (proxy/gateway HTML response)`
      : `HTTP ${status}: ${bodyText.slice(0, 200)}`,
  };
}

/**
 * Unified network client for ALL providers (including Claude — no dedicated Claude proxy routing).
 */
export class UnifiedNetworkClient {
  private proxyConfig: GlobalProxyConfig = {
    mode: 'system',
    type: 'http',
    host: '127.0.0.1',
    port: 7890,
  };
  private customFetcher?: FetchLike;
  private electronNetSession?: Electron.Session;
  private appliedProxyKey = '';

  constructor(customFetcher?: FetchLike) {
    this.customFetcher = customFetcher;
  }

  setProxyConfig(config: GlobalProxyConfig): void {
    this.proxyConfig = { ...config };
  }

  getProxyConfig(): GlobalProxyConfig {
    return { ...this.proxyConfig };
  }

  getProxyResolution(): ProxyResolution {
    return resolveGlobalProxy(this.proxyConfig);
  }

  async request(options: HttpRequestOptions): Promise<HttpResponseResult> {
    const resolution = this.getProxyResolution();
    if (resolution.kind === 'unavailable') {
      const err = new Error(`ProxyUnavailable:${resolution.reason}`);
      throw err;
    }

    const fetcher = await this.getActiveFetcher(resolution);
    const timeoutMs = options.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetcher(options.url, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        redirect: options.redirect,
        signal: controller.signal,
      });
      const bodyText = await res.text();
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return {
        status: res.status,
        bodyText,
        headers,
        redirected: res.redirected,
        finalUrl: res.url,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async testProxy(config: GlobalProxyConfig): Promise<ProxyTestResult> {
    const resolution = resolveGlobalProxy(config);
    if (resolution.kind === 'unavailable') {
      return { ok: false, error: resolution.reason };
    }
    const previous = this.proxyConfig;
    const started = Date.now();
    try {
      this.proxyConfig = { ...config };
      const res = await this.request({
        url: 'https://status.openai.com/api/v2/status.json',
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 10_000,
      });
      if (res.status >= 200 && res.status < 400) {
        return { ok: true, latencyMs: Date.now() - started };
      }
      return { ok: false, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: classifyTransportError(err) };
    } finally {
      this.proxyConfig = previous;
    }
  }

  private async getActiveFetcher(resolution: ProxyResolution): Promise<FetchLike> {
    if (this.customFetcher) {
      return this.customFetcher;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as typeof import('electron');
      if (electron?.session && typeof electron.session.fromPartition === 'function') {
        if (!this.electronNetSession) {
          this.electronNetSession = electron.session.fromPartition('quotacheck-network');
          // Ensure explicit Origin / Cookie headers passed by cloud sync are preserved on wire
          this.electronNetSession.webRequest.onBeforeSendHeaders((details, callback) => {
            const reqHeaders = { ...details.requestHeaders };
            const overrideOrigin =
              reqHeaders['X-QuotaCheck-Origin'] ?? reqHeaders['x-quotacheck-origin'];
            if (overrideOrigin) {
              reqHeaders.Origin = overrideOrigin;
              reqHeaders.Referer = `${overrideOrigin}/`;
              delete reqHeaders['X-QuotaCheck-Origin'];
              delete reqHeaders['x-quotacheck-origin'];
            }
            const overrideCookie =
              reqHeaders['X-QuotaCheck-Cookie'] ?? reqHeaders['x-quotacheck-cookie'];
            if (overrideCookie) {
              reqHeaders.Cookie = overrideCookie;
              delete reqHeaders['X-QuotaCheck-Cookie'];
              delete reqHeaders['x-quotacheck-cookie'];
            }
            callback({ requestHeaders: reqHeaders });
          });
        }
        const proxyKey =
          resolution.kind === 'proxy' ? `proxy:${resolution.url}` : 'system';
        if (proxyKey !== this.appliedProxyKey) {
          if (resolution.kind === 'proxy') {
            await this.electronNetSession.setProxy({
              mode: 'fixed_servers',
              proxyRules: resolution.url,
              proxyBypassRules: '<local>',
            });
          } else {
            await this.electronNetSession.setProxy({ mode: 'system' });
          }
          this.appliedProxyKey = proxyKey;
        }
        const netSession = this.electronNetSession;
        return (input: string, init?: RequestInit) => netSession.fetch(input, init);
      }
    } catch {
      // Fallback to global fetch outside Electron runtime
    }

    return (input: string, init?: RequestInit) => fetch(input, init);
  }
}
