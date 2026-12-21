import { describe, expect, it } from 'vitest';
import { aggregate, amount, csv, count, money, usageSummary, type Filter, type Row } from './data';
const filter: Filter = { period: 2, source: '', from: '2026-11-30', to: '2026-12-02', today: '2026-12-16' };
const rows: Row[] = [
  ['Claude', '2026-11-30T23', 'claude-sonnet-4-6', 'private', 5, 6, 7, 8, 0.45, 1],
  ['Codex', '2026-12-01T0', 'gpt-5.4', 'private', 10, 20, 30, 40, 1, 2],
  ['DSH', '2026-12-16T7', 'deepseek-v4-pro', 'secret', 1, 2, 3, 4, null, 0],
];
describe('usage reports', () => {
  it('abbreviates large token totals while keeping the cost and chat count in tooltips', () => {
    const { info } = aggregate([
      ['Codex', '2026-12-16T12', 'gpt-5.4', 'private', 4_567_890_123, 0, 0, 0, 12.53, 547],
    ], filter);
    expect(usageSummary('Codex', info, amount, '547 chats')).toBe('Codex\n4.57B Token · $12.53 · 547 chats');
  });

  it('keeps small counts exact and distinguishes unpriced activity from a zero-usage slot', () => {
    const { trend } = aggregate(rows, { ...filter, period: 0 });
    expect(usageSummary('07:00', trend[7], amount)).toBe('07:00\n10 Token · —');
    expect(usageSummary('08:00', trend[8], amount)).toBe('08:00\n0 Token · $0.00');
  });

  it('keeps unpriced tokens out of the cost but marks the total as a lower bound', () => {
    const r = aggregate(rows, filter);
    expect(r.info.n).toBe(110);
    expect(money(r.info)).toBe('≥ $1.00');
    expect(money(r.info.stacks.DSH!)).toBe('—');
    expect(money(r.info.stacks.Codex!)).toBe('$1.00');
    expect(r.week.n).toBe(10);
    expect(r.month.n).toBe(136);
    expect(r.daily).toHaveLength(16);
    expect(r.trend.at(-1)?.stacks.DSH?.n).toBe(10);
    expect(r.active).toHaveLength(3);
    expect(r.models[0].label).toBe('gpt-5.4');
    expect(csv(r)).not.toMatch(/secret|private|gpt|deepseek/);
    expect(csv(r)).toContain('2026-12-16,All,10,1,2,3,4,,');
  });
  it('filters hourly, weekly and custom ranges and preserves source denominators', () => {
    const r = aggregate(rows, { ...filter, period: 0 });
    expect(r.trend).toHaveLength(24);
    expect(r.trend[7].n).toBe(10);
    expect(count(r.info)).toBeNull();
    expect(aggregate(rows, { ...filter, period: 1 }).info.n).toBe(10);
    expect(aggregate(rows, { ...filter, period: 4 }).info.n).toBe(126);
    const cx = aggregate(rows, { ...filter, source: 'Codex' });
    expect(cx.info.n).toBe(100);
    expect(cx.whole.n).toBe(110);
    expect(money(cx.info)).toBe('$1.00');
    expect(cx.projects[0].n).toBe(100);
    expect(cx.month.n).toBe(100);
    expect(aggregate([], { ...filter, period: 3 }).daily).toHaveLength(1);
  });

  it('moves to the next unit when rounding reaches 1000', () => {
    expect(amount(999)).toBe('999');
    expect(amount(1_500)).toBe('1.5K');
    expect(amount(999_994)).toBe('999.99K');
    expect(amount(999_999)).toBe('1M');
    expect(amount(999_999_999)).toBe('1B');
  });

  it('exports only fully priced daily costs', () => {
    const day: Row[] = [
      ['Codex', '2026-12-16T1', 'gpt-5.4', 'p', 1, 0, 0, 0, 0.25, 0],
      ['Claude', '2026-12-16T2', 'unknown', 'p', 1, 0, 0, 0, null, 0],
    ];
    expect(csv(aggregate(day.slice(0, 1), { ...filter, period: 0 }))).toBe('2026-12-16,All,1,1,0,0,0,0.250000,');
    expect(csv(aggregate(day, { ...filter, period: 0 }))).toBe('2026-12-16,All,2,2,0,0,0,,');
  });
});
