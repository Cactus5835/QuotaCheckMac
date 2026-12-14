import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { authSourceCategory } from '../../shared/i18n';
import type {
  AccountSummary,
  QuotaLimit,
  QuotaLimitKind,
  QuotaSnapshot,
  QuotaWindow,
} from '../../shared/types';
import { decodeJwtPayload, isJwtExpired } from '../auth/jwt';
import {
  findExecutable,
  readLocalCodexCredential,
  type LocalCodexCredential,
} from '../auth/local-credentials';
import { refreshOpenAIOAuthToken } from '../auth/oauth-flows';
import { classifyTransportError, makeHttpFailure, type UnifiedNetworkClient } from '../network';
import { atomicWriteFile } from '../storage/atomic-fs';
import type { StoredOAuthCredential } from '../storage/oauth-vault';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const inFlightRefreshes = new Map<string, Promise<string>>();

export function formatCodexPlanName(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'free') return 'Free';
  if (lower === 'go') return 'Go';
  if (lower === 'plus') return 'Plus';
  if (lower === 'pro' || lower === 'prolite' || lower === 'promax') return 'Pro';
  if (
    lower === 'team' ||
    lower === 'self_serve_business_usage_based' ||
    lower === 'self_serve_business_prolite'
  ) {
    return 'Business';
  }
  if (
    lower === 'business' ||
    lower === 'enterprise' ||
    lower === 'hc' ||
    lower === 'ent26' ||
    lower === 'enterprise_cbp_usage_based' ||
    lower === 'enterprise_cbp_automation'
  ) {
    return 'Enterprise';
  }
  if (lower === 'edu' || lower === 'education' || lower === 'edu_plus' || lower === 'edu_pro') {
    return 'Edu';
  }
  if (lower === 'sci' || lower === 'sci_plus') return 'Academic';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function classifyCodexWindowKind(
  windowSeconds?: number,
  fallback: QuotaLimitKind = 'unknown',
): QuotaLimitKind {
  if (windowSeconds === 5 * 3600) return 'fiveHour';
  if (windowSeconds === 7 * 86400) return 'weekly';
  return fallback;
}

function parseCodexWindow(dict: unknown, nowMs: number): QuotaWindow | undefined {
  if (!dict || typeof dict !== 'object') return undefined;
  const obj = dict as Record<string, unknown>;
  const usedRaw = typeof obj.used_percent === 'number' ? obj.used_percent : 0;
  const usedPercent = Math.max(0, Math.min(100, usedRaw));
  let resetsAt: string | undefined;
  if (typeof obj.reset_at === 'number' && Number.isFinite(obj.reset_at)) {
    const ms = obj.reset_at > 1e12 ? obj.reset_at : obj.reset_at * 1000;
    resetsAt = new Date(ms).toISOString();
  } else if (
    typeof obj.reset_after_seconds === 'number' &&
    Number.isFinite(obj.reset_after_seconds)
  ) {
    resetsAt = new Date(nowMs + obj.reset_after_seconds * 1000).toISOString();
  }
  const windowSeconds =
    typeof obj.limit_window_seconds === 'number' && Number.isFinite(obj.limit_window_seconds)
      ? Math.round(obj.limit_window_seconds)
      : undefined;

  return {
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    resetsAt,
    windowSeconds,
  };
}

