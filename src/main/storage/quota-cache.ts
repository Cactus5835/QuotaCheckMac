import path from 'node:path';
import type { ProviderId, QuotaSnapshot } from '../../shared/types';
import { atomicWriteJson, readJsonSafe } from './atomic-fs';

export interface CachedProviderQuota {
  provider: ProviderId;
  accountKey?: string;
  snapshot: QuotaSnapshot;
  updatedAt: string;
}

interface QuotaCacheFile {
  version: number;
  entries: Partial<Record<ProviderId, CachedProviderQuota>>;
}

export class QuotaCacheStore {
  private readonly filePath: string;
  private data: QuotaCacheFile;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'quota-cache.json');
    const saved = readJsonSafe<QuotaCacheFile>(this.filePath);
    this.data =
      saved && saved.version === 1 && saved.entries && typeof saved.entries === 'object'
        ? saved
        : { version: 1, entries: {} };
  }

  get(provider: ProviderId): CachedProviderQuota | undefined {
    return this.data.entries[provider];
  }

  getAll(): Partial<Record<ProviderId, CachedProviderQuota>> {
    return { ...this.data.entries };
  }

  set(provider: ProviderId, snapshot: QuotaSnapshot, accountKey?: string): void {
    this.data.entries[provider] = {
      provider,
      accountKey,
      snapshot,
      updatedAt: new Date().toISOString(),
    };
    this.save();
  }

  clear(provider: ProviderId): void {
    if (this.data.entries[provider]) {
      delete this.data.entries[provider];
      this.save();
    }
  }

  save(): void {
    atomicWriteJson(this.filePath, this.data);
  }
}
