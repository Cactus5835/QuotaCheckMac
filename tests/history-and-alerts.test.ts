import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QuotaAlertStore } from '../src/main/storage/alert-store';
import { QuotaHistoryStore } from '../src/main/storage/history-store';
import type { AlertSettings, QuotaSnapshot } from '../src/shared/types';

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotacheck-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSnap(rem5h: number, resetIso: string, fetchedAt: string): QuotaSnapshot {
  return {
    provider: 'codex',
    primaryLimit: {
      id: 'five-hour',
      kind: 'fiveHour',
      displayName: '5HOUR',
      window: {
        usedPercent: 100 - rem5h,
        remainingPercent: rem5h,
        resetsAt: resetIso,
        windowSeconds: 18000,
      },
    },
    auxiliaryLimits: [],
    modelLimits: [],
    fetchedAt,
  };
}

describe('QuotaHistoryStore', () => {
  it('records delta events, marks reset recovery without false consumption, and prunes >15 days', () => {
    const dir = mkTempDir();
    const t0 = Date.parse('2026-12-13T10:00:00Z');
    const reset1 = '2026-12-13T15:00:00.000Z';
    const reset2 = '2026-12-13T20:00:00.000Z';

    const store = new QuotaHistoryStore(dir, t0);
    store.recordSnapshot('codex', 'acc1', makeSnap(90, reset1, new Date(t0).toISOString()), t0);
    expect(store.getData().events).toHaveLength(0);

    // Drop from 90% -> 82%
    store.recordSnapshot(
      'codex',
      'acc1',
      makeSnap(82, reset1, new Date(t0 + 120_000).toISOString()),
      t0 + 120_000,
    );
    const eventsAfterDrop = store.getData().events;
    expect(eventsAfterDrop).toHaveLength(1);
    expect(eventsAfterDrop[0].deltaPercent).toBe(-8);
    expect(eventsAfterDrop[0].isResetRecovery).toBeUndefined();

    // Cross reset boundary: 82% -> 100%
    const tReset = Date.parse('2026-12-13T15:02:00Z');
    store.recordSnapshot(
      'codex',
      'acc1',
      makeSnap(100, reset2, new Date(tReset).toISOString()),
      tReset,
    );
    const eventsAfterReset = store.getData().events;
    expect(eventsAfterReset).toHaveLength(2);
    expect(eventsAfterReset[1].isResetRecovery).toBe(true);
    expect(eventsAfterReset[1].deltaPercent).toBeUndefined();

    expect(store.flush(true, tReset)).toBe(true);

    // Reload 20 days later -> old events pruned
    const reloaded = new QuotaHistoryStore(dir, tReset + 20 * 86_400_000);
    expect(reloaded.getData().events).toHaveLength(0);
  });
});

describe('QuotaAlertStore', () => {
  it('fires once per reset cycle and re-arms on next cycle', () => {
    const dir = mkTempDir();
    const store = new QuotaAlertStore(dir);
    const alertCfg: AlertSettings = { enabled: true, fiveHourThreshold: 15, weeklyThreshold: 15 };
    const t0 = Date.parse('2026-12-13T10:00:00Z');
    const reset1 = '2026-12-13T15:00:00.000Z';
    const reset2 = '2026-12-13T20:00:00.000Z';

    // Above threshold -> no trigger
    expect(
      store.evaluate(
        'codex',
        'acc1',
        makeSnap(25, reset1, new Date(t0).toISOString()),
        alertCfg,
        t0,
      ),
    ).toHaveLength(0);

    // Drops to 12% -> triggers once
    const first = store.evaluate(
      'codex',
      'acc1',
      makeSnap(12, reset1, new Date(t0 + 60_000).toISOString()),
      alertCfg,
      t0 + 60_000,
    );
    expect(first).toHaveLength(1);
    expect(first[0].remainingPercent).toBe(12);

    // Same cycle drops further to 5% -> does NOT re-trigger
    const second = store.evaluate(
      'codex',
      'acc1',
      makeSnap(5, reset1, new Date(t0 + 120_000).toISOString()),
      alertCfg,
      t0 + 120_000,
    );
    expect(second).toHaveLength(0);

    // New reset cycle drops to 10% -> triggers again!
    const nextCycle = store.evaluate(
      'codex',
      'acc1',
      makeSnap(10, reset2, new Date(t0 + 6 * 3600_000).toISOString()),
      alertCfg,
      t0 + 6 * 3600_000,
    );
    expect(nextCycle).toHaveLength(1);
  });
});
