// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../i18n/locales/en.json';
import { ProviderSelect } from './ProviderSelect';

vi.mock('../../shared/ProviderModelIcon', () => ({
  ProviderModelIcon: () => <span data-testid="provider-icon" />,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: string | Record<string, unknown>) => {
      const map: Record<string, string> = {
        'providers.claude.label': 'Claude Code',
        'providers.codex.label': 'Codex',
        'providers.gemini.label': 'Antigravity CLI',
        'settings.provider.featureComingSoon': 'Coming soon',
      };
      const defaultValue = options && typeof options === 'object' && 'defaultValue' in options
        ? String((options as Record<string, unknown>).defaultValue)
        : '';
      // Resolve every `config.*` key from the real locale so a renamed or
      // mistyped quota key surfaces as a raw key instead of a default value.
      const translated = key.startsWith('config.')
        ? key.split('.').slice(1).reduce<unknown>((value, part) =>
            (value as Record<string, unknown> | undefined)?.[part], en.config)
        : undefined;
      const interpolated = (typeof translated === 'string' ? translated : defaultValue).replace(/\{\{(\w+)\}\}/g, (_, token: string) => {
        const value = options && typeof options === 'object' ? (options as Record<string, unknown>)[token] : undefined;
        return value == null ? '' : String(value);
      });
      return map[key] ?? (interpolated || key);
    },
  }),
}));

function replyCodexQuota(payload: unknown, requestIndex = -1) {
  const request = vi.mocked(window.sendToJava!).mock.calls.at(requestIndex)?.[0];
  expect(request).toMatch(/^get_codex_subscription_quota:\d+$/);
  act(() => window.updateCodexSubscriptionQuota?.(JSON.stringify(payload), request?.split(':')[1]));
}