export function parseCodexResponse(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): {
  snapshot: QuotaSnapshot;
  email?: string;
  accountId?: string;
  planType?: string;
} {
  const planType = formatCodexPlanName(
    typeof root.plan_type === 'string' ? root.plan_type : undefined,
  );
  const rate = (root.rate_limit as Record<string, unknown> | undefined) ?? {};
  const primaryWin = parseCodexWindow(rate.primary_window, nowMs);
  const secondaryWin = parseCodexWindow(rate.secondary_window, nowMs);

  const makeLimit = (
    win: QuotaWindow | undefined,
    fallbackKind: QuotaLimitKind,
  ): QuotaLimit | undefined => {
    if (!win) return undefined;
    const kind = classifyCodexWindowKind(win.windowSeconds, fallbackKind);
    return {
      id:
        kind === 'fiveHour'
          ? 'five-hour'
          : kind === 'weekly'
            ? 'weekly'
            : `codex-${win.windowSeconds ?? 'primary'}`,
      kind,
      displayName: kind === 'fiveHour' ? '5HOUR' : kind === 'weekly' ? 'WEEKLY' : 'CURRENT',
      window: win,
    };
  };

  const primaryLimit = makeLimit(primaryWin, 'fiveHour');
  const secondaryLimit = makeLimit(secondaryWin, 'weekly');

  return {
    snapshot: {
      provider: 'codex',
      primaryLimit: primaryLimit ?? secondaryLimit,
      secondaryLimit: primaryLimit ? secondaryLimit : undefined,
      auxiliaryLimits: [],
      modelLimits: [],
      planType,
      fetchedAt: new Date(nowMs).toISOString(),
    },
    email: typeof root.email === 'string' && root.email.trim() ? root.email.trim() : undefined,
    accountId:
      typeof root.account_id === 'string' && root.account_id.trim()
        ? root.account_id.trim()
        : undefined,
    planType,
  };
}

/**
 * Fallback reader via `codex app-server` JSON-RPC (inspired by quotaflow.py)
 * when `~/.codex/auth.json` is unavailable or unreadable directly.
 */
async function fetchViaCodexAppServer(
  cliPath: string,
  env: NodeJS.ProcessEnv,
  nowMs = Date.now(),
): Promise<QuotaSnapshot | undefined> {
  return new Promise((resolve) => {
    const child = spawn(cliPath, ['app-server'], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let settled = false;
    let buffer = '';

    const finish = (val?: QuotaSnapshot) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(undefined), 15_000);
    const send = (msg: unknown) => {
      try {
        child.stdin?.write(`${JSON.stringify(msg)}\n`);
      } catch {
        finish(undefined);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as Record<string, unknown>;
          if (msg.id === 1) {
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/rateLimits/read' });
          } else if (msg.id === 2) {
            const result = msg.result as Record<string, unknown> | undefined;
            if (!result) return finish(undefined);
            const groups = (result.rateLimitsByLimitId as
              Record<string, Record<string, unknown>> | undefined) ?? {
              codex: (result.rateLimits as Record<string, unknown>) ?? {},
            };
            const codexGroup = groups.codex ?? Object.values(groups)[0];
            if (!codexGroup) return finish(undefined);

            const convertSlot = (
              slot: unknown,
              fallbackKind: QuotaLimitKind,
            ): QuotaLimit | undefined => {
              if (!slot || typeof slot !== 'object') return undefined;
              const s = slot as Record<string, unknown>;
              if (typeof s.usedPercent !== 'number') return undefined;
              const mins =
                typeof s.windowDurationMins === 'number' ? s.windowDurationMins : undefined;
              const windowSeconds = mins ? Math.round(mins * 60) : undefined;
              const kind = classifyCodexWindowKind(windowSeconds, fallbackKind);
              let resetsAt: string | undefined;
              if (typeof s.resetsAt === 'number') {
                resetsAt = new Date(
                  s.resetsAt > 1e12 ? s.resetsAt : s.resetsAt * 1000,
                ).toISOString();
              } else if (typeof s.resetsAt === 'string') {
                resetsAt = s.resetsAt;
              }
              const usedPercent = Math.max(0, Math.min(100, s.usedPercent));
              return {
                id: kind === 'fiveHour' ? 'five-hour' : kind === 'weekly' ? 'weekly' : 'codex-slot',
                kind,
                displayName:
                  kind === 'fiveHour' ? '5HOUR' : kind === 'weekly' ? 'WEEKLY' : 'CURRENT',
                window: {
                  usedPercent,
                  remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
                  resetsAt,
                  windowSeconds,
                },
              };
            };

            const primaryLimit = convertSlot(codexGroup.primary, 'fiveHour');
            const secondaryLimit = convertSlot(codexGroup.secondary, 'weekly');
            if (!primaryLimit && !secondaryLimit) return finish(undefined);
            return finish({
              provider: 'codex',
              primaryLimit: primaryLimit ?? secondaryLimit,
              secondaryLimit: primaryLimit ? secondaryLimit : undefined,
              auxiliaryLimits: [],
              modelLimits: [],
              fetchedAt: new Date(nowMs).toISOString(),
            });
          }
        } catch {
          // skip partial/non-JSON line
        }
      }
    });

    child.on('error', () => finish(undefined));
    child.on('exit', () => finish(undefined));

    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'quotacheck', version: '1.0.0', title: 'QuotaCheck' } },
    });
  });
}

