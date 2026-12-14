import { execFile } from 'node:child_process';
import { authSourceCategory } from '../../shared/i18n';
import type { AccountSummary, QuotaLimit, QuotaSnapshot } from '../../shared/types';
import { readLocalCopilotCredential } from '../auth/local-credentials';
import { classifyTransportError, makeHttpFailure } from '../network';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2026-03-10';

function safeNum(v: unknown): number | undefined {
  if (typeof v === 'boolean') return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function parseCopilotResetIso(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const normalized = raw.trim().length === 10 ? `${raw.trim()}T00:00:00Z` : raw.trim();
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Parses `GET /copilot_internal/user` response (matching quotaflow.py's `snapshots()`).
 */
export function parseCopilotUserResponse(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): { snapshot?: QuotaSnapshot; planType?: string; login?: string } {
  const resetsAt = parseCopilotResetIso(root.quota_reset_date_utc ?? root.quota_reset_date);
  const snapshots = (root.quota_snapshots as Record<string, unknown> | undefined) ?? {};
  const rawPlan = typeof root.copilot_plan === 'string' ? root.copilot_plan : undefined;
  const planType = rawPlan
    ? rawPlan
        .split(/[_\-\s]+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ')
    : undefined;
  const login = typeof root.login === 'string' ? root.login : undefined;

  const definitions: Array<{ key: string; id: string; label: string }> = [
    { key: 'premium_interactions', id: 'copilot-premium', label: 'PREMIUM' },
    { key: 'chat', id: 'copilot-chat', label: 'CHAT' },
    { key: 'completions', id: 'copilot-completions', label: 'COMPLETIONS' },
  ];

  const limits: QuotaLimit[] = [];
  let hasUnlimitedAny = false;

  for (const def of definitions) {
    const q = snapshots[def.key] as Record<string, unknown> | undefined;
    if (!q || typeof q !== 'object') continue;
    if (q.unlimited === true) {
      hasUnlimitedAny = true;
      continue;
    }
    if (q.has_quota === false) continue;

    const remaining = safeNum(q.remaining);
    const total = safeNum(q.entitlement);
    const pctRemaining = safeNum(q.percent_remaining);

    if (total === 0 || (remaining === undefined && pctRemaining === undefined)) continue;

    let remPct: number;
    if (pctRemaining !== undefined && pctRemaining >= 0 && pctRemaining <= 100) {
      remPct = pctRemaining;
    } else if (remaining !== undefined && total !== undefined && total > 0) {
      remPct = Math.max(0, Math.min(100, (remaining / total) * 100));
    } else {
      continue;
    }

    limits.push({
      id: def.id,
      kind: 'monthly',
      displayName: def.label,
      window: {
        usedPercent: Math.max(0, Math.min(100, 100 - remPct)),
        remainingPercent: remPct,
        resetsAt,
        windowSeconds: 30 * 86_400,
        count: remaining,
        total,
      },
    });
  }

  if (limits.length === 0 && !hasUnlimitedAny) {
    return { planType, login };
  }

  return {
    snapshot: {
      provider: 'copilot',
      primaryLimit: limits[0],
      secondaryLimit: limits[1],
      auxiliaryLimits: limits.slice(2),
      modelLimits: [],
      isUnlimited: limits.length === 0 && hasUnlimitedAny ? true : undefined,
      planType,
      fetchedAt: new Date(nowMs).toISOString(),
    },
    planType,
    login,
  };
}

/**
 * Fallback parser for `GET /users/{user}/settings/billing/ai_credit/usage` (from quotaflow.py).
 */
export function parseCopilotBillingCredits(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const items = Array.isArray(root.usageItems)
    ? (root.usageItems as Array<Record<string, unknown>>)
    : [];
  const credits: number[] = [];
  for (const item of items) {
    const product = String(item.product ?? '').toLowerCase();
    if (!product.includes('copilot') || item.unitType !== 'ai-credits') continue;
    const qty = safeNum(item.grossQuantity);
    if (qty === undefined) return undefined;
    credits.push(qty);
  }
  if (credits.length === 0) return undefined;

  const usedTotal = Math.round(credits.reduce((a, b) => a + b, 0) * 1000) / 1000;
  const now = new Date(nowMs);
  const nextMonthReset = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0),
  );

  return {
    provider: 'copilot',
    primaryLimit: {
      id: 'copilot-ai-credits',
      kind: 'monthly',
      displayName: 'AI CREDITS',
      window: {
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: nextMonthReset.toISOString(),
        windowSeconds: 30 * 86_400,
        usedCount: usedTotal,
      },
    },
    auxiliaryLimits: [],
    modelLimits: [],
    planType: 'Copilot',
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function runGhApi(
  ghPath: string,
  apiPath: string,
  env: NodeJS.ProcessEnv,
): Promise<
  { ok: true; json: Record<string, unknown> } | { ok: false; status?: number; message: string }
> {
  return new Promise((resolve) => {
    execFile(
      ghPath,
      [
        'api',
        '--hostname',
        'github.com',
        apiPath,
        '-H',
        `X-GitHub-Api-Version: ${GITHUB_API_VERSION}`,
      ],
      { env, timeout: 18_000 },
      (err, stdout, stderr) => {
        if (err) {
          const text = `${stderr || ''} ${err.message || ''}`;
          const status = text.includes('401')
            ? 401
            : text.includes('403')
              ? 403
              : text.includes('429')
                ? 429
                : undefined;
          return resolve({ ok: false, status, message: text.trim() || 'gh api failed' });
        }
        try {
          const json = JSON.parse(stdout) as Record<string, unknown>;
          resolve({ ok: true, json });
        } catch {
          resolve({ ok: false, message: 'Failed to decode gh api output' });
        }
      },
    );
  });
}

async function fetchCopilotViaToken(
  ctx: ProviderContext,
  token: string,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': 'QuotaCheck',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  };

  try {
    // 1. Primary endpoint: /copilot_internal/user
    const primaryRes = await ctx.network.request({
      url: `${GITHUB_API_BASE}/copilot_internal/user`,
      method: 'GET',
      headers,
      timeoutMs: 15_000,
    });

    if (primaryRes.status >= 200 && primaryRes.status < 300) {
      const json = JSON.parse(primaryRes.bodyText) as Record<string, unknown>;
      const parsed = parseCopilotUserResponse(json, nowMs);
      if (parsed.snapshot) {
        const snapshot = preserveFutureResetDates(parsed.snapshot, ctx.previousSnapshot, nowMs);
        const login = parsed.login ?? baseAccount.email;
        return {
          ok: true,
          snapshot,
          account: {
            ...baseAccount,
            email: login,
            accountId: login,
            planType: parsed.planType ?? baseAccount.planType,
          },
          accountKey: login || 'copilot-primary',
        };
      }
    } else if (primaryRes.status === 401 || primaryRes.status === 429) {
      return {
        ok: false,
        failure: makeHttpFailure(primaryRes.status, primaryRes.bodyText),
        account: baseAccount,
      };
    }

    // 2. Fallback: /user + /users/{user}/settings/billing/ai_credit/usage
    const userRes = await ctx.network.request({
      url: `${GITHUB_API_BASE}/user`,
      method: 'GET',
      headers,
      timeoutMs: 15_000,
    });
    if (userRes.status < 200 || userRes.status >= 300) {
      return {
        ok: false,
        failure: makeHttpFailure(userRes.status, userRes.bodyText),
        account: baseAccount,
      };
    }
    const userJson = JSON.parse(userRes.bodyText) as Record<string, unknown>;
    const login = typeof userJson.login === 'string' ? userJson.login : '';
    if (!login) {
      return {
        ok: false,
        failure: { code: 'decode', message: 'GitHub user login missing' },
        account: baseAccount,
      };
    }

    const now = new Date(nowMs);
    const billingUrl = `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/settings/billing/ai_credit/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`;
    const billingRes = await ctx.network.request({
      url: billingUrl,
      method: 'GET',
      headers,
      timeoutMs: 15_000,
    });
    if (billingRes.status < 200 || billingRes.status >= 300) {
      return {
        ok: false,
        failure: makeHttpFailure(billingRes.status, billingRes.bodyText),
        account: baseAccount,
      };
    }
    const billingJson = JSON.parse(billingRes.bodyText) as Record<string, unknown>;
    const fallbackSnap = parseCopilotBillingCredits(billingJson, nowMs);
    if (!fallbackSnap) {
      return {
        ok: false,
        failure: {
          code: 'decode',
          message:
            'No Copilot quota snapshots or monthly AI credit usage available for this account',
        },
        account: { ...baseAccount, email: login, accountId: login },
      };
    }
    return {
      ok: true,
      snapshot: preserveFutureResetDates(fallbackSnap, ctx.previousSnapshot, nowMs),
      account: { ...baseAccount, email: login, accountId: login, planType: 'Copilot' },
      accountKey: login,
    };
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

async function fetchCopilotViaGhCli(
  ctx: ProviderContext,
  ghPath: string,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  const env = ctx.envOptions?.env ?? process.env;

  const primary = await runGhApi(ghPath, 'copilot_internal/user', env);
  if (primary.ok) {
    const parsed = parseCopilotUserResponse(primary.json, nowMs);
    if (parsed.snapshot) {
      const login = parsed.login ?? baseAccount.email;
      return {
        ok: true,
        snapshot: preserveFutureResetDates(parsed.snapshot, ctx.previousSnapshot, nowMs),
        account: {
          ...baseAccount,
          email: login,
          accountId: login,
          planType: parsed.planType,
        },
        accountKey: login || 'copilot-gh',
      };
    }
  } else if (primary.status === 429) {
    return {
      ok: false,
      failure: {
        code: 'http',
        httpStatus: 429,
        rateLimited: true,
        message: 'HTTP 429 rate limited',
      },
      account: baseAccount,
    };
  }

  // Fallback to billing credits via gh CLI
  const userCall = await runGhApi(ghPath, 'user', env);
  if (!userCall.ok) {
    const lower = userCall.message.toLowerCase();
    const isNetworkErr =
      lower.includes('dial tcp') ||
      lower.includes('no such host') ||
      lower.includes('connection refused') ||
      lower.includes('timed out') ||
      lower.includes('network is unreachable');
    if (isNetworkErr) {
      return {
        ok: false,
        failure: {
          code: 'network',
          networkKind: classifyTransportError(userCall.message),
          message: userCall.message,
        },
        account: baseAccount,
      };
    }
    const isAuthErr =
      userCall.status === 401 ||
      userCall.status === 403 ||
      lower.includes('gh auth login') ||
      lower.includes('not logged') ||
      lower.includes('authentication') ||
      lower.includes('no oauth token') ||
      lower.includes('permission') ||
      lower.includes('token');
    return {
      ok: false,
      failure: {
        code: isAuthErr ? 'signedOut' : 'transport',
        httpStatus: userCall.status,
        authFailure: isAuthErr,
        message: userCall.message,
      },
      account: baseAccount,
    };
  }

  const login = typeof userCall.json.login === 'string' ? userCall.json.login : '';
  const now = new Date(nowMs);
  const billingCall = await runGhApi(
    ghPath,
    `users/${encodeURIComponent(login)}/settings/billing/ai_credit/usage?year=${now.getUTCFullYear()}&month=${now.getUTCMonth() + 1}`,
    env,
  );
  if (billingCall.ok) {
    const snap = parseCopilotBillingCredits(billingCall.json, nowMs);
    if (snap) {
      return {
        ok: true,
        snapshot: preserveFutureResetDates(snap, ctx.previousSnapshot, nowMs),
        account: { ...baseAccount, email: login, accountId: login, planType: 'Copilot' },
        accountKey: login || 'copilot-gh',
      };
    }
  }

  return {
    ok: false,
    failure: {
      code: 'decode',
      message:
        'Unable to read Copilot quota from gh CLI. Check Plan permission or sign in via OAuth.',
    },
    account: { ...baseAccount, email: login || baseAccount.email },
  };
}

export const copilotProvider: ProviderAdapter = {
  id: 'copilot',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = readLocalCopilotCredential(ctx.envOptions);
    const oauth = ctx.vault.getOAuth('copilot');
    const manual = ctx.vault.getManual('copilot');
    return {
      localDetected: Boolean(local),
      localSourceDetail: local?.sourceDetail,
      oauthConfigured: Boolean(oauth),
      oauthEmail: oauth?.email,
      manualKeyConfigured: Boolean(manual),
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const local = readLocalCopilotCredential(ctx.envOptions);
    const oauth = ctx.vault.getOAuth('copilot');
    const manual = ctx.vault.getManual('copilot');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local),
      hasAppAuth: Boolean(oauth || manual),
      tryLocal: async () => {
        if (!local) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'Local gh credentials not found' },
          };
        }
        const baseAccount: AccountSummary = {
          email: local.username,
          accountId: local.username,
          source: local.source,
          sourceCategory: authSourceCategory(local.source),
          sourceDetail: local.sourceDetail,
        };
        if (local.token) {
          return fetchCopilotViaToken(ctx, local.token, baseAccount, nowMs);
        }
        if (local.ghCliPath) {
          return fetchCopilotViaGhCli(ctx, local.ghCliPath, baseAccount, nowMs);
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'No local GitHub token or gh CLI found' },
          account: baseAccount,
        };
      },
      tryAppAuth: async () => {
        if (oauth) {
          return fetchCopilotViaToken(
            ctx,
            oauth.accessToken,
            {
              email: oauth.email,
              accountId: oauth.accountId,
              source: 'oauth',
              sourceCategory: 'oauth',
              sourceDetail: 'GitHub OAuth',
            },
            nowMs,
          );
        }
        if (manual) {
          return fetchCopilotViaToken(
            ctx,
            manual.value,
            { source: 'manual-key', sourceCategory: 'manual', sourceDetail: 'GitHub Token' },
            nowMs,
          );
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'GitHub OAuth not configured' },
        };
      },
    });
  },
};
