import { BrowserWindow, Menu, nativeImage, nativeTheme, Tray } from 'electron';
import { tr } from '../shared/i18n';
import { APP_PLACEHOLDER_LOGO } from '../shared/logos';
import { buildMenuBarBadgeSvg } from '../shared/menubar-svg';
import { PROVIDER_DESCRIPTORS } from '../shared/providers';
import { formatMenuBarPercent } from '../shared/status';
import type { AppStatePayload, ProviderId, QuotaSnapshot } from '../shared/types';

export interface TrayCallbacks {
  onTogglePopover: () => void;
  onRefresh: () => void;
  onOpenHistory: () => void;
  onOpenSettings: () => void;
  onToggleHud: () => void;
  onQuit: () => void;
}

const RASTERIZER_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:0;background:transparent;">
<canvas id="c"></canvas>
<script>
window.renderSvgToPng = function(svgString, width, height, scale) {
  return new Promise(function(resolve, reject) {
    var img = new Image();
    img.onload = function() {
      var c = document.getElementById('c');
      c.width = Math.ceil(width * scale);
      c.height = Math.ceil(height * scale);
      var ctx = c.getContext('2d');
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.drawImage(img, 0, 0, width, height);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = function() { reject(new Error('SVG load failed')); };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgString);
  });
};
</script>
</body>
</html>`;

export class TrayManager {
  private tray: Tray | null = null;
  private rasterizer: BrowserWindow | null = null;
  private rasterizerReady: Promise<void> | null = null;
  private lastRenderKey = '';
  private lastRenderedSize: { width: number; height: number } | null = null;
  private renderSeq = 0;
  private readonly callbacks: TrayCallbacks;

  constructor(callbacks: TrayCallbacks) {
    this.callbacks = callbacks;
  }

  getLastRenderedSize(): { width: number; height: number } | null {
    return this.lastRenderedSize;
  }

  init(): void {
    const initialIcon = this.createFallbackSquareIcon();
    this.tray = new Tray(initialIcon);
    this.tray.setToolTip('QuotaCheck');

    if (process.platform === 'darwin') {
      this.tray.setIgnoreDoubleClickEvents(true);
    }

    this.tray.on('click', () => {
      this.callbacks.onTogglePopover();
    });

    this.tray.on('right-click', () => {
      if (this.tray) {
        this.tray.popUpContextMenu();
      }
    });

    this.ensureRasterizer();
  }

  getBounds(): Electron.Rectangle {
    if (!this.tray) return { x: 0, y: 0, width: 24, height: 24 };
    return this.tray.getBounds();
  }

  destroy(): void {
    if (this.rasterizer && !this.rasterizer.isDestroyed()) {
      this.rasterizer.destroy();
    }
    this.rasterizer = null;
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.destroy();
    }
    this.tray = null;
  }

  async update(state: AppStatePayload): Promise<void> {
    if (!this.tray || this.tray.isDestroyed()) return;

    const { settings, providers, resolvedLanguage } = state;
    const visibleProviders: ProviderId[] = settings.serviceOrder.filter((id) => {
      const cfg = settings.providers[id];
      return Boolean(cfg?.enabled && cfg.menuBar);
    });

    const snapshots: Partial<Record<ProviderId, QuotaSnapshot>> = {};
    for (const id of settings.serviceOrder) {
      if (providers[id]?.snapshot) {
        snapshots[id] = providers[id].snapshot;
      }
    }

    // Update tooltip on all platforms (primary glance surface on Windows / Linux)
    const summaryParts = settings.serviceOrder
      .filter((id) => settings.providers[id]?.enabled)
      .map((id) => {
        const desc = PROVIDER_DESCRIPTORS[id];
        const pct = formatMenuBarPercent(snapshots[id], settings.menuBarWindow);
        return `${desc.shortTitle} ${pct}`;
      });
    this.tray.setToolTip(
      summaryParts.length > 0 ? `QuotaCheck — ${summaryParts.join(' · ')}` : 'QuotaCheck'
    );

    // Update right-click context menu (note: on macOS left-click opens Popover, right-click opens menu)
    const contextMenu = Menu.buildFromTemplate([
      {
        label: tr(resolvedLanguage, 'Refresh Now', '立即刷新'),
        click: () => this.callbacks.onRefresh(),
      },
      {
        label: tr(resolvedLanguage, 'Quota History…', '额度历史…'),
        click: () => this.callbacks.onOpenHistory(),
      },
      {
        label: settings.floatingHudEnabled
          ? tr(resolvedLanguage, 'Hide Floating HUD', '隐藏桌面悬浮窗')
          : tr(resolvedLanguage, 'Show Floating HUD', '显示桌面悬浮窗'),
        click: () => this.callbacks.onToggleHud(),
      },
      { type: 'separator' },
      {
        label: tr(resolvedLanguage, 'Settings…', '偏好设置…'),
        click: () => this.callbacks.onOpenSettings(),
      },
      { type: 'separator' },
      {
        label: tr(resolvedLanguage, 'Quit QuotaCheck', '退出 QuotaCheck'),
        click: () => this.callbacks.onQuit(),
      },
    ]);
    // On macOS, setting setContextMenu intercepts left-click; attach only on right-click event instead!
    if (process.platform !== 'darwin') {
      this.tray.setContextMenu(contextMenu);
    } else {
      this.tray.removeAllListeners('right-click');
      this.tray.on('right-click', () => {
        this.tray?.popUpContextMenu(contextMenu);
      });
    }

    if (process.platform === 'darwin') {
      const badge = buildMenuBarBadgeSvg(visibleProviders, snapshots, settings.menuBarWindow);
      const renderKey = `mac:${badge.svg}`;
      if (renderKey === this.lastRenderKey) return;
      this.lastRenderKey = renderKey;
      await this.renderToMacStatusBar(badge.svg, badge.width, badge.height);
    } else {
      const isDark = nativeTheme.shouldUseDarkColors;
      const renderKey = `tray:${isDark ? 'dark' : 'light'}`;
      if (renderKey === this.lastRenderKey) return;
      this.lastRenderKey = renderKey;
      const color = isDark ? '#FFFFFF' : '#1D1D1F';
      const svg = this.buildSquareTraySvg(color);
      await this.renderToStandardTray(svg, 20, 20);
    }
  }

  private ensureRasterizer(): void {
    if (this.rasterizer && !this.rasterizer.isDestroyed()) return;
    this.rasterizer = new BrowserWindow({
      width: 600,
      height: 60,
      show: false,
      frame: false,
      transparent: true,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(RASTERIZER_HTML)}`;
    this.rasterizerReady = this.rasterizer.loadURL(url).catch(() => undefined);
  }

  private async renderToMacStatusBar(
    svg: string,
    width: number,
    height: number
  ): Promise<void> {
    const seq = ++this.renderSeq;
    try {
      this.ensureRasterizer();
      await this.rasterizerReady;
      if (!this.rasterizer || this.rasterizer.isDestroyed() || seq !== this.renderSeq) return;

      const scale = 2;
      const dataUrl = (await this.rasterizer.webContents.executeJavaScript(
        `window.renderSvgToPng(${JSON.stringify(svg)}, ${width}, ${height}, ${scale})`
      )) as string;

      if (!this.tray || this.tray.isDestroyed() || seq !== this.renderSeq) return;
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
      const pngBuffer = Buffer.from(base64, 'base64');
      const img = nativeImage.createEmpty();
      img.addRepresentation({
        scaleFactor: scale,
        width,
        height,
        buffer: pngBuffer,
      });
      img.setTemplateImage(true);
      this.tray.setImage(img);
      this.lastRenderedSize = { width, height };
    } catch {
      // Fallback: leave current icon and use plain title text if rasterization ever fails
    }
  }

  private async renderToStandardTray(svg: string, width: number, height: number): Promise<void> {
    const seq = ++this.renderSeq;
    try {
      this.ensureRasterizer();
      await this.rasterizerReady;
      if (!this.rasterizer || this.rasterizer.isDestroyed() || seq !== this.renderSeq) return;

      const scale = 2;
      const dataUrl = (await this.rasterizer.webContents.executeJavaScript(
        `window.renderSvgToPng(${JSON.stringify(svg)}, ${width}, ${height}, ${scale})`
      )) as string;
      if (!this.tray || this.tray.isDestroyed() || seq !== this.renderSeq) return;
      const pngBuffer = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
      const img = nativeImage.createEmpty();
      img.addRepresentation({ scaleFactor: scale, width, height, buffer: pngBuffer });
      this.tray.setImage(img);
    } catch {
      // Keep fallback icon
    }
  }

  private buildSquareTraySvg(fill: string): string {
    const paths = APP_PLACEHOLDER_LOGO.paths
      .map(
        (p) =>
          `<path d="${p.d}" fill="${fill}"${p.fillRule ? ` fill-rule="${p.fillRule}" clip-rule="${p.fillRule}"` : ''}/>`
      )
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="${APP_PLACEHOLDER_LOGO.viewBox}">${paths}</svg>`;
  }

  private createFallbackSquareIcon(): Electron.NativeImage {
    // 1x1 transparent PNG bootstrap placeholder replaced immediately once rasterizer finishes
    const emptyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAAFUlEQVR42mNgGAWjYBSMglEwCogHAATYAAGvA2sVAAAAAElFTkSuQmCC',
      'base64'
    );
    const img = nativeImage.createFromBuffer(emptyPng, { width: 22, height: 22 });
    if (process.platform === 'darwin') {
      img.setTemplateImage(true);
    }
    return img;
  }
}
