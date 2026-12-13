import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  AppStatePayload,
  CloudSyncProviderId,
  FloatingHudPosition,
  GlobalProxyConfig,
  MainTab,
  ProviderDisplayConfig,
  ProviderId,
  QuotaCheckBridge,
  SettingsSection,
} from '../shared/types';

const api: QuotaCheckBridge & { resizePopover: (height: number) => void } = {
  getState: () => ipcRenderer.invoke('app:get-state'),
  onStateChange: (cb: (state: AppStatePayload) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AppStatePayload) => cb(payload);
    ipcRenderer.on('app:state-changed', listener);
    return () => {
      ipcRenderer.removeListener('app:state-changed', listener);
    };
  },
  refreshNow: (provider?: ProviderId) => ipcRenderer.invoke('app:refresh-now', provider),
  updateSettings: (patch: Partial<AppSettings>) =>
    ipcRenderer.invoke('app:update-settings', patch),
  updateProviderConfig: (provider: ProviderId, patch: Partial<ProviderDisplayConfig>) =>
    ipcRenderer.invoke('app:update-provider-config', provider, patch),
  reorderServices: (newOrder: ProviderId[]) =>
    ipcRenderer.invoke('app:reorder-services', newOrder),
  startOAuth: (provider: ProviderId) => ipcRenderer.invoke('oauth:start', provider),
  submitOAuthCode: (provider: ProviderId, codeOrUrl: string) =>
    ipcRenderer.invoke('oauth:submit-code', provider, codeOrUrl),
  cancelOAuth: (provider: ProviderId) => ipcRenderer.invoke('oauth:cancel', provider),
  disconnectOAuth: (provider: ProviderId) => ipcRenderer.invoke('oauth:disconnect', provider),
  saveManualCredential: (
    provider: ProviderId,
    value: string,
    kind?: 'apiKey' | 'cookie' | 'token'
  ) => ipcRenderer.invoke('cred:save-manual', provider, value, kind),
  clearManualCredential: (provider: ProviderId) =>
    ipcRenderer.invoke('cred:clear-manual', provider),
  testProxy: (proxy: GlobalProxyConfig) => ipcRenderer.invoke('net:test-proxy', proxy),
  openCloudLogin: () => ipcRenderer.invoke('cloud:open-login'),
  logoutCloudSession: () => ipcRenderer.invoke('cloud:logout-session'),
  saveCloudCookie: (cookie: string) => ipcRenderer.invoke('cloud:save-cookie', cookie),
  clearCloudCookie: () => ipcRenderer.invoke('cloud:clear-cookie'),
  testCloudConnection: () => ipcRenderer.invoke('cloud:test-connection'),
  syncCloudNow: (provider?: CloudSyncProviderId) => ipcRenderer.invoke('cloud:sync-now', provider),
  clearCloudSnapshots: () => ipcRenderer.invoke('cloud:clear-snapshots'),
  openMainWindow: (tab: MainTab, section?: SettingsSection) =>
    ipcRenderer.invoke('window:open-main', tab, section),
  hidePopover: () => ipcRenderer.invoke('window:hide-popover'),
  setFloatingHudPosition: (pos: FloatingHudPosition) =>
    ipcRenderer.invoke('window:set-hud-pos', pos),
  openExternal: (url: string) => ipcRenderer.invoke('app:open-external', url),
  launchAgyLogin: () => ipcRenderer.invoke('app:launch-agy-login'),
  completeOnboarding: () => ipcRenderer.invoke('app:complete-onboarding'),
  getDiagnostics: () => ipcRenderer.invoke('diag:get'),
  exportDiagnostics: () => ipcRenderer.invoke('diag:export'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  resizePopover: (height: number) => ipcRenderer.send('window:resize-popover', height),
};

contextBridge.exposeInMainWorld('quotaCheck', api);
