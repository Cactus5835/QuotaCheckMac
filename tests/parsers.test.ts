import { describe, expect, it } from 'vitest';
import { parseAntigravityCliResponse } from '../src/main/providers/antigravity';
import {
  formatClaudePlanName,
  parseClaudeProfile,
  parseClaudeResponse,
} from '../src/main/providers/claude';
import { formatCodexPlanName, parseCodexResponse } from '../src/main/providers/codex';
import { parseCommandCodeResponse } from '../src/main/providers/command-code';
import {
  parseCopilotBillingCredits,
  parseCopilotUserResponse,
} from '../src/main/providers/copilot';
import { parseCursorResponse } from '../src/main/providers/cursor';
import { parseOpenCodeGoResponse } from '../src/main/providers/opencode-go';

const FIXED_NOW = Date.parse('2026-12-13T10:00:00.000Z');

describe('Codex quota parser', () => {
  it('parses primary/secondary windows and maps OpenAI plan names accurately', () => {
    const parsed = parseCodexResponse(
      {
        plan_type: 'team',
        email: 'dev@example.com',
        account_id: 'acct_123',
        rate_limit: {
          primary_window: {
            used_percent: 42,
            reset_after_seconds: 7200,
            limit_window_seconds: 18000,
          },
          secondary_window: {
            used_percent: 18.5,
            reset_at: Math.floor((FIXED_NOW + 86400 * 3000) / 1000),
            limit_window_seconds: 604800,
          },
        },
      },
      FIXED_NOW,
    );

    expect(parsed.planType).toBe('Business');
    expect(formatCodexPlanName('business')).toBe('Enterprise');
    expect(formatCodexPlanName('prolite')).toBe('Pro');
    expect(parsed.snapshot.primaryLimit?.kind).toBe('fiveHour');
    expect(parsed.snapshot.primaryLimit?.window.remainingPercent).toBe(58);
    expect(parsed.snapshot.secondaryLimit?.kind).toBe('weekly');
    expect(parsed.snapshot.secondaryLimit?.window.remainingPercent).toBeCloseTo(81.5);
    expect(parsed.email).toBe('dev@example.com');
  });
});

describe('Claude quota & profile parser', () => {
  it('merges limits array, legacy windows, model-scoped limits, and Ultra plan tier', () => {
    const snap = parseClaudeResponse(
      {
        five_hour: { utilization: 35, resets_at: '2026-12-13T14:00:00Z' },
        seven_day: { utilization: 20, resets_at: '2026-12-19T00:00:00Z' },
        seven_day_opus: { utilization: 60, resets_at: '2026-12-19T00:00:00Z' },
        limits: [
          { kind: 'session', percent: 38, is_active: true },
          { kind: 'weekly_all', percent: 22, resets_at: '2026-12-19T00:00:00Z' },
          {
            kind: 'weekly_scoped',
            percent: 50,
            scope: { model: { id: 'fable', display_name: 'Fable' } },
          },
        ],
      },
      FIXED_NOW,
    );

    expect(snap.primaryLimit?.window.remainingPercent).toBe(62);
    // Reset date carried from legacy five_hour when generic session lacks resets_at
    expect(snap.primaryLimit?.window.resetsAt).toBe('2026-12-13T14:00:00.000Z');
    expect(snap.secondaryLimit?.window.remainingPercent).toBe(78);
    expect(snap.modelLimits.map((m) => m.displayName)).toEqual(['Fable', 'Opus']);

    const profile = parseClaudeProfile({
      account: { email: 'alice@anthropic-user.test' },
      organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
    });
    expect(profile.planName).toBe('Ultra');
    expect(formatClaudePlanName('claude_pro')).toBe('Pro');
  });
});

describe('Antigravity CLI quota parser', () => {
  it('orders Gemini 5H -> Gemini WK -> Carbon -> Claude 5H -> Claude WK -> Argon and clears unstarted reset', () => {
    const snap = parseAntigravityCliResponse(
      {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini',
                buckets: [
                  {
                    id: 'gemini-argon-wtu-weekly',
                    remaining_fraction: 0.7,
                    reset_time: '2026-12-20T00:00:00Z',
                  },
                  { id: 'gemini-5h', remaining_fraction: 1.0, reset_time: '2026-12-13T15:00:00Z' },
                  {
                    id: 'gemini-weekly',
                    remaining_fraction: 0.85,
                    reset_time: '2026-12-19T00:00:00Z',
                  },
                  {
                    id: 'gemini-carbon-wtu-weekly',
                    remaining_fraction: 0.9,
                    reset_time: '2026-12-20T00:00:00Z',
                  },
                ],
              },
              {
                name: '3P',
                buckets: [
                  { id: '3p-5h', remaining_fraction: 0.5, reset_time: '2026-12-13T14:00:00Z' },
                  { id: '3p-weekly', remaining_fraction: 0.65, reset_time: '2026-12-19T00:00:00Z' },
                ],
              },
            ],
          },
        },
      },
      FIXED_NOW,
    );

    expect(snap).toBeDefined();
    expect(snap!.primaryLimit?.id).toBe('gemini-5h');
    // Unstarted window (usedPercent === 0) clears placeholder reset
    expect(snap!.primaryLimit?.window.resetsAt).toBeUndefined();
    expect(snap!.secondaryLimit?.id).toBe('gemini-weekly');
    expect(snap!.auxiliaryLimits.map((l) => l.id)).toEqual([
      'gemini-carbon-wtu-weekly',
      'claude-5h',
      'claude-weekly',
      'gemini-argon-wtu-weekly',
    ]);
  });
});

