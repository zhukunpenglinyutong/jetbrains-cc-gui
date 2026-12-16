import { expect, it } from 'vitest';
import { aggregate, type Filter, type Row } from '../data';
import { posterData } from './poster';

const filter: Filter = { today: '2026-12-16', period: 0, from: '2026-11-01', to: '2026-12-16', source: '' };
const rows: Row[] = [
  ['Codex', '2026-12-16T03', 'private-model', 'secret', 10, 0, 0, 0, 0.5, 2],
  ['Claude', '2026-12-16T03', 'private-model', 'secret', 30, 0, 0, 0, null, 0],
  ['Gemini', '2026-11-01T12', 'private-model', 'secret', 20, 0, 0, 0, 1, 1],
];

it('shares costs and source percentages for exactly the selected data without project or model names', () => {
  const daily = posterData(aggregate(rows, filter));
  expect(daily.cost).toBe('≥ $0.50');
  expect(daily.rows.map(r => [r.name, r.share])).toEqual([['Claude', '75.00%'], ['Codex', '25.00%']]);
  expect(daily.values).toHaveLength(24);
  expect(daily.values[3]).toBe(40);
  expect(JSON.stringify(daily)).not.toMatch(/private-model|secret|Gemini/);
  const single = posterData(aggregate(rows, { ...filter, source: 'Codex' }));
  expect(single).toMatchObject({ cost: '$0.50', chats: '2', tokens: '10', rows: [{ name: 'Codex', share: '100.00%' }] });
  expect(JSON.stringify(single)).not.toContain('Claude');
});

it('handles empty filters, unavailable counts and grouped historical ranges', () => {
  const empty = posterData(aggregate(rows, { ...filter, source: 'DSH' }));
  expect(empty.rows).toEqual([]);
  expect(empty.source).toBe('DSH');
  expect(posterData(aggregate(rows, { ...filter, source: 'Claude' })).chats).toBe('—');
  const history = posterData(aggregate(rows, { ...filter, period: 4 }));
  expect(history.date).toBe('2026.11.01 – 2026.12.16');
  expect(history.values.reduce((sum, n) => sum + n, 0)).toBe(60);
  expect(history.ticks[0]).toBe('11/01');
  expect(history.rows).toHaveLength(3);
});
