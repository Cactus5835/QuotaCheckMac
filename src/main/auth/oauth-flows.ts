import crypto from 'node:crypto';
import type { OAuthFlowState, ProviderId } from '../../shared/types';
import type { UnifiedNetworkClient } from '../network';
import type { OAuthVaultStore, StoredOAuthCredential } from '../storage/oauth-vault';
import { decodeJwtPayload, getJwtExpMs } from './jwt';
import { generatePkcePair, startLoopbackCallbackServer, type LoopbackCallbackServer } from './pkce';

export const OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const OPENAI_AUTH_URL = 'https://auth.openai.com/oauth/authorize';
export const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';

export const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const CLAUDE_AUTH_URL = 'https://claude.ai/oauth/authorize';
export const CLAUDE_REDIRECT_URI = 'https://console.anthropic.com/oauth/code/callback';
export const CLAUDE_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';

// GitHub Copilot public VS Code / Copilot Device Flow Client ID (can be overridden in Settings)
export const DEFAULT_GITHUB_COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

export type BrowserOpener = (url: string) => Promise<void> | void;

interface PendingClaudePkce {
  codeVerifier: string;
  state: string;
}

export class OAuthFlowManager {
  private readonly network: UnifiedNetworkClient;
  private readonly vault: OAuthVaultStore;
  private readonly openBrowser: BrowserOpener;
  private readonly onFlowUpdate: (state: OAuthFlowState) => void;
  private readonly onCompleted: (provider: ProviderId) => void;

  private activeServers = new Map<ProviderId, LoopbackCallbackServer>();
  private activeAbortFlags = new Map<ProviderId, { aborted: boolean }>();
  private pendingClaude = new Map<ProviderId, PendingClaudePkce>();
  private flowStates = new Map<ProviderId, OAuthFlowState>();

  constructor(deps: {
    network: UnifiedNetworkClient;
    vault: OAuthVaultStore;
    openBrowser: BrowserOpener;
    onFlowUpdate: (state: OAuthFlowState) => void;
    onCompleted: (provider: ProviderId) => void;
  }) {
    this.network = deps.network;
    this.vault = deps.vault;
    this.openBrowser = deps.openBrowser;
    this.onFlowUpdate = deps.onFlowUpdate;
    this.onCompleted = deps.onCompleted;
  }

  getStates(): Partial<Record<ProviderId, OAuthFlowState>> {
    const out: Partial<Record<ProviderId, OAuthFlowState>> = {};
    for (const [k, v] of this.flowStates.entries()) {
      out[k] = { ...v };
    }
    return out;
  }

  cancel(provider: ProviderId): void {
    const server = this.activeServers.get(provider);
    if (server) {
      server.close();
      this.activeServers.delete(provider);
    }
    const flag = this.activeAbortFlags.get(provider);
    if (flag) {
      flag.aborted = true;
      this.activeAbortFlags.delete(provider);
    }
    this.pendingClaude.delete(provider);
    this.emit({ provider, status: 'idle' });
  }

  async start(
    provider: ProviderId,
    options?: { copilotCustomClientId?: string },
  ): Promise<OAuthFlowState> {
    this.cancel(provider);

    switch (provider) {
      case 'codex':
        return this.startCodexPkce();
      case 'claude':
        return this.startClaudePkce();
      case 'copilot':
        return this.startCopilotDeviceFlow(options?.copilotCustomClientId);
      case 'cursor':
        return this.startCursorWorkosPoll();
      default: {
        const errState: OAuthFlowState = {
          provider,
          status: 'error',
          message: 'This provider uses local login or an API key instead of OAuth.',
        };
        this.emit(errState);
        return errState;
      }
    }
  }

