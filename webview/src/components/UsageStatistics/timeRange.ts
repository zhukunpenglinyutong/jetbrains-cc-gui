import { shift, type Filter } from './data';

export const periods = ['day', 'week', 'month', 'total', 'custom'] as const;
const storageKey = 'ccgui.usage.timeRange';

function validDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && shift(value, 0) === value;
}

export function initialFilter(today: string): Filter {
  const defaults: Filter = { today, period: periods.indexOf('month'), source: '', from: shift(today, -6), to: today };
  try {
    const saved = localStorage.getItem(storageKey);
    if (!saved) return defaults;
    const { period, from, to } = JSON.parse(saved);
    const index = periods.indexOf(period);
    if (index < 0) return defaults;
    if (period !== 'custom') return { ...defaults, period: index };
    if (!validDay(from) || !validDay(to) || from < '2020-01-01' || from > to || to > today) return defaults;
    return { ...defaults, period: index, from, to };
  } catch {
    return defaults;
  }
}

export function saveTimeRange({ period, from, to }: Filter) {
  const name = periods[period];
  // Relative periods must resolve against the local date on the next visit.
  const range = name === 'custom' ? { period: name, from, to } : { period: name };
  try {
    localStorage.setItem(storageKey, JSON.stringify(range));
  } catch {
    // Keep the in-memory selection when Webview storage is unavailable.
  }
}
