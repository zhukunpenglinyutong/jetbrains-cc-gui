import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregate } from './data';
import { initialFilter, periods, saveTimeRange } from './timeRange';

describe('usage time range', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('ccgui.usage.timeRange');
  });

  it.each(['day', 'week', 'month', 'total'] as const)('restores %s against the new local day', (name) => {
    const period = periods.indexOf(name);
    saveTimeRange({ ...initialFilter('2026-12-31'), period, source: 'Codex' });
    const restored = initialFilter('2027-01-01');
    expect(restored).toMatchObject({ period, source: '', today: '2027-01-01' });
    expect(aggregate([], restored).to).toBe('2027-01-01');
  });

  it('preserves both custom endpoints across visits', () => {
    const range = { period: periods.indexOf('custom'), from: '2026-11-15', to: '2026-12-07' };
    saveTimeRange({ ...initialFilter('2026-12-16'), ...range });
    expect(initialFilter('2026-12-17')).toMatchObject(range);
  });

  it.each([
    '{',
    '{"period":"invalid"}',
    '{"period":"custom","from":"2026-02-30","to":"2026-03-05"}',
    '{"period":"custom","from":"2026-12-02","to":"2026-12-01"}',
    '{"period":"custom","from":"2026-12-02","to":"2027-01-01"}',
  ])('discards invalid saved data %s', (value) => {
    localStorage.setItem('ccgui.usage.timeRange', value);
    expect(initialFilter('2026-12-16').period).toBe(periods.indexOf('month'));
  });

  it('keeps the report usable without persistent storage', () => {
    vi.stubGlobal('localStorage', undefined);
    const filter = initialFilter('2026-12-16');
    expect(filter.period).toBe(periods.indexOf('month'));
    expect(() => saveTimeRange({ ...filter, period: 0 })).not.toThrow();
  });
});
