import { describe, expect, it } from 'vitest';
import { buildMenuBarBadgeSvg } from '../src/shared/menubar-svg';
import { createDefaultSettings, DEFAULT_SERVICE_ORDER } from '../src/shared/providers';
import { computeHeaderStatus, selectMenuBarLimits } from '../src/shared/status';
import type { ProviderId, ProviderRuntimeState, QuotaSnapshot } from '../src/shared/types';

describe('macOS Status Bar Badge SVG & Window Selection', () => {
  const codexSnap: QuotaSnapshot = {
    provider: 'codex',
    primaryLimit: {
      id: 'five-hour',
      kind: 'fiveHour',
      displayName: '5HOUR',
      window: { usedPercent: 58, remainingPercent: 42, windowSeconds: 18000 },
    },
    secondaryLimit: {
      id: 'weekly',
      kind: 'weekly',
      displayName: 'WEEKLY',
      window: { usedPercent: 15, remainingPercent: 85, windowSeconds: 604800 },
    },
    auxiliaryLimits: [],
    modelLimits: [],
    fetchedAt: '2026-12-13T10:00:00Z',
  };

  const cursorSnap: QuotaSnapshot = {
    provider: 'cursor',
    primaryLimit: {
      id: 'cursor-total',
      kind: 'unknown',
      displayName: 'Total',
      window: { usedPercent: 30, remainingPercent: 70 },
    },
    secondaryLimit: {
      id: 'cursor-auto',
      kind: 'unknown',
      displayName: 'Auto',
      window: { usedPercent: 10, remainingPercent: 90 },
    },
    auxiliaryLimits: [],
    modelLimits: [],
    fetchedAt: '2026-12-13T10:00:00Z',
  };

  it('renders placeholder icon when no providers are shown in menu bar', () => {
    const res = buildMenuBarBadgeSvg([], {}, 'primary');
    expect(res.segments).toHaveLength(0);
    expect(res.svg).toContain('<svg');
    expect(res.width).toBeGreaterThanOrEqual(20);
  });

  it('renders multiple providers with primary/weekly/both formatting and Cursor Total-only rule', () => {
    const both = buildMenuBarBadgeSvg(
      ['codex', 'cursor'],
      { codex: codexSnap, cursor: cursorSnap },
      'both',
    );
    expect(both.segments).toEqual([
      { provider: 'codex', text: '42%/85%' },
      { provider: 'cursor', text: '70%' },
    ]);
    expect(both.svg).toContain('42%/85%');
    expect(both.svg).toContain('70%');

    // Cursor ignores weekly/both and always returns primary Total only
    expect(selectMenuBarLimits(cursorSnap, 'weekly').map((l) => l.id)).toEqual(['cursor-total']);
  });

  it('uses real measured glyph widths with right-edge safety padding for 3-provider dual-window badges', () => {
    const threeSnaps: Partial<Record<ProviderId, QuotaSnapshot>> = {
      codex: {
        ...codexSnap,
        primaryLimit: {
          ...codexSnap.primaryLimit!,
          window: { usedPercent: 17, remainingPercent: 83 },
        },
        secondaryLimit: {
          ...codexSnap.secondaryLimit!,
          window: { usedPercent: 49, remainingPercent: 51 },
        },
      },
      antigravity: {
        provider: 'antigravity',
        primaryLimit: {
          id: 'gemini-5h',
          kind: 'fiveHour',
          displayName: '5H',
          window: { usedPercent: 33, remainingPercent: 67 },
        },
        secondaryLimit: {
          id: 'gemini-weekly',
          kind: 'weekly',
          displayName: 'WK',
          window: { usedPercent: 8, remainingPercent: 92 },
        },
        auxiliaryLimits: [],
        modelLimits: [],
        fetchedAt: '2026-12-13T10:00:00Z',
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
        fetchedAt: '2026-12-13T10:00:00Z',
      },
    };

    const measured = new Map<string, number>([
      ['83%/51%', 62],
      ['67%/92%', 62],
      ['100%/0%', 64],
    ]);
    const badge = buildMenuBarBadgeSvg(
      ['codex', 'antigravity', 'commandCode'],
      threeSnaps,
      'both',
      measured,
    );
    expect(badge.segments.map((s) => s.text)).toEqual(['83%/51%', '67%/92%', '100%/0%']);
    // 3 icons (45) + 3 icon-text gaps (12) + 2 segment gaps (22) + measured texts (64+64+66) + 2 horizontal pads (8) = 281
    expect(badge.width).toBeGreaterThanOrEqual(275);
    expect(badge.svg).toContain('100%/0%');

    // Even fallback estimate (without DOM measurements) must leave ample room for 3 dual-window segments
    const fallbackBadge = buildMenuBarBadgeSvg(
      ['codex', 'antigravity', 'commandCode'],
      threeSnaps,
      'both',
    );
    expect(fallbackBadge.width).toBeGreaterThanOrEqual(268);
  });

  it('computes Popover header health status and global network-unavailable detection', () => {
    const settings = createDefaultSettings();
    const nowMs = Date.parse('2026-12-13T10:05:00Z');
    const providers = {} as Record<ProviderId, ProviderRuntimeState>;
    for (const id of DEFAULT_SERVICE_ORDER) {
      providers[id] = {
        provider: id,
        localDetected: false,
        oauthConfigured: false,
        manualKeyConfigured: false,
        consecutiveFailures: 0,
        inFlight: false,
        lastErrorIsNetwork: false,
      };
    }

    providers.codex.lastSuccessAt = new Date(nowMs - 30_000).toISOString();
    expect(computeHeaderStatus(settings, providers, nowMs).health).toBe('live');

    providers.codex.lastError = 'No network connection';
    providers.codex.lastErrorIsNetwork = true;
    const netOut = computeHeaderStatus(settings, providers, nowMs);
    expect(netOut.health).toBe('stale');
    expect(netOut.allErrorsAreNetwork).toBe(true);
  });
});
