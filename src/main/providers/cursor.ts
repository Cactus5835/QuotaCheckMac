import { authSourceCategory } from '../../shared/i18n';
import type { AccountSummary, QuotaLimit, QuotaSnapshot } from '../../shared/types';
import { parseCursorAccessToken, readLocalCursorCredential } from '../auth/local-credentials';
import { classifyTransportError, makeHttpFailure } from '../network';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const CURSOR_USAGE_URL = 'https://cursor.com/api/usage-summary';

function safeNumber(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function ratioPercent(bucket: unknown): number | undefined {
  if (!bucket || typeof bucket !== 'object') return undefined;
  const b = bucket as Record<string, unknown>;
  if (b.enabled === false) return undefined;
  const used = safeNumber(b.used);
  const limit = safeNumber(b.limit);
  if (used === undefined || limit === undefined || limit <= 0) return undefined;
  const pct = (used / limit) * 100;
  return Number.isFinite(pct) ? pct : undefined;
}

function formatPlanType(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return raw
    .trim()
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

export function parseCursorResponse(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot {
  const individual = (root.individualUsage as Record<string, unknown> | undefined) ?? {};
  const plan = (individual.plan as Record<string, unknown> | undefined) ?? {};
  const overall = (individual.overall as Record<string, unknown> | undefined) ?? {};
  const team = (root.teamUsage as Record<string, unknown> | undefined) ?? {};
  const pooled = (team.pooled as Record<string, unknown> | undefined) ?? {};

  const startIso = typeof root.billingCycleStart === 'string' ? root.billingCycleStart : undefined;
  const endIso = typeof root.billingCycleEnd === 'string' ? root.billingCycleEnd : undefined;
  const startMs = startIso ? Date.parse(startIso) : NaN;
  const endMs = endIso ? Date.parse(endIso) : NaN;
  const resetsAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : undefined;
  const windowSeconds =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 1000)
      : undefined;

  const limitType = typeof root.limitType === 'string' ? root.limitType.toLowerCase() : '';
  let totalUsed: number | undefined;
  if (limitType === 'team') {
    totalUsed = ratioPercent(pooled);
  }
  totalUsed =
    totalUsed ??
    safeNumber(plan.totalPercentUsed) ??
    ratioPercent(plan) ??
    ratioPercent(overall) ??
    ratioPercent(pooled);

  const makeLimit = (
    id: string,
    displayName: string,
    used: number | undefined,
  ): QuotaLimit | undefined => {
    if (used === undefined) return undefined;
    const clamped = Math.max(0, Math.min(100, used));
    return {
      id,
      kind: 'unknown',
      displayName,
      window: {
        usedPercent: clamped,
        remainingPercent: Math.max(0, Math.min(100, 100 - clamped)),
        resetsAt,
        windowSeconds,
      },
    };
  };

  const total = makeLimit('cursor-total', 'Total', totalUsed);
  const auto = makeLimit('cursor-auto', 'Auto', safeNumber(plan.autoPercentUsed));
  const api = makeLimit('cursor-api', 'API', safeNumber(plan.apiPercentUsed));

  return {
    provider: 'cursor',
    primaryLimit: total,
    secondaryLimit: auto,
    auxiliaryLimits: api ? [api] : [],
    modelLimits: [],
    isUnlimited: root.isUnlimited === true ? true : undefined,
    planType: formatPlanType(root.membershipType),
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function buildCookieFromManual(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('WorkosCursorSessionToken=')) {
    return trimmed;
  }
  const parsed = parseCursorAccessToken(trimmed, 'manual-key', 'Manual Token');
  if (parsed) return parsed.cookieHeader;
  return `WorkosCursorSessionToken=${trimmed}`;
}

async function fetchCursorHttp(
  ctx: ProviderContext,
  cookieHeader: string,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  try {
    const res = await ctx.network.request({
      url: CURSOR_USAGE_URL,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Cookie: cookieHeader,
      },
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
    const parsed = parseCursorResponse(json, nowMs);
    const snapshot = preserveFutureResetDates(parsed, ctx.previousSnapshot, nowMs);
    const account: AccountSummary = {
      ...baseAccount,
      planType: snapshot.planType ?? baseAccount.planType,
    };
    const accountKey = account.accountId || account.email || 'cursor-primary';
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

export const cursorProvider: ProviderAdapter = {
  id: 'cursor',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = await readLocalCursorCredential({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
    });
    const oauth = ctx.vault.getOAuth('cursor');
    const manual = ctx.vault.getManual('cursor');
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
    const local = await readLocalCursorCredential({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
      nowMs,
    });
    const oauth = ctx.vault.getOAuth('cursor');
    const manual = ctx.vault.getManual('cursor');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local),
      hasAppAuth: Boolean(oauth || manual),
      tryLocal: async () => {
        if (!local) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'Cursor local login not found' },
          };
        }
        const baseAccount: AccountSummary = {
          email: local.email,
          accountId: local.userId,
          source: local.source,
          sourceCategory: authSourceCategory(local.source),
          sourceDetail: local.sourceDetail,
        };
        if (local.expired) {
          return {
            ok: false,
            failure: {
              code: 'credentialsExpired',
              authFailure: true,
              message: 'Cursor local token expired',
            },
            account: baseAccount,
          };
        }
        return fetchCursorHttp(ctx, local.cookieHeader, baseAccount, nowMs);
      },
      tryAppAuth: async () => {
        if (oauth) {
          const parsed = parseCursorAccessToken(
            oauth.accessToken,
            'oauth',
            'QuotaCheck OAuth',
            nowMs,
          );
          const cookieHeader =
            parsed?.cookieHeader ??
            (oauth.accountId
              ? `WorkosCursorSessionToken=${oauth.accountId}%3A%3A${oauth.accessToken}`
              : buildCookieFromManual(oauth.accessToken));
          const baseAccount: AccountSummary = {
            email: parsed?.email ?? oauth.email,
            accountId: parsed?.userId ?? oauth.accountId,
            source: 'oauth',
            sourceCategory: 'oauth',
            sourceDetail: 'QuotaCheck OAuth',
          };
          return fetchCursorHttp(ctx, cookieHeader, baseAccount, nowMs);
        }
        if (manual) {
          const cookieHeader = buildCookieFromManual(manual.value);
          const baseAccount: AccountSummary = {
            source: 'manual-key',
            sourceCategory: 'manual',
            sourceDetail: 'Session Cookie',
          };
          return fetchCursorHttp(ctx, cookieHeader, baseAccount, nowMs);
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'Cursor OAuth not configured' },
        };
      },
    });
  },
};
