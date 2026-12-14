import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppStateController } from '../src/main/app-state';
import {
  CloudSyncManager,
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
  CLOUD_SYNC_PROVIDERS,
  createDefaultCloudSyncSettings,
  DEFAULT_CLOUD_BASE_URL,
  normalizeCloudBaseUrl,
  parseCloudCredentialInput,
} from '../src/shared/cloud-sync';
import type { CloudSyncSettings, QuotaSnapshot } from '../src/shared/types';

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
  req: CloudHttpRequest;
  cookie: string;
}

function createFakeTransport(opts: {
  onCookie?: (
    req: CloudHttpRequest,
    cookie: string,
  ) => Promise<CloudHttpResponse> | CloudHttpResponse;
}): {
  transport: CloudTransport;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];

  const transport: CloudTransport = {
    requestWithCookie: async (req, cookie) => {
      requests.push({ req, cookie });
      if (opts.onCookie) return opts.onCookie(req, cookie);
      return { status: 401, bodyText: '{"error":"sign-in"}', headers: {} };
    },
  };

  return { transport, requests };
}

describe('Cloud Sync payload mapping, URL validation & external-browser credential parsing', () => {
  it('validates and normalizes cloud URLs', () => {
    const okDefault = normalizeCloudBaseUrl(`${DEFAULT_CLOUD_BASE_URL}/some/path/`);
    expect(okDefault.ok).toBe(true);
    if (okDefault.ok) {
      expect(okDefault.baseUrl).toBe(DEFAULT_CLOUD_BASE_URL);
      expect(okDefault.origin).toBe(DEFAULT_CLOUD_BASE_URL);
      expect(okDefault.apiUrl).toBe(`${DEFAULT_CLOUD_BASE_URL}/api/quota`);
      expect(okDefault.loginUrl).toBe(
        `${DEFAULT_CLOUD_BASE_URL}/signin-with-chatgpt?return_to=%2F`,
      );
    }

    const okLocal = normalizeCloudBaseUrl('http://127.0.0.1:8787/');
    expect(okLocal.ok).toBe(true);
    if (okLocal.ok) {
      expect(okLocal.apiUrl).toBe('http://127.0.0.1:8787/api/quota');
      expect(okLocal.loginUrl).toBe('http://127.0.0.1:8787');
    }

    const customOrigin = 'https://chatgpt.site.example.com';
    expect(normalizeCloudBaseUrl(customOrigin)).toMatchObject({ ok: true, loginUrl: customOrigin });

    expect(normalizeCloudBaseUrl('http://example.com').ok).toBe(false);
    expect(normalizeCloudBaseUrl('javascript:alert(1)').ok).toBe(false);
    expect(normalizeCloudBaseUrl('').ok).toBe(false);
  });

  it('parses Chrome/Safari/Windows Copy as cURL, Copy as fetch (Node.js), PowerShell, headers, and raw Cookie', () => {
    // 1. Chrome DevTools bash Copy as cURL (`-b '...'`)
    const chromeCurl = `curl '${DEFAULT_CLOUD_BASE_URL}/api/quota' \\
  -H 'accept: application/json' \\
  -b '__Secure-next-auth.session-token=tok123; _puid=user-42' \\
  --compressed`;
    const r1 = parseCloudCredentialInput(chromeCurl);
    expect(r1).toEqual({
      ok: true,
      cookie: '__Secure-next-auth.session-token=tok123; _puid=user-42',
      format: 'curl',
      cookieCount: 2,
      detectedOrigin: DEFAULT_CLOUD_BASE_URL,
    });

    // 2. Safari / Firefox Copy as cURL (`-H 'Cookie: ...'`)
    const safariCurl = `curl '${DEFAULT_CLOUD_BASE_URL}/api/quota' -H 'Cookie: oai-did=abc; session=xyz'`;
    const r2 = parseCloudCredentialInput(safariCurl);
    expect(r2).toMatchObject({
      ok: true,
      cookie: 'oai-did=abc; session=xyz',
      format: 'curl',
      cookieCount: 2,
    });

    // 3. Windows cmd Copy as cURL (`^` continuations and `^"` escaping)
    const cmdCurl = `curl ^"${DEFAULT_CLOUD_BASE_URL}/api/quota^" ^
  -H ^"accept: */*^" ^
  -b ^"sid=win123; theme=dark^"`;
    const r3 = parseCloudCredentialInput(cmdCurl);
    expect(r3).toMatchObject({
      ok: true,
      cookie: 'sid=win123; theme=dark',
      format: 'curl',
      cookieCount: 2,
    });

    // 4. Copy as fetch (Node.js) containing `"cookie"`
    const nodeFetch = `fetch("${DEFAULT_CLOUD_BASE_URL}/api/quota", {
  "headers": {
    "accept": "*/*",
    "cookie": "__Secure-next-auth.session-token=fetchTok; _puid=9"
  },
  "method": "GET"
});`;
    const r4 = parseCloudCredentialInput(nodeFetch);
    expect(r4).toMatchObject({
      ok: true,
      cookie: '__Secure-next-auth.session-token=fetchTok; _puid=9',
      format: 'fetch',
      cookieCount: 2,
      detectedOrigin: DEFAULT_CLOUD_BASE_URL,
    });

    // 5. Browser Copy as fetch (omits HttpOnly cookies) -> actionable error reason
    const browserFetch = `fetch("${DEFAULT_CLOUD_BASE_URL}/api/quota", {
  "headers": { "accept": "*/*" },
  "credentials": "include",
  "method": "GET"
});`;
    const r5 = parseCloudCredentialInput(browserFetch);
    expect(r5.ok).toBe(false);
    if (!r5.ok) {
      expect(r5.reason).toBe('missingCookieInFetch');
    }

    // 6. cURL without Cookie -> actionable error reason
    const curlNoCookie = `curl '${DEFAULT_CLOUD_BASE_URL}/api/quota' -H 'accept: */*'`;
    const r6 = parseCloudCredentialInput(curlNoCookie);
    expect(r6.ok).toBe(false);
    if (!r6.ok) {
      expect(r6.reason).toBe('missingCookieInCurl');
    }

    // 7. Multi-line DevTools Request Headers block
    const headersBlock = `GET /api/quota HTTP/2
accept: application/json
cookie: _puid=hdr1; oai-did=hdr2
referer: ${DEFAULT_CLOUD_BASE_URL}/`;
    const r7 = parseCloudCredentialInput(headersBlock);
    expect(r7).toMatchObject({
      ok: true,
      cookie: '_puid=hdr1; oai-did=hdr2',
      format: 'headers',
      cookieCount: 2,
    });

    // 8. PowerShell System.Net.Cookie
    const psScript = `$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$session.Cookies.Add((New-Object System.Net.Cookie("sid", "ps123", "/", "chatgpt.site")))
$session.Cookies.Add((New-Object System.Net.Cookie("_puid", "ps456", "/", "chatgpt.site")))`;
    const r8 = parseCloudCredentialInput(psScript);
    expect(r8).toMatchObject({
      ok: true,
      cookie: 'sid=ps123; _puid=ps456',
      format: 'headers',
      cookieCount: 2,
    });
  });

  it('maps Codex percentages and ISO reset times', () => {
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
      nowMs,
    );

    const [snap] = buildCloudQuotaPayload([snapshot], nowMs).snapshots;
    expect(snap.primaryLimit?.window).toMatchObject({
      remainingPercent: 65,
      resetsAt: new Date(1_797_166_800_000).toISOString(),
    });
    expect(snap.secondaryLimit?.window.remainingPercent).toBe(42);
    expect(snap).not.toHaveProperty('planType');
  });

  it('keeps all Antigravity windows', () => {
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
      nowMs,
    );

    expect(snap).toBeDefined();
    const [item] = buildCloudQuotaPayload([snap!], nowMs).snapshots;
    const limits = [item.primaryLimit, item.secondaryLimit, ...item.auxiliaryLimits];
    expect(limits.map((l) => l?.window.remainingPercent).sort()).toEqual([
      10,
      30,
      expect.closeTo(55),
      65,
      80,
    ]);
  });

  it('preserves Command Code monthly quotas', () => {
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
      nowMs,
    );

    const [snap] = buildCloudQuotaPayload([snapshot], nowMs).snapshots;
    expect(snap.auxiliaryLimits.some((l) => l.kind === 'monthly')).toBe(true);
  });

  it('handles Copilot count, billing fallback and unlimited plans', () => {
    const nowMs = 1_797_148_800_000;
    const { snapshot } = parseCopilotUserResponse(
      {
        copilot_plan: 'pro',
        quota_reset_date_utc: '2027-01-01',
        quota_snapshots: {
          premium_interactions: { remaining: 180, entitlement: 300, percent_remaining: 60 },
        },
      },
      nowMs,
    );

    const [item] = buildCloudQuotaPayload([snapshot!], nowMs).snapshots;
    expect(item.primaryLimit?.window).toMatchObject({
      remainingPercent: 60,
      count: 180,
      total: 300,
    });
    const billingSnap = parseCopilotBillingCredits(
      {
        usageItems: [{ product: 'GitHub Copilot', unitType: 'ai-credits', grossQuantity: 42.25 }],
      },
      nowMs,
    );
    const [billing] = buildCloudQuotaPayload([billingSnap!], nowMs).snapshots;
    expect(billing.primaryLimit?.window.usedCount).toBe(42.25);
    expect(billing.primaryLimit?.window.count).toBeUndefined();
    const { snapshot: unlimitedSnap } = parseCopilotUserResponse(
      {
        copilot_plan: 'enterprise',
        quota_snapshots: {
          premium_interactions: { unlimited: true },
        },
      },
      nowMs,
    );
    expect(buildCloudQuotaPayload([unlimitedSnap!], nowMs).snapshots[0].isUnlimited).toBe(true);
  });

  it('whitelists fields across all seven providers', () => {
    const fetchedAt = new Date().toISOString();
    const limit = {
      kind: 'modelWeekly' as const,
      id: 'private',
      displayName: 'M',
      isActive: false,
      window: { remainingPercent: 0, usedPercent: 100, usedCount: 3.5, token: 'secret' },
    };
    const inputs = CLOUD_SYNC_PROVIDERS.map((provider) => ({
      provider,
      fetchedAt,
      accountKey: 'secret',
      cookie: 'secret',
      planType: 'private',
      auxiliaryLimits: [],
      modelLimits: [limit],
    }));
    expect(JSON.parse(JSON.stringify(buildCloudQuotaPayload(inputs)))).toEqual({
      snapshots: [
        'codex',
        'antigravity',
        'commandCode',
        'copilot',
        'claude',
        'cursor',
        'opencodeGo',
      ].map((provider) => ({
        provider,
        fetchedAt,
        auxiliaryLimits: [],
        modelLimits: [
          {
            kind: 'modelWeekly',
            displayName: 'M',
            isActive: false,
            window: { remainingPercent: 0, usedCount: 3.5 },
          },
        ],
      })),
    });
  });

  it('rejects invalid timestamps, batches, counts, percentages and oversized payloads', () => {
    const now = Date.now();
    const snap: QuotaSnapshot = {
      provider: 'cursor',
      fetchedAt: new Date(now).toISOString(),
      auxiliaryLimits: [],
      modelLimits: [],
    };
    expect(() => buildCloudQuotaPayload([])).toThrow(/snapshots/);
    expect(() => buildCloudQuotaPayload([snap])).toThrow(/limits/);
    snap.isUnlimited = true;
    expect(() => buildCloudQuotaPayload([snap, snap])).toThrow(/provider/);
    for (const fetchedAt of ['bad', new Date(now + 60001).toISOString(), '1999-01-01']) {
      expect(() => buildCloudQuotaPayload([{ ...snap, fetchedAt }], now)).toThrow(/fetchedAt/);
    }
    const limit = {
      id: '',
      kind: 'weekly' as const,
      displayName: '界'.repeat(128),
      window: { remainingPercent: 100, usedPercent: 0 },
    };
    for (const invalid of [
      { count: -1 },
      { total: 1e13 },
      { remainingPercent: 101 },
      { resetsAt: 'bad' },
    ]) {
      expect(() =>
        buildCloudQuotaPayload([
          { ...snap, modelLimits: [{ ...limit, window: { ...limit.window, ...invalid } }] },
        ]),
      ).toThrow();
    }
    expect(() => buildCloudQuotaPayload([{ ...snap, modelLimits: Array(65).fill(limit) }])).toThrow(
      /64/,
    );
    expect(() =>
      buildCloudQuotaPayload(
        CLOUD_SYNC_PROVIDERS.map((provider) => ({
          ...snap,
          provider,
          modelLimits: Array(64).fill(limit),
        })),
      ),
    ).toThrow(/128 KiB/);
  });
});

