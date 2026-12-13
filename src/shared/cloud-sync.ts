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
  | { ok: true; baseUrl: string; origin: string; apiUrl: string; loginUrl: string }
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
    loginUrl: parsed.hostname.endsWith('.chatgpt.site')
      ? `${origin}/signin-with-chatgpt?return_to=%2F`
      : origin,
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

export type CloudCredentialInputFormat = 'curl' | 'fetch' | 'headers' | 'cookie';

export type ParsedCloudCredential =
  | {
      ok: true;
      cookie: string;
      format: CloudCredentialInputFormat;
      cookieCount: number;
      detectedOrigin?: string;
    }
  | {
      ok: false;
      reason: 'empty' | 'missingCookieInCurl' | 'missingCookieInFetch' | 'invalidFormat';
      error: string;
    };

function extractOriginFromText(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s'"`\\^),}]+/i);
  if (!match) return undefined;
  try {
    return new URL(match[0]).origin;
  } catch {
    return undefined;
  }
}

function finalizeCookieValue(
  rawCookie: string,
  format: CloudCredentialInputFormat,
  detectedOrigin?: string
): ParsedCloudCredential {
  let value = rawCookie.trim();
  value = value.replace(/^cookie\s*:\s*/i, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/[\r\n]+/g, ' ').trim();

  if (!value || !value.includes('=') || value.length < 6) {
    return {
      ok: false,
      reason: 'invalidFormat',
      error:
        'Invalid Cookie format — paste "Copy as cURL" from browser DevTools or a raw Cookie header (name=value; ...).',
    };
  }

  const pairs = value
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.includes('='));

  if (pairs.length === 0) {
    return {
      ok: false,
      reason: 'invalidFormat',
      error:
        'Invalid Cookie format — paste "Copy as cURL" from browser DevTools or a raw Cookie header (name=value; ...).',
    };
  }

  return {
    ok: true,
    cookie: value,
    format,
    cookieCount: pairs.length,
    detectedOrigin,
  };
}

function tokenizeShellCommand(command: string): string[] {
  // Handle Windows cmd caret escaping (`^"` / `^&` / `^^`) and line continuations (`\` or `^`)
  let normalized = command
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ');

  if (/\^"/.test(normalized)) {
    // Copy as cURL (cmd) style
    normalized = normalized
      .replace(/\^"/g, '"')
      .replace(/\^%/g, '%')
      .replace(/\^&/g, '&')
      .replace(/\^\^/g, '^');
  }

  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i += 1;
      continue;
    }

    inToken = true;

    // Bash ANSI-C quoting: $'...'
    if (ch === '$' && normalized[i + 1] === "'") {
      i += 2;
      while (i < normalized.length && normalized[i] !== "'") {
        if (normalized[i] === '\\' && i + 1 < normalized.length) {
          const next = normalized[i + 1];
          if (next === 'n') current += '\n';
          else if (next === 'r') current += '\r';
          else if (next === 't') current += '\t';
          else current += next;
          i += 2;
        } else {
          current += normalized[i];
          i += 1;
        }
      }
      if (normalized[i] === "'") i += 1;
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < normalized.length && normalized[i] !== "'") {
        current += normalized[i];
        i += 1;
      }
      if (normalized[i] === "'") i += 1;
      continue;
    }

    if (ch === '"') {
      i += 1;
      while (i < normalized.length && normalized[i] !== '"') {
        if (normalized[i] === '\\' && i + 1 < normalized.length) {
          const next = normalized[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            current += next;
            i += 2;
            continue;
          }
        }
        current += normalized[i];
        i += 1;
      }
      if (normalized[i] === '"') i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < normalized.length) {
      current += normalized[i + 1];
      i += 2;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

function parseFromCurl(raw: string): ParsedCloudCredential {
  const tokens = tokenizeShellCommand(raw);
  const cookies: string[] = [];
  let detectedOrigin: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!detectedOrigin && /^https?:\/\//i.test(tok)) {
      detectedOrigin = extractOriginFromText(tok);
    }

    if (tok === '-b' || tok === '--cookie') {
      const val = tokens[i + 1];
      if (val) {
        cookies.push(val.trim());
        i += 1;
      }
      continue;
    }
    if (tok.startsWith('--cookie=')) {
      const val = tok.slice('--cookie='.length).trim();
      if (val) cookies.push(val);
      continue;
    }
    if (tok === '-H' || tok === '--header') {
      const header = tokens[i + 1];
      if (header) {
        const m = header.match(/^\s*cookie\s*:\s*(.+)$/i);
        if (m && m[1].trim()) {
          cookies.push(m[1].trim());
        }
        i += 1;
      }
      continue;
    }
    if (tok.startsWith('--header=')) {
      const header = tok.slice('--header='.length);
      const m = header.match(/^\s*cookie\s*:\s*(.+)$/i);
      if (m && m[1].trim()) cookies.push(m[1].trim());
    }
  }

  if (cookies.length === 0) {
    return {
      ok: false,
      reason: 'missingCookieInCurl',
      error:
        'No Cookie found in the pasted cURL command. Make sure you are signed in and copy a request to /api/quota or the dashboard page.',
    };
  }

  return finalizeCookieValue(cookies.join('; '), 'curl', detectedOrigin ?? extractOriginFromText(raw));
}

