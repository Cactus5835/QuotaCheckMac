import crypto from 'node:crypto';
import { authSourceCategory } from '../../shared/i18n';
import type { AccountSummary, QuotaLimit, QuotaSnapshot } from '../../shared/types';
import { readLocalOpenCodeGoCredential } from '../auth/local-credentials';
import { classifyTransportError, makeHttpFailure } from '../network';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

function parseNum(value: unknown): number | undefined {
  if (typeof value === 'boolean') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseDateIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function parseOpenCodeGoResponse(
  root: Record<string, unknown>,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const usage = root.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return undefined;

  const parseWin = (
    raw: unknown,
    id: string,
    displayName: string,
    kind: QuotaLimit['kind'],
    windowSeconds: number,
  ): QuotaLimit | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const dict = raw as Record<string, unknown>;
    let usedPercent: number;
    if (typeof dict.status === 'string' && dict.status.toLowerCase() === 'rate-limited') {
      usedPercent = 100;
    } else {
      const pct = parseNum(dict.percent);
      if (pct === undefined) return undefined;
      usedPercent = Math.max(0, Math.min(100, pct));
    }
    return {
      id,
      kind,
      displayName,
      window: {
        usedPercent,
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetsAt: parseDateIso(dict.resetsAt),
        windowSeconds,
      },
    };
  };

  const rolling = parseWin(usage.rolling, 'opencode-go-rolling', '5HOUR', 'fiveHour', 18_000);
  const weekly = parseWin(usage.weekly, 'opencode-go-weekly', 'WEEKLY', 'weekly', 604_800);
  const monthly = parseWin(usage.monthly, 'opencode-go-monthly', 'MONTHLY', 'monthly', 30 * 86_400);

  if (!rolling && !weekly && !monthly) return undefined;

  return {
    provider: 'opencodeGo',
    primaryLimit: rolling ?? weekly ?? monthly,
    secondaryLimit: rolling ? (weekly ?? monthly) : weekly ? monthly : undefined,
    auxiliaryLimits: rolling && weekly && monthly ? [monthly] : [],
    modelLimits: [],
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

async function fetchOpenCodeGoHttp(
  ctx: ProviderContext,
  apiKey: string,
  baseAccount: AccountSummary,
  nowMs: number,
): Promise<ProviderFetchResult> {
  try {
    const res = await ctx.network.request({
      url: OPENCODE_GO_USAGE_URL,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'User-Agent': 'QuotaCheck',
      },
      timeoutMs: 12_000,
    });

    if (res.status < 200 || res.status >= 300) {
      if (res.status === 403 && res.bodyText.includes('EntitlementError')) {
        return {
          ok: false,
          failure: {
            code: 'entitlementError',
            httpStatus: 403,
            authFailure: true,
            message: 'This API key does not have an OpenCode Go subscription',
          },
          account: baseAccount,
        };
      }
      return {
        ok: false,
        failure: makeHttpFailure(res.status, res.bodyText),
        account: baseAccount,
      };
    }

    const json = JSON.parse(res.bodyText) as Record<string, unknown>;
    const parsed = parseOpenCodeGoResponse(json, nowMs);
    if (!parsed) {
      return {
        ok: false,
        failure: { code: 'decode', message: 'Missing OpenCode Go usage windows' },
        account: baseAccount,
      };
    }

    const snapshot = preserveFutureResetDates(parsed, ctx.previousSnapshot, nowMs);
    const accountKey = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
    return {
      ok: true,
      snapshot,
      account: { ...baseAccount, planType: 'Go' },
      accountKey,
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

export const opencodeGoProvider: ProviderAdapter = {
  id: 'opencodeGo',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = readLocalOpenCodeGoCredential(ctx.envOptions);
    const manual = ctx.vault.getManual('opencodeGo');
    return {
      localDetected: Boolean(local),
      localSourceDetail: local?.sourceDetail,
      oauthConfigured: false,
      manualKeyConfigured: Boolean(manual),
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const local = readLocalOpenCodeGoCredential(ctx.envOptions);
    const manual = ctx.vault.getManual('opencodeGo');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local),
      hasAppAuth: Boolean(manual),
      tryLocal: async () => {
        if (!local) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'OpenCode Go key not found locally' },
          };
        }
        return fetchOpenCodeGoHttp(
          ctx,
          local.apiKey,
          {
            source: local.source,
            sourceCategory: authSourceCategory(local.source),
            sourceDetail: local.sourceDetail,
          },
          nowMs,
        );
      },
      tryAppAuth: async () => {
        if (!manual) {
          return {
            ok: false,
            failure: { code: 'missingToken', message: 'Manual OpenCode Go API key not configured' },
          };
        }
        return fetchOpenCodeGoHttp(
          ctx,
          manual.value,
          { source: 'manual-key', sourceCategory: 'manual', sourceDetail: 'API Key' },
          nowMs,
        );
      },
    });
  },
};