describe('Cursor quota parser', () => {
  it('handles 0/1 numeric percentages without treating them as booleans and supports isUnlimited', () => {
    const snap = parseCursorResponse(
      {
        membershipType: 'pro_plus',
        billingCycleStart: '2026-12-01T00:00:00Z',
        billingCycleEnd: '2027-01-01T00:00:00Z',
        individualUsage: {
          plan: {
            totalPercentUsed: 1,
            autoPercentUsed: 0,
            apiPercentUsed: 45,
          },
        },
      },
      FIXED_NOW,
    );

    expect(snap.planType).toBe('Pro Plus');
    expect(snap.primaryLimit?.id).toBe('cursor-total');
    expect(snap.primaryLimit?.window.remainingPercent).toBe(99);
    expect(snap.secondaryLimit?.id).toBe('cursor-auto');
    expect(snap.secondaryLimit?.window.remainingPercent).toBe(100);
    expect(snap.auxiliaryLimits[0]?.id).toBe('cursor-api');
    expect(snap.auxiliaryLimits[0]?.window.remainingPercent).toBe(55);

    const unlimited = parseCursorResponse(
      { isUnlimited: true, membershipType: 'enterprise' },
      FIXED_NOW,
    );
    expect(unlimited.isUnlimited).toBe(true);
  });
});

describe('Command Code & OpenCode Go parsers', () => {
  it('parses Command Code 5H, Weekly, and GOAT monthly credits', () => {
    const { snapshot, planType } = parseCommandCodeResponse(
      {
        windowLimits: {
          fiveHour: { cap: 100, used: 25, resetAt: FIXED_NOW + 3600_000 },
          weekly: { cap: 500, used: 0 },
        },
        credits: { monthlyCredits: 35 },
      },
      { data: { planId: 'goat_monthly', currentPeriodEnd: '2027-01-01T00:00:00Z' } },
      FIXED_NOW,
    );

    expect(planType).toBe('GOAT');
    expect(snapshot.primaryLimit?.window.remainingPercent).toBe(75);
    expect(snapshot.secondaryLimit?.window.remainingPercent).toBe(100);
    // Zero-used weekly without resetAt gets estimated future reset
    expect(snapshot.secondaryLimit?.window.resetsAt).toBeDefined();
    expect(snapshot.auxiliaryLimits[0]?.id).toBe('command-code-monthly');
    expect(snapshot.auxiliaryLimits[0]?.window.remainingPercent).toBe(50);
  });

  it('parses OpenCode Go rolling/weekly/monthly including rate-limited status', () => {
    const snap = parseOpenCodeGoResponse(
      {
        usage: {
          rolling: { status: 'rate-limited', resetsAt: '2026-12-13T14:00:00Z' },
          weekly: { percent: 30, resetsAt: '2026-12-19T00:00:00Z' },
          monthly: { percent: 12.5, resetsAt: '2027-01-01T00:00:00Z' },
        },
      },
      FIXED_NOW,
    );

    expect(snap?.primaryLimit?.window.remainingPercent).toBe(0);
    expect(snap?.secondaryLimit?.window.remainingPercent).toBe(70);
    expect(snap?.auxiliaryLimits[0]?.window.remainingPercent).toBe(87.5);
  });
});

describe('GitHub Copilot parser', () => {
  it('parses copilot_internal/user quota snapshots and skips unlimited buckets', () => {
    const { snapshot, planType } = parseCopilotUserResponse(
      {
        copilot_plan: 'pro',
        login: 'octocat',
        quota_reset_date_utc: '2027-01-01',
        quota_snapshots: {
          premium_interactions: { remaining: 240, entitlement: 300, percent_remaining: 80 },
          chat: { unlimited: true },
          completions: { remaining: 1500, entitlement: 2000, percent_remaining: 75 },
        },
      },
      FIXED_NOW,
    );

    expect(planType).toBe('Pro');
    expect(snapshot?.primaryLimit?.id).toBe('copilot-premium');
    expect(snapshot?.primaryLimit?.window.remainingPercent).toBe(80);
    expect(snapshot?.primaryLimit?.window.count).toBe(240);
    expect(snapshot?.primaryLimit?.window.total).toBe(300);
    expect(snapshot?.secondaryLimit?.id).toBe('copilot-completions');
  });

  it('parses monthly ai-credits billing fallback', () => {
    const snap = parseCopilotBillingCredits(
      {
        usageItems: [
          { product: 'GitHub Copilot', unitType: 'ai-credits', grossQuantity: 12.5 },
          { product: 'Copilot Extensions', unitType: 'ai-credits', grossQuantity: 3.25 },
          { product: 'Actions', unitType: 'minutes', grossQuantity: 100 },
        ],
      },
      FIXED_NOW,
    );
    expect(snap?.primaryLimit?.id).toBe('copilot-ai-credits');
    expect(snap?.primaryLimit?.window.usedCount).toBe(15.75);
  });
});