function unescapeJsString(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function parseFromFetch(raw: string): ParsedCloudCredential {
  const detectedOrigin = extractOriginFromText(raw);
  // Match `"cookie": "..."` or `'cookie': '...'` or `cookie: "..."`
  const doubleQuoted = raw.match(/["']?cookie["']?\s*:\s*"((?:[^"\\]|\\.)+)"/i);
  if (doubleQuoted && doubleQuoted[1]) {
    return finalizeCookieValue(unescapeJsString(doubleQuoted[1]), 'fetch', detectedOrigin);
  }
  const singleQuoted = raw.match(/["']?cookie["']?\s*:\s*'((?:[^'\\]|\\.)+)'/i);
  if (singleQuoted && singleQuoted[1]) {
    return finalizeCookieValue(unescapeJsString(singleQuoted[1]), 'fetch', detectedOrigin);
  }

  return {
    ok: false,
    reason: 'missingCookieInFetch',
    error:
      'Browser "Copy as fetch" omits HttpOnly cookies. Please use "Copy as cURL" or "Copy as fetch (Node.js)" in DevTools instead.',
  };
}

function parseFromHeaderBlock(raw: string): ParsedCloudCredential | null {
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const inlineMatch = line.match(/^cookie\s*:\s*(.+)$/i);
    if (inlineMatch && inlineMatch[1].trim()) {
      return finalizeCookieValue(inlineMatch[1].trim(), 'headers', extractOriginFromText(raw));
    }
    const tabMatch = line.match(/^cookie\t+(.+)$/i);
    if (tabMatch && tabMatch[1].trim()) {
      return finalizeCookieValue(tabMatch[1].trim(), 'headers', extractOriginFromText(raw));
    }
    if (/^cookie\s*:?\s*$/i.test(line) && i + 1 < lines.length) {
      const nextLine = lines[i + 1].trim();
      if (nextLine && nextLine.includes('=')) {
        return finalizeCookieValue(nextLine, 'headers', extractOriginFromText(raw));
      }
    }
  }
  return null;
}

export function parseCloudCredentialInput(raw: string): ParsedCloudCredential {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: 'empty',
      error: 'Please paste "Copy as cURL" or a Cookie header from your external browser.',
    };
  }

  // 1. Copy as cURL (bash / zsh / cmd)
  if (/^curl(?:\.exe)?\s+/i.test(trimmed)) {
    return parseFromCurl(trimmed);
  }

  // 2. Copy as fetch / Copy as fetch (Node.js)
  if (/^(?:await\s+)?fetch\s*\(/i.test(trimmed)) {
    return parseFromFetch(trimmed);
  }

  // 3. Copy as PowerShell (-Headers @{"cookie"="..."} or System.Net.Cookie("name", "value", ...))
  const psHeaderMatch = trimmed.match(/["']cookie["']\s*=\s*["']([^"'\r\n]+)["']/i);
  if (psHeaderMatch && psHeaderMatch[1]) {
    return finalizeCookieValue(psHeaderMatch[1], 'headers', extractOriginFromText(trimmed));
  }
  if (/System\.Net\.Cookie/i.test(trimmed)) {
    const psCookies: string[] = [];
    const cookieRe = /System\.Net\.Cookie\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = cookieRe.exec(trimmed)) !== null) {
      psCookies.push(`${m[1]}=${m[2]}`);
    }
    if (psCookies.length > 0) {
      return finalizeCookieValue(psCookies.join('; '), 'headers', extractOriginFromText(trimmed));
    }
  }

  // 4. Multi-line HTTP request headers pasted from DevTools
  if (/[\r\n]/.test(trimmed)) {
    const fromHeaders = parseFromHeaderBlock(trimmed);
    if (fromHeaders) return fromHeaders;
    return {
      ok: false,
      reason: 'invalidFormat',
      error:
        'Could not find a Cookie header in the pasted text. Try DevTools → Network → Right-click a request → "Copy as cURL".',
    };
  }

  // 5. Raw Cookie string or `Cookie: a=1; b=2`
  return finalizeCookieValue(trimmed, 'cookie');
}
