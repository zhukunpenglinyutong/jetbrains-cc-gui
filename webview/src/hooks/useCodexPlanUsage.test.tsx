import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import type { CodexSubscriptionQuotaSnapshot } from '../utils/codexSubscriptionQuotaCapabilities';
import { planUsageSnapshotFromCodexQuota, useCodexPlanUsageIndicator, useCodexSubscriptionQuota } from './useCodexPlanUsage';

// The bar compares resets with the real clock, so fixtures must stay in its future.
const FUTURE_RESET = 4_102_444_800_000;

function snapshotWith(overrides: Partial<CodexSubscriptionQuotaSnapshot> = {}): CodexSubscriptionQuotaSnapshot {
  return {
    status: 'ok',
    fetchedAt: 1_790_000_000_000,
    source: 'session',
    windows: {
      fiveHour: { windowLabel: '5h', windowHours: 5, usedPercent: 30, resetsAt: FUTURE_RESET, usedTokens: 0 },
      weekly: { windowLabel: 'weekly', windowHours: 168, usedPercent: 10, usedTokens: 0 },
    },
    ...overrides,
  };
}

/** Mirrors the Java unavailable payload, whose windows carry no percent. */
function unavailableSnapshot(reason: string, extras: Partial<CodexSubscriptionQuotaSnapshot> = {}): CodexSubscriptionQuotaSnapshot {
  return {
    status: 'unavailable',
    fetchedAt: 1_790_000_000_000,
    source: 'none',
    error: reason,
    windows: {
      fiveHour: { windowLabel: '5h', windowHours: 5, usedPercent: null, usedTokens: 0 },
      weekly: { windowLabel: 'weekly', windowHours: 168, usedPercent: null, usedTokens: 0 },
    },
    ...extras,
  };
}

function requestId(command: string): string {
  expect(command).toMatch(/^get_codex_subscription_quota:\d+$/);
  return command.split(':')[1];
}

function reply(snapshot: unknown, id?: string) {
  window.updateCodexSubscriptionQuota?.(JSON.stringify(snapshot), id);
}

afterEach(() => {
  vi.useRealTimers();
  delete window.sendToJava;
  delete window.updateCodexSubscriptionQuota;
});

describe('planUsageSnapshotFromCodexQuota', () => {
  it('binds the five-hour window and labels windows for the chip cycle', () => {
    const snapshot = planUsageSnapshotFromCodexQuota(snapshotWith());
    expect(snapshot.present).toBe(true);
    expect(snapshot.capacityPct).toBe(30);
    expect(snapshot.periodType).toBe('5h');
    expect(snapshot.resetAt).toBe(new Date(FUTURE_RESET).toISOString());
    expect(snapshot.windows?.map((window) => [window.id, window.label])).toEqual([['codex-5h', '5h'], ['codex-weekly', '7d']]);
  });

  it('drops a window whose reset has passed so a stale reading cannot bind the bar', () => {
    const now = 1_790_000_200_000;
    const snapshot = planUsageSnapshotFromCodexQuota(snapshotWith({
      stale: true,
      windows: {
        fiveHour: { windowLabel: '5h', windowHours: 5, usedPercent: 95, resetsAt: now, usedTokens: 0 },
        weekly: { windowLabel: 'weekly', windowHours: 168, usedPercent: 40, resetsAt: now + 1, usedTokens: 0 },
      },
    }), now);
    expect(snapshot.windows?.map((window) => window.id)).toEqual(['codex-weekly']);
    expect(snapshot.capacityPct).toBe(40);
  });

  it('labels and paces each window by the span the payload reports', () => {
    const snapshot = planUsageSnapshotFromCodexQuota(snapshotWith({
      windows: {
        fiveHour: { windowLabel: '5h', windowHours: 720, usedPercent: 30, usedTokens: 0 },
        weekly: { windowLabel: 'weekly', windowHours: 0, usedPercent: 10, usedTokens: 0 },
      },
    }));
    // A missing span keeps the slot's default.
    expect(snapshot.windows?.map((window) => [window.label, window.periodType])).toEqual([['30d', '30d'], ['7d', '7d']]);
    expect(snapshot.periodType).toBe('30d');
  });

  it('derives used from the remaining share when usedPercent is missing', () => {
    const snapshot = planUsageSnapshotFromCodexQuota(snapshotWith({
      windows: {
        fiveHour: { windowLabel: '5h', windowHours: 5, remainingPercent: 42, usedTokens: 0 },
        weekly: { windowLabel: 'weekly', windowHours: 168, remainingPercent: null, usedTokens: 0 },
      },
    }));
    expect(snapshot.capacityPct).toBe(58);
    expect(snapshot.windows?.map((window) => window.usedPct)).toEqual([58]);
  });

  it('marks unavailable and api-key payloads as not present', () => {
    const unavailable = planUsageSnapshotFromCodexQuota(snapshotWith({ status: 'error' }));
    expect(unavailable.present).toBe(false);

    const apiKey = planUsageSnapshotFromCodexQuota(
      unavailableSnapshot('API key mode has no subscription quota', { reasonCode: 'api_key_mode' }),
    );
    expect(apiKey.present).toBe(false);
  });

  it('preserves the stale cache marker for the shared tooltip', () => {
    expect(planUsageSnapshotFromCodexQuota(snapshotWith({ stale: true }))).toMatchObject({
      present: true, capacityPct: 30, stale: true,
    });
  });

  it('carries the plan tier as the tooltip level and omits it when unreported', () => {
    expect(planUsageSnapshotFromCodexQuota(snapshotWith({ planType: 'pro' })).level).toBe('pro');
    expect(planUsageSnapshotFromCodexQuota(snapshotWith()).level).toBeUndefined();
  });
});

