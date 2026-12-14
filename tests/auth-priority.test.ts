import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readLocalCommandCodeCredential } from '../src/main/auth/local-credentials';
import { UnifiedNetworkClient, type FetchLike } from '../src/main/network';
import { claudeProvider } from '../src/main/providers/claude';
import { codexProvider } from '../src/main/providers/codex';
import { copilotProvider } from '../src/main/providers/copilot';
import { executeWithAuthPriority } from '../src/main/providers/types';
import { OAuthVaultStore } from '../src/main/storage/oauth-vault';

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotacheck-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeMockFetcher(
  handler: (url: string, init?: RequestInit) => { status: number; body: unknown },
): FetchLike {
  return async (url, init) => {
    const res = handler(url, init);
    return {
      status: res.status,
      text: async () => (typeof res.body === 'string' ? res.body : JSON.stringify(res.body)),
      headers: { forEach: () => {} },
    };
  };
}

describe('Auth Priority Strategy (Local First -> OAuth Fallback)', () => {
  it('prefers local in auto mode, falls back to OAuth on expired/missing local, never falls back on 429/network', async () => {
    const okLocal = await executeWithAuthPriority({
      authMode: 'auto',
      hasLocal: true,
      hasAppAuth: true,
      tryLocal: async () => ({
        ok: true,
        snapshot: { provider: 'claude', auxiliaryLimits: [], modelLimits: [], fetchedAt: '' },
        account: { source: 'local-file', sourceCategory: 'local' },
        accountKey: 'local',
      }),
      tryAppAuth: async () => {
        throw new Error('Should not call OAuth when local succeeds');
      },
    });
    expect(okLocal.ok && okLocal.account.sourceCategory).toBe('local');

    // Fallback when local expired
    const fallbackOnExpired = await executeWithAuthPriority({
      authMode: 'auto',
      hasLocal: true,
      hasAppAuth: true,
      tryLocal: async () => ({
        ok: false,
        failure: { code: 'credentialsExpired', authFailure: true, message: 'expired' },
      }),
      tryAppAuth: async () => ({
        ok: true,
        snapshot: { provider: 'claude', auxiliaryLimits: [], modelLimits: [], fetchedAt: '' },
        account: { source: 'oauth', sourceCategory: 'oauth' },
        accountKey: 'oauth',
      }),
    });
    expect(fallbackOnExpired.ok && fallbackOnExpired.account.sourceCategory).toBe('oauth');

    // Do NOT fallback on 429 rate-limit
    let oauthCalled = false;
    const rateLimited = await executeWithAuthPriority({
      authMode: 'auto',
      hasLocal: true,
      hasAppAuth: true,
      tryLocal: async () => ({
        ok: false,
        failure: { code: 'http', httpStatus: 429, rateLimited: true, message: '429' },
      }),
      tryAppAuth: async () => {
        oauthCalled = true;
        return {
          ok: true,
          snapshot: { provider: 'claude', auxiliaryLimits: [], modelLimits: [], fetchedAt: '' },
          account: { source: 'oauth', sourceCategory: 'oauth' },
          accountKey: 'oauth',
        };
      },
    });
    expect(rateLimited.ok).toBe(false);
    expect(oauthCalled).toBe(false);

    // Local Only mode never uses OAuth
    const localOnly = await executeWithAuthPriority({
      authMode: 'local',
      hasLocal: false,
      hasAppAuth: true,
      tryLocal: async () => ({ ok: false, failure: { code: 'missingToken', message: 'no' } }),
      tryAppAuth: async () => {
        throw new Error('Must not call OAuth in local mode');
      },
    });
    expect(localOnly.ok).toBe(false);

    // OAuth Only mode bypasses local
    const oauthOnly = await executeWithAuthPriority({
      authMode: 'oauth',
      hasLocal: true,
      hasAppAuth: true,
      tryLocal: async () => {
        throw new Error('Must not call local in oauth mode');
      },
      tryAppAuth: async () => ({
        ok: true,
        snapshot: { provider: 'claude', auxiliaryLimits: [], modelLimits: [], fetchedAt: '' },
        account: { source: 'oauth', sourceCategory: 'oauth' },
        accountKey: 'oauth',
      }),
    });
    expect(oauthOnly.ok && oauthOnly.account.sourceCategory).toBe('oauth');
  });

  it('Claude uses local read-only when valid, falls back to in-app OAuth when local is expired without touching local file', async () => {
    const homeDir = mkTempDir();
    const dataDir = mkTempDir();
    const nowMs = Date.parse('2026-12-13T10:00:00.000Z');

    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    const credPath = path.join(homeDir, '.claude', '.credentials.json');
    const expiredLocalPayload = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'local-expired-token',
        refreshToken: 'cli-single-use-refresh',
        expiresAt: nowMs - 60_000,
        emailAddress: 'local@example.com',
      },
    });
    fs.writeFileSync(credPath, expiredLocalPayload, 'utf8');

    const vault = new OAuthVaultStore(dataDir);
    vault.setOAuth({
      provider: 'claude',
      accessToken: 'vault-oauth-token',
      refreshToken: 'vault-refresh-token',
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      email: 'oauth@example.com',
      updatedAt: new Date(nowMs).toISOString(),
    });

    const seenAuthHeaders: string[] = [];
    const network = new UnifiedNetworkClient(
      makeMockFetcher((url, init) => {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        seenAuthHeaders.push(auth);
        if (url.includes('/api/oauth/usage')) {
          return { status: 200, body: { five_hour: { utilization: 25 } } };
        }
        return { status: 200, body: { organization: { organization_type: 'claude_max' } } };
      }),
    );

    const result = await claudeProvider.fetch({
      network,
      vault,
      authMode: 'auto',
      envOptions: { homeDir, env: {}, platform: 'linux' },
      allowKeychain: false,
      nowMs,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.account.sourceCategory).toBe('oauth');
      expect(result.account.email).toBe('oauth@example.com');
      expect(result.snapshot.primaryLimit?.window.remainingPercent).toBe(75);
    }
    expect(seenAuthHeaders[0]).toBe('Bearer vault-oauth-token');
    // Crucial safety invariant: local Claude credentials file was NEVER modified!
    expect(fs.readFileSync(credPath, 'utf8')).toBe(expiredLocalPayload);
  });

  it('Codex prefers ~/.codex/auth.json over vault OAuth in auto mode', async () => {
    const homeDir = mkTempDir();
    const dataDir = mkTempDir();
    const nowMs = Date.parse('2026-12-13T10:00:00.000Z');

    const localJwt = createFakeJwt({
      email: 'local-codex@example.com',
      exp: Math.floor((nowMs + 3600_000) / 1000),
      'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc_local' },
    });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: localJwt, id_token: localJwt } }),
      'utf8',
    );

    const vault = new OAuthVaultStore(dataDir);
    vault.setOAuth({
      provider: 'codex',
      accessToken: createFakeJwt({
        email: 'oauth@example.com',
        exp: Math.floor((nowMs + 3600_000) / 1000),
      }),
      email: 'oauth@example.com',
      updatedAt: new Date(nowMs).toISOString(),
    });

    let capturedAuth = '';
    const network = new UnifiedNetworkClient(
      makeMockFetcher((_url, init) => {
        capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        return {
          status: 200,
          body: {
            plan_type: 'plus',
            rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } },
          },
        };
      }),
    );

    const res = await codexProvider.fetch({
      network,
      vault,
      authMode: 'auto',
      envOptions: { homeDir, env: {}, platform: 'darwin' },
      nowMs,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.account.sourceCategory).toBe('local');
      expect(res.account.email).toBe('local-codex@example.com');
    }
    expect(capturedAuth).toBe(`Bearer ${localJwt}`);
  });

  it('Copilot uses GH_TOKEN locally and falls back to OAuth when local is absent', async () => {
    const homeDir = mkTempDir();
    const dataDir = mkTempDir();
    const vault = new OAuthVaultStore(dataDir);
    vault.setOAuth({
      provider: 'copilot',
      accessToken: 'gho_vault_oauth_token',
      email: 'oauth-octo',
      updatedAt: new Date().toISOString(),
    });

    const seenTokens: string[] = [];
    const network = new UnifiedNetworkClient(
      makeMockFetcher((_url, init) => {
        seenTokens.push((init?.headers as Record<string, string>)?.Authorization ?? '');
        return {
          status: 200,
          body: {
            copilot_plan: 'pro',
            quota_snapshots: {
              premium_interactions: { remaining: 250, entitlement: 300, percent_remaining: 83.3 },
            },
          },
        };
      }),
    );

    // 1. Local GH_TOKEN takes priority over OAuth
    const localRes = await copilotProvider.fetch({
      network,
      vault,
      authMode: 'auto',
      envOptions: {
        homeDir,
        env: { PATH: '', GH_TOKEN: 'gho_local_env_token' },
        platform: 'linux',
      },
    });
    expect(localRes.ok).toBe(true);
    if (localRes.ok) {
      expect(localRes.account.sourceCategory).toBe('local');
      expect(seenTokens[0]).toBe('Bearer gho_local_env_token');
    }

    // 2. When local is absent, seamlessly falls back to OAuth
    const oauthRes = await copilotProvider.fetch({
      network,
      vault,
      authMode: 'auto',
      envOptions: { homeDir, env: { PATH: '' }, platform: 'linux' },
    });
    expect(oauthRes.ok).toBe(true);
    if (oauthRes.ok) {
      expect(oauthRes.account.sourceCategory).toBe('oauth');
      expect(oauthRes.snapshot.primaryLimit?.window.remainingPercent).toBeCloseTo(83.3);
      expect(seenTokens[1]).toBe('Bearer gho_vault_oauth_token');
    }
  });

  it('Command Code scans 4 local credential sources in priority order', () => {
    const homeDir = mkTempDir();
    fs.mkdirSync(path.join(homeDir, '.pi', 'agent'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.pi', 'agent', 'auth.json'),
      JSON.stringify({ commandcode: { key: 'pi_commandcode_secret_key_123' } }),
      'utf8',
    );
    const fromPi = readLocalCommandCodeCredential({
      homeDir,
      env: { PATH: '', COMMAND_CODE_API_KEY: 'env_key_should_be_lower_priority' },
      platform: 'linux',
    });
    expect(fromPi?.apiKey).toBe('pi_commandcode_secret_key_123');
    expect(fromPi?.sourceDetail).toBe('Pi auth.json');
  });
});
