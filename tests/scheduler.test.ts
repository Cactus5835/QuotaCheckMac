import { describe, expect, it } from 'vitest';
import {
  computeFailureCooldownMs,
  decideRefreshGate,
} from '../src/main/scheduler';
import type { ProviderRuntimeState } from '../src/shared/types';

function makeState(patch: Partial<ProviderRuntimeState> = {}): ProviderRuntimeState {
  return {
    provider: 'codex',
    localDetected: true,
    oauthConfigured: false,
    manualKeyConfigured: false,
    consecutiveFailures: 0,
    inFlight: false,
    lastErrorIsNetwork: false,
    ...patch,
  };
}

describe('Quota Scheduler Refresh Gating & Backoff', () => {
  const nowMs = Date.parse('2026-12-13T10:00:00.000Z');

  it('blocks in-flight requests and always enforces 429 backoff even on manual refresh', () => {
    expect(decideRefreshGate('codex', makeState({ inFlight: true }), 'manual', nowMs)).toEqual({
      allow: false,
      reason: 'inFlight',
    });

    const backoffState = makeState({
      backoffUntil: new Date(nowMs + 5 * 60_000).toISOString(),
    });
    expect(decideRefreshGate('codex', backoffState, 'manual', nowMs).allow).toBe(false);
    expect(decideRefreshGate('codex', backoffState, 'periodic', nowMs).allow).toBe(false);
  });

  it('enforces 60s standard / 300s Antigravity minInterval on periodic, allows manual override', () => {
    const recentCodex = makeState({
      lastSuccessAt: new Date(nowMs - 30_000).toISOString(),
    });
    expect(decideRefreshGate('codex', recentCodex, 'periodic', nowMs).allow).toBe(false);
    expect(decideRefreshGate('codex', recentCodex, 'manual', nowMs).allow).toBe(true);

    const recentAgy = makeState({
      provider: 'antigravity',
      lastSuccessAt: new Date(nowMs - 180_000).toISOString(),
    });
    expect(decideRefreshGate('antigravity', recentAgy, 'periodic', nowMs).allow).toBe(false);
    expect(decideRefreshGate('antigravity', recentAgy, 'manual', nowMs).allow).toBe(true);
  });

  it('escalates Antigravity failure cooldown 15m -> 30m -> 60m', () => {
    expect(computeFailureCooldownMs('antigravity', 1)).toBe(15 * 60_000);
    expect(computeFailureCooldownMs('antigravity', 2)).toBe(30 * 60_000);
    expect(computeFailureCooldownMs('antigravity', 3)).toBe(60 * 60_000);
    expect(computeFailureCooldownMs('codex', 3)).toBe(0);
  });
});
