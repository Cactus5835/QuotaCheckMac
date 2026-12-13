import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloudSyncManager,
  getCloudUserAgent,
  sanitizeCloudCookieInput,
  type CloudHttpRequest,
  type CloudHttpResponse,
  type CloudTransport,
} from '../src/main/cloud-sync';
import { parseAntigravityCliResponse } from '../src/main/providers/antigravity';
import { parseCodexResponse } from '../src/main/providers/codex';
import { parseCommandCodeResponse } from '../src/main/providers/command-code';
import {
  parseCopilotBillingCredits,
  parseCopilotUserResponse,
} from '../src/main/providers/copilot';
import { DiagnosticLogger, redactSensitiveText } from '../src/main/storage/diagnostics';
import { OAuthVaultStore } from '../src/main/storage/oauth-vault';
import { SettingsStore } from '../src/main/storage/settings-store';
import {
  buildCloudQuotaPayload,
  createDefaultCloudSyncSettings,
  DEFAULT_CLOUD_BASE_URL,
  normalizeCloudBaseUrl,
} from '../src/shared/cloud-sync';
import type { CloudSyncSettings, ProviderId, QuotaSnapshot } from '../src/shared/types';

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotacheck-cloud-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RecordedRequest {
  via: 'session' | 'cookie';
  req: CloudHttpRequest;
  cookie?: string;
}

function createFakeTransport(opts: {
  hasSession?: boolean;
  onSession?: (req: CloudHttpRequest) => Promise<CloudHttpResponse> | CloudHttpResponse;
  onCookie?: (
    req: CloudHttpRequest,
    cookie: string
  ) => Promise<CloudHttpResponse> | CloudHttpResponse;
}): {
  transport: CloudTransport;
  requests: RecordedRequest[];
  state: { hasSession: boolean; clearedCount: number; lastProxyHost?: string };
} {
  const requests: RecordedRequest[] = [];
  const state = {
    hasSession: opts.hasSession ?? false,
    clearedCount: 0,
    lastProxyHost: undefined as string | undefined,
  };

  const transport: CloudTransport = {
    hasSessionCookies: async () => state.hasSession,
    requestWithSession: async (req) => {
      requests.push({ via: 'session', req });
      if (opts.onSession) return opts.onSession(req);
      return { status: 401, bodyText: '{"error":"sign-in"}', headers: {} };
    },
    requestWithCookie: async (req, cookie) => {
      requests.push({ via: 'cookie', req, cookie });
      if (opts.onCookie) return opts.onCookie(req, cookie);
      return { status: 401, bodyText: '{"error":"sign-in"}', headers: {} };
    },
    clearSession: async () => {
      state.hasSession = false;
      state.clearedCount += 1;
    },
    applyProxyConfig: async (proxy) => {
      state.lastProxyHost = proxy.mode === 'manual' ? proxy.host : 'system';
    },
  };

  return { transport, requests, state };
}

