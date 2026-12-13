import { execFile } from 'node:child_process';
import { authSourceCategory } from '../../shared/i18n';
import type { AccountSummary, QuotaLimit, QuotaSnapshot } from '../../shared/types';
import { readLocalCommandCodeCredential } from '../auth/local-credentials';
import {
  buildSubprocessProxyEnv,
  classifyTransportError,
  makeHttpFailure,
} from '../network';
import {
  executeWithAuthPriority,
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const COMMAND_CODE_BASE = 'https://api.commandcode.ai';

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
  const num = parseNum(value);
  if (num !== undefined && num > 0) {
    const ms = num > 1e12 ? num : num * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return undefined;
}

function formatPlanId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower.includes('goat')) return 'GOAT';
  if (lower.includes('pro')) return 'Pro';
  if (lower.includes('team')) return 'Team';
  if (lower.includes('enterprise')) return 'Enterprise';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function parseCommandCodeResponse(
  creditsRoot: Record<string, unknown>,
  subscriptionsRoot?: Record<string, unknown>,
  nowMs = Date.now()
): { snapshot: QuotaSnapshot; planType?: string } {
  const subsData = (subscriptionsRoot?.data as Record<string, unknown> | undefined) ?? subscriptionsRoot;
  const planType = formatPlanId(subsData?.planId);

  const windowLimits = creditsRoot.windowLimits as Record<string, unknown> | undefined;
  const fiveHourDict = (windowLimits?.fiveHour ?? creditsRoot.fiveHour) as
    | Record<string, unknown>
    | undefined;
  const weeklyDict = (windowLimits?.weekly ?? creditsRoot.weekly) as
    | Record<string, unknown>
    | undefined;

  const parseWin = (
    dict: Record<string, unknown> | undefined,
    id: string,
    displayName: string,
    kind: QuotaLimit['kind'],
    windowSeconds: number
  ): QuotaLimit | undefined => {
    if (!dict) return undefined;
    const cap = parseNum(dict.cap);
    if (cap === undefined || cap <= 0) return undefined;
    const used = parseNum(dict.used) ?? 0;
    const usedPercent = Math.max(0, Math.min(100, (used / cap) * 100));
    let resetsAt = parseDateIso(dict.resetAt);
    if (usedPercent === 0 && (!resetsAt || Date.parse(resetsAt) <= nowMs)) {
      resetsAt = new Date(nowMs + windowSeconds * 1000).toISOString();
    }
    return {
      id,
      kind,
      displayName,
      window: {
        usedPercent,
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetsAt,
        windowSeconds,
      },
    };
  };

  const fiveHour = parseWin(fiveHourDict, 'command-code-five-hour', '5HOUR', 'fiveHour', 18_000);
  const weekly = parseWin(weeklyDict, 'command-code-weekly', 'WEEKLY', 'weekly', 604_800);

  const auxiliaryLimits: QuotaLimit[] = [];
  const creditsDict = creditsRoot.credits as Record<string, unknown> | undefined;
  const monthlyRaw = creditsDict?.monthlyCredits ?? creditsRoot.monthlyCredits;
  const monthlyCredits = parseNum(monthlyRaw);
  if (monthlyCredits !== undefined && planType === 'GOAT') {
    const monthlyCap = 70;
    const used = Math.max(0, monthlyCap - monthlyCredits);
    const usedPercent = Math.max(0, Math.min(100, (used / monthlyCap) * 100));
    auxiliaryLimits.push({
      id: 'command-code-monthly',
      kind: 'monthly',
      displayName: 'MONTHLY',
      window: {
        usedPercent,
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetsAt: parseDateIso(subsData?.currentPeriodEnd),
        windowSeconds: 30 * 86_400,
      },
    });
  }

  return {
    snapshot: {
      provider: 'commandCode',
      primaryLimit: fiveHour ?? weekly,
      secondaryLimit: fiveHour ? weekly : undefined,
      auxiliaryLimits,
      modelLimits: [],
      planType,
      fetchedAt: new Date(nowMs).toISOString(),
    },
    planType,
  };
}

/**
 * Fallback parser for `cmd status --json` (from quotaflow.py)
 */
