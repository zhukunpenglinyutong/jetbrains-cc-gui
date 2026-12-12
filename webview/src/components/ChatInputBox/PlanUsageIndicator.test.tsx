import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ConfigProvider from 'antd/es/config-provider';
import i18n from '../../i18n/config';
import { formatFullReset, PLAN_USAGE_WINDOW_STORAGE_KEY, type PlanUsageSnapshot } from '../../utils/planUsagePace';
import { PlanUsageIndicator } from './PlanUsageIndicator';

const SNAPSHOT: PlanUsageSnapshot = {
  present: true,
  capacityPct: 51,
  periodType: '5h',
  resetAt: '2026-10-13T07:30:00Z',
  level: 'max',
  windows: [
    { id: '5h', usedPct: 51, resetAt: '2026-10-13T07:30:00Z' },
    { id: '7d', usedPct: 72, resetAt: '2026-10-20T07:30:00Z' },
  ],
};

describe('PlanUsageIndicator', () => {
  beforeEach(async () => {
    localStorage.removeItem(PLAN_USAGE_WINDOW_STORAGE_KEY);
    await i18n.changeLanguage('en');
  });

  it('shows Usage — when unavailable', () => {
    render(
      <PlanUsageIndicator
        status="unavailable"
        snapshot={{ present: false, message: 'down' }}
      />,
    );
    expect(screen.getByText(/Usage/)).toBeTruthy();
  });

  it('keeps dates out of the compact summary', () => {
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          capacityPct: 47,
          resetAt: '2026-07-28T00:00:00Z',
          periodType: '7d',
        }}
      />,
    );
    expect(screen.getByText('53%')).toBeTruthy();
    expect(container.querySelector('.quota-ring')).toBeTruthy();
    expect(screen.getByText('Left')).toBeTruthy();
    expect(container.querySelector('.plan-usage-reset')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(container.querySelector('.plan-usage')?.textContent).not.toContain('2026');
  });

  it('shows full local reset dates for every known window on hover', async () => {
    render(<PlanUsageIndicator status="ready" snapshot={SNAPSHOT} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Claude plan usage');
    expect(tooltip.textContent).toContain('MAX');
    expect(tooltip.textContent).toContain('5h · 51% used');
    expect(tooltip.textContent).toContain('7d · 72% used');
    expect(tooltip.textContent).toContain(formatFullReset(SNAPSHOT.resetAt, 'en'));
    expect(tooltip.textContent).toContain(formatFullReset(SNAPSHOT.windows?.[1].resetAt, 'en'));
    expect(tooltip.textContent).toContain('local time');
  });

  it('opens on keyboard focus and closes with Escape', async () => {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <PlanUsageIndicator status="ready" snapshot={SNAPSHOT} />
      </ConfigProvider>,
    );
    const summary = screen.getByRole('button', { name: /Left/ });

    fireEvent.focus(summary);
    await screen.findByRole('tooltip');
    fireEvent.keyDown(summary, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  it('preserves period switching and updates the open tooltip after a refresh', async () => {
    const { rerender } = render(<PlanUsageIndicator status="ready" snapshot={SNAPSHOT} />);
    fireEvent.mouseEnter(screen.getByRole('group'));
    await screen.findByRole('tooltip');

    fireEvent.click(screen.getByRole('button', { name: 'Click period label to switch window' }));

    expect(screen.getByRole('group').querySelector('.plan-usage-pct')?.textContent).toBe('28%');
    expect(localStorage.getItem(PLAN_USAGE_WINDOW_STORAGE_KEY)).toBe('7d');
    expect(screen.getByRole('tooltip').textContent).toContain('7d · 72% used');

    rerender(<PlanUsageIndicator status="ready" snapshot={{
      ...SNAPSHOT,
      windows: [
        SNAPSHOT.windows![0],
        { id: '7d', usedPct: 81, resetAt: '2026-10-21T08:00:00Z' },
      ],
    }} />);

    expect(screen.getByRole('group').querySelector('.plan-usage-pct')?.textContent).toBe('19%');
    expect(screen.getByRole('tooltip').textContent).toContain('7d · 81% used');
    expect(screen.getByRole('tooltip').textContent).toContain(formatFullReset('2026-10-21T08:00:00Z', 'en'));
  });

  it('does not round tiny usage to a full remaining quota', async () => {
    render(<PlanUsageIndicator status="ready" snapshot={{ present: true, capacityPct: 0.2, periodType: '5h' }} />);

    expect(screen.getByRole('group').querySelector('.plan-usage-pct')?.textContent).toBe('>99%');
    fireEvent.mouseEnter(screen.getByRole('group'));
    expect((await screen.findByRole('tooltip')).textContent).toContain('5h · <1% used');
  });

  it('localizes details and flags stale data without inventing a reset time', async () => {
    await i18n.changeLanguage('zh');
    render(<PlanUsageIndicator status="ready" snapshot={{
      present: true,
      capacityPct: 51,
      periodType: '5h',
      resetAt: 'invalid-date',
      stale: true,
    }} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Claude 额度详情');
    expect(tooltip.textContent).toContain('已使用 51%');
    expect(tooltip.textContent).toContain('刷新失败');
    expect(tooltip.textContent).not.toContain('重置时间');
    expect(tooltip.textContent).not.toContain('Invalid Date');
  });

  it('titles a Grok reading and explains a dormant one without calling it a failure', async () => {
    render(<PlanUsageIndicator status="ready" snapshot={{
      present: true,
      capacityPct: 42,
      periodType: 'USAGE_PERIOD_TYPE_WEEKLY',
      provider: 'grok',
      stale: true,
      dormant: true,
    }} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Grok plan usage');
    expect(tooltip.textContent).not.toContain('Claude');
    expect(tooltip.textContent).toContain('refreshes the next time you use Grok');
    expect(tooltip.textContent).not.toContain('refresh failed');
  });

  it('titles an Antigravity reading without borrowing the Claude label', async () => {
    const fiveHourReset = '2026-10-13T07:30:00Z';
    render(<PlanUsageIndicator status="ready" snapshot={{
      present: true,
      capacityPct: 58,
      periodType: '5h',
      provider: 'gemini',
      resetAt: fiveHourReset,
      windows: [
        { id: 'gemini-5h', label: '5h', series: 'gemini', usedPct: 58, resetAt: fiveHourReset, periodType: '5h' },
        { id: 'gemini-weekly', label: '7d', series: 'gemini', usedPct: 90, resetAt: '2026-10-20T07:30:00Z', periodType: 'weekly' },
        { id: 'gemini-argon-wtu-weekly', label: 'Argon', usedPct: 20, resetAt: null, periodType: 'weekly' },
      ],
    }} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Antigravity plan usage');
    expect(tooltip.textContent).not.toContain('Claude plan usage');
    // Bucket slugs are display-hostile; both weekly pools must stay distinguishable.
    expect(tooltip.textContent).toContain('Gemini · 5h · 58% used');
    expect(tooltip.textContent).toContain('Gemini · 7d · 90% used');
    // Argon is its own family caption, so it needs no series prefix.
    expect(tooltip.textContent).toContain('Argon · 20% used');
    expect(tooltip.textContent).not.toContain('gemini-argon-wtu-weekly');

    const windowSwitch = screen.getByRole('button', { name: 'Click period label to switch window' });
    fireEvent.click(windowSwitch);
    expect(windowSwitch.textContent).toBe('7d');
    fireEvent.click(windowSwitch);
    expect(windowSwitch.textContent).toBe('Argon');
    expect(screen.getByRole('tooltip').querySelector('.quota-body')?.textContent).toContain('Argon · 20% used');
  });

  it('names the third-party family so its week is not read as a Gemini week', async () => {
    render(<PlanUsageIndicator status="ready" snapshot={{
      present: true,
      capacityPct: 92,
      periodType: 'weekly',
      provider: 'gemini',
      resetAt: '2026-10-20T07:30:00Z',
      // Both families caption their pools `5h`/`7d`; only the family tells them apart.
      windows: [
        { id: '3p-5h', label: '5h', series: '3p', usedPct: 40, resetAt: null, periodType: '5h' },
        { id: '3p-weekly', label: '7d', series: '3p', usedPct: 92, resetAt: '2026-10-20T07:30:00Z', periodType: 'weekly' },
      ],
    }} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Claude and GPT · 7d · 92% used');
    expect(tooltip.textContent).toContain('Claude and GPT · 5h · 40% used');
    expect(tooltip.textContent).not.toContain('Gemini');
  });

  it('keeps the percent sign out of the template in a non-English locale', async () => {
    // The caller formats the share as `96%`, so a template that appends `%`
    // renders `96%%` — the shape every locale has to share.
    await i18n.changeLanguage('es');
    render(<PlanUsageIndicator status="ready" snapshot={{
      present: true,
      capacityPct: 96,
      periodType: '5h',
      provider: 'gemini',
      resetAt: '2026-10-13T07:30:00Z',
      windows: [{ id: 'gemini-5h', label: '5h', series: 'gemini', usedPct: 96, resetAt: '2026-10-13T07:30:00Z', periodType: '5h' }],
    }} />);

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');

    expect(tooltip.textContent).toContain('Gemini · 5h · 96% usado');
    expect(tooltip.textContent).not.toContain('%%');
  });

  it('keeps the slow pace badge in the details only', async () => {
    const far = new Date();
    far.setDate(far.getDate() + 3);
    const start = new Date();
    start.setDate(start.getDate() - 4);
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          capacityPct: 10,
          resetAt: far.toISOString(),
          periodStart: start.toISOString(),
        }}
      />,
    );
    expect(container.querySelector('.quota-trend')).toBeNull();
    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.querySelector('[data-status="slow"] .quota-badge')).toBeTruthy();
  });

  it('shows the remaining share and separates a fast pace from a low quota', async () => {
    await i18n.changeLanguage('zh');
    const snapshot = {
      present: true, provider: 'codex', capacityPct: 24, periodType: '7d',
      resetAt: new Date(Date.now() + 161 * 3600000).toISOString(),
    };
    const { container, rerender } = render(<PlanUsageIndicator status="ready" snapshot={snapshot} />);
    expect(container.querySelector('.quota-summary')?.textContent).toBe('剩余76%');
    expect(container.querySelector('.quota-ring circle:last-child')?.getAttribute('stroke-dasharray')).toBe('76 100');
    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('消耗偏快');
    expect(tooltip.textContent).toContain('已使用 24%');
    expect(tooltip.textContent).toContain('比重置早');
    rerender(<PlanUsageIndicator status="ready" snapshot={{ ...snapshot, stale: true }} />);
    expect(tooltip.textContent).toContain('上次读数');
    expect(tooltip.textContent).not.toContain('比重置早');
  });

  it('warns about an exhausted second window without changing the selected share', () => {
    const { container } = render(<PlanUsageIndicator status="ready" snapshot={{
      ...SNAPSHOT, windows: [SNAPSHOT.windows![0], { id: '7d', usedPct: 100 }],
    }} />);
    expect(container.querySelector('.plan-usage-pct')?.textContent).toBe('49%');
    expect(container.querySelector('.quota-warning')?.textContent).toBe('7d');
    fireEvent.click(screen.getByRole('button', { name: /switch window/ }));
    expect(container.querySelector('.quota-summary[data-status="empty"]')?.textContent).toBe('Left0%');
  });

  it('returns null when idle', () => {
    const { container } = render(<PlanUsageIndicator status="idle" snapshot={null} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders the balance amount instead of the ring for prepaid vendors', async () => {
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          source: 'deepseek',
          balance: { remaining: 42.5, total: null, used: null, unit: 'CNY' },
        }}
      />,
    );
    expect(screen.getByText('Balance: ¥42.50')).toBeTruthy();
    expect(container.querySelector('.quota-ring')).toBeNull();
    expect(container.querySelector('.plan-usage-balance')).toBeTruthy();

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Balance: ¥42.50');
  });

  it('colors an exhausted balance red and shows totals in the rendered tooltip', async () => {
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          source: 'openrouter',
          balance: { remaining: 0, total: 100, used: 100, unit: 'USD' },
        }}
      />,
    );
    expect(screen.getByText('Balance: $0.00')).toBeTruthy();
    expect(container.querySelector('.plan-usage.pace-red')).toBeTruthy();

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Balance: $0.00');
    expect(tooltip.textContent).toContain('Total $100.00 · Used $100.00');
  });

  it('colors a sub-cent balance like the rounded amount it displays', () => {
    // remaining $0.004 displays as "$0.00" — the color follows the displayed
    // (rounded) amount, so it is red rather than neutral.
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          source: 'openrouter',
          balance: { remaining: 0.004, total: 100, used: 99.996, unit: 'USD' },
        }}
      />,
    );
    expect(screen.getByText('Balance: $0.00')).toBeTruthy();
    expect(container.querySelector('.plan-usage.pace-red')).toBeTruthy();
  });

  it('renders Moonshot international (api.moonshot.ai) balances in USD', async () => {
    render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          source: 'moonshot',
          balance: { remaining: 12.5, total: null, used: null, unit: 'USD' },
        }}
      />,
    );
    expect(screen.getByText('Balance: $12.50')).toBeTruthy();

    fireEvent.mouseEnter(screen.getByRole('group'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Balance: $12.50');
    expect(tooltip.textContent).not.toContain('¥');
  });

  it('prefers windows over balance when both are present', () => {
    const { container } = render(
      <PlanUsageIndicator
        status="ready"
        snapshot={{
          present: true,
          capacityPct: 30,
          windows: [{ id: '5h', usedPct: 30 }],
          balance: { remaining: 5, unit: 'CNY' },
        }}
      />,
    );
    expect(container.querySelector('.quota-ring')).toBeTruthy();
    expect(container.querySelector('.plan-usage-balance')).toBeNull();
  });
});
