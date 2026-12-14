import type {
  CloudLimit,
  CloudSnapshot,
  CloudQuotaRecord,
  CloudQuotaPostPayload,
  CloudSyncProviderId,
  CloudSyncSettings,
  QuotaLimit,
  QuotaSnapshot,
} from './types';

export const DEFAULT_CLOUD_BASE_URL = 'https://ai-reset-watch-7m3q.classy-birch-7211.chatgpt.site';

export const CLOUD_SYNC_PROVIDERS: CloudSyncProviderId[] = [
  'codex',
  'antigravity',
  'commandCode',
  'copilot',
  'claude',
  'cursor',
  'opencodeGo',
];

export const MAX_CLOUD_PAYLOAD_BYTES = 128 * 1024;

export function isCloudSyncProvider(provider: unknown): provider is CloudSyncProviderId {
  return CLOUD_SYNC_PROVIDERS.some((id) => id === provider);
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
      claude: false,
      cursor: false,
      opencodeGo: false,
    },
  };
}

export type NormalizedCloudUrlResult =
  | {
      ok: true;
      baseUrl: string;
      origin: string;
      apiUrl: string;
      uploadUrl: string;
      loginUrl: string;
    }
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
    uploadUrl: `${origin}/api/quota/mac`,
    loginUrl: parsed.hostname.endsWith('.chatgpt.site')
      ? `${origin}/signin-with-chatgpt?return_to=%2F`
      : origin,
  };
}

const kinds = ['fiveHour', 'weekly', 'modelWeekly', 'monthly', 'unknown'];

function validMs(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 1e12 && ms < 1e13;
}

function validNumber(value: number, max = 1e12): boolean {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

function checkDate(value: string, field: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!validMs(ms)) throw new Error(field);
  return ms;
}

function cloudLimit(limit: QuotaLimit): CloudLimit {
  if (!limit?.window || !kinds.includes(limit.kind)) throw new Error('kind / window');
  const { kind, displayName, isActive } = limit;
  if (typeof displayName !== 'string' || displayName.length > 128)
    throw new Error('displayName (≤128)');
  if (isActive !== undefined && typeof isActive !== 'boolean') throw new Error('isActive');
  const { remainingPercent, resetsAt, count, total, usedCount } = limit.window;
  if (!validNumber(remainingPercent, 100)) throw new Error('remainingPercent (0–100)');
  if (resetsAt != null) checkDate(resetsAt, 'resetsAt');
  for (const [key, value] of Object.entries({ count, total, usedCount })) {
    if (value != null && !validNumber(value)) throw new Error(key + ' (0–10¹²)');
  }
  return {
    kind,
    displayName,
    isActive,
    window: { remainingPercent, resetsAt, count, total, usedCount },
  };
}

export function buildCloudQuotaPayload(
  inputs: QuotaSnapshot[],
  nowMs = Date.now(),
): CloudQuotaPostPayload {
  if (!inputs.length || inputs.length > 7) throw new Error('snapshots (1–7)');
  const seen = new Set<CloudSyncProviderId>();
  const snapshots = inputs.map((input) => {
    const {
      provider,
      fetchedAt,
      primaryLimit,
      secondaryLimit,
      auxiliaryLimits,
      modelLimits,
      isUnlimited,
    } = input;
    if (!isCloudSyncProvider(provider) || seen.has(provider)) throw new Error('provider');
    seen.add(provider);
    if (checkDate(fetchedAt, 'fetchedAt') > nowMs + 60_000) throw new Error('fetchedAt (> +60s)');
    if (isUnlimited !== undefined && typeof isUnlimited !== 'boolean')
      throw new Error('isUnlimited');
    if (!Array.isArray(auxiliaryLimits) || !Array.isArray(modelLimits)) {
      throw new Error('auxiliaryLimits / modelLimits');
    }
    const size =
      Number(primaryLimit != null) +
      Number(secondaryLimit != null) +
      auxiliaryLimits.length +
      modelLimits.length;
    if (size > 64 || (!size && !isUnlimited)) throw new Error('limits (1–64)');
    return {
      provider,
      fetchedAt,
      isUnlimited,
      primaryLimit: primaryLimit == null ? undefined : cloudLimit(primaryLimit),
      secondaryLimit: secondaryLimit == null ? undefined : cloudLimit(secondaryLimit),
      auxiliaryLimits: Array.from(auxiliaryLimits, cloudLimit),
      modelLimits: Array.from(modelLimits, cloudLimit),
    };
  });
  const payload = { snapshots };
  if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_CLOUD_PAYLOAD_BYTES) {
    throw new Error('payload (>128 KiB)');
  }
  return payload;
}

export function computeCloudPayloadFingerprint({ fetchedAt, ...data }: CloudSnapshot): string {
  return JSON.stringify(data);
}

export function isCloudRecord(value: unknown): value is CloudQuotaRecord {
  const rec = value as CloudQuotaRecord;
  if (!isCloudSyncProvider(rec?.provider) || !validMs(rec.at)) return false;
  const data = rec.data;
  if (typeof data?.unlimited !== 'boolean' || !Array.isArray(data.rows)) return false;
  return (
    (data.unlimited || data.rows.length > 0) &&
    data.rows.length <= 64 &&
    data.rows.every(
      (row) =>
        typeof row?.label === 'string' &&
        kinds.includes(row.kind) &&
        typeof row.active === 'boolean' &&
        (row.reset === null || validMs(row.reset)) &&
        (row.remaining === null || validNumber(row.remaining, 100)) &&
        [row.count, row.total, row.used].every((n) => n == null || validNumber(n)),
    )
  );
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
  detectedOrigin?: string,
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
  let normalized = command.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');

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

  return finalizeCookieValue(
    cookies.join('; '),
    'curl',
    detectedOrigin ?? extractOriginFromText(raw),
  );
}

function unescapeJsString(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, '\\');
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
