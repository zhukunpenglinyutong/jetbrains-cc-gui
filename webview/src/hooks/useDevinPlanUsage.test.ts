import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import { refreshDevinQuota, useDevinPlanUsage } from './useDevinPlanUsage';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.sendToJava;
});

function reply(request: string, windows: unknown[]) {
  const id = request.split(':')[1];
  act(() => window.updateDevinPlanUsage?.(id, JSON.stringify({ status: 'ok', fetchedAt: Date.now(), windows })));
}

describe('Devin account quota', () => {
  it('shares one request between menu and bar and ignores a previous selection after switching', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const bar = renderHook(useDevinPlanUsage);
    const menu = renderHook(useDevinPlanUsage);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatch(/^get_devin_plan_usage:\d+$/);
    menu.unmount();
    bar.unmount();
    const next = renderHook(useDevinPlanUsage);
    reply(send.mock.calls[0][0], [{ id: '7d', usedPct: 100 }]);
    expect(next.result.current.status).toBe('loading');
    reply(send.mock.calls[1][0], [{ id: '1d', usedPct: 0 }, { id: '7d', usedPct: 6 }]);
    expect(next.result.current.snapshot).toMatchObject({ provider: 'devin', capacityPct: 6, periodType: '7d' });
    const reopened = renderHook(useDevinPlanUsage);
    expect(send).toHaveBeenCalledTimes(2);
    expect(reopened.result.current).toEqual(next.result.current);
  });

  it('does not turn timeouts, stale windows, invalid percentages or a late reply into quota', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    window.sendToJava = send;
    const bar = renderHook(useDevinPlanUsage);
    act(() => vi.advanceTimersByTime(40_000));
    expect(bar.result.current.status).toBe('unavailable');
    act(refreshDevinQuota);
    reply(send.mock.calls[0][0], [{ id: '7d', usedPct: 0 }]);
    expect(bar.result.current.status).toBe('loading');
    reply(send.mock.calls[1][0], [
      { id: '7d', usedPct: 5, resetsAt: Date.now() - 1 }, { id: '1d', usedPct: null },
      { id: '7d', usedPct: 101 }, { id: 'context', usedPct: 50 },
    ]);
    expect(bar.result.current).toEqual({ status: 'unavailable', snapshot: null });
  });

  it('retries after bridge startup, refreshes at reset and stops after the last view closes', () => {
    vi.useFakeTimers();
    const bar = renderHook(useDevinPlanUsage);
    const send = vi.fn();
    window.sendToJava = send;
    act(() => { window.dispatchEvent(new Event(BRIDGE_READY_EVENT)); });
    expect(send).toHaveBeenCalledTimes(1);
    reply(send.mock.calls[0][0], [{ id: '1d', usedPct: 100, resetsAt: Date.now() + 2000 }]);
    expect(bar.result.current.snapshot?.capacityPct).toBe(100);
    act(() => vi.advanceTimersByTime(2000));
    expect(send).toHaveBeenCalledTimes(2);
    expect(bar.result.current.status).toBe('loading');
    bar.unmount();
    act(() => vi.advanceTimersByTime(600_000));
    expect(send).toHaveBeenCalledTimes(2);
    expect(window.updateDevinPlanUsage).toBeUndefined();
  });
});