describe('Cloud Sync payload mapping & URL validation', () => {
  it('validates and normalizes cloud URLs', () => {
    const okDefault = normalizeCloudBaseUrl(`${DEFAULT_CLOUD_BASE_URL}/some/path/`);
    expect(okDefault.ok).toBe(true);
    if (okDefault.ok) {
      expect(okDefault.origin).toBe(DEFAULT_CLOUD_BASE_URL);
      expect(okDefault.apiUrl).toBe(`${DEFAULT_CLOUD_BASE_URL}/api/quota`);
    }

    const okLocal = normalizeCloudBaseUrl('http://127.0.0.1:8787/');
    expect(okLocal.ok).toBe(true);
    if (okLocal.ok) {
      expect(okLocal.apiUrl).toBe('http://127.0.0.1:8787/api/quota');
    }

    expect(normalizeCloudBaseUrl('http://example.com').ok).toBe(false);
    expect(normalizeCloudBaseUrl('javascript:alert(1)').ok).toBe(false);
    expect(normalizeCloudBaseUrl('').ok).toBe(false);
  });

  it('maps Codex (provider 0) remaining percentages and ms reset times', () => {
    const nowMs = 1_797_148_800_000;
    const { snapshot } = parseCodexResponse(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: {
            used_percent: 35,
            limit_window_seconds: 18_000,
            reset_at: 1_797_166_800,
          },
          secondary_window: {
            used_percent: 58,
            limit_window_seconds: 604_800,
            reset_at: 1_797_753_600,
          },
        },
      },
      nowMs
    );

    const payload = buildCloudQuotaPayload('codex', snapshot, nowMs);
    expect(payload).toEqual({
      provider: 0,
      at: nowMs,
      data: {
        short: 65,
        shortTime: 1_797_166_800_000,
        week: 42,
        weekTime: 1_797_753_600_000,
      },
    });
  });

  it('maps Antigravity (provider 1) including exact other_shortTime and other_weekTime casing', () => {
    const nowMs = 1_797_148_800_000;
    const snap = parseAntigravityCliResponse(
      {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini',
                buckets: [
                  { id: 'gemini-5h', remaining_fraction: 0.8, reset_time: 1_797_166_800 },
                  { id: 'gemini-weekly', remaining_fraction: 0.55, reset_time: 1_797_753_600 },
                  {
                    id: 'gemini-argon-wtu-weekly',
                    remaining_fraction: 0.1,
                    reset_time: 1_797_753_600,
                  },
                ],
              },
              {
                name: '3P',
                buckets: [
                  { id: '3p-5h', remaining_fraction: 0.65, reset_time: 1_797_166_800 },
                  { id: '3p-weekly', remaining_fraction: 0.3, reset_time: 1_797_753_600 },
                ],
              },
            ],
          },
        },
      },
      nowMs
    );

    expect(snap).toBeDefined();
    const payload = buildCloudQuotaPayload('antigravity', snap!, nowMs);
    expect(payload).toEqual({
      provider: 1,
      at: nowMs,
      data: {
        short: 80,
        shortTime: 1_797_166_800_000,
        week: 55,
        weekTime: 1_797_753_600_000,
        other_short: 65,
        other_shortTime: 1_797_166_800_000,
        other_week: 30,
        other_weekTime: 1_797_753_600_000,
      },
    });
  });

  it('maps Command Code (provider 2) short, week, and GOAT month windows', () => {
    const nowMs = 1_797_148_800_000;
    const { snapshot } = parseCommandCodeResponse(
      {
        windowLimits: {
          fiveHour: { cap: 100, used: 30, resetAt: 1_797_166_800 },
          weekly: { cap: 200, used: 100, resetAt: 1_797_753_600 },
        },
        credits: { monthlyCredits: 59.5 },
      },
      { data: { planId: 'goat', currentPeriodEnd: 1_798_761_600 } },
      nowMs
    );

    const payload = buildCloudQuotaPayload('commandCode', snapshot, nowMs);
    expect(payload).toEqual({
      provider: 2,
      at: nowMs,
      data: {
        short: 70,
        shortTime: 1_797_166_800_000,
        week: 50,
        weekTime: 1_797_753_600_000,
        month: 85,
        monthTime: 1_798_761_600_000,
      },
    });
  });

  it('maps GitHub Copilot (provider 3) without monthTime, handles billing fallback and skips unlimited', () => {
    const nowMs = 1_797_148_800_000;
    const { snapshot } = parseCopilotUserResponse(
      {
        copilot_plan: 'pro',
        quota_reset_date_utc: '2027-01-01',
        quota_snapshots: {
          premium_interactions: { remaining: 180, entitlement: 300, percent_remaining: 60 },
        },
      },
      nowMs
    );

    const payload = buildCloudQuotaPayload('copilot', snapshot!, nowMs);
    expect(payload).toEqual({
      provider: 3,
      at: nowMs,
      data: {
        month: 60,
        used: 120,
        total: 300,
      },
    });
    expect('monthTime' in (payload?.data ?? {})).toBe(false);

    // Billing credits fallback only has real `usedCount`; must NOT emit fake month: 100
    const billingSnap = parseCopilotBillingCredits(
      {
        usageItems: [
          { product: 'GitHub Copilot', unitType: 'ai-credits', grossQuantity: 42.25 },
        ],
      },
      nowMs
    );
    const billingPayload = buildCloudQuotaPayload('copilot', billingSnap!, nowMs);
    expect(billingPayload).toEqual({
      provider: 3,
      at: nowMs,
      data: { used: 42.25 },
    });

    // Unlimited Copilot with no countable metrics returns null (avoid sending empty {} -> 400)
    const { snapshot: unlimitedSnap } = parseCopilotUserResponse(
      {
        copilot_plan: 'enterprise',
        quota_snapshots: {
          premium_interactions: { unlimited: true },
        },
      },
      nowMs
    );
    expect(buildCloudQuotaPayload('copilot', unlimitedSnap!, nowMs)).toBeNull();
  });

  it('clamps future snapshot timestamps to nowMs to avoid exceeding server +60s window', () => {
    const nowMs = 1_797_148_800_000;
    const snap: QuotaSnapshot = {
      provider: 'codex',
      primaryLimit: {
        id: 'five-hour',
        kind: 'fiveHour',
        displayName: '5HOUR',
        window: { usedPercent: 10, remainingPercent: 90 },
      },
      auxiliaryLimits: [],
      modelLimits: [],
      fetchedAt: new Date(nowMs + 300_000).toISOString(),
    };

    const payload = buildCloudQuotaPayload('codex', snap, nowMs);
    expect(payload?.at).toBe(nowMs);
  });
});

