import type {
  CloudAntigravityData,
  CloudCodexData,
  CloudCommandCodeData,
  CloudCopilotData,
  CloudProviderCode,
  CloudQuotaData,
  CloudQuotaPostPayload,
  CloudSyncProviderId,
  CloudSyncSettings,
  ProviderId,
  QuotaLimit,
  QuotaSnapshot,
} from './types';

export const DEFAULT_CLOUD_BASE_URL =
  'https://ai-reset-watch-7m3q.classy-birch-7211.chatgpt.site';

export const CLOUD_SYNC_PROVIDERS: CloudSyncProviderId[] = [
  'codex',
  'antigravity',
  'commandCode',
  'copilot',
];

export const PROVIDER_TO_CLOUD_CODE: Record<CloudSyncProviderId, CloudProviderCode> = {
  codex: 0,
  antigravity: 1,
  commandCode: 2,
  copilot: 3,
};

export const CLOUD_CODE_TO_PROVIDER: Record<CloudProviderCode, CloudSyncProviderId> = {
  0: 'codex',
  1: 'antigravity',
  2: 'commandCode',
  3: 'copilot',
};

const MIN_VALID_UNIX_MS = 1_000_000_000_000;
const MAX_VALID_UNIX_MS = 10_000_000_000_000;
const MAX_NON_NEG_VALUE = 10_000_000_000;
export const MAX_CLOUD_PAYLOAD_BYTES = 4096;

export function isCloudSyncProvider(provider: ProviderId): provider is CloudSyncProviderId {
  return (
    provider === 'codex' ||
    provider === 'antigravity' ||
    provider === 'commandCode' ||
    provider === 'copilot'
  );
}

export function createDefaultCloudSyncSettings(): CloudSyncSettings {
  return {
    enabled: false,
    baseUrl: DEFAULT_CLOUD_BASE_URL,
    heartbeatMinutes: 5,
    providers: {
      codex: true,
      antigravity: true,
      commandCode: true,
      copilot: true,
    },
  };
}

export type NormalizedCloudUrlResult =
  | { ok: true; baseUrl: string; origin: string; apiUrl: string }
  | { ok: false; error: string };

export function normalizeCloudBaseUrl(raw: string): NormalizedCloudUrlResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Cloud server URL cannot be empty' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid cloud server URL' };
  }

  const isLocalHost =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHost)) {
    return {
      ok: false,
      error: 'Cloud server URL must use HTTPS (HTTP allowed only for localhost)',
    };
  }

  const origin = parsed.origin;
  return {
    ok: true,
    baseUrl: origin,
    origin,
    apiUrl: `${origin}/api/quota`,
  };
}

function clampPercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 100) / 100;
}

function clampNonNeg(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const clamped = Math.min(MAX_NON_NEG_VALUE, value);
  return Math.round(clamped * 1000) / 1000;
}

function parseValidTimeMs(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  let ms: number;
  if (typeof value === 'number') {
    ms = value > 1e12 ? value : value * 1000;
  } else {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms)) return undefined;
  const rounded = Math.round(ms);
  if (!Number.isSafeInteger(rounded)) return undefined;
  if (rounded < MIN_VALID_UNIX_MS || rounded > MAX_VALID_UNIX_MS) return undefined;
  return rounded;
}

export function normalizeCloudAtMs(fetchedAtIso: string | undefined, nowMs = Date.now()): number {
  const safeNow = Math.max(MIN_VALID_UNIX_MS, Math.floor(nowMs));
  const parsed = fetchedAtIso ? Date.parse(fetchedAtIso) : NaN;
  if (Number.isFinite(parsed)) {
    const candidate = Math.floor(parsed);
    if (
      Number.isSafeInteger(candidate) &&
      candidate >= MIN_VALID_UNIX_MS &&
      candidate <= safeNow
    ) {
      return candidate;
    }
  }
  return safeNow;
}

