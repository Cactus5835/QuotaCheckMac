import { APP_PLACEHOLDER_LOGO, PROVIDER_LOGOS } from './logos';
import { formatMenuBarPercent } from './status';
import type { MenuBarWindowChoice, ProviderId, QuotaSnapshot } from './types';

export interface MenuBarBadgeSegment {
  provider: ProviderId;
  text: string;
}

export interface MenuBarSvgResult {
  svg: string;
  width: number;
  height: number;
  segments: MenuBarBadgeSegment[];
}

export const MENUBAR_HEIGHT = 22;
export const MENUBAR_FONT_SIZE = 12.5;
export const MENUBAR_FONT_WEIGHT = 500;
export const MENUBAR_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif";

const ICON_SIZE = 15;
const ICON_TEXT_GAP = 4;
const SEGMENT_GAP = 11;
const HORIZONTAL_PADDING = 4;
const TEXT_RIGHT_SAFETY = 1.5;

export function estimateMenuBarTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') {
      width += 8.1;
    } else if (ch === '%') {
      width += 11.6;
    } else if (ch === '/') {
      width += 5.0;
    } else if (ch === '∞') {
      width += 11.6;
    } else if (ch === '-') {
      width += 6.0;
    } else {
      width += 7.8;
    }
  }
  return Math.ceil(width + 1);
}

function escapeXml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLogoSvgGroup(
  viewBox: string,
  paths: Array<{ d: string; fillRule?: 'evenodd' | 'nonzero' }>,
  x: number,
  y: number,
  size: number,
): string {
  const pathNodes = paths
    .map((p) => {
      const rule = p.fillRule ? ` fill-rule="${p.fillRule}" clip-rule="${p.fillRule}"` : '';
      return `<path d="${p.d}" fill="#000000"${rule}/>`;
    })
    .join('');
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${viewBox}">${pathNodes}</svg>`;
}

export function collectMenuBarSegments(
  visibleProviders: ProviderId[],
  snapshots: Partial<Record<ProviderId, QuotaSnapshot>>,
  windowChoice: MenuBarWindowChoice,
): MenuBarBadgeSegment[] {
  return visibleProviders.map((provider) => ({
    provider,
    text: formatMenuBarPercent(snapshots[provider], windowChoice),
  }));
}

function resolveSegmentTextWidth(
  text: string,
  measuredWidths?: ReadonlyMap<string, number> | Record<string, number>,
): number {
  let measured: number | undefined;
  if (measuredWidths) {
    if (typeof (measuredWidths as ReadonlyMap<string, number>).get === 'function') {
      measured = (measuredWidths as ReadonlyMap<string, number>).get(text);
    } else if (Object.prototype.hasOwnProperty.call(measuredWidths, text)) {
      measured = (measuredWidths as Record<string, number>)[text];
    }
  }
  if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
    return Math.ceil(measured + TEXT_RIGHT_SAFETY);
  }
  return Math.ceil(estimateMenuBarTextWidth(text) + TEXT_RIGHT_SAFETY);
}

export function buildMenuBarBadgeSvg(
  visibleProviders: ProviderId[],
  snapshots: Partial<Record<ProviderId, QuotaSnapshot>>,
  windowChoice: MenuBarWindowChoice,
  measuredWidths?: ReadonlyMap<string, number> | Record<string, number>,
): MenuBarSvgResult {
  const iconY = (MENUBAR_HEIGHT - ICON_SIZE) / 2;

  if (visibleProviders.length === 0) {
    const width = Math.ceil(ICON_SIZE + HORIZONTAL_PADDING * 2);
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${MENUBAR_HEIGHT}" viewBox="0 0 ${width} ${MENUBAR_HEIGHT}">`,
      renderLogoSvgGroup(
        APP_PLACEHOLDER_LOGO.viewBox,
        APP_PLACEHOLDER_LOGO.paths,
        HORIZONTAL_PADDING,
        iconY,
        ICON_SIZE,
      ),
      '</svg>',
    ].join('');
    return { svg, width, height: MENUBAR_HEIGHT, segments: [] };
  }

  const segments = collectMenuBarSegments(visibleProviders, snapshots, windowChoice);

  let cursorX = HORIZONTAL_PADDING;
  const elements: string[] = [];

  segments.forEach((segment, idx) => {
    if (idx > 0) cursorX += SEGMENT_GAP;
    const logo = PROVIDER_LOGOS[segment.provider];
    elements.push(renderLogoSvgGroup(logo.viewBox, logo.paths, cursorX, iconY, ICON_SIZE));
    cursorX += ICON_SIZE + ICON_TEXT_GAP;

    const textWidth = resolveSegmentTextWidth(segment.text, measuredWidths);
    const baselineY = 15.2;
    elements.push(
      `<text x="${cursorX}" y="${baselineY}" fill="#000000" font-family="${MENUBAR_FONT_FAMILY}" font-size="${MENUBAR_FONT_SIZE}" font-weight="${MENUBAR_FONT_WEIGHT}" style="font-variant-numeric: tabular-nums;">${escapeXml(segment.text)}</text>`,
    );
    cursorX += textWidth;
  });

  const width = Math.max(22, Math.ceil(cursorX + HORIZONTAL_PADDING));
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${MENUBAR_HEIGHT}" viewBox="0 0 ${width} ${MENUBAR_HEIGHT}">`,
    ...elements,
    '</svg>',
  ].join('');

  return { svg, width, height: MENUBAR_HEIGHT, segments };
}
