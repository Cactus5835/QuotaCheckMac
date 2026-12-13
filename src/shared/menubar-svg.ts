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

const ICON_SIZE = 15;
const HEIGHT = 22;
const ICON_TEXT_GAP = 3.5;
const SEGMENT_GAP = 10;
const HORIZONTAL_PADDING = 3;
const FONT_SIZE = 12.5;

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') {
      width += 7.4;
    } else if (ch === '%') {
      width += 9.8;
    } else if (ch === '/') {
      width += 4.6;
    } else if (ch === '∞') {
      width += 10.5;
    } else if (ch === '-') {
      width += 5.4;
    } else {
      width += 7.0;
    }
  }
  return Math.ceil(width);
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
  size: number
): string {
  const pathNodes = paths
    .map((p) => {
      const rule = p.fillRule ? ` fill-rule="${p.fillRule}" clip-rule="${p.fillRule}"` : '';
      return `<path d="${p.d}" fill="#000000"${rule}/>`;
    })
    .join('');
  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${viewBox}">${pathNodes}</svg>`;
}

export function buildMenuBarBadgeSvg(
  visibleProviders: ProviderId[],
  snapshots: Partial<Record<ProviderId, QuotaSnapshot>>,
  windowChoice: MenuBarWindowChoice
): MenuBarSvgResult {
  const iconY = (HEIGHT - ICON_SIZE) / 2;

  if (visibleProviders.length === 0) {
    const width = Math.ceil(ICON_SIZE + HORIZONTAL_PADDING * 2);
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">`,
      renderLogoSvgGroup(
        APP_PLACEHOLDER_LOGO.viewBox,
        APP_PLACEHOLDER_LOGO.paths,
        HORIZONTAL_PADDING,
        iconY,
        ICON_SIZE
      ),
      '</svg>',
    ].join('');
    return { svg, width, height: HEIGHT, segments: [] };
  }

  const segments: MenuBarBadgeSegment[] = visibleProviders.map((provider) => ({
    provider,
    text: formatMenuBarPercent(snapshots[provider], windowChoice),
  }));

  let cursorX = HORIZONTAL_PADDING;
  const elements: string[] = [];

  segments.forEach((segment, idx) => {
    if (idx > 0) cursorX += SEGMENT_GAP;
    const logo = PROVIDER_LOGOS[segment.provider];
    elements.push(renderLogoSvgGroup(logo.viewBox, logo.paths, cursorX, iconY, ICON_SIZE));
    cursorX += ICON_SIZE + ICON_TEXT_GAP;

    const textWidth = estimateTextWidth(segment.text);
    const baselineY = 15.2;
    elements.push(
      `<text x="${cursorX}" y="${baselineY}" fill="#000000" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif" font-size="${FONT_SIZE}" font-weight="500" style="font-variant-numeric: tabular-nums;">${escapeXml(segment.text)}</text>`
    );
    cursorX += textWidth;
  });

  const width = Math.max(22, Math.ceil(cursorX + HORIZONTAL_PADDING));
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">`,
    ...elements,
    '</svg>',
  ].join('');

  return { svg, width, height: HEIGHT, segments };
}
