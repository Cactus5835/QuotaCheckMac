import { spawn } from 'node:child_process';
import type { AccountSummary, QuotaLimit, QuotaSnapshot, QuotaWindow } from '../../shared/types';
import { detectLocalAntigravity } from '../auth/local-credentials';
import { buildSubprocessProxyEnv } from '../network';
import {
  preserveFutureResetDates,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderFetchResult,
  type ProviderProbeInfo,
} from './types';

const GROUPED_ORDER = [
  'gemini-5h',
  'gemini-weekly',
  'gemini-carbon-wtu-weekly',
  'claude-5h',
  'claude-weekly',
  'gemini-argon-wtu-weekly',
];

function parseDateIso(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function clearUnstartedReset(win: QuotaWindow | undefined): QuotaWindow | undefined {
  if (!win) return undefined;
  if (win.usedPercent === 0 && win.resetsAt) {
    return { ...win, resetsAt: undefined };
  }
  return win;
}

export function parseAntigravityCliResponse(
  root: Record<string, unknown>,
  nowMs = Date.now()
): QuotaSnapshot | undefined {
  const status = typeof root.status === 'string' ? root.status : 'SUCCESS';
  if (status !== 'SUCCESS') return undefined;

  const command = root.command as Record<string, unknown> | undefined;
  const data = (command?.data as Record<string, unknown> | undefined) ??
    (root.data as Record<string, unknown> | undefined) ??
    root;
  const groups = Array.isArray(data.groups) ? (data.groups as Array<Record<string, unknown>>) : [];

  const bucketsById = new Map<string, { displayName: string; kind: QuotaLimit['kind']; window: QuotaWindow }>();

  const adoptMin = (
    id: string,
    displayName: string,
    kind: QuotaLimit['kind'],
    remainingFraction: number,
    resetsAt: string | undefined,
    windowSeconds: number
  ) => {
    const usedPercent = Math.max(0, Math.min(100, (1 - remainingFraction) * 100));
    const remainingPercent = Math.max(0, Math.min(100, remainingFraction * 100));
    const candidate: QuotaWindow = { usedPercent, remainingPercent, resetsAt, windowSeconds };
    const existing = bucketsById.get(id);
    if (!existing || remainingPercent < existing.window.remainingPercent) {
      bucketsById.set(id, { displayName, kind, window: candidate });
    }
  };

  for (const group of groups) {
    const groupName = String(group.name ?? group.displayName ?? '').toLowerCase();
    const buckets = Array.isArray(group.buckets)
      ? (group.buckets as Array<Record<string, unknown>>)
      : [];

    for (const bucket of buckets) {
      if (bucket.disabled === true) continue;
      const rawFrac = bucket.remaining_fraction ?? bucket.remainingFraction;
      const frac = typeof rawFrac === 'number' ? rawFrac : typeof rawFrac === 'string' ? Number(rawFrac) : NaN;
      if (!Number.isFinite(frac) || frac < 0 || frac > 1) continue;

      const id = String(bucket.id ?? bucket.bucketId ?? '').toLowerCase();
      const name = String(bucket.name ?? bucket.displayName ?? '').toLowerCase();
      const resetsAt = parseDateIso(bucket.reset_time ?? bucket.resetTime);

      if (id === 'gemini-argon-wtu-weekly') {
        adoptMin('gemini-argon-wtu-weekly', 'Gemini 4 Argon', 'modelWeekly', frac, resetsAt, 7 * 86400);
        continue;
      }
      if (id === 'gemini-carbon-wtu-weekly') {
        adoptMin('gemini-carbon-wtu-weekly', 'Gemini 4 Carbon', 'modelWeekly', frac, resetsAt, 7 * 86400);
        continue;
      }

      const isGemini = id.startsWith('gemini') || name.includes('gemini') || groupName.includes('gemini');
      const isWeekly = id.includes('weekly') || name.includes('weekly') || name.includes('7d');

      if (isGemini) {
        if (isWeekly) {
          adoptMin('gemini-weekly', 'Gemini WK', 'weekly', frac, resetsAt, 7 * 86400);
        } else {
          adoptMin('gemini-5h', 'Gemini 5H', 'fiveHour', frac, resetsAt, 5 * 3600);
        }
      } else {
        if (isWeekly) {
          adoptMin('claude-weekly', 'Claude WK', 'weekly', frac, resetsAt, 7 * 86400);
        } else {
          adoptMin('claude-5h', 'Claude 5H', 'fiveHour', frac, resetsAt, 5 * 3600);
        }
      }
    }
  }

  const limits: QuotaLimit[] = [];
  for (const id of GROUPED_ORDER) {
    const entry = bucketsById.get(id);
    if (!entry) continue;
    const win = clearUnstartedReset(entry.window)!;
    limits.push({
      id,
      kind: entry.kind,
      displayName: entry.displayName,
      window: win,
    });
  }

  if (limits.length === 0) return undefined;

  return {
    provider: 'antigravity',
    primaryLimit: limits[0],
    secondaryLimit: limits[1],
    auxiliaryLimits: limits.slice(2),
    modelLimits: [],
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function runAgyCommand(
  cliPath: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const cleanEnv: NodeJS.ProcessEnv = {
      ...env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      BROWSER: process.platform === 'win32' ? 'cmd /c exit 0' : '/usr/bin/true',
    };
    delete cleanEnv.GEMINI_API_KEY;
    delete cleanEnv.GOOGLE_API_KEY;

    const child = spawn(cliPath, args, {
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (code: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish(null, true);
    }, 20_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(-1, false));
    child.on('close', (code) => finish(code, false));
  });
}

function extractFirstJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object') return direct as Record<string, unknown>;
  } catch {
    // Try finding outermost JSON object
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const sliced = JSON.parse(trimmed.slice(start, end + 1));
      if (sliced && typeof sliced === 'object') return sliced as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export const antigravityProvider: ProviderAdapter = {
  id: 'antigravity',

  async probe(ctx): Promise<ProviderProbeInfo> {
    const info = detectLocalAntigravity({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
    });
    return {
      localDetected: Boolean(info.cliPath && info.hasLogin),
      localSourceDetail: info.sourceDetail,
      oauthConfigured: false,
      manualKeyConfigured: false,
    };
  },

  async fetch(ctx): Promise<ProviderFetchResult> {
    const nowMs = ctx.nowMs ?? Date.now();
    const info = detectLocalAntigravity({
      ...ctx.envOptions,
      allowKeychain: ctx.allowKeychain,
    });
    const baseAccount: AccountSummary = {
      email: info.email,
      source: 'local-cli',
      sourceCategory: 'local',
      sourceDetail: info.sourceDetail ?? 'agy CLI',
    };

    if (!info.cliPath) {
      return {
        ok: false,
        failure: {
          code: 'cliMissing',
          message: 'Official `agy` CLI not found. Install agy CLI to query Antigravity quota.',
        },
        account: baseAccount,
      };
    }

    if (!info.hasLogin || info.expiredWithoutRefresh) {
      return {
        ok: false,
        failure: {
          code: 'signedOut',
          authFailure: true,
          message: 'Antigravity sign-in missing or expired. Run `agy` in terminal to sign in.',
        },
        account: baseAccount,
      };
    }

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

    // Try fast `agy usage --json` (quotaflow.py style), then fallback to `agy -p "/usage" --output-format json` (cc-bar style)
    const nullLog = process.platform === 'win32' ? 'NUL' : '/dev/null';
    let run = await runAgyCommand(info.cliPath, ['usage', '--json'], env);
    let parsedJson = extractFirstJsonObject(run.stdout);
    let snapshot = parsedJson ? parseAntigravityCliResponse(parsedJson, nowMs) : undefined;

    if (!snapshot) {
      run = await runAgyCommand(
        info.cliPath,
        ['-p', '/usage', '--output-format', 'json', '--log-file', nullLog],
        env
      );
      parsedJson = extractFirstJsonObject(run.stdout);
      snapshot = parsedJson ? parseAntigravityCliResponse(parsedJson, nowMs) : undefined;
    }

    if (snapshot) {
      const merged = preserveFutureResetDates(snapshot, ctx.previousSnapshot, nowMs);
      return {
        ok: true,
        snapshot: merged,
        account: baseAccount,
        accountKey: info.email || info.signature || 'antigravity-primary',
      };
    }

    const combinedErr = `${run.stderr} ${run.stdout}`.toLowerCase();
    if (combinedErr.includes('429') || combinedErr.includes('rate limit') || combinedErr.includes('quota exceeded')) {
      return {
        ok: false,
        failure: { code: 'http', httpStatus: 429, rateLimited: true, message: 'HTTP 429 rate limited' },
        account: baseAccount,
      };
    }
    if (
      combinedErr.includes('401') ||
      combinedErr.includes('invalid_grant') ||
      combinedErr.includes('not logged in') ||
      combinedErr.includes('sign in')
    ) {
      return {
        ok: false,
        failure: {
          code: 'signedOut',
          authFailure: true,
          message: 'Antigravity session signed out. Please re-authenticate via `agy`.',
        },
        account: baseAccount,
      };
    }

    return {
      ok: false,
      failure: {
        code: run.timedOut ? 'network' : 'transport',
        networkKind: run.timedOut ? 'timedOut' : undefined,
        message: run.timedOut ? 'agy CLI timed out' : 'Failed to parse agy CLI quota response',
      },
      account: baseAccount,
    };
  },
};