describe('ProviderSelect Codex quota submenu', () => {
  beforeEach(() => {
    window.sendToJava = vi.fn();
    window.updateCodexSubscriptionQuota = undefined;
  });

  afterEach(() => {
    cleanup();
    // Spies target native methods. Vitest 3 also restores past spies, which
    // would replace an active fake clock's methods before it can uninstall.
    if (!vi.isFakeTimers()) vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    { width: 393, height: 851, menu: { x: 92, y: 420, width: 200, height: 310 }, minHeight: 120 },
    { width: 393, height: 365, menu: { x: 8, y: 8, width: 200, height: 300 }, minHeight: 120 },
    { width: 393, height: 365, menu: { x: 49, y: 8, width: 200, height: 310 }, minHeight: 120 },
  ])('keeps quota beside the menu without covering its rows in $width × $height', async ({ width, height, menu, minHeight }) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('provider-dropdown')
        ? DOMRect.fromRect(menu) : originalRect.call(this);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(238);

    render(<ProviderSelect value="claude" />);
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Codex' }));
    const panel = await screen.findByRole('region', { name: /quota$/ });
    const left = menu.x + Number.parseFloat(panel.style.left);
    const top = menu.y + Number.parseFloat(panel.style.top);
    const panelWidth = Number.parseFloat(panel.style.width);
    const maxHeight = Number.parseFloat(panel.style.maxHeight);
    const panelHeight = Math.min(240, maxHeight);

    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + panelWidth).toBeLessThanOrEqual(width - 8);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + panelHeight).toBeLessThanOrEqual(height - 8);
    expect(maxHeight).toBeGreaterThanOrEqual(minHeight);
    const overlapWidth = Math.min(left + panelWidth, menu.x + menu.width) - Math.max(left, menu.x);
    const overlapHeight = Math.min(top + panelHeight, menu.y + menu.height) - Math.max(top, menu.y);
    expect(overlapWidth <= 0 || overlapHeight <= 0).toBe(true);
  });

  it('waits for the pointer to settle before querying quota', () => {
    vi.useFakeTimers();
    try {
      render(<ProviderSelect value="claude" />);
      fireEvent.click(screen.getByRole('button'), { detail: 1 });
      const codex = screen.getByRole('menuitemradio', { name: 'Codex' });
      fireEvent.mouseEnter(codex);
      fireEvent.mouseLeave(codex);
      act(() => vi.advanceTimersByTime(250));
      expect(window.sendToJava).not.toHaveBeenCalled();
      expect(screen.queryByRole('region', { name: /quota$/ })).toBeNull();

      fireEvent.mouseEnter(codex);
      act(() => vi.advanceTimersByTime(250));
      expect(window.sendToJava).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('region', { name: /quota$/ })).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('only subscribes while quota is visible and requests fresh data on reopening', async () => {
    render(<ProviderSelect value="claude" />);
    expect(window.updateCodexSubscriptionQuota).toBeUndefined();
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    const codex = screen.getByRole('menuitemradio', { name: 'Codex' });
    fireEvent.mouseEnter(codex);
    await waitFor(() => expect(window.sendToJava).toHaveBeenCalledTimes(1));
    fireEvent.mouseEnter(codex);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Claude Code' }));
    expect(screen.getByRole('region', { name: /quota$/ })).toBeTruthy();
    fireEvent.mouseLeave(document.querySelector('.provider-dropdown')!);
    expect(screen.queryByRole('region', { name: /quota$/ })).toBeNull();
    fireEvent.mouseEnter(codex);
    await waitFor(() => expect(window.sendToJava).toHaveBeenCalledTimes(2));
    const quota = {
      status: 'ok', fetchedAt: 1710000000000,
      windows: { fiveHour: { remainingPercent: 20 }, weekly: { remainingPercent: 32 } },
    };
    replyCodexQuota(quota, 0);
    expect(screen.getByRole('region', { name: /quota$/ }).textContent).toContain('Loading quota...');
    expect(screen.queryByText(/20% remaining/)).toBeNull();
    replyCodexQuota(quota);
    expect(screen.getByText(/20% remaining/)).toBeTruthy();
  });

  it('ends loading when the bridge refuses a request or a reply times out', () => {
    vi.useFakeTimers();
    try {
      window.sendToJava = vi.fn().mockReturnValueOnce(false);
      render(<ProviderSelect value="claude" />);
      fireEvent.click(screen.getByRole('button'), { detail: 1 });
      const codex = screen.getByRole('menuitemradio', { name: 'Codex' });
      fireEvent.mouseEnter(codex);
      act(() => vi.advanceTimersByTime(250));
      const dropdown = document.querySelector<HTMLElement>('.provider-dropdown')!;
      expect(within(dropdown).queryByText('Loading quota...')).toBeNull();

      fireEvent.mouseLeave(dropdown);
      fireEvent.mouseEnter(codex);
      act(() => vi.advanceTimersByTime(250));
      expect(within(dropdown).getByText('Loading quota...')).toBeTruthy();
      act(() => vi.advanceTimersByTime(60_000));
      expect(within(dropdown).getByText('Quota unavailable')).toBeTruthy();
      expect(within(dropdown).getAllByText('Unavailable')).toHaveLength(2);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('opens quota with keyboard focus and restores the trigger on Escape or selection', () => {
    const onChange = vi.fn();
    render(<ProviderSelect value="claude" onChange={onChange} />);
    const trigger = screen.getByRole('button');
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const selected = screen.getByRole('menuitemradio', { checked: true });
    expect(document.activeElement).toBe(selected);
    fireEvent.keyDown(selected, { key: 'ArrowDown' });
    const codex = screen.getByRole('menuitemradio', { name: 'Codex' });
    expect(document.activeElement).toBe(codex);
    const quota = screen.getByRole('region', { name: /quota$/ });
    expect(codex.getAttribute('aria-describedby')).toBe(quota.id);
    fireEvent.mouseLeave(document.querySelector('.provider-dropdown')!);
    expect(screen.getByRole('region', { name: /quota$/ })).toBe(quota);
    fireEvent.keyDown(codex, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menuitemradio', { checked: true }), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('menuitemradio', { name: 'Codex' }), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('codex');
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps quota open and leaves scrolling keys to its focused contents', async () => {
    render(<div tabIndex={0}><ProviderSelect value="claude" /></div>);
    const trigger = screen.getByRole('button');
    act(() => trigger.focus());
    fireEvent.click(trigger, { detail: 1 });
    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Codex' }));
    const quota = await screen.findByRole('region', { name: /quota$/ });
    act(() => quota.focus());
    expect(document.activeElement).toBe(quota);
    fireEvent.mouseLeave(document.querySelector('.provider-dropdown')!);
    expect(screen.getByRole('region', { name: /quota$/ })).toBe(quota);
    expect(fireEvent.keyDown(quota, { key: 'ArrowDown' })).toBe(true);
    expect(fireEvent.keyDown(quota, { key: 'End' })).toBe(true);
    expect(document.activeElement).toBe(quota);
    fireEvent.keyDown(quota, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('shows a submenu for Codex with quota details', async () => {
    render(<ProviderSelect value="claude" />);

    fireEvent.click(screen.getByRole('button'));
    const providerDropdown = document.querySelector('.provider-dropdown') as HTMLElement;
    expect(providerDropdown.style.overflowX).toBe('');
    const codexRow = screen.getByText('Codex').closest('.selector-option')!;
    expect(codexRow.querySelector('.codicon-chevron-right')).toBeTruthy();

    fireEvent.mouseEnter(codexRow);
    await waitFor(() => expect(window.sendToJava).toHaveBeenCalled());

    replyCodexQuota({
      status: 'ok',
      fetchedAt: 1710000000000,
      source: 'local_history',
      windows: {
        fiveHour: {
          windowLabel: '5h',
          windowHours: 5,
          usedPercent: 80,
          remainingPercent: 20,
          resetsAt: Date.now() + 3_600_000,
          usedTokens: 0,
          limitTokens: null,
          remainingTokens: null,
          usedCost: 1.2,
          sessionCount: 3,
          lastUpdated: 1710000000000,
          source: 'local_history',
        },
        weekly: {
          windowLabel: 'weekly',
          windowHours: 168,
          usedPercent: 68,
          remainingPercent: 32,
          resetsAt: Date.now() + 86_400_000,
          usedTokens: 0,
          limitTokens: null,
          remainingTokens: null,
          usedCost: 3.4,
          sessionCount: 9,
          lastUpdated: 1710000000000,
          source: 'local_history',
        },
      },
    });

    const submenu = await screen.findByText('Codex quota');
    expect(submenu).toBeTruthy();
    expect(within(providerDropdown).getByText('5h usage')).toBeTruthy();
    expect(within(providerDropdown).getByText(/20% remaining \u00b7 Resets /)).toBeTruthy();
    expect(within(providerDropdown).getByText('Weekly usage')).toBeTruthy();
    expect(within(providerDropdown).getByText(/32% remaining \u00b7 Resets /)).toBeTruthy();
    expect(screen.queryByText(/Source:/)).toBeNull();
    expect(screen.queryByText(/Balance refreshed at/)).toBeNull();
  });

  it.each([
    [720, 168, 'Monthly usage', 'Weekly usage'],
    [5, 720, '5h usage', 'Monthly usage'],
    [24, 12, 'Usage over 1 day', 'Usage over 12 hours'],
    [undefined, undefined, '5h usage', 'Weekly usage'],
  ] as const)('labels each row by its reported window (%s, %s hours)', async (primary, secondary, firstLabel, secondLabel) => {
    render(<ProviderSelect value="claude" />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Codex' }));
    // The reply callback exists only once the panel is mounted.
    await screen.findByRole('region', { name: /quota$/ });
    replyCodexQuota({
      status: 'ok',
      fetchedAt: 1710000000000,
      windows: {
        fiveHour: { windowHours: primary, remainingPercent: 20 },
        weekly: { windowHours: secondary, remainingPercent: 70 },
      },
    });

    const rows = within(screen.getByRole('region', { name: /quota$/ }));
    expect(rows.getByText(firstLabel).parentElement?.textContent).toContain('20% remaining');
    expect(rows.getByText(secondLabel).parentElement?.textContent).toContain('70% remaining');
  });

  it('expires two live windows at successive deadlines while the same panel stays open', () => {
    vi.useFakeTimers();
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    const openedAt = Date.now();
    replyCodexQuota({
      status: 'ok', fetchedAt: openedAt,
      windows: {
        fiveHour: { remainingPercent: 2, resetsAt: openedAt + 500 },
        weekly: { remainingPercent: 40, resetsAt: openedAt + 2_000 },
      },
    });

    expect(panel.getByText(/2% remaining/)).toBeTruthy();
    expect(panel.getByText(/40% remaining/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(500); });
    expect(panel.queryByText('5h usage')).toBeNull();
    expect(panel.queryByText(/2% remaining/)).toBeNull();
    act(() => { vi.advanceTimersByTime(1_499); });
    expect(panel.getByText(/40% remaining/)).toBeTruthy();
    expect(panel.getByText(/Updated /)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(panel.queryByText('Weekly usage')).toBeNull();
    expect(panel.queryByText(/40% remaining|Updated /)).toBeNull();
    expect(panel.getByText(en.config.codexQuota.reset)).toBeTruthy();
  });

  it('shows the reset message immediately when a delayed reply contains only expired readings', () => {
    vi.useFakeTimers();
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const requestedAt = Date.now();
    act(() => { vi.advanceTimersByTime(1_000); });
    replyCodexQuota({
      status: 'ok', fetchedAt: requestedAt,
      windows: {
        fiveHour: { remainingPercent: 2, resetsAt: requestedAt + 500 },
        weekly: { remainingPercent: 40, resetsAt: requestedAt + 1_000 },
      },
    });
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    expect(panel.getByText(en.config.codexQuota.reset)).toBeTruthy();
    expect(panel.queryByText(/remaining|usage$|Updated /)).toBeNull();
  });

  it('ignores the empty five-hour slot of a weekly-only account before and after its reset', () => {
    vi.useFakeTimers();
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const now = Date.now();
    const emptySlot = { windowHours: 5, usedPercent: null, remainingPercent: null, usedTokens: 0, resetsAt: null };
    replyCodexQuota({
      status: 'ok', fetchedAt: now,
      windows: { fiveHour: emptySlot, weekly: { windowHours: 168, remainingPercent: 0, resetsAt: now + 500 } },
    });
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    expect(panel.queryByText('5h usage')).toBeNull();
    expect(panel.getByText(/0% remaining/)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(500); });
    expect(panel.getByText(en.config.codexQuota.reset)).toBeTruthy();
    expect(panel.queryByText(/remaining|usage$|Updated |Unavailable/)).toBeNull();
  });

  it('shows unavailable for a successful snapshot with two empty slots', () => {
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const empty = { usedPercent: null, remainingPercent: null, usedTokens: 0, resetsAt: null };
    replyCodexQuota({ status: 'ok', fetchedAt: Date.now(), windows: { fiveHour: empty, weekly: empty } });
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    expect(panel.getByText('Quota unavailable')).toBeTruthy();
    expect(panel.queryByText(/usage$|Updated |reset/i)).toBeNull();
  });

  it.each([
    [{ usedPercent: 0 }, '100% remaining'],
    [{ limitTokens: 200, remainingTokens: 50 }, '25% remaining'],
    [{ usedTokens: 37 }, '37 used'],
  ] as const)('keeps a single reported window with legacy usage fields %j', (reading, description) => {
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    replyCodexQuota({
      status: 'ok', fetchedAt: Date.now(),
      windows: { fiveHour: reading, weekly: { remainingPercent: null, usedTokens: 0 } },
    });
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    expect(panel.getByText(description)).toBeTruthy();
    expect(panel.queryByText('Weekly usage')).toBeNull();
  });

  it('caps monthly timers, rearms for the remaining time and keeps an unknown reset visible', () => {
    const now = Date.now();
    vi.setSystemTime(now);
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const panel = within(screen.getByRole('region', { name: 'Codex quota' }));
    // Capture the browser's raw delay and deliver each wake-up at a known wall time.
    const schedule = vi.spyOn(window, 'setTimeout');
    const wakeAt = (time: number) => {
      vi.setSystemTime(time);
      const callback = schedule.mock.lastCall?.[0];
      if (typeof callback !== 'function') throw new Error('Expected a scheduled quota check');
      window.clearTimeout(schedule.mock.results.at(-1)?.value);
      act(() => { callback(); });
    };
    const month = 30 * 24 * 3_600_000;
    const maxDelay = 2_147_483_647;
    replyCodexQuota({
      status: 'ok', fetchedAt: now,
      windows: {
        fiveHour: { remainingPercent: 11, resetsAt: 0 },
        weekly: { windowHours: 720, remainingPercent: 55, resetsAt: now + month },
      },
    });

    // Check the actual delay: fake timers also coerce an overflow to 1 ms.
    const largestDelay = () => Math.max(...schedule.mock.calls.map(([, delay]) => delay ?? 0));
    expect(largestDelay()).toBe(maxDelay);
    wakeAt(now + maxDelay);
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), month - maxDelay);
    wakeAt(now + month - 1);
    expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 1);
    expect(panel.getByText(/55% remaining/)).toBeTruthy();
    wakeAt(now + month);
    expect(panel.queryByText('Monthly usage')).toBeNull();
    expect(panel.getByText('11% remaining')).toBeTruthy();
    expect(largestDelay()).toBeLessThanOrEqual(maxDelay);
  });

  it('cancels the previous deadline and uses a fresh quota reply after reopening', () => {
    const now = Date.now();
    vi.setSystemTime(now);
    render(<ProviderSelect value="codex" />);
    const trigger = screen.getByRole('button');
    fireEvent.click(trigger);
    const schedule = vi.spyOn(window, 'setTimeout');
    const cancel = vi.spyOn(window, 'clearTimeout');
    const snapshot = (resetsAt: number) => ({
      status: 'ok', fetchedAt: now,
      windows: { fiveHour: { remainingPercent: 20, resetsAt }, weekly: { remainingPercent: 50 } },
    });
    replyCodexQuota(snapshot(now + 100));
    expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 100);
    const timer = schedule.mock.results.at(-1)?.value;
    fireEvent.keyDown(screen.getByRole('region', { name: 'Codex quota' }), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledWith(timer);

    fireEvent.click(trigger);
    replyCodexQuota(snapshot(now + 500));
    expect(schedule).toHaveBeenLastCalledWith(expect.any(Function), 500);
    expect(screen.getByText(/20% remaining/)).toBeTruthy();
    expect(screen.getByText('50% remaining')).toBeTruthy();
  });

  it('shows unavailable rows when quota windows have no values', async () => {
    render(<ProviderSelect value="claude" />);

    fireEvent.click(screen.getByRole('button'));
    const codexRow = screen.getByText('Codex').closest('.selector-option')!;
    fireEvent.mouseEnter(codexRow);
    // The reply callback exists only once the panel is mounted.
    await screen.findByRole('region', { name: /quota$/ });

    replyCodexQuota({
      status: 'unavailable',
      fetchedAt: 1710000000000,
      windows: {
        fiveHour: {
          windowLabel: '5h',
          windowHours: 5,
          usedPercent: null,
          remainingPercent: null,
          resetsAt: null,
          usedTokens: 0,
          limitTokens: null,
          remainingTokens: null,
        },
        weekly: {
          windowLabel: 'weekly',
          windowHours: 168,
          usedPercent: null,
          remainingPercent: null,
          resetsAt: null,
          usedTokens: 0,
          limitTokens: null,
          remainingTokens: null,
        },
      },
    });

    const providerDropdown = document.querySelector('.provider-dropdown') as HTMLElement;
    expect(await within(providerDropdown).findByText('Codex quota')).toBeTruthy();
    expect(within(providerDropdown).getByText('Quota unavailable')).toBeTruthy();
    expect(within(providerDropdown).getAllByText('Unavailable')).toHaveLength(2);
    expect(screen.queryByText('0 used')).toBeNull();
    expect(screen.queryByText(/Resets /)).toBeNull();
  });

  it('shows the API key message without rendering or scheduling subscription windows', () => {
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const schedule = vi.spyOn(window, 'setTimeout');
    replyCodexQuota({
      status: 'unavailable',
      fetchedAt: 1710000000000,
      source: 'none',
      reasonCode: 'api_key_mode',
      error: 'API key mode has no subscription quota',
      windows: {
        fiveHour: { windowHours: 5, remainingPercent: 20, resetsAt: Date.now() + 500 },
        weekly: { windowHours: 168, usedTokens: 0 },
      },
    });

    const providerDropdown = document.querySelector('.provider-dropdown') as HTMLElement;
    expect(within(providerDropdown).getByText('Codex quota')).toBeTruthy();
    expect(within(providerDropdown).getByText('API key mode has no subscription quota')).toBeTruthy();
    expect(within(providerDropdown).queryByText('5h usage')).toBeNull();
    expect(within(providerDropdown).queryByText('Weekly usage')).toBeNull();
    // "Unavailable" next to a row would be noise no window can ever fill.
    expect(within(providerDropdown).queryByText('Unavailable')).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'error'])('does not schedule a reset for a %s reply with a future timestamp', status => {
    render(<ProviderSelect value="codex" />);
    fireEvent.click(screen.getByRole('button'));
    const schedule = vi.spyOn(window, 'setTimeout');
    replyCodexQuota({
      status, fetchedAt: Date.now(),
      windows: { fiveHour: { resetsAt: Date.now() + 500 }, weekly: {} },
    });
    expect(screen.getByText('Quota unavailable')).toBeTruthy();
    expect(schedule).not.toHaveBeenCalled();
  });
});

describe('ProviderSelect Antigravity quota submenu', () => {
  const send = vi.fn();

  beforeEach(() => {
    send.mockClear();
    window.sendToJava = send;
    delete window.updateGeminiPlanUsage;
  });

  function reply(payload: unknown) {
    const requestId = send.mock.lastCall?.[0].split(':')[1];
    expect(requestId).toMatch(/^\d+$/);
    act(() => window.updateGeminiPlanUsage?.(requestId, JSON.stringify(payload)));
  }

  it('shows all account windows without selecting Antigravity or starting a background poll', async () => {
    const onChange = vi.fn();
    render(<ProviderSelect value="claude" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button'), { detail: 1 });
    expect(send).not.toHaveBeenCalled();
    const antigravity = screen.getByRole('menuitemradio', { name: 'Antigravity CLI' });
    fireEvent.mouseEnter(antigravity);
    expect(send).not.toHaveBeenCalled();
    const panel = await screen.findByRole('region', { name: /quota$/ });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^get_gemini_plan_usage:\d+$/));
    expect(onChange).not.toHaveBeenCalled();
    expect(antigravity.getAttribute('aria-describedby')).toBe(panel.id);
    expect(screen.getByRole('menuitemradio', { name: 'Codex' }).hasAttribute('aria-describedby')).toBe(false);
    expect(panel.textContent).toContain('Loading quota...');

    const fiveHourReset = Date.now() + 18_000_000;
    const weeklyReset = Date.now() + 604_800_000;
    reply({
      status: 'ok', fetchedAt: Date.now(),
      windows: [
        { id: 'gemini-5h', remainingPercent: 100 },
        { id: 'gemini-weekly', remainingPercent: 0.9 },
        { id: 'gemini-argon-wtu-weekly', remainingPercent: 80 },
        { id: '3p-5h', remainingPercent: 0, resetsAt: fiveHourReset },
        { id: '3p-weekly', remainingPercent: 10, resetsAt: weeklyReset },
      ],
    });
    const panelContent = within(panel);
    expect(panelContent.getByText('Antigravity quota')).toBeTruthy();
    expect(panelContent.getByText(/Updated /)).toBeTruthy();
    expect(panelContent.getByText('Gemini · 5 hours')).toBeTruthy();
    expect(panelContent.getByText('100% remaining')).toBeTruthy();
    expect(panelContent.getByText('<1% remaining')).toBeTruthy();
    expect(panelContent.getByText('Gemini Argon · Weekly')).toBeTruthy();
    expect(panelContent.getByText('80% remaining')).toBeTruthy();
    expect(panelContent.getByText('Claude and GPT · 5 hours')).toBeTruthy();
    expect(panelContent.getByText(`0% remaining · Resets ${new Date(fiveHourReset).toLocaleString()}`)).toBeTruthy();
    expect(panelContent.getByText(`10% remaining · Resets ${new Date(weeklyReset).toLocaleString()}`)).toBeTruthy();

    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Codex' }));
    expect(await screen.findByText('Codex quota')).toBeTruthy();
    expect(antigravity.hasAttribute('aria-describedby')).toBe(false);
  });

  it('starts no probe when the pointer only crosses Antigravity', () => {
    vi.useFakeTimers();
    try {
      render(<ProviderSelect value="claude" />);
      fireEvent.click(screen.getByRole('button'), { detail: 1 });
      const antigravity = screen.getByRole('menuitemradio', { name: 'Antigravity CLI' });
      fireEvent.mouseEnter(antigravity);
      fireEvent.mouseLeave(antigravity);
      act(() => vi.advanceTimersByTime(250));
      expect(send).not.toHaveBeenCalled();
      expect(screen.queryByRole('region', { name: /quota$/ })).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('keeps quota when crossing another provider and preserves a keyboard-focused panel', () => {
    vi.useFakeTimers();
    try {
      render(<ProviderSelect value="gemini" />);
      fireEvent.click(screen.getByRole('button'), { detail: 1 });
      const antigravity = screen.getByRole('menuitemradio', { name: 'Antigravity CLI' });
      const codex = screen.getByRole('menuitemradio', { name: 'Codex' });
      fireEvent.mouseEnter(antigravity);
      expect(send).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(250));
      const panel = screen.getByRole('region', { name: /quota$/ });
      fireEvent.mouseEnter(codex);
      fireEvent.mouseLeave(codex, { relatedTarget: panel });
      act(() => vi.advanceTimersByTime(250));
      expect(screen.getByRole('region', { name: /quota$/ })).toBe(panel);
      expect(send).toHaveBeenCalledTimes(1);

      act(() => antigravity.focus());
      fireEvent.keyDown(antigravity, { key: 'ArrowRight' });
      fireEvent.mouseEnter(codex);
      act(() => vi.advanceTimersByTime(250));
      expect(document.activeElement).toBe(panel);
      expect(screen.queryByText('Codex quota')).toBeNull();

      act(() => antigravity.focus());
      fireEvent.mouseEnter(codex);
      act(() => panel.focus());
      act(() => vi.advanceTimersByTime(250));
      expect(document.activeElement).toBe(panel);
      expect(screen.queryByText('Codex quota')).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('opens the focused provider panel with Arrow Right after a pointer switch', async () => {
    render(<ProviderSelect value="gemini" />);
    fireEvent.click(screen.getByRole('button'));
    const antigravity = screen.getByRole('menuitemradio', { name: 'Antigravity CLI' });
    expect(document.activeElement).toBe(antigravity);
    fireEvent.mouseEnter(screen.getByRole('menuitemradio', { name: 'Codex' }));
    expect(await screen.findByText('Codex quota')).toBeTruthy();
    fireEvent.keyDown(antigravity, { key: 'ArrowRight' });
    const panel = screen.getByRole('region', { name: /quota$/ });
    expect(within(panel).getByText('Antigravity quota')).toBeTruthy();
    expect(document.activeElement).toBe(panel);
  });

  it('opens from keyboard focus and never fabricates rows for missing windows', () => {
    render(<ProviderSelect value="gemini" />);
    const trigger = screen.getByRole('button');
    fireEvent.click(trigger);
    const row = screen.getByRole('menuitemradio', { checked: true });
    expect(document.activeElement).toBe(row);
    const panel = screen.getByRole('region', { name: /quota$/ });
    fireEvent.keyDown(row, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(row);
    reply({ status: 'ok', fetchedAt: 1_790_000_000_000, windows: [{ id: '3p-weekly', remainingPercent: 62 }] });
    expect(within(panel).getByText('Claude and GPT · Weekly')).toBeTruthy();
    expect(within(panel).getByText('62% remaining')).toBeTruthy();
    expect(within(panel).queryByText('Gemini · Weekly')).toBeNull();
    expect(within(panel).queryByText(/Resets /)).toBeNull();
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: /quota$/ })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('shows an actionable unavailable message instead of empty quota rows', () => {
    render(<ProviderSelect value="gemini" />);
    fireEvent.click(screen.getByRole('button'));
    reply({ status: 'unavailable', reasonCode: 'cli_outdated', minimumVersion: '1.5.22' });
    const panel = within(screen.getByRole('region', { name: /quota$/ }));
    expect(panel.getByText('Antigravity CLI 1.5.22 or later is required. Run agy update.')).toBeTruthy();
    expect(panel.queryByText(/remaining|Weekly|Updated/)).toBeNull();
  });

  it('requires an explicit retry after sign-in failure and keeps the menu open during recovery', () => {
    const onChange = vi.fn();
    render(<ProviderSelect value="gemini" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button'));
    const row = screen.getByRole('menuitemradio', { checked: true });
    reply({ status: 'unavailable', reasonCode: 'auth_required' });
    const panel = within(screen.getByRole('region', { name: /quota$/ }));
    expect(panel.getByText(/Sign in to agy/)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(row, { key: 'ArrowRight' });
    const retry = panel.getByRole('button', { name: 'Retry' });
    expect(document.activeElement).toBe(retry);
    fireEvent.click(retry);
    expect(send).toHaveBeenLastCalledWith(expect.stringMatching(/^retry_gemini_plan_usage:\d+$/));
    expect(panel.getByText('Loading quota...')).toBeTruthy();
    reply({ status: 'ok', fetchedAt: Date.now(), windows: [{ id: 'gemini-5h', remainingPercent: 42 }] });
    expect(panel.getByText('42% remaining')).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
