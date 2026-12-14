import path from 'node:path';
import type { AlertSettings, ProviderId, QuotaLimit, QuotaSnapshot } from '../../shared/types';
import { atomicWriteJson, readJsonSafe } from './atomic-fs';

interface FiredAlertRecord {
  key: string;
  cycleTag: string;
  firedAt: string;
}

interface AlertStoreFile {
  version: number;
  fired: Record<string, FiredAlertRecord>;
}

export interface LowQuotaTrigger {
  provider: ProviderId;
  limit: QuotaLimit;
  remainingPercent: number;
  threshold: number;
}

function buildCycleTag(limit: QuotaLimit): string {
  if (limit.window.resetsAt) {
    const ms = Date.parse(limit.window.resetsAt);
    if (Number.isFinite(ms)) {
      // Bucket to nearest 5 minutes to avoid jitter re-firing
      return `reset:${Math.round(ms / (5 * 60 * 1000))}`;
    }
  }
  return 'no-reset';
}

export class QuotaAlertStore {
  private readonly filePath: string;
  private data: AlertStoreFile;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'quota-alerts.json');
    const saved = readJsonSafe<AlertStoreFile>(this.filePath);
    this.data =
      saved && saved.version === 1 && saved.fired && typeof saved.fired === 'object'
        ? saved
        : { version: 1, fired: {} };
  }

  evaluate(
    provider: ProviderId,
    accountKey: string,
    snapshot: QuotaSnapshot,
    settings: AlertSettings,
    nowMs = Date.now(),
  ): LowQuotaTrigger[] {
    if (!settings.enabled || snapshot.isUnlimited) return [];

    const triggers: LowQuotaTrigger[] = [];
    const limits = [snapshot.primaryLimit, snapshot.secondaryLimit].filter((l): l is QuotaLimit =>
      Boolean(l),
    );
    let mutated = false;

    for (const limit of limits) {
      const threshold =
        limit.kind === 'fiveHour'
          ? settings.fiveHourThreshold
          : limit.kind === 'weekly' || limit.kind === 'monthly' || limit.kind === 'unknown'
            ? settings.weeklyThreshold
            : 0;

      if (threshold <= 0) continue;
      const remaining = Math.round(Math.max(0, Math.min(100, limit.window.remainingPercent)));
      const recordKey = `${provider}:${accountKey}:${limit.id}`;
      const cycleTag = buildCycleTag(limit);
      const existing = this.data.fired[recordKey];

      // Clear prior alert if reset cycle advanced or quota recovered clearly above threshold
      if (existing) {
        if (existing.cycleTag !== cycleTag) {
          delete this.data.fired[recordKey];
          mutated = true;
        } else if (existing.cycleTag === 'no-reset' && remaining >= threshold + 15) {
          delete this.data.fired[recordKey];
          mutated = true;
        }
      }

      if (remaining <= threshold && !this.data.fired[recordKey]) {
        this.data.fired[recordKey] = {
          key: recordKey,
          cycleTag,
          firedAt: new Date(nowMs).toISOString(),
        };
        mutated = true;
        triggers.push({
          provider,
          limit,
          remainingPercent: remaining,
          threshold,
        });
      }
    }

    if (mutated) {
      atomicWriteJson(this.filePath, this.data);
    }

    return triggers;
  }

  clearProvider(provider: ProviderId): void {
    let mutated = false;
    for (const key of Object.keys(this.data.fired)) {
      if (key.startsWith(`${provider}:`)) {
        delete this.data.fired[key];
        mutated = true;
      }
    }
    if (mutated) {
      atomicWriteJson(this.filePath, this.data);
    }
  }
}
