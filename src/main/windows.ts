import path from 'node:path';
import { app, BrowserWindow, screen } from 'electron';
import type { FloatingHudPosition } from '../shared/types';
import { CLOUD_SESSION_PARTITION, getCloudUserAgent } from './cloud-sync';

export interface WindowManagerOptions {
  preloadPath: string;
  devServerUrl?: string;
  distHtmlPath: string;
  getTrayBounds: () => Electron.Rectangle;
  onHudMoved: (pos: FloatingHudPosition) => void;
  onMainWindowClosed?: () => void;
}

const POPOVER_WIDTH = 340;
const POPOVER_DEFAULT_HEIGHT = 460;
const HUD_WIDTH = 228;
const SNAP_THRESHOLD = 20;

export class WindowManager {
  private readonly opts: WindowManagerOptions;
  private popoverWindow: BrowserWindow | null = null;
  private mainWindow: BrowserWindow | null = null;
  private hudWindow: BrowserWindow | null = null;
  private onboardingWindow: BrowserWindow | null = null;
  private cloudLoginWindow: BrowserWindow | null = null;
  private lastPopoverHideAt = 0;

  constructor(opts: WindowManagerOptions) {
    this.opts = opts;
  }

  private loadRoute(win: BrowserWindow, hash: 'popover' | 'main' | 'hud' | 'onboarding'): void {
    if (this.opts.devServerUrl) {
      void win.loadURL(`${this.opts.devServerUrl}#${hash}`);
    } else {
      void win.loadFile(this.opts.distHtmlPath, { hash });
    }
  }

  getAllWindows(): BrowserWindow[] {
    return [this.popoverWindow, this.mainWindow, this.hudWindow, this.onboardingWindow].filter(
      (w): w is BrowserWindow => Boolean(w && !w.isDestroyed())
    );
  }

  // ============================================================================
  // Popover Window (340pt anchored to menu bar / tray)
  // ============================================================================

