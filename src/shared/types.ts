export type ProviderId =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'cursor'
  | 'commandCode'
  | 'opencodeGo'
  | 'copilot';

export type CloudSyncProviderId = 'codex' | 'antigravity' | 'commandCode' | 'copilot';
export type CloudProviderCode = 0 | 1 | 2 | 3;

export interface CloudCodexData {
  short?: number;
  shortTime?: number;
  week?: number;
  weekTime?: number;
  passes?: number;
}

export interface CloudAntigravityData {
  short?: number;
  shortTime?: number;
  week?: number;
  weekTime?: number;
  other_short?: number;
  other_shortTime?: number;
  other_week?: number;
  other_weekTime?: number;
}

export interface CloudCommandCodeData {
  short?: number;
  shortTime?: number;
  week?: number;
  weekTime?: number;
  month?: number;
  monthTime?: number;
}

export interface CloudCopilotData {
  month?: number;
  used?: number;
  total?: number;
}

export type CloudQuotaData =
  | CloudCodexData
  | CloudAntigravityData
  | CloudCommandCodeData
  | CloudCopilotData;

export interface CloudQuotaRecord {
  provider: CloudProviderCode;
  at: number;
  data: CloudQuotaData | null;
}

export interface CloudQuotaPostPayload {
  provider: CloudProviderCode;
  at: number;
  data: CloudQuotaData;
}

export type CloudHeartbeatMinutes = 5 | 10 | 15 | 30;

export interface CloudSyncSettings {
  enabled: boolean;
  baseUrl: string;
  heartbeatMinutes: CloudHeartbeatMinutes;
  providers: Record<CloudSyncProviderId, boolean>;
}

export type CloudAuthStatus =
  | 'signedOut'
  | 'connected'
  | 'expired'
  | 'checking'
  | 'error';

export type CloudAuthSource = 'cookie' | 'none';

export type CloudErrorCode =
  | 'auth'
  | 'forbidden'
  | 'network'
  | 'http'
  | 'invalidUrl'
  | 'payload';

export interface CloudProviderSyncStatus {
  provider: CloudSyncProviderId;
  providerCode: CloudProviderCode;
  inFlight: boolean;
  lastPushedAt?: string;
  lastPushedDataAt?: number;
  lastError?: string;
  remoteAt?: number;
  remoteData?: CloudQuotaData | null;
}

export interface CloudSyncRuntimeState {
  authStatus: CloudAuthStatus;
  authSource: CloudAuthSource;
  manualCookieConfigured: boolean;
  pausedForAuth: boolean;
  syncing: boolean;
  lastCheckedAt?: string;
  lastSyncedAt?: string;
  lastError?: string;
  lastErrorCode?: CloudErrorCode;
  lastClearedAt?: number;
  providers: Record<CloudSyncProviderId, CloudProviderSyncStatus>;
}

export interface CloudSyncActionResult {
  ok: boolean;
  synced?: number;
  skipped?: number;
  failed?: number;
  at?: number;
  status?: CloudAuthStatus;
  error?: string;
}

export type AuthMode = 'auto' | 'local' | 'oauth';

export type AuthSource =
  | 'local-file'
  | 'local-keychain'
  | 'local-desktop'
  | 'local-sqlite'
  | 'local-cli'
  | 'local-env'
  | 'oauth'
  | 'manual-key'
  | 'none';

export type AuthSourceCategory = 'local' | 'oauth' | 'manual' | 'none';

export type QuotaLimitKind = 'fiveHour' | 'weekly' | 'modelWeekly' | 'monthly' | 'unknown';

export interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string;
  windowSeconds?: number;
  count?: number;
  total?: number;
  usedCount?: number;
}

export interface QuotaLimit {
  id: string;
  kind: QuotaLimitKind;
  displayName: string;
  window: QuotaWindow;
  isActive?: boolean;
}

export interface QuotaSnapshot {
  provider: ProviderId;
  primaryLimit?: QuotaLimit;
  secondaryLimit?: QuotaLimit;
  auxiliaryLimits: QuotaLimit[];
  modelLimits: QuotaLimit[];
  isUnlimited?: boolean;
  planType?: string;
  fetchedAt: string;
}

