import { PROVIDER_DESCRIPTORS } from '../shared/providers';
import type { ProviderId, ProviderRuntimeState } from '../shared/types';

export type RefreshReason = 'periodic' | 'manual';

export const RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000;
export const SERVICE_STATUS_INTERVAL_MS = 5 * 60 * 1000;

export type RefreshGateDecision =
  | { allow: true }
  | {
      allow: false;
      reason: 'inFlight' | 'backoff' | 'minInterval' | 'failureCooldown';
      waitMs?: number;
    };

export function computeFailureCooldownMs(
  provider: ProviderId,
  consecutiveFailures: number,
): number {
  if (provider !== 'antigravity' || consecutiveFailures <= 0) {
    return 0;
  }
  if (consecutiveFailures === 1) return 15 * 60 * 1000;
  if (consecutiveFailures === 2) return 30 * 60 * 1000;
  return 60 * 60 * 1000;
}

export function decideRefreshGate(
  provider: ProviderId,
  state: ProviderRuntimeState,
  reason: RefreshReason,
  nowMs = Date.now(),
): RefreshGateDecision {
  if (state.inFlight) {
    return { allow: false, reason: 'inFlight' };
  }

  // 429 backoff is ALWAYS respected, even on manual refresh
  if (state.backoffUntil) {
    const until = Date.parse(state.backoffUntil);
    if (Number.isFinite(until) && until > nowMs) {
      return { allow: false, reason: 'backoff', waitMs: until - nowMs };
    }
  }

  if (reason === 'periodic') {
    const minIntervalMs = PROVIDER_DESCRIPTORS[provider].minRefreshSeconds * 1000;
    if (state.lastSuccessAt) {
      const lastMs = Date.parse(state.lastSuccessAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs < minIntervalMs) {
        return { allow: false, reason: 'minInterval', waitMs: minIntervalMs - (nowMs - lastMs) };
      }
    }

    if (state.failureCooldownUntil) {
      const until = Date.parse(state.failureCooldownUntil);
      if (Number.isFinite(until) && until > nowMs) {
        return { allow: false, reason: 'failureCooldown', waitMs: until - nowMs };
      }
    }
  }

  return { allow: true };
}

export interface SchedulerCallbacks {
  onQuotaTick: () => Promise<void>;
  onServiceStatusTick: () => Promise<void>;
}

/**
 * Single-timebase scheduler coordinating quota refresh & service status refresh,
 * with system sleep pause and screen-lock ×4 throttling.
 */
export class QuotaScheduler {
  private callbacks: SchedulerCallbacks;
  private quotaIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private suspended = false;
  private screenLocked = false;
  private nextQuotaAt = 0;
  private nextStatusAt = 0;
  private wakeTimer: NodeJS.Timeout | null = null;

  constructor(callbacks: SchedulerCallbacks, quotaIntervalMinutes: number) {
    this.callbacks = callbacks;
    this.quotaIntervalMs = Math.max(60_000, quotaIntervalMinutes * 60_000);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const now = Date.now();
    // Initial quota refresh runs 5s after startup (mirroring cc-bar's smooth boot),
    // service status runs immediately after 1s.
    this.nextQuotaAt = now + 5_000;
    this.nextStatusAt = now + 1_000;
    this.scheduleNextTick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  updateQuotaIntervalMinutes(minutes: number): void {
    this.quotaIntervalMs = Math.max(60_000, minutes * 60_000);
    if (this.running && !this.suspended) {
      const now = Date.now();
      const effective = this.effectiveInterval(this.quotaIntervalMs);
      if (this.nextQuotaAt > now + effective) {
        this.nextQuotaAt = now + effective;
      }
      this.scheduleNextTick();
    }
  }

  onSystemSuspend(): void {
    this.suspended = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  onSystemResume(): void {
    this.suspended = false;
    if (!this.running) return;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    // Wait 5s for network stabilization after wake
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      const now = Date.now();
      this.nextQuotaAt = now;
      this.nextStatusAt = now;
      this.scheduleNextTick();
    }, 5_000);
  }

  onScreenLock(): void {
    this.screenLocked = true;
    if (this.running && !this.suspended) {
      this.scheduleNextTick();
    }
  }

  onScreenUnlock(): void {
    const wasLocked = this.screenLocked;
    this.screenLocked = false;
    if (wasLocked && this.running && !this.suspended) {
      const now = Date.now();
      this.nextQuotaAt = now;
      this.nextStatusAt = now;
      this.scheduleNextTick();
    }
  }

  private effectiveInterval(baseMs: number): number {
    return this.screenLocked ? baseMs * 4 : baseMs;
  }

  private scheduleNextTick(): void {
    if (!this.running || this.suspended) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const now = Date.now();
    const nextDue = Math.min(this.nextQuotaAt, this.nextStatusAt);
    const delay = Math.max(250, nextDue - now);
    this.timer = setTimeout(() => {
      void this.runDueTasks();
    }, delay);
  }

  private async runDueTasks(): Promise<void> {
    if (!this.running || this.suspended) return;
    const now = Date.now();
    const toleranceMs = 5_000;
    const tasks: Promise<void>[] = [];

    if (this.nextQuotaAt <= now + toleranceMs) {
      this.nextQuotaAt = now + this.effectiveInterval(this.quotaIntervalMs);
      tasks.push(this.callbacks.onQuotaTick().catch(() => undefined));
    }

    if (this.nextStatusAt <= now + toleranceMs) {
      this.nextStatusAt = now + this.effectiveInterval(SERVICE_STATUS_INTERVAL_MS);
      tasks.push(this.callbacks.onServiceStatusTick().catch(() => undefined));
    }

    await Promise.all(tasks);
    this.scheduleNextTick();
  }
}