  ensurePopover(): BrowserWindow {
    if (this.popoverWindow && !this.popoverWindow.isDestroyed()) {
      return this.popoverWindow;
    }

    const isMac = process.platform === 'darwin';
    const win = new BrowserWindow({
      width: POPOVER_WIDTH,
      height: POPOVER_DEFAULT_HEIGHT,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: true,
      hasShadow: true,
      ...(isMac
        ? {
            vibrancy: 'popover',
            visualEffectState: 'active',
            roundedCorners: true,
          }
        : {}),
      webPreferences: {
        preload: this.opts.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    if (isMac) {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    win.on('blur', () => {
      if (!win.isDestroyed() && win.isVisible()) {
        this.lastPopoverHideAt = Date.now();
        win.hide();
      }
    });

    this.loadRoute(win, 'popover');
    this.popoverWindow = win;
    return win;
  }

  togglePopover(): void {
    const win = this.ensurePopover();
    if (win.isVisible()) {
      this.lastPopoverHideAt = Date.now();
      win.hide();
      return;
    }
    // Avoid immediate reopen if blur just hid popover from clicking the tray icon itself
    if (Date.now() - this.lastPopoverHideAt < 180) {
      return;
    }
    this.positionPopover(win);
    win.show();
    win.focus();
  }

  hidePopover(): void {
    if (this.popoverWindow && !this.popoverWindow.isDestroyed() && this.popoverWindow.isVisible()) {
      this.lastPopoverHideAt = Date.now();
      this.popoverWindow.hide();
    }
  }

  resizePopoverHeight(height: number): void {
    if (!this.popoverWindow || this.popoverWindow.isDestroyed()) return;
    const clamped = Math.max(170, Math.min(620, Math.round(height)));
    const bounds = this.popoverWindow.getBounds();
    if (Math.abs(bounds.height - clamped) > 2) {
      this.popoverWindow.setSize(POPOVER_WIDTH, clamped, false);
      if (this.popoverWindow.isVisible()) {
        this.positionPopover(this.popoverWindow);
      }
    }
  }

  private positionPopover(win: BrowserWindow): void {
    const trayBounds = this.opts.getTrayBounds();
    const display = screen.getDisplayMatching(trayBounds);
    const workArea = display.workArea;
    const { width, height } = win.getBounds();

    const centeredX = Math.round(trayBounds.x + trayBounds.width / 2 - width / 2);
    const x = Math.max(
      workArea.x + 8,
      Math.min(centeredX, workArea.x + workArea.width - width - 8)
    );

    let y: number;
    if (process.platform === 'darwin') {
      y = Math.round(trayBounds.y + trayBounds.height + 6);
    } else if (trayBounds.y > workArea.y + workArea.height / 2) {
      // Bottom taskbar (Windows / Linux)
      y = Math.round(trayBounds.y - height - 8);
    } else {
      y = Math.round(trayBounds.y + trayBounds.height + 8);
    }
    y = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - height - 8));
    win.setPosition(x, y, false);
  }

  // ============================================================================
  // Main Window (Quota History + Settings)
  // ============================================================================

  openMainWindow(): BrowserWindow {
    this.hidePopover();

    if (process.platform === 'darwin') {
      void app.dock?.show();
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      this.mainWindow.show();
      this.mainWindow.focus();
      return this.mainWindow;
    }

    const isMac = process.platform === 'darwin';
    const win = new BrowserWindow({
      width: 1020,
      height: 680,
      minWidth: 860,
      minHeight: 520,
      title: 'QuotaCheck',
      show: false,
      ...(isMac
        ? {
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 16, y: 16 },
            vibrancy: 'sidebar',
          }
        : {}),
      webPreferences: {
        preload: this.opts.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.once('ready-to-show', () => {
      win.show();
      win.focus();
    });

    win.on('closed', () => {
      this.mainWindow = null;
      if (
        process.platform === 'darwin' &&
        (!this.onboardingWindow || this.onboardingWindow.isDestroyed()) &&
        (!this.cloudLoginWindow || this.cloudLoginWindow.isDestroyed())
      ) {
        app.dock?.hide();
      }
      this.opts.onMainWindowClosed?.();
    });

    this.loadRoute(win, 'main');
    this.mainWindow = win;
    return win;
  }

  // ============================================================================
  // Floating HUD Window (always-on-top draggable pill with edge snapping)
  // ============================================================================

  syncFloatingHud(enabled: boolean, rowCount: number, savedPos?: FloatingHudPosition): void {
    if (!enabled || rowCount <= 0) {
      if (this.hudWindow && !this.hudWindow.isDestroyed()) {
        this.hudWindow.hide();
      }
      return;
    }

    const height = Math.max(46, Math.min(340, rowCount * 32 + 16));

    if (!this.hudWindow || this.hudWindow.isDestroyed()) {
      const isMac = process.platform === 'darwin';
      const win = new BrowserWindow({
        width: HUD_WIDTH,
        height,
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        focusable: false,
        alwaysOnTop: true,
        hasShadow: true,
        ...(isMac
          ? {
              vibrancy: 'popover',
              visualEffectState: 'active',
              roundedCorners: true,
            }
          : {}),
        webPreferences: {
          preload: this.opts.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });

      if (isMac) {
        win.setAlwaysOnTop(true, 'floating');
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }

      const pos = this.resolveHudPosition(HUD_WIDTH, height, savedPos);
      win.setPosition(pos.x, pos.y, false);

      win.on('moved', () => {
        if (win.isDestroyed()) return;
        const snapped = this.snapHudToEdge(win.getBounds());
        if (snapped.x !== win.getBounds().x || snapped.y !== win.getBounds().y) {
          win.setPosition(snapped.x, snapped.y, false);
        }
        this.opts.onHudMoved({ x: snapped.x, y: snapped.y });
      });

      win.once('ready-to-show', () => {
        if (!win.isDestroyed()) win.showInactive();
      });

      this.loadRoute(win, 'hud');
      this.hudWindow = win;
    } else {
      const bounds = this.hudWindow.getBounds();
      if (Math.abs(bounds.height - height) > 1) {
        this.hudWindow.setSize(HUD_WIDTH, height, false);
      }
      if (!this.hudWindow.isVisible()) {
        const pos = this.resolveHudPosition(HUD_WIDTH, height, savedPos);
        this.hudWindow.setPosition(pos.x, pos.y, false);
        this.hudWindow.showInactive();
      }
    }
  }

  private resolveHudPosition(
    width: number,
    height: number,
    saved?: FloatingHudPosition
  ): FloatingHudPosition {
    if (saved) {
      const displays = screen.getAllDisplays();
      const insideAny = displays.some((d) => {
        const wa = d.workArea;
        return (
          saved.x + width > wa.x + 20 &&
          saved.x < wa.x + wa.width - 20 &&
          saved.y + height > wa.y + 20 &&
          saved.y < wa.y + wa.height - 20
        );
      });
      if (insideAny) return saved;
    }
    const primary = screen.getPrimaryDisplay().workArea;
    return {
      x: Math.round(primary.x + primary.width - width - 16),
      y: Math.round(primary.y + 16),
    };
  }

  private snapHudToEdge(bounds: Electron.Rectangle): FloatingHudPosition {
    const wa = screen.getDisplayMatching(bounds).workArea;
    let { x, y } = bounds;
    const margin = 10;

    if (Math.abs(x - (wa.x + margin)) <= SNAP_THRESHOLD) {
      x = wa.x + margin;
    } else if (Math.abs(x + bounds.width - (wa.x + wa.width - margin)) <= SNAP_THRESHOLD) {
      x = wa.x + wa.width - bounds.width - margin;
    }

    if (Math.abs(y - (wa.y + margin)) <= SNAP_THRESHOLD) {
      y = wa.y + margin;
    } else if (Math.abs(y + bounds.height - (wa.y + wa.height - margin)) <= SNAP_THRESHOLD) {
      y = wa.y + wa.height - bounds.height - margin;
    }

    return { x: Math.round(x), y: Math.round(y) };
  }

  // ============================================================================
  // First-Launch Onboarding Window
  // ============================================================================

  openOnboardingWindow(): BrowserWindow {
    if (this.onboardingWindow && !this.onboardingWindow.isDestroyed()) {
      this.onboardingWindow.focus();
      return this.onboardingWindow;
    }

    const win = new BrowserWindow({
      width: 520,
      height: 500,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: 'Welcome to QuotaCheck',
      show: false,
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset', vibrancy: 'window' }
        : {}),
      webPreferences: {
        preload: this.opts.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.once('ready-to-show', () => {
      win.show();
      win.focus();
    });

    win.on('closed', () => {
      this.onboardingWindow = null;
      if (
        process.platform === 'darwin' &&
        (!this.mainWindow || this.mainWindow.isDestroyed()) &&
        (!this.cloudLoginWindow || this.cloudLoginWindow.isDestroyed())
      ) {
        app.dock?.hide();
      }
    });

    this.loadRoute(win, 'onboarding');
    this.onboardingWindow = win;
    return win;
  }

  closeOnboarding(): void {
    if (this.onboardingWindow && !this.onboardingWindow.isDestroyed()) {
      this.onboardingWindow.close();
    }
  }

  // ============================================================================
  // Embedded Cloud Login Window (isolated persist:quotacheck-cloud partition)
  // ============================================================================

  openCloudLoginWindow(
    targetUrl: string,
    callbacks: {
      onCheckLogin: (url: string) => Promise<boolean>;
      onClosed: () => void;
    }
  ): BrowserWindow {
    if (process.platform === 'darwin') {
      void app.dock?.show();
    }

    if (this.cloudLoginWindow && !this.cloudLoginWindow.isDestroyed()) {
      if (this.cloudLoginWindow.isMinimized()) this.cloudLoginWindow.restore();
      this.cloudLoginWindow.show();
      this.cloudLoginWindow.focus();
      return this.cloudLoginWindow;
    }

    // Security: NEVER attach app preload script to external web content
    const win = new BrowserWindow({
      width: 960,
      height: 720,
      minWidth: 680,
      minHeight: 520,
      title: 'QuotaCheck — Cloud Sign In',
      show: false,
      webPreferences: {
        partition: CLOUD_SESSION_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const cleanUa = getCloudUserAgent(win.webContents.userAgent);
    win.webContents.setUserAgent(cleanUa);

    // Allow SSO / OAuth popups (e.g. Google / Apple / Microsoft login) inside the same isolated partition
    win.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 540,
        height: 680,
        webPreferences: {
          partition: CLOUD_SESSION_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      },
    }));

    win.webContents.on('did-create-window', (childWin) => {
      childWin.webContents.setUserAgent(cleanUa);
    });

    let probeTimer: NodeJS.Timeout | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let completed = false;
    let probing = false;

    const runProbe = () => {
      if (completed || probing || win.isDestroyed()) return;
      probing = true;
      const currentUrl = win.webContents.getURL();
      void callbacks
        .onCheckLogin(currentUrl)
        .then((ok) => {
          if (ok && !completed && !win.isDestroyed()) {
            completed = true;
            win.close();
          }
        })
        .finally(() => {
          probing = false;
        });
    };

    const scheduleCheck = () => {
      if (completed || win.isDestroyed()) return;
      if (probeTimer) clearTimeout(probeTimer);
      probeTimer = setTimeout(runProbe, 600);
    };

    win.webContents.on('did-finish-load', scheduleCheck);
    win.webContents.on('did-navigate-in-page', scheduleCheck);
    pollTimer = setInterval(runProbe, 3_000);

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });

    win.on('closed', () => {
      if (probeTimer) clearTimeout(probeTimer);
      if (pollTimer) clearInterval(pollTimer);
      this.cloudLoginWindow = null;
      if (
        process.platform === 'darwin' &&
        (!this.mainWindow || this.mainWindow.isDestroyed()) &&
        (!this.onboardingWindow || this.onboardingWindow.isDestroyed())
      ) {
        app.dock?.hide();
      }
      if (!completed) {
        callbacks.onClosed();
      }
    });

    void win.loadURL(targetUrl);
    this.cloudLoginWindow = win;
    return win;
  }

  destroyAll(): void {
    if (this.cloudLoginWindow && !this.cloudLoginWindow.isDestroyed()) {
      this.cloudLoginWindow.destroy();
    }
    for (const win of this.getAllWindows()) {
      win.destroy();
    }
  }
}

export function resolveDistHtmlPath(): string {
  return path.join(__dirname, '..', '..', 'dist', 'index.html');
}