/**
 * 3-layer safe local Codex token refresh (dedupe, re-read disk before refresh, compare bytes before writeback).
 */
async function ensureFreshLocalCodexToken(
  network: UnifiedNetworkClient,
  cred: LocalCodexCredential,
  nowMs: number,
): Promise<string> {
  if (cred.isPersonalAccessToken || !isJwtExpired(cred.accessToken, 300, nowMs)) {
    return cred.accessToken;
  }
  if (!cred.refreshToken) return cred.accessToken;

  const key = `local:${cred.filePath}`;
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      // Layer 2: re-read disk in case `codex` CLI rotated token already
      const originalBytes = fs.readFileSync(cred.filePath, 'utf8');
      const diskRoot = JSON.parse(originalBytes) as Record<string, unknown>;
      const diskTokens = (diskRoot.tokens as Record<string, unknown> | undefined) ?? {};
      const diskAccess = typeof diskTokens.access_token === 'string' ? diskTokens.access_token : '';
      const diskRefresh =
        typeof diskTokens.refresh_token === 'string'
          ? diskTokens.refresh_token
          : cred.refreshToken!;

      if (diskAccess && !isJwtExpired(diskAccess, 300, nowMs)) {
        return diskAccess;
      }

      const refreshed = await refreshOpenAIOAuthToken(network, diskRefresh);

      // Layer 3: verify file unchanged before atomic writeback
      try {
        const currentBytes = fs.readFileSync(cred.filePath, 'utf8');
        if (currentBytes === originalBytes) {
          diskTokens.access_token = refreshed.accessToken;
          diskTokens.refresh_token = refreshed.refreshToken;
          if (refreshed.idToken) diskTokens.id_token = refreshed.idToken;
          diskRoot.tokens = diskTokens;
          diskRoot.last_refresh = new Date().toISOString();
          atomicWriteFile(cred.filePath, `${JSON.stringify(diskRoot, null, 2)}\n`, 0o600);
        }
      } catch {
        // Still return fresh token for current session even if writeback failed
      }

      return refreshed.accessToken;
    } finally {
      inFlightRefreshes.delete(key);
    }
  })();

  inFlightRefreshes.set(key, task);
  return task;
}

async function ensureFreshVaultCodexToken(
  ctx: ProviderContext,
  cred: StoredOAuthCredential,
  nowMs: number,
): Promise<StoredOAuthCredential> {
  if (!isJwtExpired(cred.accessToken, 300, nowMs) || !cred.refreshToken) {
    return cred;
  }
  const refreshed = await refreshOpenAIOAuthToken(ctx.network, cred.refreshToken);
  const claims = decodeJwtPayload(refreshed.idToken ?? refreshed.accessToken);
  const updated: StoredOAuthCredential = {
    ...cred,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    idToken: refreshed.idToken ?? cred.idToken,
    email: (typeof claims?.email === 'string' ? claims.email : undefined) ?? cred.email,
    updatedAt: new Date(nowMs).toISOString(),
  };
  ctx.vault.setOAuth(updated);
  return updated;
}

async function fetchCodexUsageHttp(
  ctx: ProviderContext,
  accessToken: string,
  accountId: string | undefined,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'codex-cli',
  };
  if (accountId) {
    headers['ChatGPT-Account-Id'] = accountId;
  }

  try {
    const res = await ctx.network.request({
      url: CODEX_USAGE_URL,
      method: 'GET',
      headers,
      timeoutMs: 20_000,
    });
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        failure: makeHttpFailure(res.status, res.bodyText),
        account: baseAccount,
      };
    }
    const json = JSON.parse(res.bodyText) as Record<string, unknown>;
    const parsed = parseCodexResponse(json, nowMs);
    const snapshot = preserveFutureResetDates(parsed.snapshot, ctx.previousSnapshot, nowMs);
    const account: AccountSummary = {
      ...baseAccount,
      email: parsed.email ?? baseAccount.email,
      accountId: parsed.accountId ?? baseAccount.accountId,
      planType: parsed.planType ?? baseAccount.planType,
    };
    const accountKey = account.accountId || account.email || 'codex-primary';
    return { ok: true, snapshot, account, accountKey };
  } catch (err) {
    return {
      ok: false,
      failure: {
        code: 'network',
        networkKind: classifyTransportError(err),
        message: err instanceof Error ? err.message : String(err),
      },
      account: baseAccount,
    };
  }
}

