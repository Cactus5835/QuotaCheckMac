import type {
  AppSettings,
  MenuBarWindowChoice,
  ProviderId,
  ProviderRuntimeState,
  QuotaLimit,
  QuotaSnapshot,
  ServiceStatusIndicator,
} from './types';

export type QuotaStatusLevel = 'normal' | 'low' | 'empty';

export function getQuotaStatusLevel(remainingPercent: number): QuotaStatusLevel {
  if (remainingPercent <= 0) return 'empty';
  if (remainingPercent < 20) return 'low';
  return 'normal';
}

export function getQuotaStatusColor(remainingPercent: number, isDark: boolean): string {
  const level = getQuotaStatusLevel(remainingPercent);
  switch (level) {
    case 'empty':
      return isDark ? '#FF453A' : '#FF3B30';
    case 'low':
      return isDark ? '#FF9F0A' : '#FF9500';
    case 'normal':
      return isDark ? '#98989D' : '#6C6C70';
  }
}

export function getServiceStatusColor(indicator: ServiceStatusIndicator): string {
  switch (indicator) {
    case 'none':
      return '#34C759';
    case 'minor':
      return '#FFCC00';
    case 'major':
      return '#FF9500';
    case 'critical':
      return '#FF3B30';
    case 'maintenance':
      return '#007AFF';
    case 'unknown':
    default:
      return '#8E8E93';
  }
}

export type HeaderHealth = 'live' | 'stale' | 'offline';

export interface HeaderStatusSummary {
  health: HeaderHealth;
  latestSuccessAt?: number;
  hasAnyError: boolean;
  allErrorsAreNetwork: boolean;
}

export function computeHeaderStatus(
  settings: AppSettings,
  providers: Record<ProviderId, ProviderRuntimeState>,
  nowMs = Date.now(),
): HeaderStatusSummary {
  const activeStates = settings.serviceOrder
    .filter((id) => settings.providers[id]?.enabled)
    .map((id) => providers[id])
    .filter(Boolean);

  let latestSuccessAt: number | undefined;
  const failingStates: ProviderRuntimeState[] = [];

  for (const state of activeStates) {
    if (state.lastSuccessAt) {
      const ts = Date.parse(state.lastSuccessAt);
      if (Number.isFinite(ts) && (latestSuccessAt === undefined || ts > latestSuccessAt)) {
        latestSuccessAt = ts;
      }
    }
    if (state.lastError) {
      failingStates.push(state);
    }
  }

  const hasAnyError = failingStates.length > 0;
  const allErrorsAreNetwork =
    hasAnyError && failingStates.every((state) => state.lastErrorIsNetwork);

  const intervalMs = Math.max(60_000, settings.refreshIntervalMinutes * 60_000);
  if (latestSuccessAt === undefined) {
    return {
      health: hasAnyError ? 'offline' : 'stale',
      latestSuccessAt: undefined,
      hasAnyError,
      allErrorsAreNetwork,
    };
  }

  const ageMs = Math.max(0, nowMs - latestSuccessAt);
  let health: HeaderHealth;
  if (hasAnyError) {
    health = ageMs <= intervalMs * 3 ? 'stale' : 'offline';
  } else if (ageMs <= intervalMs * 1.5) {
    health = 'live';
  } else if (ageMs <= intervalMs * 3) {
    health = 'stale';
  } else {
    health = 'offline';
  }

  return {
    health,
    latestSuccessAt,
    hasAnyError,
    allErrorsAreNetwork,
  };
}

export function getWeeklyLimit(snapshot: QuotaSnapshot): QuotaLimit | undefined {
  if (snapshot.provider === 'antigravity' && snapshot.primaryLimit?.kind === 'modelWeekly') {
    return snapshot.primaryLimit;
  }
  const candidates = [snapshot.primaryLimit, snapshot.secondaryLimit].filter(
    (item): item is QuotaLimit => Boolean(item),
  );
  return candidates.find((item) => item.kind === 'weekly') ?? snapshot.secondaryLimit;
}

export function selectMenuBarLimits(
  snapshot: QuotaSnapshot,
  choice: MenuBarWindowChoice,
): QuotaLimit[] {
  if (snapshot.provider === 'cursor') {
    return snapshot.primaryLimit ? [snapshot.primaryLimit] : [];
  }
  if (choice === 'primary') {
    return snapshot.primaryLimit ? [snapshot.primaryLimit] : [];
  }
  if (choice === 'weekly') {
    const weekly = getWeeklyLimit(snapshot);
    return weekly ? [weekly] : snapshot.primaryLimit ? [snapshot.primaryLimit] : [];
  }
  const out: QuotaLimit[] = [];
  for (const limit of [snapshot.primaryLimit, snapshot.secondaryLimit]) {
    if (limit && !out.some((existing) => existing.id === limit.id)) {
      out.push(limit);
    }
  }
  return out;
}

export function formatMenuBarPercent(
  snapshot: QuotaSnapshot | undefined,
  choice: MenuBarWindowChoice,
): string {
  if (!snapshot) return '--';
  if (snapshot.isUnlimited) return '∞';
  const limits = selectMenuBarLimits(snapshot, choice);
  if (limits.length === 0) return '--';
  return limits
    .map((limit) => `${Math.round(Math.max(0, Math.min(100, limit.window.remainingPercent)))}%`)
    .join('/');
}

export function getShortLimitTag(provider: ProviderId, limit: QuotaLimit): string {
  if (provider === 'cursor') {
    if (limit.id === 'cursor-total') return 'TOTAL';
    if (limit.id === 'cursor-auto') return 'AUTO';
    if (limit.id === 'cursor-api') return 'API';
  }
  if (provider === 'antigravity') {
    return limit.displayName.toUpperCase();
  }
  if (provider === 'copilot') {
    return limit.displayName.toUpperCase();
  }
  if (limit.kind === 'fiveHour') return '5HOUR';
  if (limit.kind === 'weekly') return provider === 'claude' ? 'ALL' : 'WEEKLY';
  if (limit.kind === 'monthly') return 'MONTHLY';
  if (limit.kind === 'modelWeekly') return (limit.displayName || 'MODEL').toUpperCase();
  return (limit.displayName || 'CURRENT').toUpperCase();
}
