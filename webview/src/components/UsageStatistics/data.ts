export const sources = ['Codex', 'Claude', 'Antigravity', 'DSH', 'Gemini', 'OpenCode'] as const;
export type Source = (typeof sources)[number];
export const colors = ['#508fff', '#e3845c', '#39b991', '#ae87ee', '#e2b43f', '#46bfd5'];
export const color = (source: Source) => colors[sources.indexOf(source)];
// Compact hourly aggregates from UsageCache.publish, in the same column order.
export type Row = [
  source: Source,
  hour: string,
  model: string,
  project: string,
  input: number,
  output: number,
  cache: number,
  reasoning: number,
  usd: number | null,
  chats: number,
  reasoningKnown?: number,
];
export type Progress = { total: number; done: number; failed: number };
export type Update = {
  phase: 'find' | 'read' | 'save' | 'batch' | 'cached' | 'error' | 'done' | 'failed' | 'busy' | 'paused';
  sources?: Partial<Record<Source, Progress>>;
  updated?: number;
  batch?: Row[];
};
export interface Filter {
  period: number;
  from: string;
  to: string;
  source: Source | '';
  today: string;
}
export function iso(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export function shift(date: string, delta: number) {
  return new Date(Date.parse(date) + delta * 86400000).toISOString().slice(0, 10);
}
export const amount = (n: number) => {
  for (const [k, unit] of [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ] as const) {
    // Switch units where toFixed(2) would round up to 1000, so 999_999 reads 1M rather than 1000K.
    if (n >= k * 0.999995) return +(n / k).toFixed(2) + unit;
  }
  return Math.round(n).toLocaleString();
};
const dollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// A total with unpriced tokens shows its priced part as a lower bound, or — when nothing is priced.
export const money = ({ usd, unpriced }: Pick<Totals, 'usd' | 'unpriced'>) =>
  unpriced && !usd ? '—' : (unpriced ? '≥ ' : '') + '$' + dollars.format(usd);
export const pct = (n: number, total: number) => (total ? ((100 * n) / total).toFixed(2) + '%' : '—');
export const count = (v: Totals) => v.chats || (v.n ? null : 0);
export const chats = (v: Totals) => count(v)?.toLocaleString() ?? '—';
export const parts = ['input', 'output', 'cache', 'reasoning'] as const;
function empty(label = '') {
  return {
    label,
    n: 0,
    input: 0,
    output: 0,
    cache: 0,
    reasoning: 0,
    known: true,
    usd: 0,
    unpriced: false,
    chats: 0,
  };
}
export type Totals = ReturnType<typeof empty>;
export type TokenFormatter = typeof amount;
export function usageSummary(title: string, entry: Totals, format: TokenFormatter, chatCount?: string) {
  const summary = format(entry.n) + ' Token · ' + money(entry);
  return title + '\n' + summary + (chatCount ? ' · ' + chatCount : '');
}
function add(a: Totals, b: Totals) {
  a.n += b.n;
  a.known &&= b.known;
  for (const key of parts) a[key] += b[key];
  a.usd += b.usd;
  a.unpriced ||= b.unpriced;
  a.chats += b.chats;
}
const point = (label: string) => ({ ...empty(label), stacks: {} as Partial<Record<Source, Totals>> });
export type Point = ReturnType<typeof point>;
function stack(p: Point, source: Source, entry: Totals) {
  add(p, entry);
  add((p.stacks[source] ??= empty(source)), entry);
}
export type Report = ReturnType<typeof aggregate>;
export function aggregate(rows: Row[], filter: Filter) {
  const { period, source, today } = filter;
  const first = rows.reduce((d, r) => (r[1].slice(0, 10) < d ? r[1].slice(0, 10) : d), today);
  const from = [today, shift(today, -6), today.slice(0, 8) + '01', first, filter.from][period];
  const to = period === 4 ? filter.to : today;
  const days = new Map<string, Point>();
  const models = new Map<string, Totals & { source: Source }>();
  const projects = new Map<string, Totals>();
  const providers = new Map<Source, Set<string>>();
  const hours = Array.from({ length: 24 }, (_, h) => point(String(h).padStart(2, '0') + ':00'));
  const info = point(''),
    whole = point('');
  const week = empty(),
    month = empty();
  const weekStart = shift(today, -6),
    monthStart = shift(today, -29);
  for (const [origin, hour, model, project, input, output, cache, reasoning, usd, chats, known] of rows) {
    const day = hour.slice(0, 10);
    const entry = {
      label: day,
      n: input + output + cache + reasoning,
      input,
      output,
      cache,
      reasoning,
      usd: usd ?? 0,
      unpriced: usd === null,
      chats,
      known: known !== 0,
    };
    const inRange = day >= from && day <= to;
    if (inRange) {
      stack(whole, origin, entry);
      if (!providers.has(origin)) providers.set(origin, new Set());
      if (model && entry.n) providers.get(origin)!.add(model);
    }
    if (source && origin !== source) continue;
    if (!days.has(day)) days.set(day, point(day));
    stack(days.get(day)!, origin, entry);
    if (day >= weekStart && day <= today) add(week, entry);
    if (day >= monthStart && day <= today) add(month, entry);
    if (!inRange) continue;
    stack(info, origin, entry);
    if (from === to) stack(hours[Number(hour.slice(11))], origin, entry);
    if (!projects.has(project)) projects.set(project, empty(project));
    add(projects.get(project)!, entry);
    const key = origin + ':' + model;
    if (!models.has(key)) models.set(key, { ...empty(model), source: origin });
    add(models.get(key)!, entry);
  }
  const daily: Point[] = [];
  for (let d = from; d <= to; d = shift(d, 1)) daily.push(days.get(d) ?? point(d));
  const active = [...days.values()]
    .filter((x) => x.n)
    .map((x) => x.label)
    .sort();
  const heatStart = shift(today, -70 - new Date(today).getUTCDay());
  const heat = Array.from({ length: 77 }, (_, i) => {
    const date = shift(heatStart, i);
    return days.get(date) ?? point(date);
  });
  const trend: Point[] = [];
  const stride = Math.ceil(daily.length / 42);
  for (let i = 0; i < daily.length; i += stride) {
    const slice = daily.slice(i, i + stride);
    const group = point(slice.length > 1 ? slice[0].label + ' – ' + slice.at(-1)!.label : slice[0].label);
    for (const d of slice) for (const key of sources) if (d.stacks[key]) stack(group, key, d.stacks[key]!);
    trend.push(group);
  }
  return {
    filter,
    from,
    to,
    first,
    source,
    info,
    whole,
    week,
    month,
    daily,
    heat,
    active,
    trend: from === to ? hours : trend,
    models: [...models.values()].filter((v) => v.n).sort((a, b) => b.n - a.n),
    providers: [...providers]
      .map(([name, set]) => ({ name, size: set.size }))
      .sort((a, b) => whole.stacks[b.name]!.n - whole.stacks[a.name]!.n),
    projects: [...projects.values()],
  };
}

export type ShareReport = Pick<Report, 'filter' | 'from' | 'to' | 'source' | 'info' | 'providers' | 'trend' | 'daily'>;

export function csv(report: ShareReport) {
  return report.daily
    .map((v) =>
      [
        v.label,
        report.source || 'All',
        v.n,
        v.input,
        v.output,
        v.cache,
        v.known ? v.reasoning : null,
        v.unpriced ? '' : v.usd.toFixed(6),
        count(v),
      ].join(','),
    )
    .join('\r\n');
}
