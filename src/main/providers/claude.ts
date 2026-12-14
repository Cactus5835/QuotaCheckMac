import { authSourceCategory } from '../../shared/i18n';
import type { AccountSummary, QuotaLimit, QuotaSnapshot, QuotaWindow } from '../../shared/types';
import { readLocalClaudeCredential } from '../auth/local-credentials';
import { refreshAnthropicOAuthToken } from '../auth/oauth-flows';
import { classifyTransportError, makeHttpFailure } from '../network';
import type { StoredOAuthCredential } from '../storage/oauth-vault';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const CLAUDE_USER_AGENT = 'claude-code/2.1.0';

export function formatClaudePlanName(raw?: string, rateLimitTier?: string): string | undefined {
  if (rateLimitTier && rateLimitTier.toLowerCase().includes('max_20x')) {
    return 'Ultra';
  }
  if (!raw || !raw.trim()) return undefined;
  let cleaned = raw.trim();
  if (cleaned.toLowerCase().startsWith('claude_')) {
    cleaned = cleaned.slice('claude_'.length);
  }
  if (!cleaned) return undefined;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

function parseDateIso(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function parseLegacyWindow(obj: unknown, defaultWindowSeconds?: number): QuotaWindow | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const dict = obj as Record<string, unknown>;
  const raw = typeof dict.utilization === 'number' ? dict.utilization : 0;
  const usedPercent = Math.max(0, Math.min(100, raw));
  return {
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
    resetsAt: parseDateIso(dict.resets_at),
    windowSeconds: defaultWindowSeconds,
  };
}

export function parseClaudeProfile(root: Record<string, unknown>): {
  planName?: string;
  email?: string;
} {
  const account = (root.account as Record<string, unknown> | undefined) ?? {};
  const org = (root.organization as Record<string, unknown> | undefined) ?? {};
  const tier = typeof org.rate_limit_tier === 'string' ? org.rate_limit_tier : undefined;
  let orgType = typeof org.organization_type === 'string' ? org.organization_type : undefined;
  if (!orgType) {
    if (account.has_claude_max === true) orgType = 'max';
    else if (account.has_claude_pro === true) orgType = 'pro';
  }
  return {
    planName: formatClaudePlanName(orgType, tier),
    email:
      typeof account.email === 'string' && account.email.trim() ? account.email.trim() : undefined,
  };
}

export function parseClaudeResponse(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot {
  let genericSession: QuotaLimit | undefined;
  let genericWeekly: QuotaLimit | undefined;
  const modelLimits: QuotaLimit[] = [];

  if (Array.isArray(root.limits)) {
    for (const row of root.limits) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const kind = typeof r.kind === 'string' ? r.kind : '';
      const percent = typeof r.percent === 'number' ? r.percent : undefined;
      if (!kind || percent === undefined || !Number.isFinite(percent)) continue;
      const usedPercent = Math.max(0, Math.min(100, percent));
      const window: QuotaWindow = {
        usedPercent,
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetsAt: parseDateIso(r.resets_at),
        windowSeconds: kind === 'session' ? 5 * 3600 : 7 * 86400,
      };
      const isActive = typeof r.is_active === 'boolean' ? r.is_active : undefined;

      if (kind === 'session') {
        genericSession = {
          id: 'five-hour',
          kind: 'fiveHour',
          displayName: 'Current session',
          window,
          isActive,
        };
      } else if (kind === 'weekly_all') {
        genericWeekly = {
          id: 'weekly',
          kind: 'weekly',
          displayName: 'All models',
          window,
          isActive,
        };
      } else if (kind === 'weekly_scoped') {
        const scope = (r.scope as Record<string, unknown> | undefined) ?? {};
        const model = scope.model as Record<string, unknown> | undefined;
        const surface = scope.surface as Record<string, unknown> | undefined;
        const name =
          (typeof model?.display_name === 'string' && model.display_name.trim()) ||
          (typeof surface?.display_name === 'string' && surface.display_name.trim()) ||
          (typeof surface?.name === 'string' && surface.name.trim()) ||
          (typeof scope.surface === 'string' && scope.surface.trim()) ||
          '';
        if (!name) continue;
        const rawId =
          (typeof model?.id === 'string' && model.id.trim()) ||
          (typeof surface?.id === 'string' && surface.id.trim()) ||
          name.toLowerCase().replace(/\s+/g, '-');
        const id = `model:${rawId.toLowerCase()}`;
        const nextLimit: QuotaLimit = {
          id,
          kind: 'modelWeekly',
          displayName: name,
          window,
          isActive,
        };
        const existingIdx = modelLimits.findIndex((m) => m.id === id);
        if (existingIdx >= 0) modelLimits[existingIdx] = nextLimit;
        else modelLimits.push(nextLimit);
      }
    }
  }

  const legacySessionWin = parseLegacyWindow(root.five_hour, 5 * 3600);
  const legacyWeeklyWin = parseLegacyWindow(root.seven_day, 7 * 86400);

  const mergeLimit = (
    preferred: QuotaLimit | undefined,
    fallbackWin: QuotaWindow | undefined,
    id: string,
    kind: 'fiveHour' | 'weekly',
    displayName: string,
  ): QuotaLimit | undefined => {
    if (preferred) {
      return {
        ...preferred,
        window: {
          ...preferred.window,
          resetsAt: preferred.window.resetsAt ?? fallbackWin?.resetsAt,
          windowSeconds: preferred.window.windowSeconds ?? fallbackWin?.windowSeconds,
        },
      };
    }
    if (!fallbackWin) return undefined;
    return { id, kind, displayName, window: fallbackWin };
  };

  const session = mergeLimit(
    genericSession,
    legacySessionWin,
    'five-hour',
    'fiveHour',
    'Current session',
  );
  const weekly = mergeLimit(genericWeekly, legacyWeeklyWin, 'weekly', 'weekly', 'All models');

  const appendLegacyModel = (name: string, win: QuotaWindow | undefined) => {
    if (!win) return;
    const idx = modelLimits.findIndex((m) =>
      m.displayName.toLowerCase().includes(name.toLowerCase()),
    );
    if (idx >= 0) {
      if (!modelLimits[idx].window.resetsAt && win.resetsAt) {
        modelLimits[idx] = {
          ...modelLimits[idx],
          window: { ...modelLimits[idx].window, resetsAt: win.resetsAt },
        };
      }
      return;
    }
    modelLimits.push({
      id: `model:${name.toLowerCase()}`,
      kind: 'modelWeekly',
      displayName: name,
      window: win,
    });
  };

  appendLegacyModel('Opus', parseLegacyWindow(root.seven_day_opus, 7 * 86400));
  appendLegacyModel('Sonnet', parseLegacyWindow(root.seven_day_sonnet, 7 * 86400));

  return {
    provider: 'claude',
    primaryLimit: session ?? weekly,
    secondaryLimit: session ? weekly : undefined,
    auxiliaryLimits: [],
    modelLimits,
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

async function ensureFreshVaultClaudeToken(
  ctx: ProviderContext,
  cred: StoredOAuthCredential,
  nowMs: number,
): Promise<StoredOAuthCredential> {
  const expMs = cred.expiresAt ? Date.parse(cred.expiresAt) : NaN;
  const expired = Number.isFinite(expMs) && expMs <= nowMs + 60_000;
  if (!expired || !cred.refreshToken) {
    return cred;
  }
  // Safe: this refresh_token belongs exclusively to QuotaCheck's own OAuth session,
  // completely independent of local Claude Code CLI / Desktop!
  const refreshed = await refreshAnthropicOAuthToken(ctx.network, cred.refreshToken);
  const updated: StoredOAuthCredential = {
    ...cred,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    expiresAt: refreshed.expiresAt ?? cred.expiresAt,
    updatedAt: new Date(nowMs).toISOString(),
  };
  ctx.vault.setOAuth(updated);
  return updated;
}

/**
 * Fetches Claude quota + profile using the UNIFIED global network client.
 */
async function fetchClaudeHttp(
  ctx: ProviderContext,
  accessToken: string,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'anthropic-beta': 'oauth-2025-04-20',
    Accept: 'application/json',
    'User-Agent': CLAUDE_USER_AGENT,
  };

  try {
    const res = await ctx.network.request({
      url: CLAUDE_USAGE_URL,
      method: 'GET',
      headers,
      timeoutMs: 30_000,
    });
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        failure: makeHttpFailure(res.status, res.bodyText),
        account: baseAccount,
      };
    }
    const json = JSON.parse(res.bodyText) as Record<string, unknown>;
    let snapshot = parseClaudeResponse(json, nowMs);

    // Best-effort profile lookup for accurate plan name (Pro / Max / Ultra) and email
    let profilePlan = baseAccount.planType;
    let profileEmail = baseAccount.email;
    try {
      const profileRes = await ctx.network.request({
        url: CLAUDE_PROFILE_URL,
        method: 'GET',
        headers,
        timeoutMs: 15_000,
      });
      if (profileRes.status >= 200 && profileRes.status < 300) {
        const profile = parseClaudeProfile(
          JSON.parse(profileRes.bodyText) as Record<string, unknown>,
        );
        if (profile.planName) profilePlan = profile.planName;
        if (profile.email && !profileEmail) profileEmail = profile.email;
      }
    } catch {
      // Profile enrichment is non-fatal
    }

    snapshot = preserveFutureResetDates(
      { ...snapshot, planType: profilePlan },
      ctx.previousSnapshot,
      nowMs,
    );
    const account: AccountSummary = {
      ...baseAccount,
      email: profileEmail,
      planType: profilePlan,
    };
    const accountKey = account.accountId || account.email || 'claude-primary';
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

export const claudeProvider: ProviderAdapter = {
  id: 'claude',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = readLocalClaudeCredential({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
    });
    const oauth = ctx.vault.getOAuth('claude');
    return {
      localDetected: Boolean(local),
      localSourceDetail: local?.sourceDetail,
      oauthConfigured: Boolean(oauth),
      oauthEmail: oauth?.email,
      manualKeyConfigured: false,
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const local = readLocalClaudeCredential({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
      nowMs,
    });
    const oauth = ctx.vault.getOAuth('claude');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local),
      hasAppAuth: Boolean(oauth),
      tryLocal: async () => {
        if (!local) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'Claude local credentials not found' },
          };
        }
        const baseAccount: AccountSummary = {
          email: local.email,
          accountId: local.accountUuid,
          planType: formatClaudePlanName(local.subscriptionType),
          source: local.source,
          sourceCategory: authSourceCategory(local.source),
          sourceDetail: local.sourceDetail,
        };
        if (local.expired) {
          // NEVER refresh local CLI token (single-use refresh token would log CLI out).
          // In 'auto' mode, returning credentialsExpired lets executeWithAuthPriority seamlessly fall back to in-app OAuth!
          return {
            ok: false,
            failure: {
              code: 'credentialsExpired',
              authFailure: true,
              message: 'Local Claude token expired — run `claude` in terminal or sign in via OAuth',
            },
            account: baseAccount,
          };
        }
        return fetchClaudeHttp(ctx, local.accessToken, baseAccount, nowMs);
      },
      tryAppAuth: async () => {
        if (!oauth) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'Claude OAuth not configured' },
          };
        }
        const baseAccount: AccountSummary = {
          email: oauth.email,
          accountId: oauth.accountId,
          planType: oauth.planType,
          source: 'oauth',
          sourceCategory: 'oauth',
          sourceDetail: 'QuotaCheck OAuth',
        };
        try {
          const fresh = await ensureFreshVaultClaudeToken(ctx, oauth, nowMs);
          return await fetchClaudeHttp(ctx, fresh.accessToken, baseAccount, nowMs);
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
      },
    });
  },
};
