import { fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import { aggregate, type Filter, type Row } from './data';
import { Dashboard } from './Dashboard';
import { useTokenFormat } from './useTokenFormat';

const filter: Filter = { today: '2026-12-21', period: 2, source: '', from: '2026-12-01', to: '2026-12-21' };
const rows: Row[] = [
  ['Claude', '2026-12-21T12', 'model', 'project', 2_320_012_345, 0, 0, 0, null, 1],
  ['Codex', '2026-12-20T12', 'model', 'project', 12_345, 0, 0, 0, null, 1],
];

function dashboard(source: Filter['source'] = '') {
  const report = aggregate(rows, { ...filter, source });
  return <Dashboard report={report} filter={report.filter} setFilter={vi.fn()} share={0} openShare={vi.fn()} />;
}

beforeEach(async () => {
  await i18n.changeLanguage('zh');
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('tt.tokenFormat');
});

it('cycles the filtered total and daily rows together, restoring the preference on reopen', () => {
  const view = render(dashboard());
  const total = view.getByRole('button', { name: /切换 Token 数字格式/ });
  expect(total.textContent).toBe('2.32B');
  fireEvent.click(total);
  expect(total.textContent).toBe('23.2亿');
  expect(view.container.querySelector('tbody td:nth-child(2)')?.textContent).toBe('23.2亿');
  view.rerender(dashboard('Codex'));
  expect(total.textContent).toBe('1.2万');
  view.unmount();

  const reopened = render(dashboard());
  const restored = reopened.getByRole('button', { name: /切换 Token 数字格式/ });
  expect(restored.textContent).toBe('23.2亿');
  fireEvent.click(restored);
  expect(restored.textContent).toBe('2,320,024,690');
  fireEvent.click(restored);
  expect(restored.textContent).toBe('2.32B');
});

it('rounds across Chinese unit boundaries and honors the legacy choice in Traditional Chinese', async () => {
  localStorage.setItem('tt.tokenFormat', 'chinese');
  await i18n.changeLanguage('zh-TW');
  const { result } = renderHook(useTokenFormat);
  expect([999, 1_000, 9_949, 9_950, 99_999_500, 2_320_000_000].map(result.current.format))
    .toEqual(['999', '1千', '9.9千', '1萬', '1億', '23.2億']);
});

it('still switches formats when storage is unavailable', () => {
  vi.stubGlobal('localStorage', undefined);
  const view = render(dashboard());
  const total = view.getByText('2.32B', { selector: 'button' });
  fireEvent.click(total);
  expect(total.textContent).toBe('23.2亿');
});
