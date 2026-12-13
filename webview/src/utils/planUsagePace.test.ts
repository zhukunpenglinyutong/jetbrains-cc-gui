import { describe, expect, it } from 'vitest';
import {
  formatBalance,
  formatShortReset,
  nextWindowId,
  usageProjection,
  parseCapacityPayload,
  resolveDisplayWindow,
  windowShortLabel,
} from './planUsagePace';

const claudePayload = {
  ok: true,
  present: true,
  provider: 'claude',
  source: 'sdk-rate-limit',
  capacity_pct: 92,
  reset_at: '2026-08-23T03:00:00Z',
  period_type: '5h',
  windows: [
    { id: '5h', used_pct: 92, reset_at: '2026-08-23T03:00:00Z', period_type: '5h' },
    { id: '7d', used_pct: 21, reset_at: '2026-08-25T00:00:00Z', period_type: '7d' },
  ],
};

describe('parseCapacityPayload', () => {
  it('normalizes snake_case windows into a snapshot', () => {
    const snap = parseCapacityPayload(claudePayload);
    expect(snap.present).toBe(true);
    expect(snap.capacityPct).toBe(92);
    expect(snap.provider).toBe('claude');
    expect(snap.windows?.map((w) => w.id)).toEqual(['5h', '7d']);
    expect(snap.windows?.[1].usedPct).toBe(21);
  });

  it('marks unavailable payloads not present', () => {
    const snap = parseCapacityPayload({ present: false, unavailable: true, message: 'no data' });
    expect(snap.present).toBe(false);
    expect(snap.message).toBe('no data');
  });

  it('falls back to the first window when top-level pct is missing', () => {
    const snap = parseCapacityPayload({
      windows: [{ id: '5h', used_pct: 42, reset_at: '2026-08-23T03:00:00Z' }],
    });
    expect(snap.present).toBe(true);
    expect(snap.capacityPct).toBe(42);
    expect(snap.periodType).toBeNull();
  });

  it('accepts balance-only payloads (prepaid vendors)', () => {
    const snap = parseCapacityPayload({
      ok: true,
      present: true,
      provider: 'claude',
      source: 'deepseek',
      balance: { remaining: '42.50', unit: 'CNY' },
    });
    expect(snap.present).toBe(true);
    expect(snap.balance?.remaining).toBe(42.5);
    expect(snap.balance?.unit).toBe('CNY');
    expect(snap.balance?.total).toBeNull();
    expect(snap.capacityPct).toBeUndefined();
    expect(snap.windows).toBeUndefined();
  });

  it('parses total/used alongside remaining (OpenRouter)', () => {
    const snap = parseCapacityPayload({
      balance: { remaining: 42.5, total: 100, used: 57.5, unit: 'USD' },
    });
    expect(snap.present).toBe(true);
    expect(snap.balance).toEqual({ remaining: 42.5, total: 100, used: 57.5, unit: 'USD' });
  });

  it('still rejects payloads with neither pct, windows nor balance', () => {
    const snap = parseCapacityPayload({ ok: true, present: true, source: 'x' });
    expect(snap.present).toBe(false);
    expect(snap.balance).toBeUndefined();
  });

  it('rejects null or blank remaining instead of coercing it to 0', () => {
    expect(parseCapacityPayload({ balance: { remaining: null } }).present).toBe(false);
    expect(parseCapacityPayload({ balance: { remaining: '' } }).present).toBe(false);
    // A real zero (exhausted balance) must still count as present
    expect(parseCapacityPayload({ balance: { remaining: 0 } }).present).toBe(true);
  });
});

describe('formatBalance', () => {
  it('prefixes CNY and USD with the matching sign, two decimals', () => {
    expect(formatBalance(42.5, 'CNY')).toBe('¥42.50');
    expect(formatBalance(12.345, 'USD')).toBe('$12.35');
  });

  it('defaults to CNY for missing units, keeps negative sign', () => {
    expect(formatBalance(42.5)).toBe('¥42.50');
    expect(formatBalance(-1.2, 'USD')).toBe('-$1.20');
  });

  it('rounds to cents before deciding the sign, so -0.001 renders as ¥0.00', () => {
    expect(formatBalance(-0.001, 'CNY')).toBe('¥0.00');
    expect(formatBalance(-0.006, 'USD')).toBe('-$0.01');
  });

  it('spells out units without a known sign instead of borrowing ¥', () => {
    expect(formatBalance(10, 'EUR')).toBe('EUR 10.00');
  });

  it('renders a dash for non-finite amounts', () => {
    expect(formatBalance(Number.NaN, 'USD')).toBe('—');
  });
});