function collectAllLimits(snapshot: QuotaSnapshot): QuotaLimit[] {
  const list: QuotaLimit[] = [];
  if (snapshot.primaryLimit) list.push(snapshot.primaryLimit);
  if (snapshot.secondaryLimit) list.push(snapshot.secondaryLimit);
  for (const l of snapshot.auxiliaryLimits ?? []) list.push(l);
  for (const l of snapshot.modelLimits ?? []) list.push(l);
  return list;
}

function buildCodexData(snapshot: QuotaSnapshot): CloudCodexData | null {
  const limits = collectAllLimits(snapshot);
  const data: CloudCodexData = {};

  const fiveHour = limits.find((l) => l.kind === 'fiveHour' || l.id === 'five-hour');
  const weekly = limits.find((l) => l.kind === 'weekly' || l.id === 'weekly');

  if (fiveHour) {
    const pct = clampPercent(fiveHour.window.remainingPercent);
    if (pct !== undefined) {
      data.short = pct;
      const t = parseValidTimeMs(fiveHour.window.resetsAt);
      if (t !== undefined) data.shortTime = t;
    }
  }

  if (weekly) {
    const pct = clampPercent(weekly.window.remainingPercent);
    if (pct !== undefined) {
      data.week = pct;
      const t = parseValidTimeMs(weekly.window.resetsAt);
      if (t !== undefined) data.weekTime = t;
    }
  }

  // Fallback if Codex returned a single non-standard window duration
  if (data.short === undefined && data.week === undefined && snapshot.primaryLimit) {
    const win = snapshot.primaryLimit.window;
    const pct = clampPercent(win.remainingPercent);
    if (pct !== undefined) {
      const t = parseValidTimeMs(win.resetsAt);
      if (win.windowSeconds !== undefined && win.windowSeconds > 86_400) {
        data.week = pct;
        if (t !== undefined) data.weekTime = t;
      } else {
        data.short = pct;
        if (t !== undefined) data.shortTime = t;
      }
    }
  }

  return data.short !== undefined || data.week !== undefined ? data : null;
}

function buildAntigravityData(snapshot: QuotaSnapshot): CloudAntigravityData | null {
  const limits = collectAllLimits(snapshot);
  const data: CloudAntigravityData = {};

  const geminiShort = limits.find((l) => l.id === 'gemini-5h');
  const geminiWeek = limits.find((l) => l.id === 'gemini-weekly');
  const otherShort = limits.find(
    (l) => l.id === 'claude-5h' || l.id === '3p-5h' || (l.kind === 'fiveHour' && l.id !== 'gemini-5h')
  );
  const otherWeek = limits.find(
    (l) =>
      l.id === 'claude-weekly' ||
      l.id === '3p-weekly' ||
      (l.kind === 'weekly' && l.id !== 'gemini-weekly')
  );

  if (geminiShort) {
    const pct = clampPercent(geminiShort.window.remainingPercent);
    if (pct !== undefined) {
      data.short = pct;
      const t = parseValidTimeMs(geminiShort.window.resetsAt);
      if (t !== undefined) data.shortTime = t;
    }
  }

  if (geminiWeek) {
    const pct = clampPercent(geminiWeek.window.remainingPercent);
    if (pct !== undefined) {
      data.week = pct;
      const t = parseValidTimeMs(geminiWeek.window.resetsAt);
      if (t !== undefined) data.weekTime = t;
    }
  }

  if (otherShort) {
    const pct = clampPercent(otherShort.window.remainingPercent);
    if (pct !== undefined) {
      data.other_short = pct;
      const t = parseValidTimeMs(otherShort.window.resetsAt);
      if (t !== undefined) data.other_shortTime = t;
    }
  }

  if (otherWeek) {
    const pct = clampPercent(otherWeek.window.remainingPercent);
    if (pct !== undefined) {
      data.other_week = pct;
      const t = parseValidTimeMs(otherWeek.window.resetsAt);
      if (t !== undefined) data.other_weekTime = t;
    }
  }

  return data.short !== undefined ||
    data.week !== undefined ||
    data.other_short !== undefined ||
    data.other_week !== undefined
    ? data
    : null;
}

