import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerMonitor,
  shell,
} from 'electron';
import type {
  AppSettings,
  AppStatePayload,
  CloudSyncProviderId,
  FloatingHudPosition,
  MainTab,
  ProviderDisplayConfig,
  ProviderId,
  SettingsSection,
} from '../shared/types';
import { AppStateController } from './app-state';
import { CloudSyncManager, ElectronCloudTransport } from './cloud-sync';
import { OAuthVaultStore } from './storage/oauth-vault';
import { TrayManager } from './tray';
import { resolveDistHtmlPath, WindowManager } from './windows';

if (process.env.QUOTACHECK_SMOKE_TEST === '1') {
  const smokeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotacheck-smoke-'));
  app.setPath('userData', smokeDir);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let appState: AppStateController | null = null;
let trayManager: TrayManager | null = null;
let windowManager: WindowManager | null = null;

function syncHudAndTray(payload: AppStatePayload): void {
  if (trayManager) {
    void trayManager.update(payload);
  }
  if (windowManager) {
    const hudRows = payload.settings.serviceOrder.filter((id) => {
      const cfg = payload.settings.providers[id];
      return Boolean(cfg?.enabled && cfg.floatingHud);
    }).length;
    windowManager.syncFloatingHud(
      payload.settings.floatingHudEnabled,
      hudRows,
      payload.settings.floatingHudPosition,
    );
  }
}

function broadcastState(payload: AppStatePayload): void {
  syncHudAndTray(payload);
  if (!windowManager) return;
  for (const win of windowManager.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('app:state-changed', payload);
    }
  }
}

function setupAppMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: 'QuotaCheck',
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Settings…',
                accelerator: 'CmdOrCtrl+,',
                click: () => {
                  appState?.setNavigation('settings');
                  windowManager?.openMainWindow();
                },
              },
              {
                label: 'Quota History',
                accelerator: 'CmdOrCtrl+1',
                click: () => {
                  appState?.setNavigation('history');
                  windowManager?.openMainWindow();
                },
              },
              {
                label: 'Refresh Now',
                accelerator: 'CmdOrCtrl+R',
                click: () => {
                  void appState?.refreshNow();
                },
              },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'close' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers(): void {
  ipcMain.handle('app:get-state', () => appState?.getPayload());
  ipcMain.handle('app:refresh-now', (_e, provider?: ProviderId) => appState?.refreshNow(provider));
  ipcMain.handle('app:update-settings', (_e, patch: Partial<AppSettings>) =>
    appState?.updateSettings(patch),
  );
  ipcMain.handle(
    'app:update-provider-config',
    (_e, provider: ProviderId, patch: Partial<ProviderDisplayConfig>) =>
      appState?.updateProviderConfig(provider, patch),
  );
  ipcMain.handle('app:reorder-services', (_e, newOrder: ProviderId[]) =>
    appState?.reorderServices(newOrder),
  );
  ipcMain.handle('oauth:start', (_e, provider: ProviderId) => appState?.startOAuth(provider));
  ipcMain.handle('oauth:submit-code', (_e, provider: ProviderId, codeOrUrl: string) =>
    appState?.submitOAuthCode(provider, codeOrUrl),
  );
  ipcMain.handle('oauth:cancel', (_e, provider: ProviderId) => appState?.cancelOAuth(provider));
  ipcMain.handle('oauth:disconnect', (_e, provider: ProviderId) =>
    appState?.disconnectOAuth(provider),
  );
  ipcMain.handle(
    'cred:save-manual',
    (_e, provider: ProviderId, value: string, kind?: 'apiKey' | 'cookie' | 'token') =>
      appState?.saveManualCredential(provider, value, kind),
  );
  ipcMain.handle('cred:clear-manual', (_e, provider: ProviderId) =>
    appState?.clearManualCredential(provider),
  );
  ipcMain.handle('cloud:open-login', () => appState?.openCloudLogin());
  ipcMain.handle('cloud:save-cookie', (_e, cookie: string) => appState?.saveCloudCookie(cookie));
  ipcMain.handle('cloud:clear-cookie', () => appState?.clearCloudCookie());
  ipcMain.handle('cloud:test-connection', () => appState?.testCloudConnection());
  ipcMain.handle('cloud:sync-now', (_e, provider?: CloudSyncProviderId) =>
    appState?.syncCloudNow(provider),
  );
  ipcMain.handle('clipboard:read-text', () => clipboard.readText());
  ipcMain.handle('window:open-main', (_e, tab: MainTab, section?: SettingsSection) => {
    appState?.setNavigation(tab, section);
    windowManager?.openMainWindow();
  });
  ipcMain.handle('window:hide-popover', () => {
    windowManager?.hidePopover();
  });
  ipcMain.handle('window:set-hud-pos', (_e, pos: FloatingHudPosition) => {
    appState?.updateSettings({ floatingHudPosition: pos });
  });
  ipcMain.on('window:resize-popover', (_e, height: number) => {
    if (typeof height === 'number' && Number.isFinite(height)) {
      windowManager?.resizePopoverHeight(height);
    }
  });
  ipcMain.handle('app:open-external', async (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });
  ipcMain.handle('app:launch-agy-login', () => appState?.launchAgyLogin());
  ipcMain.handle('app:complete-onboarding', () => {
    appState?.updateSettings({ onboardingCompleted: true });
    windowManager?.closeOnboarding();
  });
  ipcMain.handle('diag:get', () => appState?.getDiagnostics() ?? []);
  ipcMain.handle('diag:export', async () => {
    if (!appState) return { ok: false, error: 'Not ready' };
    try {
      const report = appState.formatDiagnosticReport();
      const result = await dialog.showSaveDialog({
        title: 'Export Redacted Diagnostics',
        defaultPath: path.join(app.getPath('desktop'), 'quotacheck-diagnostics.txt'),
        filters: [{ name: 'Text Log', extensions: ['txt', 'log'] }],
      });
      if (result.canceled || !result.filePath) {
        return { ok: false };
      }
      fs.writeFileSync(result.filePath, report, 'utf8');
      return { ok: true, filePath: result.filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
  ipcMain.handle('app:quit', () => {
    app.quit();
  });
}

app.on('second-instance', () => {
  appState?.setNavigation('history');
  windowManager?.openMainWindow();
});

app.on('activate', () => {
  appState?.setNavigation('history');
  windowManager?.openMainWindow();
});

app.on('window-all-closed', () => {
  // Stay resident in status bar / system tray across macOS, Windows, and Linux
});

app.on('before-quit', () => {
  appState?.shutdown();
  trayManager?.destroy();
  windowManager?.destroyAll();
});

void app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    app.dock?.hide();
  }

  setupAppMenu();
  registerIpcHandlers();

  const dataDir = path.join(app.getPath('userData'), 'QuotaCheckData');
  const preloadPath = path.join(__dirname, '..', 'preload', 'index.js');
  const devServerUrl =
    process.env.VITE_DEV_SERVER_URL ||
    (process.argv.includes('--dev') ? 'http://localhost:5173' : undefined);
  const distHtmlPath = resolveDistHtmlPath();

  appState = new AppStateController(dataDir, {
    getSystemLocale: () => app.getLocale(),
    getSystemDarkMode: () => nativeTheme.shouldUseDarkColors,
    getAppVersion: () => app.getVersion(),
    openExternal: (url) => shell.openExternal(url),
    openMainWindow: () => {
      windowManager?.openMainWindow();
    },
    sendNotification: (title, body, target) => {
      if (Notification.isSupported()) {
        const notif = new Notification({ title, body });
        notif.on('click', () => {
          appState?.setNavigation(target?.tab ?? 'history', target?.section);
          windowManager?.openMainWindow();
        });
        notif.show();
      }
    },
    setLaunchAtLogin: (enabled) => {
      try {
        app.setLoginItemSettings({ openAtLogin: enabled });
      } catch {
        // Not supported on some Linux environments
      }
    },
    onStateBroadcast: broadcastState,
  });

  trayManager = new TrayManager({
    onTogglePopover: () => windowManager?.togglePopover(),
    onRefresh: () => void appState?.refreshNow(),
    onOpenHistory: () => {
      appState?.setNavigation('history');
      windowManager?.openMainWindow();
    },
    onOpenSettings: () => {
      appState?.setNavigation('settings');
      windowManager?.openMainWindow();
    },
    onToggleHud: () => {
      const cur = appState?.settingsStore.get().floatingHudEnabled ?? false;
      appState?.updateSettings({ floatingHudEnabled: !cur });
    },
    onQuit: () => app.quit(),
  });

  windowManager = new WindowManager({
    preloadPath,
    devServerUrl,
    distHtmlPath,
    getTrayBounds: () => trayManager?.getBounds() ?? { x: 0, y: 0, width: 24, height: 24 },
    onHudMoved: (pos) => {
      appState?.updateSettings({ floatingHudPosition: pos });
    },
  });

  trayManager.init();
  windowManager.ensurePopover();

  powerMonitor.on('suspend', () => appState?.scheduler.onSystemSuspend());
  powerMonitor.on('resume', () => appState?.scheduler.onSystemResume());
  powerMonitor.on('lock-screen', () => appState?.scheduler.onScreenLock());
  powerMonitor.on('unlock-screen', () => appState?.scheduler.onScreenUnlock());
  nativeTheme.on('updated', () => appState?.broadcast());

  await appState.bootstrap();

  if (process.env.QUOTACHECK_SMOKE_TEST === '1') {
    const errors: string[] = [];
    const checkWindow = async (label: string, win: Electron.BrowserWindow) => {
      win.webContents.on('console-message', (details) => {
        const level = details.level;
        if (level === 'warning' || level === 'error') {
          errors.push(`${label} console(${level}): ${details.message}`);
        }
      });
      win.webContents.on('render-process-gone', (_e, details) => {
        errors.push(`${label} render-process-gone: ${details.reason}`);
      });
      if (win.webContents.isLoading()) {
        await new Promise<void>((resolve) =>
          win.webContents.once('did-finish-load', () => resolve()),
        );
      }
      // Allow React mount + IPC state load
      await new Promise((r) => setTimeout(r, 700));
      const info = (await win.webContents.executeJavaScript(`({
        hasBridge: typeof window.quotaCheck === 'object',
        textLen: (document.body.innerText || '').trim().length,
        title: document.title,
        route: document.body.getAttribute('data-route'),
        theme: document.documentElement.getAttribute('data-theme')
      })`)) as { hasBridge: boolean; textLen: number; title: string; route: string; theme: string };
      return info;
    };

    try {
      const popoverWin = windowManager.ensurePopover();
      const popoverInfo = await checkWindow('popover', popoverWin);

      // Wait briefly for macOS status bar SVG->PNG @2x rasterization to finish
      await new Promise((r) => setTimeout(r, 600));
      const traySize = trayManager.getLastRenderedSize();
      const trayBounds = trayManager.getBounds();

      appState.setNavigation('settings', 'cloud');
      const mainWin = windowManager.openMainWindow();
      const mainInfo = await checkWindow('main', mainWin);

      // Enable HUD temporarily to verify Floating HUD window renders cleanly
      appState.updateSettings({ floatingHudEnabled: true });
      await new Promise((r) => setTimeout(r, 700));
      const hudWins = windowManager
        .getAllWindows()
        .filter((w) => w !== popoverWin && w !== mainWin);
      const hudInfo = hudWins[0] ? await checkWindow('hud', hudWins[0]) : null;

      // Verify Onboarding window renders cleanly too
      const onboardingWin = windowManager.openOnboardingWindow();
      const onboardingInfo = await checkWindow('onboarding', onboardingWin);
      windowManager.closeOnboarding();

      // Verify real Electron Chromium wire headers for Cloud Sync (GET/POST + Cookie + Origin + X-QuotaCheck)
      const wireCheck = await new Promise<{
        ok: boolean;
        methods: string[];
        originMatched: boolean;
        cookieMatched: boolean;
        quotaHeaderMatched: boolean;
        noLeakedInternalHeaders: boolean;
      }>((resolve) => {
        const seen: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
        let records: unknown[] = [];
        const server = http.createServer((req, res) => {
          let body = '';
          req.on('data', (chunk) => {
            body += String(chunk);
          });
          req.on('end', () => {
            seen.push({ method: req.method || '', headers: req.headers, body });
            if (req.url === '/api/quota' && req.method === 'GET') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ records, archive: [] }));
              return;
            }
            if (req.url === '/api/quota' && req.method === 'POST') {
              res.writeHead(405);
              res.end('{"error":"read-only"}');
              return;
            }
            if (req.url === '/api/quota/mac' && req.method === 'POST') {
              res.setHeader('Content-Type', 'application/json');
              if (req.headers['x-quotacheck'] !== 'QuotaCheckMac/1') {
                res.writeHead(403).end('{}');
                return;
              }
              try {
                const { snapshots } = JSON.parse(body);
                const [snap] = snapshots;
                const limit = snap.primaryLimit;
                if (
                  snapshots.length !== 1 ||
                  snap.provider !== 'codex' ||
                  !Array.isArray(snap.modelLimits) ||
                  !Array.isArray(snap.auxiliaryLimits) ||
                  limit.window.remainingPercent !== 75 ||
                  'usedPercent' in limit.window
                ) {
                  throw new Error('invalid snapshot');
                }
                records = [
                  {
                    provider: snap.provider,
                    at: Date.parse(snap.fetchedAt),
                    data: {
                      source: 'QuotaCheckMac',
                      unlimited: false,
                      rows: [
                        {
                          label: limit.displayName,
                          kind: limit.kind,
                          active: true,
                          remaining: limit.window.remainingPercent,
                          reset: null,
                        },
                      ],
                    },
                  },
                ];
                res.end('{"ok":true,"source":"QuotaCheckMac"}');
              } catch {
                res.writeHead(400).end('{"error":"invalid-snapshot"}');
              }
              return;
            }
            res.writeHead(404);
            res.end('{}');
          });
        });

        server.listen(0, '127.0.0.1', async () => {
          try {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            const origin = `http://127.0.0.1:${port}`;
            // Keep automatic provider refreshes out of the synthetic wire test.
            const settings = appState!.settingsStore.get();
            const cloud = new CloudSyncManager({
              getSettings: () => ({ ...settings.cloudSync, enabled: true, baseUrl: origin }),
              getLanguage: () => 'en',
              getSnapshots: () => ({}),
              vault: new OAuthVaultStore(path.join(app.getPath('userData'), 'wire-test')),
              transport: new ElectronCloudTransport(appState!.network),
              logger: appState!.logger,
              sendExpiryNotification: () => {},
              onStateChange: () => {},
            });
            await cloud.saveManualCookie(
              `curl '${origin}/api/quota' \\\n  -H 'accept: application/json' \\\n  -b 'session_test=abc123; _puid=42'`,
            );
            await cloud.onProviderSnapshotUpdated('codex', {
              provider: 'codex',
              primaryLimit: {
                id: 'five-hour',
                kind: 'fiveHour',
                displayName: '5HOUR',
                window: { usedPercent: 25, remainingPercent: 75 },
              },
              auxiliaryLimits: [],
              modelLimits: [],
              fetchedAt: new Date().toISOString(),
            });
            const remote = cloud.getState().providers.codex.remoteData;

            const postReq = seen.find((s) => s.method === 'POST');
            const originMatched = postReq?.headers.origin === origin;
            const cookieMatched = seen.every(
              (s) => s.headers.cookie === 'session_test=abc123; _puid=42',
            );
            const quotaHeaderMatched =
              postReq?.headers['x-quotacheck'] === 'QuotaCheckMac/1' &&
              String(postReq?.headers['content-type'] || '').includes('application/json');
            const noLeakedInternalHeaders = seen.every(
              (s) => !('x-qc-origin' in s.headers) && !('x-qc-cookie' in s.headers),
            );
            resolve({
              ok:
                seen.map((s) => s.method).join(',') === 'GET,POST,GET' &&
                remote?.rows[0]?.remaining === 75 &&
                originMatched &&
                cookieMatched &&
                quotaHeaderMatched &&
                noLeakedInternalHeaders,
              methods: seen.map((s) => s.method),
              originMatched,
              cookieMatched,
              quotaHeaderMatched,
              noLeakedInternalHeaders,
            });
          } catch (err) {
            errors.push(`cloud wireCheck error: ${String(err)}`);
            resolve({
              ok: false,
              methods: [],
              originMatched: false,
              cookieMatched: false,
              quotaHeaderMatched: false,
              noLeakedInternalHeaders: false,
            });
          } finally {
            server.close();
          }
        });
      });

      // Verify macOS status bar 3-provider dual-window badge (83%/51%, 67%/92%, 100%/0%) renders with zero right-edge clipping
      let badgeCheck: {
        ok: boolean;
        width: number;
        height: number;
        pixelWidth: number;
        rightmostInkPx: number;
        rightMarginPx: number;
        measured: Record<string, number>;
      } | null = null;
      if (process.platform === 'darwin') {
        const badge = await trayManager.rasterizeMacBadge(
          ['codex', 'antigravity', 'commandCode'],
          {
            codex: {
              provider: 'codex',
              primaryLimit: {
                id: 'five-hour',
                kind: 'fiveHour',
                displayName: '5H',
                window: { usedPercent: 17, remainingPercent: 83 },
              },
              secondaryLimit: {
                id: 'weekly',
                kind: 'weekly',
                displayName: 'WK',
                window: { usedPercent: 49, remainingPercent: 51 },
              },
              auxiliaryLimits: [],
              modelLimits: [],
              fetchedAt: new Date().toISOString(),
            },
            antigravity: {
              provider: 'antigravity',
              primaryLimit: {
                id: 'gemini-5h',
                kind: 'fiveHour',
                displayName: 'Gemini 5H',
                window: { usedPercent: 33, remainingPercent: 67 },
              },
              secondaryLimit: {
                id: 'gemini-weekly',
                kind: 'weekly',
                displayName: 'Gemini WK',
                window: { usedPercent: 8, remainingPercent: 92 },
              },
              auxiliaryLimits: [],
              modelLimits: [],
              fetchedAt: new Date().toISOString(),
            },
            commandCode: {
              provider: 'commandCode',
              primaryLimit: {
                id: 'command-code-five-hour',
                kind: 'fiveHour',
                displayName: '5H',
                window: { usedPercent: 0, remainingPercent: 100 },
              },
              secondaryLimit: {
                id: 'command-code-weekly',
                kind: 'weekly',
                displayName: 'WK',
                window: { usedPercent: 100, remainingPercent: 0 },
              },
              auxiliaryLimits: [],
              modelLimits: [],
              fetchedAt: new Date().toISOString(),
            },
          },
          'both',
        );
        if (process.env.QUOTACHECK_BADGE_OUT) {
          fs.mkdirSync(path.dirname(process.env.QUOTACHECK_BADGE_OUT), { recursive: true });
          fs.writeFileSync(process.env.QUOTACHECK_BADGE_OUT, badge.png);
        }
        badgeCheck = {
          ok: badge.rightMarginPx >= 4,
          width: badge.width,
          height: badge.height,
          pixelWidth: badge.pixelWidth,
          rightmostInkPx: badge.rightmostInkPx,
          rightMarginPx: badge.rightMarginPx,
          measured: badge.measured,
        };
      }

      const summary = {
        ok:
          errors.length === 0 &&
          popoverInfo.hasBridge &&
          popoverInfo.textLen > 0 &&
          mainInfo.hasBridge &&
          mainInfo.textLen > 0 &&
          Boolean(hudInfo?.hasBridge) &&
          onboardingInfo.hasBridge &&
          onboardingInfo.textLen > 0 &&
          wireCheck.ok &&
          (process.platform !== 'darwin' ||
            (Boolean(traySize && traySize.width > 0) && Boolean(badgeCheck?.ok))),
        platform: process.platform,
        traySize,
        trayBounds,
        badgeCheck,
        popoverInfo,
        mainInfo,
        hudInfo,
        onboardingInfo,
        wireCheck,
        errors,
      };
      console.log('QUOTACHECK_SMOKE_RESULT=' + JSON.stringify(summary));
      app.exit(summary.ok ? 0 : 1);
    } catch (err) {
      console.error('QUOTACHECK_SMOKE_ERROR=', err);
      app.exit(1);
    }
    return;
  }

  if (
    !appState.settingsStore.get().onboardingCompleted &&
    process.env.QUOTACHECK_SKIP_ONBOARDING !== '1'
  ) {
    windowManager.openOnboardingWindow();
  }
});
