import { BrowserWindow, Menu, nativeImage, nativeTheme, Tray } from 'electron';
import { tr } from '../shared/i18n';
import { APP_PLACEHOLDER_LOGO } from '../shared/logos';
import {
  buildMenuBarBadgeSvg,
  collectMenuBarSegments,
  MENUBAR_FONT_FAMILY,
  MENUBAR_FONT_SIZE,
  MENUBAR_FONT_WEIGHT,
} from '../shared/menubar-svg';
import { PROVIDER_DESCRIPTORS } from '../shared/providers';
import { formatMenuBarPercent } from '../shared/status';
import type {
  AppStatePayload,
  MenuBarWindowChoice,
  ProviderId,
  QuotaSnapshot,
} from '../shared/types';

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
<svg id="measure-svg" xmlns="http://www.w3.org/2000/svg" width="1200" height="40" style="position:fixed;top:-200px;left:0;visibility:hidden;pointer-events:none;"></svg>
<script>
window.measureSvgTexts = function(texts, fontFamily, fontSize, fontWeight) {
  var svg = document.getElementById('measure-svg');
  var canvas = document.getElementById('c');
  var ctx = canvas.getContext('2d');
  ctx.font = fontWeight + ' ' + fontSize + 'px ' + fontFamily;
  var result = {};
  for (var i = 0; i < texts.length; i++) {
    var text = texts[i];
    var el = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    el.setAttribute('x', '0');
    el.setAttribute('y', '20');
    el.setAttribute('font-family', fontFamily);
    el.setAttribute('font-size', String(fontSize));
    el.setAttribute('font-weight', String(fontWeight));
    el.setAttribute('style', 'font-variant-numeric: tabular-nums;');
    el.textContent = text;
    svg.appendChild(el);
    var svgLen = 0;
    var bboxRight = 0;
    try {
      svgLen = el.getComputedTextLength() || 0;
      var bbox = el.getBBox();
      bboxRight = (bbox.x || 0) + (bbox.width || 0);
    } catch (e) {}
    svg.removeChild(el);
    var cm = ctx.measureText(text);
    var canvasWidth = cm.width || 0;
    var canvasRight = typeof cm.actualBoundingBoxRight === 'number' ? cm.actualBoundingBoxRight : 0;
    result[text] = Math.ceil(Math.max(svgLen, bboxRight, canvasWidth, canvasRight));
  }
  return result;
};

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

      // Compute rightmost non-transparent pixel column (in CSS pt) to detect any clipping
      var maxAlphaX = -1;
      try {
        var imgData = ctx.getImageData(0, 0, c.width, c.height).data;
        for (var x = c.width - 1; x >= 0; x--) {
          var found = false;
          for (var y = 0; y < c.height; y++) {
            if (imgData[(y * c.width + x) * 4 + 3] > 8) {
              found = true;
              break;
            }
          }
          if (found) {
            maxAlphaX = x;
            break;
          }
        }
      } catch (e) {}

      resolve({
        dataUrl: c.toDataURL('image/png'),
        pixelWidth: c.width,
        pixelHeight: c.height,
        rightmostInkPx: maxAlphaX,
      });
    };
    img.onerror = function() { reject(new Error('SVG load failed')); };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgString);
  });
};
</script>
</body>
</html>`;

export interface RasterizedBadgeMetrics {
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  rightmostInkPx: number;
  rightMarginPx: number;
  png: Buffer;
  measured: Record<string, number>;
}

export class TrayManager {
  private tray: Tray | null = null;
  private rasterizer: BrowserWindow | null = null;
  private rasterizerReady: Promise<void> | null = null;
  private lastRenderKey = '';
  private lastRenderedSize: { width: number; height: number } | null = null;
  private measuredTextWidths = new Map<string, number>();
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
      summaryParts.length > 0 ? `QuotaCheck — ${summaryParts.join(' · ')}` : 'QuotaCheck',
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
      const segments = collectMenuBarSegments(visibleProviders, snapshots, settings.menuBarWindow);
      const renderKey = `mac:${segments.map((s) => `${s.provider}:${s.text}`).join('|')}`;
      if (renderKey === this.lastRenderKey) return;
      this.lastRenderKey = renderKey;
      await this.renderToMacStatusBar(visibleProviders, snapshots, settings.menuBarWindow);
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

  /**
   * Renders a macOS status bar badge using exact Chromium glyph metrics and returns pixel metrics + PNG.
   * Used both internally and by live smoke verification to assert zero right-edge clipping.
   */
  async rasterizeMacBadge(
    visibleProviders: ProviderId[],
    snapshots: Partial<Record<ProviderId, QuotaSnapshot>>,
    windowChoice: MenuBarWindowChoice,
  ): Promise<RasterizedBadgeMetrics> {
    this.ensureRasterizer();
    await this.rasterizerReady;
    if (!this.rasterizer || this.rasterizer.isDestroyed()) {
      throw new Error('Rasterizer window unavailable');
    }

    const segments = collectMenuBarSegments(visibleProviders, snapshots, windowChoice);
    const missingTexts = Array.from(
      new Set(segments.map((s) => s.text).filter((t) => !this.measuredTextWidths.has(t))),
    );

    if (missingTexts.length > 0) {
      const newlyMeasured = (await this.rasterizer.webContents.executeJavaScript(
        `window.measureSvgTexts(${JSON.stringify(missingTexts)}, ${JSON.stringify(MENUBAR_FONT_FAMILY)}, ${MENUBAR_FONT_SIZE}, ${MENUBAR_FONT_WEIGHT})`,
      )) as Record<string, number>;
      for (const [text, w] of Object.entries(newlyMeasured)) {
        if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
          this.measuredTextWidths.set(text, w);
        }
      }
    }

    const badge = buildMenuBarBadgeSvg(
      visibleProviders,
      snapshots,
      windowChoice,
      this.measuredTextWidths,
    );
    const scale = 2;
    const rendered = (await this.rasterizer.webContents.executeJavaScript(
      `window.renderSvgToPng(${JSON.stringify(badge.svg)}, ${badge.width}, ${badge.height}, ${scale})`,
    )) as {
      dataUrl: string;
      pixelWidth: number;
      pixelHeight: number;
      rightmostInkPx: number;
    };

    const base64 = rendered.dataUrl.replace(/^data:image\/png;base64,/, '');
    const png = Buffer.from(base64, 'base64');
    const measured: Record<string, number> = {};
    for (const seg of segments) {
      const w = this.measuredTextWidths.get(seg.text);
      if (w !== undefined) measured[seg.text] = w;
    }

    return {
      width: badge.width,
      height: badge.height,
      pixelWidth: rendered.pixelWidth,
      pixelHeight: rendered.pixelHeight,
      rightmostInkPx: rendered.rightmostInkPx,
      rightMarginPx:
        rendered.rightmostInkPx >= 0
          ? rendered.pixelWidth - 1 - rendered.rightmostInkPx
          : rendered.pixelWidth,
      png,
      measured,
    };
  }

  private ensureRasterizer(): void {
    if (this.rasterizer && !this.rasterizer.isDestroyed()) return;
    this.rasterizer = new BrowserWindow({
      width: 1200,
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
    visibleProviders: ProviderId[],
    snapshots: Partial<Record<ProviderId, QuotaSnapshot>>,
    windowChoice: MenuBarWindowChoice,
  ): Promise<void> {
    const seq = ++this.renderSeq;
    try {
      const result = await this.rasterizeMacBadge(visibleProviders, snapshots, windowChoice);
      if (!this.tray || this.tray.isDestroyed() || seq !== this.renderSeq) return;

      const scale = 2;
      const img = nativeImage.createEmpty();
      img.addRepresentation({
        scaleFactor: scale,
        width: result.width,
        height: result.height,
        buffer: result.png,
      });
      img.setTemplateImage(true);
      this.tray.setImage(img);
      this.lastRenderedSize = { width: result.width, height: result.height };
    } catch {
      // Fallback: leave current icon if rasterization fails
    }
  }

  private async renderToStandardTray(svg: string, width: number, height: number): Promise<void> {
    const seq = ++this.renderSeq;
    try {
      this.ensureRasterizer();
      await this.rasterizerReady;
      if (!this.rasterizer || this.rasterizer.isDestroyed() || seq !== this.renderSeq) return;

      const scale = 2;
      const rendered = (await this.rasterizer.webContents.executeJavaScript(
        `window.renderSvgToPng(${JSON.stringify(svg)}, ${width}, ${height}, ${scale})`,
      )) as { dataUrl: string };
      if (!this.tray || this.tray.isDestroyed() || seq !== this.renderSeq) return;
      const pngBuffer = Buffer.from(
        rendered.dataUrl.replace(/^data:image\/png;base64,/, ''),
        'base64',
      );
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
          `<path d="${p.d}" fill="${fill}"${p.fillRule ? ` fill-rule="${p.fillRule}" clip-rule="${p.fillRule}"` : ''}/>`,
      )
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="${APP_PLACEHOLDER_LOGO.viewBox}">${paths}</svg>`;
  }

  private createFallbackSquareIcon(): Electron.NativeImage {
    // 1x1 transparent PNG bootstrap placeholder replaced immediately once rasterizer finishes
    const emptyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAABYAAAAWCAYAAADEtGw7AAAAFUlEQVR42mNgGAWjYBSMglEwCogHAATYAAGvA2sVAAAAAElFTkSuQmCC',
      'base64',
    );
    const img = nativeImage.createFromBuffer(emptyPng, { width: 22, height: 22 });
    if (process.platform === 'darwin') {
      img.setTemplateImage(true);
    }
    return img;
  }
}