export interface AccountSummary {
  email?: string;
  displayName?: string;
  planType?: string;
  accountId?: string;
  source: AuthSource;
  sourceCategory: AuthSourceCategory;
  sourceDetail?: string;
}

export type NetworkFailureKind =
  | 'offline'
  | 'cannotConnect'
  | 'timedOut'
  | 'tls'
  | 'proxyUnavailable'
  | 'other';

export type QuotaErrorCode =
  | 'missingToken'
  | 'credentialsExpired'
  | 'http'
  | 'network'
  | 'transport'
  | 'decode'
  | 'tokenRefreshFailed'
  | 'cliMissing'
  | 'signedOut'
  | 'entitlementError';

export interface QuotaFailure {
  code: QuotaErrorCode;
  message: string;
  httpStatus?: number;
  networkKind?: NetworkFailureKind;
  intercepted?: boolean;
  rateLimited?: boolean;
  authFailure?: boolean;
}

export interface ProviderRuntimeState {
  provider: ProviderId;
  snapshot?: QuotaSnapshot;
  account?: AccountSummary;
  localDetected: boolean;
  localSourceDetail?: string;
  oauthConfigured: boolean;
  oauthEmail?: string;
  manualKeyConfigured: boolean;
  lastSuccessAt?: string;
  lastAttemptAt?: string;
  backoffUntil?: string;
  failureCooldownUntil?: string;
  consecutiveFailures: number;
  inFlight: boolean;
  lastError?: string;
  lastErrorCode?: QuotaErrorCode;
  lastErrorIsNetwork: boolean;
}

export type ServiceStatusIndicator =
  | 'none'
  | 'minor'
  | 'major'
  | 'critical'
  | 'maintenance'
  | 'unknown';

export interface ServiceStatusSnapshot {
  indicator: ServiceStatusIndicator;
  description?: string;
  updatedAt?: string;
  fetchedAt: string;
  failed?: boolean;
}

export type ProxyMode = 'system' | 'manual';
export type ProxyType = 'http' | 'socks5';

export interface GlobalProxyConfig {
  mode: ProxyMode;
  type: ProxyType;
  host: string;
  port: number;
}

export type ProxyUnavailableReason = 'manualIncomplete' | 'invalidHost' | 'invalidPort';

export type ProxyResolution =
  | { kind: 'system' }
  | { kind: 'proxy'; type: ProxyType; host: string; port: number; address: string; url: string }
  | { kind: 'unavailable'; reason: ProxyUnavailableReason };

export type MenuBarWindowChoice = 'primary' | 'weekly' | 'both';
export type ThemeMode = 'system' | 'light' | 'dark';
export type LanguageMode = 'auto' | 'zh' | 'en';
export type ResolvedLanguage = 'zh' | 'en';
export type RefreshIntervalMinutes = 1 | 2 | 3 | 5 | 10;

export interface ProviderDisplayConfig {
  enabled: boolean;
  menuBar: boolean;
  popover: boolean;
  floatingHud: boolean;
  authMode: AuthMode;
}

export interface AlertSettings {
  enabled: boolean;
  fiveHourThreshold: number;
  weeklyThreshold: number;
}

export interface FloatingHudPosition {
  x: number;
  y: number;
}

export interface AppSettings {
  version: number;
  serviceOrder: ProviderId[];
  providers: Record<ProviderId, ProviderDisplayConfig>;
  menuBarWindow: MenuBarWindowChoice;
  refreshIntervalMinutes: RefreshIntervalMinutes;
  proxy: GlobalProxyConfig;
  popoverShowsEmail: boolean;
  showServiceStatus: boolean;
  floatingHudEnabled: boolean;
  floatingHudPosition?: FloatingHudPosition;
  alerts: AlertSettings;
  language: LanguageMode;
  theme: ThemeMode;
  privacyMode: boolean;
  launchAtLogin: boolean;
  onboardingCompleted: boolean;
  copilotCustomClientId: string;
  cloudSync: CloudSyncSettings;
}

export interface QuotaHistorySample {
  seriesKey: string;
  provider: ProviderId;
  limitId: string;
  limitKind: 'fiveHour' | 'weekly';
  remainingPercent: number;
  resetsAt?: string;
  sampledAt: string;
}