  async submitCode(provider: ProviderId, codeOrUrl: string): Promise<OAuthFlowState> {
    if (provider !== 'claude') {
      const state: OAuthFlowState = {
        provider,
        status: 'error',
        message: 'Code submission is only used for Claude OAuth.',
      };
      this.emit(state);
      return state;
    }

    const pending = this.pendingClaude.get('claude');
    if (!pending) {
      const state: OAuthFlowState = {
        provider: 'claude',
        status: 'error',
        message: 'No pending Claude OAuth session. Start sign-in first.',
      };
      this.emit(state);
      return state;
    }

    const trimmed = codeOrUrl.trim();
    let code = trimmed;
    let stateParam = pending.state;

    if (trimmed.includes('#')) {
      const [c, s] = trimmed.split('#', 2);
      code = c.trim();
      if (s?.trim()) stateParam = s.trim();
    } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        const parsed = new URL(trimmed);
        code = parsed.searchParams.get('code') ?? code;
        stateParam = parsed.searchParams.get('state') ?? stateParam;
      } catch {
        // treat as raw code
      }
    }

    if (!code) {
      const state: OAuthFlowState = {
        provider: 'claude',
        status: 'error',
        message: 'Authorization code is empty.',
      };
      this.emit(state);
      return state;
    }

    this.emit({ provider: 'claude', status: 'pending', message: 'Exchanging authorization code…' });

    try {
      const res = await this.network.request({
        url: CLAUDE_TOKEN_URL,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: CLAUDE_OAUTH_CLIENT_ID,
          code,
          state: stateParam,
          redirect_uri: CLAUDE_REDIRECT_URI,
          code_verifier: pending.codeVerifier,
        }),
        timeoutMs: 20_000,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Anthropic OAuth exchange failed (HTTP ${res.status})`);
      }

      const json = JSON.parse(res.bodyText) as Record<string, unknown>;
      const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
      const refreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : undefined;
      const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : undefined;
      if (!accessToken) {
        throw new Error('OAuth response did not include access_token');
      }

      const accountObj = (json.account as Record<string, unknown> | undefined) ?? {};
      const orgObj = (json.organization as Record<string, unknown> | undefined) ?? {};
      const email =
        typeof accountObj.email_address === 'string' ? accountObj.email_address : undefined;
      const accountId = typeof accountObj.uuid === 'string' ? accountObj.uuid : undefined;
      const organizationId = typeof orgObj.uuid === 'string' ? orgObj.uuid : undefined;

      const cred: StoredOAuthCredential = {
        provider: 'claude',
        accessToken,
        refreshToken,
        expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
        email,
        accountId,
        organizationId,
        updatedAt: new Date().toISOString(),
      };
      this.vault.setOAuth(cred);
      this.pendingClaude.delete('claude');

      const done: OAuthFlowState = { provider: 'claude', status: 'success' };
      this.emit(done);
      this.onCompleted('claude');
      return done;
    } catch (err) {
      const fail: OAuthFlowState = {
        provider: 'claude',
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
      this.emit(fail);
      return fail;
    }
  }

  private async startCodexPkce(): Promise<OAuthFlowState> {
    const pkce = generatePkcePair();
    try {
      const server = await startLoopbackCallbackServer({
        callbackPath: '/auth/callback',
        expectedState: pkce.state,
        preferredPorts: [1455, 0],
      });
      this.activeServers.set('codex', server);

      const url = new URL(OPENAI_AUTH_URL);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', OPENAI_CODEX_CLIENT_ID);
      url.searchParams.set('redirect_uri', server.redirectUri);
      url.searchParams.set('scope', 'openid profile email offline_access');
      url.searchParams.set('code_challenge', pkce.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('state', pkce.state);
      url.searchParams.set('id_token_add_organizations', 'true');
      url.searchParams.set('codex_cli_simplified_flow', 'true');

      const pendingState: OAuthFlowState = {
        provider: 'codex',
        status: 'pending',
        authorizeUrl: url.toString(),
        message: 'Complete sign-in in your browser…',
      };
      this.emit(pendingState);
      await this.openBrowser(url.toString());

      // Wait asynchronously for callback without blocking IPC return
      void server
        .waitForCode()
        .then(async ({ code }) => {
          this.activeServers.delete('codex');
          const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: OPENAI_CODEX_CLIENT_ID,
            code,
            code_verifier: pkce.codeVerifier,
            redirect_uri: server.redirectUri,
          }).toString();

          const res = await this.network.request({
            url: OPENAI_TOKEN_URL,
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body,
            timeoutMs: 20_000,
          });
          if (res.status < 200 || res.status >= 300) {
            throw new Error(`OpenAI OAuth token exchange failed (HTTP ${res.status})`);
          }
          const json = JSON.parse(res.bodyText) as Record<string, unknown>;
          const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
          if (!accessToken) throw new Error('Missing access_token from OpenAI OAuth');
          const refreshToken =
            typeof json.refresh_token === 'string' ? json.refresh_token : undefined;
          const idToken = typeof json.id_token === 'string' ? json.id_token : undefined;

          const idClaims = idToken ? decodeJwtPayload(idToken) : undefined;
          const accessClaims = decodeJwtPayload(accessToken);
          const authClaim =
            (accessClaims?.['https://api.openai.com/auth'] as
              Record<string, unknown> | undefined) ??
            (idClaims?.['https://api.openai.com/auth'] as Record<string, unknown> | undefined);

          const email =
            (typeof idClaims?.email === 'string' ? idClaims.email : undefined) ??
            (typeof accessClaims?.email === 'string' ? accessClaims.email : undefined);
          const accountId =
            typeof authClaim?.chatgpt_account_id === 'string'
              ? authClaim.chatgpt_account_id
              : undefined;
          const planType =
            typeof authClaim?.chatgpt_plan_type === 'string'
              ? authClaim.chatgpt_plan_type
              : undefined;
          const expMs = getJwtExpMs(accessToken);

          this.vault.setOAuth({
            provider: 'codex',
            accessToken,
            refreshToken,
            idToken,
            expiresAt: expMs ? new Date(expMs).toISOString() : undefined,
            email,
            accountId,
            planType,
            updatedAt: new Date().toISOString(),
          });
          this.emit({ provider: 'codex', status: 'success' });
          this.onCompleted('codex');
        })
        .catch((err) => {
          this.activeServers.delete('codex');
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== 'OAuth sign-in cancelled') {
            this.emit({ provider: 'codex', status: 'error', message: msg });
          }
        });

      return pendingState;
    } catch (err) {
      const fail: OAuthFlowState = {
        provider: 'codex',
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
      this.emit(fail);
      return fail;
    }
  }

  private async startClaudePkce(): Promise<OAuthFlowState> {
    const pkce = generatePkcePair();
    this.pendingClaude.set('claude', {
      codeVerifier: pkce.codeVerifier,
      state: pkce.state,
    });

    const url = new URL(CLAUDE_AUTH_URL);
    url.searchParams.set('code', 'true');
    url.searchParams.set('client_id', CLAUDE_OAUTH_CLIENT_ID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', CLAUDE_REDIRECT_URI);
    url.searchParams.set('scope', 'org:create_api_key user:profile user:inference');
    url.searchParams.set('code_challenge', pkce.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', pkce.state);

    const awaitingState: OAuthFlowState = {
      provider: 'claude',
      status: 'awaiting-code',
      authorizeUrl: url.toString(),
      message: 'Authorize in your browser, then paste the returned code below.',
    };
    this.emit(awaitingState);
    await this.openBrowser(url.toString());
    return awaitingState;
  }

  private async startCopilotDeviceFlow(customClientId?: string): Promise<OAuthFlowState> {
    const clientId = (customClientId ?? '').trim() || DEFAULT_GITHUB_COPILOT_CLIENT_ID;
    const abortFlag = { aborted: false };
    this.activeAbortFlags.set('copilot', abortFlag);

    try {
      const res = await this.network.request({
        url: 'https://github.com/login/device/code',
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'QuotaCheck',
        },
        body: new URLSearchParams({
          client_id: clientId,
          scope: 'read:user',
        }).toString(),
        timeoutMs: 15_000,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GitHub device code request failed (HTTP ${res.status})`);
      }

      const data = JSON.parse(res.bodyText) as Record<string, unknown>;
      const deviceCode = typeof data.device_code === 'string' ? data.device_code : '';
      const userCode = typeof data.user_code === 'string' ? data.user_code : '';
      const verificationUri =
        typeof data.verification_uri === 'string'
          ? data.verification_uri
          : 'https://github.com/login/device';
      let intervalSec = typeof data.interval === 'number' && data.interval >= 5 ? data.interval : 5;
      const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 900;

      if (!deviceCode || !userCode) {
        throw new Error('GitHub did not return a device code. Check your Client ID.');
      }

      const deviceState: OAuthFlowState = {
        provider: 'copilot',
        status: 'device-code',
        userCode,
        verificationUri,
        message: `Enter code ${userCode} at ${verificationUri}`,
      };
      this.emit(deviceState);
      await this.openBrowser(verificationUri);

      const deadline = Date.now() + expiresInSec * 1000;
      void (async () => {
        try {
          while (!abortFlag.aborted && Date.now() < deadline) {
            await sleep(intervalSec * 1000);
            if (abortFlag.aborted) return;

            const pollRes = await this.network.request({
              url: 'https://github.com/login/oauth/access_token',
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded',
                'User-Agent': 'QuotaCheck',
              },
              body: new URLSearchParams({
                client_id: clientId,
                device_code: deviceCode,
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              }).toString(),
              timeoutMs: 15_000,
            });
            const pollJson = JSON.parse(pollRes.bodyText) as Record<string, unknown>;
            if (typeof pollJson.access_token === 'string' && pollJson.access_token) {
              // Fetch username for display
              let login: string | undefined;
              try {
                const userRes = await this.network.request({
                  url: 'https://api.github.com/user',
                  method: 'GET',
                  headers: {
                    Authorization: `Bearer ${pollJson.access_token}`,
                    Accept: 'application/json',
                    'User-Agent': 'QuotaCheck',
                  },
                  timeoutMs: 10_000,
                });
                if (userRes.status >= 200 && userRes.status < 300) {
                  const userJson = JSON.parse(userRes.bodyText) as Record<string, unknown>;
                  if (typeof userJson.login === 'string') login = userJson.login;
                }
              } catch {
                // optional
              }

              this.vault.setOAuth({
                provider: 'copilot',
                accessToken: pollJson.access_token,
                email: login,
                accountId: login,
                updatedAt: new Date().toISOString(),
              });
              this.activeAbortFlags.delete('copilot');
              this.emit({ provider: 'copilot', status: 'success' });
              this.onCompleted('copilot');
              return;
            }
            if (pollJson.error === 'slow_down') {
              intervalSec += 5;
            } else if (pollJson.error && pollJson.error !== 'authorization_pending') {
              throw new Error(String(pollJson.error_description || pollJson.error));
            }
          }
          if (!abortFlag.aborted) {
            throw new Error('GitHub Device Flow authorization expired');
          }
        } catch (err) {
          this.activeAbortFlags.delete('copilot');
          if (!abortFlag.aborted) {
            this.emit({
              provider: 'copilot',
              status: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
      })();

      return deviceState;
    } catch (err) {
      this.activeAbortFlags.delete('copilot');
      const fail: OAuthFlowState = {
        provider: 'copilot',
        status: 'error',
        message: err instanceof Error ? err.message : String(err),
      };
      this.emit(fail);
      return fail;
    }
  }

  private async startCursorWorkosPoll(): Promise<OAuthFlowState> {
    const pkce = generatePkcePair();
    const uuid = crypto.randomUUID();
    const abortFlag = { aborted: false };
    this.activeAbortFlags.set('cursor', abortFlag);

    const authUrl = `https://www.cursor.com/loginDeepControl?challenge=${encodeURIComponent(pkce.codeChallenge)}&uuid=${encodeURIComponent(uuid)}`;
    const pendingState: OAuthFlowState = {
      provider: 'cursor',
      status: 'pending',
      authorizeUrl: authUrl,
      message: 'Complete Cursor sign-in in your browser…',
    };
    this.emit(pendingState);
    await this.openBrowser(authUrl);

    const deadline = Date.now() + 5 * 60 * 1000;
    void (async () => {
      try {
        while (!abortFlag.aborted && Date.now() < deadline) {
          await sleep(2500);
          if (abortFlag.aborted) return;

          const pollUrl = `https://api2.cursor.sh/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(pkce.codeVerifier)}`;
          const res = await this.network.request({
            url: pollUrl,
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs: 12_000,
          });
          if (res.status === 200 && res.bodyText.trim()) {
            const json = JSON.parse(res.bodyText) as Record<string, unknown>;
            const accessToken =
              typeof json.accessToken === 'string'
                ? json.accessToken
                : typeof json.access_token === 'string'
                  ? json.access_token
                  : '';
            if (accessToken) {
              const payload = decodeJwtPayload(accessToken);
              const sub = typeof payload?.sub === 'string' ? payload.sub : '';
              const userId = sub.split('|').filter(Boolean).pop() ?? '';
              const email = typeof payload?.email === 'string' ? payload.email : undefined;
              const expMs = getJwtExpMs(accessToken);

              this.vault.setOAuth({
                provider: 'cursor',
                accessToken,
                refreshToken: typeof json.refreshToken === 'string' ? json.refreshToken : undefined,
                expiresAt: expMs ? new Date(expMs).toISOString() : undefined,
                email,
                accountId: userId || undefined,
                updatedAt: new Date().toISOString(),
              });
              this.activeAbortFlags.delete('cursor');
              this.emit({ provider: 'cursor', status: 'success' });
              this.onCompleted('cursor');
              return;
            }
          }
        }
        if (!abortFlag.aborted) {
          throw new Error('Cursor sign-in timed out');
        }
      } catch (err) {
        this.activeAbortFlags.delete('cursor');
        if (!abortFlag.aborted) {
          this.emit({
            provider: 'cursor',
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();

    return pendingState;
  }

  private emit(state: OAuthFlowState): void {
    this.flowStates.set(state.provider, state);
    this.onFlowUpdate({ ...state });
  }
}

export async function refreshOpenAIOAuthToken(
  network: UnifiedNetworkClient,
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken: string; idToken?: string }> {
  const res = await network.request({
    url: OPENAI_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: OPENAI_CODEX_CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
    timeoutMs: 20_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}`);
  }
  const json = JSON.parse(res.bodyText) as Record<string, unknown>;
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) throw new Error('Refresh response missing access_token');
  return {
    accessToken,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : refreshToken,
    idToken: typeof json.id_token === 'string' ? json.id_token : undefined,
  };
}

export async function refreshAnthropicOAuthToken(
  network: UnifiedNetworkClient,
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken: string; expiresAt?: string }> {
  const res = await network.request({
    url: CLAUDE_TOKEN_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }),
    timeoutMs: 20_000,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}`);
  }
  const json = JSON.parse(res.bodyText) as Record<string, unknown>;
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) throw new Error('Refresh response missing access_token');
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : undefined;
  return {
    accessToken,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : refreshToken,
    expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
