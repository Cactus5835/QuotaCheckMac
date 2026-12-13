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
      'both'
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
