import type { NetworkFailureKind, QuotaFailure } from '../shared/types';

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
  init?: RequestInit,
) => Promise<{
  status: number;
  redirected?: boolean;
  url?: string;
  text: () => Promise<string>;
  headers: { forEach: (cb: (val: string, key: string) => void) => void };
}>;

export function looksLikeInterceptedHtml(bodyText: string): boolean {
  const head = bodyText.trim().slice(0, 240).toLowerCase();
  if (!head) return false;
  return head.startsWith('<') || head.includes('<html') || head.includes('<!doctype');
}

export function classifyTransportError(error: unknown): NetworkFailureKind {
  const msg = String(
    error instanceof Error ? `${error.name}: ${error.message}` : error,
  ).toLowerCase();
  if (
    msg.includes('abort') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('err_timed_out')
  ) {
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
      ? `HTTP ${status} (gateway HTML response)`
      : `HTTP ${status}: ${bodyText.slice(0, 200)}`,
  };
}

export class UnifiedNetworkClient {
  private customFetcher?: FetchLike;
  private electronNetSession?: Electron.Session;

  constructor(customFetcher?: FetchLike) {
    this.customFetcher = customFetcher;
  }

  async request(options: HttpRequestOptions): Promise<HttpResponseResult> {
    const fetcher = await this.getActiveFetcher();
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

  private async getActiveFetcher(): Promise<FetchLike> {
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
        const netSession = this.electronNetSession;
        return (input: string, init?: RequestInit) => netSession.fetch(input, init);
      }
    } catch {
      // Fallback to global fetch outside Electron runtime
    }

    return (input: string, init?: RequestInit) => fetch(input, init);
  }
}