function buildCommandCodeData(snapshot: QuotaSnapshot): CloudCommandCodeData | null {
  const limits = collectAllLimits(snapshot);
  const data: CloudCommandCodeData = {};

  const fiveHour = limits.find(
    (l) => l.kind === 'fiveHour' || l.id === 'command-code-five-hour'
  );
  const weekly = limits.find((l) => l.kind === 'weekly' || l.id === 'command-code-weekly');
  const monthly = limits.find((l) => l.kind === 'monthly' || l.id === 'command-code-monthly');

  if (fiveHour) {
    const pct = clampPercent(fiveHour.window.remainingPercent);
    if (pct !== undefined) {
      data.short = pct;
      const t = parseValidTimeMs(fiveHour.window.resetsAt);
      if (t !== undefined) data.shortTime = t;
    }
  }

  if (weekly) {
    const pct = clampPercent(weekly.window.remainingPercent);
    if (pct !== undefined) {
      data.week = pct;
      const t = parseValidTimeMs(weekly.window.resetsAt);
      if (t !== undefined) data.weekTime = t;
    }
  }

  if (monthly) {
    const pct = clampPercent(monthly.window.remainingPercent);
    if (pct !== undefined) {
      data.month = pct;
      const t = parseValidTimeMs(monthly.window.resetsAt);
      if (t !== undefined) data.monthTime = t;
    }
  }

  return data.short !== undefined || data.week !== undefined || data.month !== undefined
    ? data
    : null;
}

function buildCopilotData(snapshot: QuotaSnapshot): CloudCopilotData | null {
  const limits = collectAllLimits(snapshot);
  if (limits.length === 0) {
    // Unlimited account with no countable metrics cannot produce a valid cloud record
    return null;
  }

  const target =
    limits.find((l) => l.id === 'copilot-premium') ??
    limits.find((l) => l.id === 'copilot-ai-credits') ??
    limits[0];

  if (!target) return null;

  const data: CloudCopilotData = {};

  // Fallback billing credits endpoint only knows `usedCount`; its remainingPercent is a placeholder.
  if (target.id === 'copilot-ai-credits') {
    const used = clampNonNeg(target.window.usedCount);
    if (used !== undefined) {
      data.used = used;
      return data;
    }
    return null;
  }

  const month = clampPercent(target.window.remainingPercent);
  if (month !== undefined) {
    data.month = month;
  }

  const total =
    target.window.total !== undefined && target.window.total > 0
      ? clampNonNeg(target.window.total)
      : undefined;

  let used: number | undefined;
  if (target.window.usedCount !== undefined) {
    used = clampNonNeg(target.window.usedCount);
  } else if (total !== undefined && total > 0 && target.window.count !== undefined) {
    used = clampNonNeg(Math.max(0, total - target.window.count));
  }

  if (used !== undefined) {
    data.used = used;
  }
  if (total !== undefined && total > 0 && (data.used !== undefined || data.month !== undefined)) {
    data.total = total;
  }

  // Cloud API requires at least `month` or `used` for Copilot; `total` alone is invalid.
  return data.month !== undefined || data.used !== undefined ? data : null;
}

export function buildCloudQuotaPayload(
  provider: CloudSyncProviderId,
  snapshot: QuotaSnapshot,
  nowMs = Date.now()
): CloudQuotaPostPayload | null {
  let data: CloudQuotaData | null = null;
  switch (provider) {
    case 'codex':
      data = buildCodexData(snapshot);
      break;
    case 'antigravity':
      data = buildAntigravityData(snapshot);
      break;
    case 'commandCode':
      data = buildCommandCodeData(snapshot);
      break;
    case 'copilot':
      data = buildCopilotData(snapshot);
      break;
  }

  if (!data) return null;

  const payload: CloudQuotaPostPayload = {
    provider: PROVIDER_TO_CLOUD_CODE[provider],
    at: normalizeCloudAtMs(snapshot.fetchedAt, nowMs),
    data,
  };

  // Guard against API 413 limit (4096 bytes)
  const byteLen = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
  if (byteLen > MAX_CLOUD_PAYLOAD_BYTES) {
    return null;
  }

  return payload;
}

export function computeCloudPayloadFingerprint(data: CloudQuotaData): string {
  const entries = Object.entries(data)
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}