describe('CloudSyncManager protocol, deduplication, auth fallback, expiry & DELETE', () => {
  function makeCodexSnap(remainingPercent: number, atMs: number): QuotaSnapshot {
    return {
      provider: 'codex',
      primaryLimit: {
        id: 'five-hour',
        kind: 'fiveHour',
        displayName: '5HOUR',
        window: {
          usedPercent: 100 - remainingPercent,
          remainingPercent,
          resetsAt: new Date(atMs + 18_000_000).toISOString(),
        },
      },
      auxiliaryLimits: [],
      modelLimits: [],
      fetchedAt: new Date(atMs).toISOString(),
    };
  }

  it('pushes incrementally on change, throttles unchanged snapshots by heartbeat, and sends exact API headers', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
      heartbeatMinutes: 5,
    };

    const { transport, requests } = createFakeTransport({
      hasSession: true,
      onSession: (req) => {
        if (req.method === 'GET') {
          return { status: 200, bodyText: JSON.stringify({ records: [] }), headers: {} };
        }
        return { status: 200, bodyText: JSON.stringify({ ok: true }), headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({}),
      vault,
      transport,
      logger,
      sendExpiryNotification: () => {},
      onStateChange: () => {},
      now: () => nowMs,
    });

    await mgr.bootstrap();
    expect(mgr.getState().authStatus).toBe('connected');
    expect(mgr.getState().authSource).toBe('session');

    // First push succeeds
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(80, nowMs));
    const posts1 = requests.filter((r) => r.req.method === 'POST');
    expect(posts1).toHaveLength(1);
    expect(posts1[0].req.headers['X-QuotaCheck']).toBe('1');
    expect(posts1[0].req.headers['Content-Type']).toBe('application/json');
    expect(posts1[0].req.origin).toBe(DEFAULT_CLOUD_BASE_URL);
    expect(JSON.parse(posts1[0].req.body!)).toMatchObject({
      provider: 0,
      at: nowMs,
      data: { short: 80 },
    });

    // 2 minutes later, identical quota -> throttled by 5m heartbeat
    nowMs += 2 * 60_000;
    await mgr.onProviderSnapshotUpdated('codex', {
      ...makeCodexSnap(80, 1_797_148_800_000),
      fetchedAt: new Date(nowMs).toISOString(),
    });
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(1);

    // 1 minute later (still within heartbeat), quota CHANGED to 74% -> pushed immediately!
    nowMs += 60_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(74, nowMs));
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(2);

    // 6 minutes later, unchanged quota -> heartbeat elapsed -> pushes fresh `at`
    nowMs += 6 * 60_000;
    await mgr.onProviderSnapshotUpdated('codex', {
      ...makeCodexSnap(74, nowMs - 6 * 60_000),
      fetchedAt: new Date(nowMs).toISOString(),
    });
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(3);

    // Unsupported provider (claude) is ignored without making any request
    await mgr.onProviderSnapshotUpdated('claude', {
      provider: 'claude',
      auxiliaryLimits: [],
      modelLimits: [],
      fetchedAt: new Date(nowMs).toISOString(),
    });
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(3);
  });

  it('prefers embedded session and falls back to encrypted manual Cookie when session expires', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    const logger = new DiagnosticLogger(dir);
    const nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    const { transport, requests } = createFakeTransport({
      hasSession: true,
      onSession: () => ({ status: 401, bodyText: '{"error":"sign-in"}', headers: {} }),
      onCookie: (req, cookie) => {
        expect(cookie).toBe('__Secure-next-auth.session-token=secret123');
        if (req.method === 'GET') {
          return {
            status: 200,
            bodyText: JSON.stringify({
              records: [{ provider: 0, at: nowMs - 10_000, data: { short: 90 } }],
            }),
            headers: {},
          };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({ codex: makeCodexSnap(75, nowMs) }),
      vault,
      transport,
      logger,
      sendExpiryNotification: () => {},
      onStateChange: () => {},
      now: () => nowMs,
    });

    const saveRes = await mgr.saveManualCookie('Cookie: __Secure-next-auth.session-token=secret123');
    expect(saveRes.ok).toBe(true);
    expect(mgr.getState().authStatus).toBe('connected');
    expect(mgr.getState().authSource).toBe('cookie');
    expect(mgr.getState().providers.codex.remoteData).toEqual({ short: 90 });

    const syncRes = await mgr.syncNow();
    expect(syncRes.ok).toBe(true);
    expect(syncRes.synced).toBe(1);
    expect(requests.some((r) => r.via === 'cookie' && r.req.method === 'POST')).toBe(true);
  });

  it('pauses background sync on 401/302/HTML login gate and fires expiry notification once until re-auth', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    let expireMode: 'ok' | 'redirect' | '401' = 'redirect';
    const notifications: Array<{ title: string; body: string }> = [];

    const { transport, requests } = createFakeTransport({
      hasSession: true,
      onSession: (req) => {
        if (expireMode === 'redirect') {
          return {
            status: 302,
            bodyText: '',
            headers: { location: 'https://chatgpt.com/auth/login' },
          };
        }
        if (expireMode === '401') {
          return { status: 401, bodyText: '{"error":"sign-in"}', headers: {} };
        }
        if (req.method === 'GET') {
          return { status: 200, bodyText: '{"records":[]}', headers: {} };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({ codex: makeCodexSnap(70, nowMs) }),
      vault,
      transport,
      logger,
      sendExpiryNotification: (title, body) => notifications.push({ title, body }),
      onStateChange: () => {},
      now: () => nowMs,
    });

    // Bootstrap detects redirect -> marks expired & pauses
    await mgr.bootstrap();
    expect(mgr.getState().authStatus).toBe('expired');
    expect(mgr.getState().pausedForAuth).toBe(true);
    expect(notifications).toHaveLength(1);

    // Subsequent auto-push attempts are paused (zero network requests, no duplicate notifications)
    const countBefore = requests.length;
    nowMs += 60_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(65, nowMs));
    expect(requests.length).toBe(countBefore);
    expect(notifications).toHaveLength(1);

    // User re-authenticates via embedded login window -> resumes cleanly!
    expireMode = 'ok';
    const loggedIn = await mgr.probeSessionFromLoginWindow(`${DEFAULT_CLOUD_BASE_URL}/`);
    expect(loggedIn).toBe(true);
    expect(mgr.getState().authStatus).toBe('connected');
    expect(mgr.getState().pausedForAuth).toBe(false);

    // Pushing now succeeds
    nowMs += 60_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(60, nowMs));
    expect(mgr.getState().providers.codex.lastPushedDataAt).toBe(nowMs);

    // If it later expires again with 401, notification fires once more
    expireMode = '401';
    nowMs += 60_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(55, nowMs));
    expect(mgr.getState().pausedForAuth).toBe(true);
    expect(notifications).toHaveLength(2);
  });

  it('backs off on HTTP 503 transient errors without marking session expired', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    let failTransient = true;
    const { transport, requests } = createFakeTransport({
      hasSession: true,
      onSession: (req) => {
        if (req.method === 'GET') {
          return { status: 200, bodyText: '{"records":[]}', headers: {} };
        }
        if (failTransient) {
          return { status: 503, bodyText: '{"error":"unavailable"}', headers: {} };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({}),
      vault,
      transport,
      logger,
      sendExpiryNotification: () => {
        throw new Error('Must not fire auth expiry notification on 503');
      },
      onStateChange: () => {},
      now: () => nowMs,
    });

    await mgr.bootstrap();
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(80, nowMs));
    expect(mgr.getState().authStatus).toBe('connected');
    expect(mgr.getState().pausedForAuth).toBe(false);

    // Within 60s backoff window -> auto push skipped
    const postsAfterFail = requests.filter((r) => r.req.method === 'POST').length;
    nowMs += 20_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(78, nowMs));
    expect(requests.filter((r) => r.req.method === 'POST').length).toBe(postsAfterFail);

    // After 60s backoff expires -> retries and succeeds
    failTransient = false;
    nowMs += 60_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(78, nowMs));
    expect(requests.filter((r) => r.req.method === 'POST').length).toBe(postsAfterFail + 1);
  });

  it('clears all 4 cloud snapshots via DELETE /api/quota and resets dedupe fingerprints', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    const { transport, requests } = createFakeTransport({
      hasSession: true,
      onSession: (req) => {
        if (req.method === 'GET') {
          return { status: 200, bodyText: '{"records":[]}', headers: {} };
        }
        if (req.method === 'DELETE') {
          return { status: 200, bodyText: JSON.stringify({ at: nowMs }), headers: {} };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({}),
      vault,
      transport,
      logger,
      sendExpiryNotification: () => {},
      onStateChange: () => {},
      now: () => nowMs,
    });

    await mgr.bootstrap();
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(80, nowMs));

    nowMs += 10_000;
    const delRes = await mgr.clearCloudSnapshots();
    expect(delRes.ok).toBe(true);
    expect(delRes.at).toBe(nowMs);

    const delReq = requests.find((r) => r.req.method === 'DELETE');
    expect(delReq?.req.headers['X-QuotaCheck']).toBe('1');
    expect(delReq?.req.origin).toBe(DEFAULT_CLOUD_BASE_URL);
    expect(mgr.getState().providers.codex.remoteData).toBeNull();
    expect(mgr.getState().providers.copilot.remoteData).toBeNull();

    // Even with same percentage (80%) within heartbeat window, new timestamp pushes after DELETE!
    nowMs += 10_000;
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(80, nowMs));
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(2);
  });
});

