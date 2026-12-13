import path from 'node:path';
import {
  createDefaultProviderConfig,
  createDefaultSettings,
  DEFAULT_SERVICE_ORDER,
  normalizeServiceOrder,
} from '../../shared/providers';
import type {
  AppSettings,
  ProviderDisplayConfig,
  ProviderId,
  RefreshIntervalMinutes,
} from '../../shared/types';
import { atomicWriteJson, readJsonSafe } from './atomic-fs';

const VALID_INTERVALS = new Set<RefreshIntervalMinutes>([1, 2, 3, 5, 10]);

export class SettingsStore {
  private readonly filePath: string;
  private settings: AppSettings;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'settings.json');
    this.settings = this.loadFromDisk();
  }

  get(): AppSettings {
    return structuredClone(this.settings);
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const next: AppSettings = {
      ...this.settings,
      ...patch,
      proxy: patch.proxy ? { ...this.settings.proxy, ...patch.proxy } : this.settings.proxy,
      alerts: patch.alerts ? { ...this.settings.alerts, ...patch.alerts } : this.settings.alerts,
      providers: patch.providers
        ? this.mergeProviders(this.settings.providers, patch.providers)
        : this.settings.providers,
      serviceOrder: patch.serviceOrder
        ? normalizeServiceOrder(patch.serviceOrder)
        : this.settings.serviceOrder,
    };

    if (!VALID_INTERVALS.has(next.refreshIntervalMinutes)) {
      next.refreshIntervalMinutes = 2;
    }

    this.settings = next;
    atomicWriteJson(this.filePath, this.settings);
    return this.get();
  }

  updateProvider(provider: ProviderId, patch: Partial<ProviderDisplayConfig>): AppSettings {
    const current = this.settings.providers[provider] ?? createDefaultProviderConfig(provider);
    return this.update({
      providers: {
        ...this.settings.providers,
        [provider]: {
          ...current,
          ...patch,
        },
      },
    });
  }

  reorderServices(newOrder: ProviderId[]): AppSettings {
    return this.update({ serviceOrder: normalizeServiceOrder(newOrder) });
  }

  private mergeProviders(
    base: Record<ProviderId, ProviderDisplayConfig>,
    incoming: Partial<Record<ProviderId, Partial<ProviderDisplayConfig>>>
  ): Record<ProviderId, ProviderDisplayConfig> {
    const result = {} as Record<ProviderId, ProviderDisplayConfig>;
    for (const id of DEFAULT_SERVICE_ORDER) {
      result[id] = {
        ...createDefaultProviderConfig(id),
        ...(base[id] ?? {}),
        ...(incoming[id] ?? {}),
      };
    }
    return result;
  }

  private loadFromDisk(): AppSettings {
    const defaults = createDefaultSettings();
    const saved = readJsonSafe<Partial<AppSettings>>(this.filePath);
    if (!saved || typeof saved !== 'object') {
      return defaults;
    }

    const providers = this.mergeProviders(defaults.providers, saved.providers ?? {});
    const refreshIntervalMinutes = VALID_INTERVALS.has(
      saved.refreshIntervalMinutes as RefreshIntervalMinutes
    )
      ? (saved.refreshIntervalMinutes as RefreshIntervalMinutes)
      : defaults.refreshIntervalMinutes;

    return {
      ...defaults,
      ...saved,
      version: 1,
      serviceOrder: normalizeServiceOrder(saved.serviceOrder),
      providers,
      refreshIntervalMinutes,
      proxy: {
        ...defaults.proxy,
        ...(saved.proxy ?? {}),
      },
      alerts: {
        ...defaults.alerts,
        ...(saved.alerts ?? {}),
      },
    };
  }
}
