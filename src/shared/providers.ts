import { createDefaultCloudSyncSettings } from './cloud-sync';
import type { AppSettings, ProviderDisplayConfig, ProviderId } from './types';

export type OAuthStrategyKind =
  | 'pkce-loopback'
  | 'pkce-code'
  | 'device-flow'
  | 'workos-poll'
  | 'cli-guided'
  | 'api-key';

export interface ProviderDescriptor {
  id: ProviderId;
  title: string;
  shortTitle: string;
  vendor: string;
  accentLight: string;
  accentDark: string;
  supportsLocal: boolean;
  supportsOAuth: boolean;
  supportsManualKey: boolean;
  supportsCookieImport?: boolean;
  supportsStatusPage: boolean;
  oauthKind: OAuthStrategyKind;
  defaultEnabled: boolean;
  defaultMenuBar: boolean;
  minRefreshSeconds: number;
}

export const DEFAULT_SERVICE_ORDER: ProviderId[] = [
  'codex',
  'claude',
  'antigravity',
  'cursor',
  'copilot',
  'commandCode',
  'opencodeGo',
];

export const PROVIDER_DESCRIPTORS: Record<ProviderId, ProviderDescriptor> = {
  codex: {
    id: 'codex',
    title: 'Codex',
    shortTitle: 'Codex',
    vendor: 'OpenAI',
    accentLight: '#6C6C70',
    accentDark: '#98989D',
    supportsLocal: true,
    supportsOAuth: true,
    supportsManualKey: true,
    supportsStatusPage: true,
    oauthKind: 'pkce-loopback',
    defaultEnabled: true,
    defaultMenuBar: true,
    minRefreshSeconds: 60,
  },
  claude: {
    id: 'claude',
    title: 'Claude Code',
    shortTitle: 'Claude',
    vendor: 'Anthropic',
    accentLight: '#D97757',
    accentDark: '#E68A6E',
    supportsLocal: true,
    supportsOAuth: true,
    supportsManualKey: false,
    supportsStatusPage: true,
    oauthKind: 'pkce-code',
    defaultEnabled: true,
    defaultMenuBar: true,
    minRefreshSeconds: 60,
  },
  antigravity: {
    id: 'antigravity',
    title: 'Antigravity',
    shortTitle: 'Agy',
    vendor: 'Google',
    accentLight: '#4285F4',
    accentDark: '#669DF6',
    supportsLocal: true,
    supportsOAuth: false,
    supportsManualKey: false,
    supportsStatusPage: false,
    oauthKind: 'cli-guided',
    defaultEnabled: true,
    defaultMenuBar: true,
    minRefreshSeconds: 300,
  },
  cursor: {
    id: 'cursor',
    title: 'Cursor',
    shortTitle: 'Cursor',
    vendor: 'Cursor',
    accentLight: '#2C2C2E',
    accentDark: '#DCDCE0',
    supportsLocal: true,
    supportsOAuth: true,
    supportsManualKey: false,
    supportsCookieImport: true,
    supportsStatusPage: true,
    oauthKind: 'workos-poll',
    defaultEnabled: false,
    defaultMenuBar: false,
    minRefreshSeconds: 60,
  },
  copilot: {
    id: 'copilot',
    title: 'GitHub Copilot',
    shortTitle: 'Copilot',
    vendor: 'GitHub',
    accentLight: '#24292F',
    accentDark: '#58A6FF',
    supportsLocal: true,
    supportsOAuth: true,
    supportsManualKey: true,
    supportsStatusPage: false,
    oauthKind: 'device-flow',
    defaultEnabled: true,
    defaultMenuBar: false,
    minRefreshSeconds: 60,
  },
  commandCode: {
    id: 'commandCode',
    title: 'Command Code',
    shortTitle: 'CmdCode',
    vendor: 'Command Code',
    accentLight: '#18181B',
    accentDark: '#71717A',
    supportsLocal: true,
    supportsOAuth: false,
    supportsManualKey: true,
    supportsStatusPage: false,
    oauthKind: 'api-key',
    defaultEnabled: false,
    defaultMenuBar: false,
    minRefreshSeconds: 60,
  },
  opencodeGo: {
    id: 'opencodeGo',
    title: 'OpenCode Go',
    shortTitle: 'OpenCode',
    vendor: 'OpenCode',
    accentLight: '#0F766E',
    accentDark: '#26A69A',
    supportsLocal: true,
    supportsOAuth: false,
    supportsManualKey: true,
    supportsStatusPage: false,
    oauthKind: 'api-key',
    defaultEnabled: false,
    defaultMenuBar: false,
    minRefreshSeconds: 60,
  },
};

export const ALL_PROVIDERS: ProviderDescriptor[] = DEFAULT_SERVICE_ORDER.map(
  (id) => PROVIDER_DESCRIPTORS[id]
);

export function createDefaultProviderConfig(id: ProviderId): ProviderDisplayConfig {
  const desc = PROVIDER_DESCRIPTORS[id];
  return {
    enabled: desc.defaultEnabled,
    menuBar: desc.defaultMenuBar,
    popover: true,
    floatingHud: desc.defaultEnabled,
    authMode: 'auto',
  };
}

export function createDefaultSettings(): AppSettings {
  const providers = {} as Record<ProviderId, ProviderDisplayConfig>;
  for (const id of DEFAULT_SERVICE_ORDER) {
    providers[id] = createDefaultProviderConfig(id);
  }
  return {
    version: 1,
    serviceOrder: [...DEFAULT_SERVICE_ORDER],
    providers,
    menuBarWindow: 'primary',
    refreshIntervalMinutes: 2,
    proxy: {
      mode: 'system',
      type: 'http',
      host: '127.0.0.1',
      port: 7890,
    },
    popoverShowsEmail: true,
    showServiceStatus: true,
    floatingHudEnabled: false,
    alerts: {
      enabled: true,
      fiveHourThreshold: 15,
      weeklyThreshold: 15,
    },
    language: 'auto',
    theme: 'system',
    privacyMode: false,
    launchAtLogin: false,
    onboardingCompleted: false,
    copilotCustomClientId: '',
    cloudSync: createDefaultCloudSyncSettings(),
  };
}

export function normalizeServiceOrder(order: unknown): ProviderId[] {
  const valid = new Set<ProviderId>(DEFAULT_SERVICE_ORDER);
  const result: ProviderId[] = [];
  if (Array.isArray(order)) {
    for (const item of order) {
      if (typeof item === 'string' && valid.has(item as ProviderId) && !result.includes(item as ProviderId)) {
        result.push(item as ProviderId);
      }
    }
  }
  for (const id of DEFAULT_SERVICE_ORDER) {
    if (!result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

export function isProviderQuotaActive(settings: AppSettings, provider: ProviderId): boolean {
  const cfg = settings.providers[provider];
  if (!cfg || !cfg.enabled) return false;
  return cfg.menuBar || cfg.popover || (settings.floatingHudEnabled && cfg.floatingHud);
}
