import type {
  AccountSummary,
  AuthMode,
  ProviderId,
  QuotaFailure,
  QuotaSnapshot,
} from '../../shared/types';
import type { LocalEnvOptions } from '../auth/local-credentials';
import type { UnifiedNetworkClient } from '../network';
import type { OAuthVaultStore } from '../storage/oauth-vault';

export interface ProviderProbeInfo {
  localDetected: boolean;
  localSourceDetail?: string;
  oauthConfigured: boolean;
  oauthEmail?: string;
  manualKeyConfigured: boolean;
}

export interface ProviderFetchSuccess {
  ok: true;
  snapshot: QuotaSnapshot;
  account: AccountSummary;
  accountKey: string;
}

export interface ProviderFetchError {
  ok: false;
  failure: QuotaFailure;
  account?: AccountSummary;
}

export type ProviderFetchResult = ProviderFetchSuccess | ProviderFetchError;

export interface ProviderContext {
  network: UnifiedNetworkClient;
  vault: OAuthVaultStore;
  authMode: AuthMode;
  envOptions?: LocalEnvOptions;
  allowKeychain?: boolean;
  previousSnapshot?: QuotaSnapshot;
  nowMs?: number;
}

export function shouldFallbackToOAuth(failure: QuotaFailure): boolean {
  if (failure.rateLimited) return false;
  if (failure.code === 'network') return false;
  if (failure.intercepted) return false;
  return (
    failure.code === 'missingToken' ||
    failure.code === 'credentialsExpired' ||
    failure.code === 'signedOut' ||
    failure.code === 'cliMissing' ||
    failure.authFailure === true
  );
}

/**
 * Shared Local-First -> OAuth/App fallback executor.
 * - 'local': local only
 * - 'oauth': app OAuth / manual key only
 * - 'auto': try local first; if local is unavailable/expired/unauthorized and app auth exists, fall back to app auth
 */
export async function executeWithAuthPriority(options: {
  authMode: AuthMode;
  hasLocal: boolean;
  hasAppAuth: boolean;
  tryLocal: () => Promise<ProviderFetchResult>;
  tryAppAuth: () => Promise<ProviderFetchResult>;
}): Promise<ProviderFetchResult> {
  const { authMode, hasLocal, hasAppAuth, tryLocal, tryAppAuth } = options;

  if (authMode === 'local') {
    if (!hasLocal) {
      return {
        ok: false,
        failure: { code: 'missingToken', message: 'Local credential not found' },
      };
    }
    return tryLocal();
  }

  if (authMode === 'oauth') {
    if (!hasAppAuth) {
      return {
        ok: false,
        failure: { code: 'missingToken', message: 'In-app OAuth / credential not configured' },
      };
    }
    return tryAppAuth();
  }

  // authMode === 'auto' (Local First -> OAuth fallback)
  if (hasLocal) {
    const localRes = await tryLocal();
    if (localRes.ok) {
      return localRes;
    }
    if (hasAppAuth && shouldFallbackToOAuth(localRes.failure)) {
      return tryAppAuth();
    }
    return localRes;
  }

  if (hasAppAuth) {
    return tryAppAuth();
  }

  return {
    ok: false,
    failure: {
      code: 'missingToken',
      message: 'Not signed in (neither local nor OAuth configured)',
    },
  };
}

export function preserveFutureResetDates(
  next: QuotaSnapshot,
  previous?: QuotaSnapshot,
  nowMs = Date.now(),
): QuotaSnapshot {
  if (!previous || previous.provider !== next.provider) return next;
  const prevById = new Map<string, string>();
  const prevLimits = [
    previous.primaryLimit,
    previous.secondaryLimit,
    ...previous.auxiliaryLimits,
    ...previous.modelLimits,
  ];
  for (const l of prevLimits) {
    if (l?.window.resetsAt) {
      const ts = Date.parse(l.window.resetsAt);
      if (Number.isFinite(ts) && ts > nowMs) {
        prevById.set(l.id, l.window.resetsAt);
      }
    }
  }

  const carry = <T extends { id: string; window: { usedPercent: number; resetsAt?: string } }>(
    limit: T | undefined,
  ): T | undefined => {
    if (!limit || limit.window.resetsAt) return limit;
    if (next.provider === 'antigravity' && limit.window.usedPercent === 0) return limit;
    const prevReset = prevById.get(limit.id);
    if (!prevReset) return limit;
    return {
      ...limit,
      window: { ...limit.window, resetsAt: prevReset },
    };
  };

  return {
    ...next,
    primaryLimit: carry(next.primaryLimit),
    secondaryLimit: carry(next.secondaryLimit),
    auxiliaryLimits: next.auxiliaryLimits.map((l) => carry(l)!),
    modelLimits: next.modelLimits.map((l) => carry(l)!),
  };
}

export interface ProviderAdapter {
  id: ProviderId;
  probe(
    ctx: Pick<ProviderContext, 'vault' | 'envOptions' | 'allowKeychain'>,
  ): Promise<ProviderProbeInfo>;
  fetch(ctx: ProviderContext): Promise<ProviderFetchResult>;
}