export const codexProvider: ProviderAdapter = {
  id: 'codex',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = readLocalCodexCredential(ctx.envOptions);
    const cli = findExecutable('codex', ctx.envOptions?.env);
    const oauth = ctx.vault.getOAuth('codex');
    const manual = ctx.vault.getManual('codex');
    return {
      localDetected: Boolean(local || cli),
      localSourceDetail: local?.sourceDetail ?? (cli ? 'codex CLI' : undefined),
      oauthConfigured: Boolean(oauth),
      oauthEmail: oauth?.email,
      manualKeyConfigured: Boolean(manual),
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const local = readLocalCodexCredential(ctx.envOptions);
    const cliPath = findExecutable('codex', ctx.envOptions?.env);
    const oauth = ctx.vault.getOAuth('codex');
    const manual = ctx.vault.getManual('codex');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local || cliPath),
      hasAppAuth: Boolean(oauth || manual),
      tryLocal: async () => {
        if (local) {
          const baseAccount: AccountSummary = {
            email: local.email,
            accountId: local.accountId,
            planType: formatCodexPlanName(local.planType),
            source: local.source,
            sourceCategory: authSourceCategory(local.source),
            sourceDetail: local.sourceDetail,
          };
          try {
            const token = await ensureFreshLocalCodexToken(ctx.network, local, nowMs);
            return await fetchCodexUsageHttp(
              ctx,
              token,
              local.isPersonalAccessToken ? undefined : local.accountId,
              baseAccount,
              nowMs,
            );
          } catch (err) {
            return {
              ok: false,
              failure: {
                code: 'tokenRefreshFailed',
                authFailure: true,
                message: err instanceof Error ? err.message : String(err),
              },
              account: baseAccount,
            };
          }
        }
        if (cliPath) {
          const env = ctx.envOptions?.env ?? process.env;
          const cliSnap = await fetchViaCodexAppServer(cliPath, env, nowMs);
          if (cliSnap) {
            const snapshot = preserveFutureResetDates(cliSnap, ctx.previousSnapshot, nowMs);
            return {
              ok: true,
              snapshot,
              account: {
                source: 'local-cli',
                sourceCategory: 'local',
                sourceDetail: 'codex app-server',
              },
              accountKey: 'codex-cli',
            };
          }
          return {
            ok: false,
            failure: {
              code: 'credentialsExpired',
              authFailure: true,
              message: 'Codex CLI not signed in',
            },
          };
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'Codex local credential missing' },
        };
      },
      tryAppAuth: async () => {
        if (oauth) {
          const baseAccount: AccountSummary = {
            email: oauth.email,
            accountId: oauth.accountId,
            planType: formatCodexPlanName(oauth.planType),
            source: 'oauth',
            sourceCategory: 'oauth',
            sourceDetail: 'QuotaCheck OAuth',
          };
          try {
            const fresh = await ensureFreshVaultCodexToken(ctx, oauth, nowMs);
            return await fetchCodexUsageHttp(
              ctx,
              fresh.accessToken,
              fresh.accountId,
              baseAccount,
              nowMs,
            );
          } catch (err) {
            return {
              ok: false,
              failure: {
                code: 'tokenRefreshFailed',
                authFailure: true,
                message: err instanceof Error ? err.message : String(err),
              },
              account: baseAccount,
            };
          }
        }
        if (manual) {
          const baseAccount: AccountSummary = {
            source: 'manual-key',
            sourceCategory: 'manual',
            sourceDetail: 'PAT',
          };
          return fetchCodexUsageHttp(ctx, manual.value, undefined, baseAccount, nowMs);
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'Codex OAuth not configured' },
        };
      },
    });
  },
};