export interface QuotaHistoryEvent {
  id: string;
  seriesKey: string;
  provider: ProviderId;
  limitId: string;
  limitKind: 'fiveHour' | 'weekly';
  sampledAt: string;
  previousRemaining: number;
  remainingPercent: number;
  deltaPercent?: number;
  resetsAt?: string;
  isResetRecovery?: boolean;
}

export interface QuotaHistoryData {
  version: number;
  lastSamples: Record<string, QuotaHistorySample>;
  events: QuotaHistoryEvent[];
}

export interface OAuthFlowState {
  provider: ProviderId;
  status: 'idle' | 'pending' | 'awaiting-code' | 'device-code' | 'success' | 'error';
  userCode?: string;
  verificationUri?: string;
  authorizeUrl?: string;
  message?: string;
}

export type MainTab = 'history' | 'settings';
export type SettingsSection = 'services' | 'display' | 'refresh' | 'cloud' | 'general';

export interface DiagnosticLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  scope: string;
  message: string;
}

export interface AppStatePayload {
  settings: AppSettings;
  resolvedLanguage: ResolvedLanguage;
  resolvedTheme: 'light' | 'dark';
  platform: NodeJS.Platform;
  appVersion: string;
  providers: Record<ProviderId, ProviderRuntimeState>;
  serviceStatuses: Partial<Record<ProviderId, ServiceStatusSnapshot>>;
  cloudSync: CloudSyncRuntimeState;
  history: QuotaHistoryData;
  oauthFlows: Partial<Record<ProviderId, OAuthFlowState>>;
  mainTab: MainTab;
  settingsSection: SettingsSection;
  cloudConnectNonce: number;
  cloudConnectPrompt: boolean;
  isRefreshing: boolean;
}

export interface ProxyTestResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface QuotaCheckBridge {
  getState: () => Promise<AppStatePayload>;
  onStateChange: (cb: (state: AppStatePayload) => void) => () => void;
  refreshNow: (provider?: ProviderId) => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  updateProviderConfig: (
    provider: ProviderId,
    patch: Partial<ProviderDisplayConfig>
  ) => Promise<AppSettings>;
  reorderServices: (newOrder: ProviderId[]) => Promise<AppSettings>;
  startOAuth: (provider: ProviderId) => Promise<OAuthFlowState>;
  submitOAuthCode: (provider: ProviderId, codeOrUrl: string) => Promise<OAuthFlowState>;
  cancelOAuth: (provider: ProviderId) => Promise<void>;
  disconnectOAuth: (provider: ProviderId) => Promise<void>;
  saveManualCredential: (
    provider: ProviderId,
    value: string,
    kind?: 'apiKey' | 'cookie' | 'token'
  ) => Promise<{ ok: boolean; error?: string }>;
  clearManualCredential: (provider: ProviderId) => Promise<void>;
  testProxy: (proxy: GlobalProxyConfig) => Promise<ProxyTestResult>;
  openCloudLogin: () => Promise<{ ok: boolean; error?: string }>;
  saveCloudCookie: (
    cookieOrCurl: string
  ) => Promise<{ ok: boolean; verified?: boolean; error?: string }>;
  clearCloudCookie: () => Promise<void>;
  testCloudConnection: () => Promise<CloudSyncActionResult>;
  syncCloudNow: (provider?: CloudSyncProviderId) => Promise<CloudSyncActionResult>;
  clearCloudSnapshots: () => Promise<CloudSyncActionResult>;
  readClipboardText: () => Promise<string>;
  openMainWindow: (tab: MainTab, section?: SettingsSection) => Promise<void>;
  hidePopover: () => Promise<void>;
  setFloatingHudPosition: (pos: FloatingHudPosition) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  launchAgyLogin: () => Promise<{ ok: boolean; message: string }>;
  completeOnboarding: () => Promise<void>;
  getDiagnostics: () => Promise<DiagnosticLogEntry[]>;
  exportDiagnostics: () => Promise<{ ok: boolean; filePath?: string; error?: string }>;
  quitApp: () => Promise<void>;
}