async function fetchViaCmdCli(
  cliPath: string,
  env: NodeJS.ProcessEnv,
  nowMs: number
): Promise<QuotaSnapshot | undefined> {
  return new Promise((resolve) => {
    execFile(cliPath, ['status', '--json'], { env, timeout: 15_000 }, (err, stdout) => {
      if (err || !stdout) return resolve(undefined);
      try {
        const json = JSON.parse(stdout) as Record<string, unknown>;
        const data = (json.data as Record<string, unknown> | undefined) ?? json;
        const parsed = parseCommandCodeResponse(data, undefined, nowMs);
        if (parsed.snapshot.primaryLimit || parsed.snapshot.secondaryLimit) {
          return resolve(parsed.snapshot);
        }
        resolve(undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}

async function fetchCommandCodeHttp(
  ctx: ProviderContext,
  apiKey: string,
  baseAccount: AccountSummary,
  nowMs: number
): Promise<ProviderFetchResult> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'QuotaCheck',
  };

  try {
    const whoamiRes = await ctx.network.request({
      url: `${COMMAND_CODE_BASE}/alpha/whoami`,
      method: 'GET',
      headers,
      timeoutMs: 12_000,
    });
    if (whoamiRes.status < 200 || whoamiRes.status >= 300) {
      return { ok: false, failure: makeHttpFailure(whoamiRes.status, whoamiRes.bodyText), account: baseAccount };
    }

    const whoamiJson = JSON.parse(whoamiRes.bodyText) as Record<string, unknown>;
    const whoamiData = (whoamiJson.data as Record<string, unknown> | undefined) ?? whoamiJson;
    const user = (whoamiData.user as Record<string, unknown> | undefined) ?? {};
    const org = (whoamiData.org as Record<string, unknown> | undefined) ?? {};
    const orgId = typeof org.id === 'string' && org.id.trim() ? org.id.trim() : undefined;
    const login = typeof user.userName === 'string' ? user.userName : undefined;
    const email = typeof user.email === 'string' ? user.email : undefined;

    const creditsUrl = orgId
      ? `${COMMAND_CODE_BASE}/alpha/billing/credits?orgId=${encodeURIComponent(orgId)}`
      : `${COMMAND_CODE_BASE}/alpha/billing/credits`;

    const [creditsRes, subsRes] = await Promise.all([
      ctx.network.request({ url: creditsUrl, method: 'GET', headers, timeoutMs: 12_000 }),
      ctx.network
        .request({
          url: `${COMMAND_CODE_BASE}/alpha/billing/subscriptions`,
          method: 'GET',
          headers,
          timeoutMs: 12_000,
        })
        .catch(() => undefined),
    ]);

    if (creditsRes.status < 200 || creditsRes.status >= 300) {
      return { ok: false, failure: makeHttpFailure(creditsRes.status, creditsRes.bodyText), account: baseAccount };
    }

    const creditsJson = JSON.parse(creditsRes.bodyText) as Record<string, unknown>;
    const creditsData = (creditsJson.data as Record<string, unknown> | undefined) ?? creditsJson;
    let subsJson: Record<string, unknown> | undefined;
    if (subsRes && subsRes.status >= 200 && subsRes.status < 300) {
      try {
        subsJson = JSON.parse(subsRes.bodyText) as Record<string, unknown>;
      } catch {
        // ignore optional subscriptions parse error
      }
    }

    const parsed = parseCommandCodeResponse(creditsData, subsJson, nowMs);
    const snapshot = preserveFutureResetDates(parsed.snapshot, ctx.previousSnapshot, nowMs);
    const account: AccountSummary = {
      ...baseAccount,
      email: email ?? baseAccount.email,
      displayName: login ?? (typeof user.name === 'string' ? user.name : undefined),
      accountId: orgId ?? login ?? email,
      planType: parsed.planType,
    };
    const accountKey = orgId ? `org:${orgId}:${login ?? email ?? 'user'}` : login || email || 'commandcode';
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

export const commandCodeProvider: ProviderAdapter = {
  id: 'commandCode',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const local = readLocalCommandCodeCredential(ctx.envOptions);
    const manual = ctx.vault.getManual('commandCode');
    return {
      localDetected: Boolean(local),
      localSourceDetail: local?.sourceDetail,
      oauthConfigured: false,
      manualKeyConfigured: Boolean(manual),
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const local = readLocalCommandCodeCredential(ctx.envOptions);
    const manual = ctx.vault.getManual('commandCode');

    return executeWithAuthPriority({
      authMode: ctx.authMode,
      hasLocal: Boolean(local),
      hasAppAuth: Boolean(manual),
      tryLocal: async () => {
        if (!local) {
          return { ok: false, failure: { code: 'missingToken', message: 'Command Code credentials not found' } };
        }
        const baseAccount: AccountSummary = {
          source: local.source,
          sourceCategory: authSourceCategory(local.source),
          sourceDetail: local.sourceDetail,
        };
        if (local.apiKey) {
          return fetchCommandCodeHttp(ctx, local.apiKey, baseAccount, nowMs);
        }
        if (local.cliPath) {
          const env = buildSubprocessProxyEnv(
            ctx.envOptions?.env ?? process.env,
            ctx.network.getProxyResolution()
          );
          if (!env) {
            return {
              ok: false,
              failure: {
                code: 'network',
                networkKind: 'proxyUnavailable',
                message: 'Proxy configuration invalid',
              },
              account: baseAccount,
            };
          }
          const cliSnap = await fetchViaCmdCli(local.cliPath, env, nowMs);
          if (cliSnap) {
            return {
              ok: true,
              snapshot: preserveFutureResetDates(cliSnap, ctx.previousSnapshot, nowMs),
              account: baseAccount,
              accountKey: 'commandcode-cli',
            };
          }
        }
        return {
          ok: false,
          failure: { code: 'missingToken', message: 'Command Code API key not found' },
          account: baseAccount,
        };
      },
      tryAppAuth: async () => {
        if (!manual) {
          return { ok: false, failure: { code: 'missingToken', message: 'Manual API key not configured' } };
        }
        return fetchCommandCodeHttp(
          ctx,
          manual.value,
          { source: 'manual-key', sourceCategory: 'manual', sourceDetail: 'API Key' },
          nowMs
        );
      },
    });
  },
};