describe('Codex quota durations', () => {
  it.each([
    ['1d', '1d', 12],
    ['monthly', 'mo', 20 * 24],
    ['365d', '365d', 180 * 24],
    ['15h', '15h', 10],
  ] as const)('uses the window %s for the label and pace', (periodType, label, hoursLeft) => {
    const now = new Date('2026-01-01T00:00:00Z');
    const resetAt = new Date(now.getTime() + hoursLeft * 3600000).toISOString();
    expect(windowShortLabel(periodType)).toBe(label);
    expect(usageProjection(10, { periodType, resetAt }, now).pace).toBe('slow');
  });
});

describe('usageProjection', () => {
  const now = new Date('2026-12-12T00:00:00Z');
  const hour = 3_600_000;
  const window = { periodType: '7d', resetAt: new Date(+now + 161 * hour).toISOString() };

  it('keeps 76% available when 24% was used in the first seven hours', () => {
    const result = usageProjection(24, window, now);
    expect(result).toMatchObject({ remaining: 76, status: 'fast', resetMs: 161 * hour });
    expect(result.untilEmpty! / hour).toBeCloseTo(7 * 76 / 24);
  });

  it('only flags low and exhausted capacity at their actual boundaries', () => {
    expect(usageProjection(89.9, window, now).status).toBe('fast');
    expect(usageProjection(90, window, now).status).toBe('low');
    expect(usageProjection(99.8, window, now).status).toBe('low');
    expect(usageProjection(100, window, now)).toMatchObject({ status: 'empty', untilEmpty: null });
  });

  it('omits projections without reliable elapsed time or consumption', () => {
    for (const invalid of [{}, { ...window, stale: true }, { ...window, resetAt: now.toISOString() },
      { ...window, periodStart: now.toISOString() }]) {
      expect(usageProjection(24, invalid, now)).toMatchObject({ untilEmpty: null, pace: null });
    }
    expect(usageProjection(0, window, now)).toMatchObject({ status: 'unused', untilEmpty: null });
    expect(usageProjection(2, window, now)).toMatchObject({ status: 'steady', untilEmpty: null });
  });
});

describe('window switching', () => {
  const snap = parseCapacityPayload(claudePayload);
  const windows = snap.windows ?? [];

  it('cycles 5h → 7d → 5h', () => {
    expect(nextWindowId(windows, '5h')).toBe('7d');
    expect(nextWindowId(windows, '7d')).toBe('5h');
  });

  it('prefers the stored window id and falls back to top-level binding', () => {
    expect(resolveDisplayWindow(snap, '7d')).toMatchObject({ windowId: '7d', capacityPct: 21 });
    expect(resolveDisplayWindow(snap, null).capacityPct).toBe(92);
  });

  it('keeps balance-only snapshots renderable through the capacity fallback', () => {
    const balanceOnly = parseCapacityPayload({
      present: true,
      source: 'deepseek',
      balance: { remaining: 5, unit: 'CNY' },
    });
    expect(resolveDisplayWindow(balanceOnly, null)).toMatchObject({
      windowId: null,
      capacityPct: 0,
    });
  });

  it('labels raw ids compactly', () => {
    expect(windowShortLabel('5h')).toBe('5h');
    expect(windowShortLabel('7d')).toBe('7d');
    expect(windowShortLabel('WEEKLY')).toBe('7d');
    expect(windowShortLabel(null)).toBe('·');
  });
});

describe('formatShortReset', () => {
  it('emits day + short month + 24h time with no trailing period', () => {
    const label = formatShortReset('2026-08-23T03:00:00Z', 'en-GB');
    expect(label).not.toMatch(/\.$/);
    // timezone-agnostic structure: "23 Aug 03:00" (locale day/time vary by TZ)
    expect(label.trim()).toMatch(/^\d{1,2} [A-Za-z]{3,4} \d{2}:\d{2}$/);
  });

  it('returns empty string for missing dates', () => {
    expect(formatShortReset(null)).toBe('');
  });
});