describe('Cloud Cookie vault, settings migration, UA sanitization & redaction', () => {
  it('sanitizes Cookie input, stores encrypted in vault, and redacts cookies from diagnostics', () => {
    expect(sanitizeCloudCookieInput('').ok).toBe(false);
    expect(sanitizeCloudCookieInput('line1=a\nline2=b').ok).toBe(false);
    expect(sanitizeCloudCookieInput('not-a-cookie').ok).toBe(false);

    const cleaned = sanitizeCloudCookieInput('  Cookie: _puid=abc123; oai-did=xyz789  ');
    expect(cleaned).toEqual({ ok: true, value: '_puid=abc123; oai-did=xyz789' });

    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    vault.setCloudCookie('_puid=abc123; oai-did=xyz789');
    expect(vault.getCloudCookie()?.cookie).toBe('_puid=abc123; oai-did=xyz789');
    vault.deleteCloudCookie();
    expect(vault.getCloudCookie()).toBeUndefined();

    const redacted = redactSensitiveText(
      'Cookie: __Secure-next-auth.session-token=supersecret999; _puid=puid123'
    );
    expect(redacted).not.toContain('supersecret999');
    expect(redacted).not.toContain('puid123');
  });

  it('migrates legacy settings.json without cloudSync field cleanly', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ version: 1, refreshIntervalMinutes: 3 }),
      'utf8'
    );
    const store = new SettingsStore(dir);
    const loaded = store.get();
    expect(loaded.cloudSync.enabled).toBe(false);
    expect(loaded.cloudSync.baseUrl).toBe(DEFAULT_CLOUD_BASE_URL);
    expect(loaded.cloudSync.heartbeatMinutes).toBe(5);
    expect(loaded.cloudSync.providers).toEqual({
      codex: true,
      antigravity: true,
      commandCode: true,
      copilot: true,
    });
  });

  it('strips Electron and QuotaCheck tokens from embedded login window User-Agent', () => {
    const ua = getCloudUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) QuotaCheck/1.0.0 Chrome/134.0.6998.205 Electron/35.7.5 Safari/537.36'
    );
    expect(ua).not.toContain('Electron/');
    expect(ua).not.toContain('QuotaCheck/');
    expect(ua).toContain('Chrome/134.0.6998.205');
  });
});