describe('useCodexPlanUsageIndicator', () => {
  it('shares one in-flight query between the menu and bar', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const menu = renderHook(() => useCodexSubscriptionQuota());
    const bar = renderHook(useCodexPlanUsageIndicator);
    expect(send).toHaveBeenCalledTimes(1);

    const quota = snapshotWith();
    act(() => reply(quota, requestId(send.mock.calls[0][0])));
    expect(menu.result.current).toEqual(quota);
    expect(bar.result.current.snapshot?.capacityPct).toBe(30);
  });

  it('stays hidden until the first reading, then binds the bar', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { result } = renderHook(useCodexPlanUsageIndicator);

    expect(result.current.status).toBe('idle');
    expect(send).toHaveBeenCalledTimes(1);

    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));
    expect(result.current.status).toBe('ready');
    expect(result.current.snapshot?.capacityPct).toBe(30);
  });

  it('degrades to unavailable after a shown reading', () => {
    vi.useFakeTimers();
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { result } = renderHook(useCodexPlanUsageIndicator);
    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));

    act(() => vi.advanceTimersByTime(120_000));
    act(() => reply(unavailableSnapshot('refresh failed'), requestId(send.mock.calls[1][0])));
    expect(result.current.status).toBe('unavailable');
    expect(result.current.snapshot?.present).toBe(false);
  });

  it('hides and forgets a previous reading when the backend reports API-key mode', () => {
    vi.useFakeTimers();
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { result } = renderHook(useCodexPlanUsageIndicator);
    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));
    expect(result.current.status).toBe('ready');

    act(() => vi.advanceTimersByTime(120_000));
    const apiKey = unavailableSnapshot('API key mode has no subscription quota', { reasonCode: 'api_key_mode' });
    act(() => reply(apiKey, requestId(send.mock.calls[1][0])));
    expect(result.current.status).toBe('idle');

    act(() => vi.advanceTimersByTime(120_000));
    act(() => reply(unavailableSnapshot('refresh failed'), requestId(send.mock.calls[2][0])));
    expect(result.current.status).toBe('idle');
  });

  it('ignores untagged replies and replies from a previous mount', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    renderHook(useCodexPlanUsageIndicator).unmount();
    const { result } = renderHook(useCodexPlanUsageIndicator);

    act(() => reply(snapshotWith()));
    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));
    expect(result.current.status).toBe('idle');

    act(() => reply(snapshotWith(), requestId(send.mock.calls[1][0])));
    expect(result.current.status).toBe('ready');
  });

  it('shows unavailable when a refresh expires and ignores its late reply', () => {
    vi.useFakeTimers();
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { result } = renderHook(useCodexPlanUsageIndicator);
    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));

    act(() => vi.advanceTimersByTime(180_000));
    expect(result.current.status).toBe('unavailable');
    act(() => reply(snapshotWith(), requestId(send.mock.calls[1][0])));
    expect(result.current.status).toBe('unavailable');

    act(() => vi.advanceTimersByTime(60_000));
    act(() => reply(snapshotWith(), requestId(send.mock.calls[2][0])));
    expect(result.current.status).toBe('ready');
  });

  it('re-queries at the poll interval until unmount', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    window.sendToJava = send;
    const { unmount } = renderHook(useCodexPlanUsageIndicator);
    expect(send).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(120_000));
    expect(send).toHaveBeenCalledTimes(2);

    unmount();
    act(() => vi.advanceTimersByTime(120_000));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('shares the retry when the bridge handshake completes after the menu and bar mount', () => {
    const send = vi.fn<(command: string) => void>();
    delete window.sendToJava;
    const menu = renderHook(() => useCodexSubscriptionQuota());
    const bar = renderHook(useCodexPlanUsageIndicator);

    window.sendToJava = send;
    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);

    const quota = snapshotWith();
    act(() => reply(quota, requestId(send.mock.calls[0][0])));
    expect(menu.result.current).toEqual(quota);
    expect(bar.result.current.snapshot?.capacityPct).toBe(30);

    menu.unmount();
    bar.unmount();
    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('preserves the original poll when readiness follows a successful dispatch', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const bar = renderHook(useCodexPlanUsageIndicator);

    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);

    act(() => reply(snapshotWith(), requestId(send.mock.calls[0][0])));
    expect(bar.result.current.status).toBe('ready');
  });

  it('retries a poll the bridge refused before readiness', () => {
    window.sendToJava = () => false;
    const menu = renderHook(() => useCodexSubscriptionQuota());
    expect(menu.result.current).toBeNull();

    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);
    const quota = snapshotWith();
    act(() => reply(quota, requestId(send.mock.calls[0][0])));
    expect(menu.result.current).toEqual(quota);
  });
});