describe('CloudSyncManager protocol, deduplication, external-browser connect, expiry & readback', () => {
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
    vault.setCloudCookie('session_token=live123');
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
      heartbeatMinutes: 5,
    };

    const { transport, requests } = createFakeTransport({
      onCookie: (req) => {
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
    expect(mgr.getState().authSource).toBe('cookie');

    // First push succeeds
    await mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(80, nowMs));
    const posts1 = requests.filter((r) => r.req.method === 'POST');
    expect(posts1).toHaveLength(1);
    expect(posts1[0].req.headers['X-QuotaCheck']).toBe('QuotaCheckMac/1');
    expect(posts1[0].req.headers['Content-Type']).toBe('application/json');
    expect(posts1[0].req.origin).toBe(DEFAULT_CLOUD_BASE_URL);
    expect(posts1[0].cookie).toBe('session_token=live123');
    expect(JSON.parse(posts1[0].req.body!)).toMatchObject({
      snapshots: [
        {
          provider: 'codex',
          fetchedAt: new Date(nowMs).toISOString(),
          primaryLimit: { window: { remainingPercent: 80 } },
        },
      ],
    });
    expect(posts1[0].req.url).toBe(DEFAULT_CLOUD_BASE_URL + '/api/quota/mac');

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

    // Disabled provider (claude) is ignored without making any request
    await mgr.onProviderSnapshotUpdated('claude', {
      provider: 'claude',
      auxiliaryLimits: [],
      modelLimits: [],
      fetchedAt: new Date(nowMs).toISOString(),
    });
    expect(requests.filter((r) => r.req.method === 'POST')).toHaveLength(3);
  });

  it('opens external browser via openCloudLogin, parses pasted cURL, auto-enables sync, and pushes immediately', async () => {
    const dir = mkTempDir();
    const openedUrls: string[] = [];
    let openedMainCount = 0;

    const { transport, requests } = createFakeTransport({
      onCookie: (req, cookie) => {
        expect(cookie).toBe('__Secure-next-auth.session-token=secret123; _puid=7');
        if (req.method === 'GET') {
          return {
            status: 200,
            bodyText: JSON.stringify({
              records: [
                {
                  provider: 'codex',
                  at: 1_797_148_000_000,
                  data: {
                    unlimited: false,
                    rows: [
                      { label: '5H', kind: 'fiveHour', active: true, reset: null, remaining: 90 },
                    ],
                  },
                },
              ],
            }),
            headers: {},
          };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const controller = new AppStateController(
      dir,
      {
        getSystemLocale: () => 'en-US',
        getSystemDarkMode: () => false,
        getAppVersion: () => '1.0.0',
        openExternal: async (url) => {
          openedUrls.push(url);
        },
        openMainWindow: () => {
          openedMainCount += 1;
        },
        sendNotification: () => {},
        setLaunchAtLogin: () => {},
        onStateBroadcast: () => {},
      },
      transport,
    );

    expect(controller.settingsStore.get().cloudSync.enabled).toBe(false);
    expect(controller.getPayload().cloudConnectNonce).toBe(0);

    // Clicking Sign in opens external browser and bumps cloudConnectNonce for the guided modal
    const loginRes = await controller.openCloudLogin();
    expect(loginRes.ok).toBe(true);
    expect(openedUrls).toEqual([`${DEFAULT_CLOUD_BASE_URL}/signin-with-chatgpt?return_to=%2F`]);
    expect(openedMainCount).toBe(1);
    expect(controller.getPayload().mainTab).toBe('settings');
    expect(controller.getPayload().settingsSection).toBe('cloud');
    expect(controller.getPayload().cloudConnectNonce).toBe(1);

    // Pasting Copy as cURL saves encrypted Cookie, verifies via GET, and auto-enables Cloud Sync
    const saveRes = await controller.saveCloudCookie(
      `curl '${DEFAULT_CLOUD_BASE_URL}/api/quota' -b '__Secure-next-auth.session-token=secret123; _puid=7'`,
    );
    expect(saveRes).toEqual({ ok: true, verified: true });
    expect(controller.settingsStore.get().cloudSync.enabled).toBe(true);
    expect(controller.cloudSync.getState().authStatus).toBe('connected');
    expect(controller.cloudSync.getState().providers.codex.remoteData).toEqual({
      unlimited: false,
      rows: [{ label: '5H', kind: 'fiveHour', active: true, reset: null, remaining: 90 }],
    });
    expect(requests.some((r) => r.req.method === 'GET')).toBe(true);

    controller.shutdown();
  });

  it('pauses background sync on 401/302/HTML login gate and fires expiry notification once until fresh Cookie pasted', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    vault.setCloudCookie('session_token=old');
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    let expireMode: 'ok' | 'redirect' | '401' = 'redirect';
    const notifications: Array<{ title: string; body: string }> = [];

    const { transport, requests } = createFakeTransport({
      onCookie: (req) => {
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

    // User pastes fresh cURL from external browser -> resumes cleanly!
    expireMode = 'ok';
    const saved = await mgr.saveManualCookie(
      `curl '${DEFAULT_CLOUD_BASE_URL}/api/quota' -b 'session_token=fresh999'`,
    );
    expect(saved).toEqual({ ok: true, verified: true });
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
    vault.setCloudCookie('session_token=live123');
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    let failTransient = true;
    const { transport, requests } = createFakeTransport({
      onCookie: (req) => {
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

  it('verifies manual uploads together, keeps partial errors and coalesces background reads', async () => {
    const dir = mkTempDir();
    const vault = new OAuthVaultStore(dir);
    vault.setCloudCookie('session_token=live123');
    const logger = new DiagnosticLogger(dir);
    let nowMs = 1_797_148_800_000;
    const settings: CloudSyncSettings = {
      ...createDefaultCloudSyncSettings(),
      enabled: true,
    };

    settings.providers.cursor = true;
    const row = { label: '5H', kind: 'fiveHour', active: true, reset: null, remaining: 90 };
    const records = [
      { provider: 'codex', at: nowMs, data: { unlimited: false, rows: [row] } },
      { provider: 'cursor', at: nowMs + 1, data: { unlimited: true, rows: [] } },
      {
        provider: 'copilot',
        at: nowMs,
        data: {
          unlimited: false,
          rows: [
            { ...row, remaining: null, used: 3 },
            { ...row, remaining: 0 },
          ],
        },
      },
    ];
    const { transport, requests } = createFakeTransport({
      onCookie: (req) => {
        if (req.method === 'GET') {
          return {
            status: 200,
            bodyText: JSON.stringify({ records, archive: [records[1]] }),
            headers: {},
          };
        }
        if (JSON.parse(req.body!).snapshots[0].provider === 'antigravity') {
          return { status: 405, bodyText: '{}', headers: {} };
        }
        return { status: 200, bodyText: '{"ok":true}', headers: {} };
      },
    });

    const mgr = new CloudSyncManager({
      getSettings: () => settings,
      getLanguage: () => 'en',
      getSnapshots: () => ({
        codex: makeCodexSnap(90, nowMs),
        cursor: { ...makeCodexSnap(80, nowMs), provider: 'cursor' },
        antigravity: { ...makeCodexSnap(70, nowMs), provider: 'antigravity' },
      }),
      vault,
      transport,
      logger,
      sendExpiryNotification: () => {},
      onStateChange: () => {},
      now: () => nowMs,
    });

    expect(await mgr.syncNow()).toMatchObject({
      synced: 1,
      unchanged: 1,
      failed: 1,
      skipped: 2,
      error: expect.stringContaining('405'),
    });
    expect(requests.map((r) => r.req.method)).toEqual(['POST', 'POST', 'POST', 'GET']);
    expect(mgr.getState().providers.copilot.remoteData?.rows.map((r) => r.remaining)).toEqual([
      null,
      0,
    ]);
    expect(await mgr.syncNow('codex')).toMatchObject({ unchanged: 1, synced: 0 });
    requests.length = 0;
    nowMs += 10000;
    await Promise.all([
      mgr.onProviderSnapshotUpdated('codex', makeCodexSnap(50, nowMs)),
      mgr.onProviderSnapshotUpdated('cursor', { ...makeCodexSnap(50, nowMs), provider: 'cursor' }),
    ]);
    expect(requests.map((r) => r.req.method)).toEqual(['POST', 'POST', 'GET']);
  });
});

describe('Cloud Cookie vault, settings migration & diagnostic redaction', () => {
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
      'Cookie: __Secure-next-auth.session-token=supersecret999; _puid=puid123',
    );
    expect(redacted).not.toContain('supersecret999');
    expect(redacted).not.toContain('puid123');
  });

  it('migrates legacy settings.json without cloudSync field cleanly', () => {
    const dir = mkTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ version: 1, refreshIntervalMinutes: 3 }),
      'utf8',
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
      claude: false,
      cursor: false,
      opencodeGo: false,
    });
  });

  it('retains switches and encrypted Cookie on upgrade', () => {
    const dir = mkTempDir();
    const providers = { codex: false, antigravity: true, commandCode: false, copilot: true };
    new OAuthVaultStore(dir).setCloudCookie('session_token=test123');
    const file = path.join(dir, 'settings.json');
    const retained = { refreshIntervalMinutes: 5, cloudSync: { providers } };
    fs.writeFileSync(file, JSON.stringify(retained));
    const settings = new SettingsStore(dir).get();
    expect(settings.cloudSync.providers).toEqual({
      ...providers,
      claude: false,
      cursor: false,
      opencodeGo: false,
    });
    expect(settings.refreshIntervalMinutes).toBe(5);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(retained);
    expect(new OAuthVaultStore(dir).getCloudCookie()?.cookie).toBe('session_token=test123');
  });
});
