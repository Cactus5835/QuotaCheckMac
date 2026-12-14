import crypto from 'node:crypto';
import path from 'node:path';
import type {
  ProviderId,
  QuotaHistoryData,
  QuotaHistoryEvent,
  QuotaHistorySample,
  QuotaLimit,
  QuotaSnapshot,
} from '../../shared/types';
import { atomicWriteJson, readJsonSafe } from './atomic-fs';

const RETENTION_DAYS = 15;
const RESET_JITTER_MS = 10_000;
const WRITE_THROTTLE_MS = 15 * 60 * 1000;

function startOfLocalDayMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function sameResetWindow(aIso?: string, bIso?: string): boolean {
  if (!aIso || !bIso) return false;
  const a = Date.parse(aIso);
  const b = Date.parse(bIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= RESET_JITTER_MS;
}

export function makeSeriesKey(
  provider: ProviderId,
  accountKey: string,
  limitKind: 'fiveHour' | 'weekly',
): string {
  return `${provider}:${accountKey}:${limitKind}`;
}

export class QuotaHistoryStore {
  private readonly filePath: string;
  private data: QuotaHistoryData;
  private dirty = false;
  private lastWrittenAt = 0;

  constructor(dataDir: string, nowMs = Date.now()) {
    this.filePath = path.join(dataDir, 'quota-history.json');
    const saved = readJsonSafe<QuotaHistoryData>(this.filePath);
    if (saved && saved.version === 1 && saved.lastSamples && Array.isArray(saved.events)) {
      this.data = saved;
    } else {
      this.data = { version: 1, lastSamples: {}, events: [] };
    }
    this.pruneOld(nowMs);
  }

  getData(): QuotaHistoryData {
    return structuredClone(this.data);
  }

  recordSnapshot(
    provider: ProviderId,
    accountKey: string,
    snapshot: QuotaSnapshot,
    nowMs = Date.now(),
  ): boolean {
    const standardLimits: Array<{ limit: QuotaLimit; kind: 'fiveHour' | 'weekly' }> = [];
    const seenKinds = new Set<'fiveHour' | 'weekly'>();

    for (const candidate of [snapshot.primaryLimit, snapshot.secondaryLimit]) {
      if (!candidate) continue;
      if (
        (candidate.kind === 'fiveHour' || candidate.kind === 'weekly') &&
        !seenKinds.has(candidate.kind)
      ) {
        seenKinds.add(candidate.kind);
        standardLimits.push({ limit: candidate, kind: candidate.kind });
      }
    }

    // For providers like Cursor or Copilot whose primary limit is billing-cycle/monthly (unknown/monthly),
    // record primary as 'weekly' timeline series so users still get historical tracking.
    if (standardLimits.length === 0 && snapshot.primaryLimit && !snapshot.isUnlimited) {
      standardLimits.push({ limit: snapshot.primaryLimit, kind: 'weekly' });
    }

    let changed = false;
    const sampledAt = new Date(nowMs).toISOString();

    for (const { limit, kind } of standardLimits) {
      const seriesKey = makeSeriesKey(provider, accountKey, kind);
      const roundedRemaining = Math.round(
        Math.max(0, Math.min(100, limit.window.remainingPercent)),
      );
      const prev = this.data.lastSamples[seriesKey];
      const nextSample: QuotaHistorySample = {
        seriesKey,
        provider,
        limitId: limit.id,
        limitKind: kind,
        remainingPercent: roundedRemaining,
        resetsAt: limit.window.resetsAt,
        sampledAt,
      };

      if (!prev) {
        this.data.lastSamples[seriesKey] = nextSample;
        changed = true;
        continue;
      }

      // If limit ID changed completely, reset baseline for this series
      if (prev.limitId !== limit.id) {
        this.data.lastSamples[seriesKey] = nextSample;
        this.data.events = this.data.events.filter((e) => e.seriesKey !== seriesKey);
        changed = true;
        continue;
      }

      const prevResetMs = prev.resetsAt ? Date.parse(prev.resetsAt) : NaN;
      const windowExpired = Number.isFinite(prevResetMs) && nowMs >= prevResetMs - RESET_JITTER_MS;
      const crossedResetWindow =
        (prev.resetsAt &&
          nextSample.resetsAt &&
          !sameResetWindow(prev.resetsAt, nextSample.resetsAt)) ||
        windowExpired;

      if (roundedRemaining !== prev.remainingPercent) {
        const isRecovery = crossedResetWindow || roundedRemaining > prev.remainingPercent;
        const event: QuotaHistoryEvent = {
          id: `${seriesKey}:${nowMs}:${crypto.randomBytes(3).toString('hex')}`,
          seriesKey,
          provider,
          limitId: limit.id,
          limitKind: kind,
          sampledAt,
          previousRemaining: prev.remainingPercent,
          remainingPercent: roundedRemaining,
          deltaPercent: isRecovery ? undefined : roundedRemaining - prev.remainingPercent,
          resetsAt: nextSample.resetsAt,
          isResetRecovery: isRecovery || undefined,
        };
        this.data.events.push(event);
        changed = true;
      } else if (crossedResetWindow) {
        changed = true;
      }

      this.data.lastSamples[seriesKey] = nextSample;
    }

    if (changed) {
      this.pruneOld(nowMs);
      this.dirty = true;
    }
    return changed;
  }

  flush(force = false, nowMs = Date.now()): boolean {
    if (!this.dirty) return false;
    if (!force && this.lastWrittenAt > 0 && nowMs - this.lastWrittenAt < WRITE_THROTTLE_MS) {
      return false;
    }
    this.pruneOld(nowMs);
    atomicWriteJson(this.filePath, this.data);
    this.dirty = false;
    this.lastWrittenAt = nowMs;
    return true;
  }

  pruneOld(nowMs = Date.now()): void {
    const cutoffMs = startOfLocalDayMs(nowMs) - (RETENTION_DAYS - 1) * 24 * 60 * 60 * 1000;
    this.data.events = this.data.events.filter((event) => {
      const ts = Date.parse(event.sampledAt);
      return Number.isFinite(ts) && ts >= cutoffMs;
    });
    for (const [key, sample] of Object.entries(this.data.lastSamples)) {
      const ts = Date.parse(sample.sampledAt);
      if (!Number.isFinite(ts) || ts < cutoffMs) {
        delete this.data.lastSamples[key];
      }
    }
  }
}
