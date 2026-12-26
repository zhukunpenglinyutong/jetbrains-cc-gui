import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import {
  geminiBillingFamily,
  planUsageSnapshotFromQuota,
  useGeminiPlanUsage,
  useGeminiPlanUsageIndicator,
  type GeminiQuotaSnapshot,
} from './useGeminiPlanUsage';

const SNAPSHOT = {
  status: 'ok',
  fetchedAt: 1_790_000_000_000,
  windows: [{ id: 'gemini-weekly', remainingPercent: 50 }, { id: '3p-5h', remainingPercent: 0 }],
};

const RESET_TIME = Date.now() + 18_000_000;
const ACCOUNT_QUOTA: GeminiQuotaSnapshot = {
  status: 'ok',
  fetchedAt: 1_790_000_000_000,
  windows: [
    { id: 'gemini-5h', remainingPercent: 42, resetsAt: RESET_TIME },
    { id: 'gemini-weekly', remainingPercent: 10 },
    { id: 'gemini-argon-wtu-weekly', remainingPercent: 80 },
    { id: '3p-5h', remainingPercent: 0 },
    { id: '3p-weekly', remainingPercent: 7.5 },
  ],
};

function reply(command: string, snapshot: unknown) {
  window.updateGeminiPlanUsage?.(command.split(':')[1], JSON.stringify(snapshot));
}

afterEach(() => {
  vi.useRealTimers();
  delete window.sendToJava;
  delete window.updateGeminiPlanUsage;
});

describe('useGeminiPlanUsage', () => {
  it('discards the late reply from a closed panel', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const first = renderHook(useGeminiPlanUsage);
    first.unmount();
    const second = renderHook(useGeminiPlanUsage);
    expect(send.mock.calls[0][0]).toMatch(/^get_gemini_plan_usage:\d+$/);
    expect(send.mock.calls[0][0]).not.toBe(send.mock.calls[1][0]);

    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(second.result.current.quota).toBeNull();
    act(() => reply(send.mock.calls[1][0], SNAPSHOT));
    expect(second.result.current.quota).toEqual(SNAPSHOT);
  });

  it('routes concurrent requests to their own panel instances', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const first = renderHook(useGeminiPlanUsage);
    const second = renderHook(useGeminiPlanUsage);

    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(first.result.current.quota).toEqual(SNAPSHOT);
    expect(second.result.current.quota).toBeNull();
    act(() => reply(send.mock.calls[1][0], { status: 'unavailable', reasonCode: 'cli_missing' }));
    expect(second.result.current.quota).toMatchObject({ status: 'unavailable', reasonCode: 'cli_missing' });
  });

  it('never promotes invalid or missing quota values to a success snapshot', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[0][0], {
      ...SNAPSHOT,
      windows: [
        { id: '3p-5h', remainingPercent: null },
        { id: 'gemini-weekly', remainingPercent: '100' },
        { id: 'unknown', remainingPercent: 100 },
      ],
    }));
    expect(result.current.quota).toEqual({ status: 'unavailable', reasonCode: 'query_failed' });
  });

  it('omits out-of-range reset dates and rejects an unrenderable fetch timestamp', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const first = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[0][0], { ...SNAPSHOT, fetchedAt: 1e20 }));
    expect(first.result.current.quota).toEqual({ status: 'unavailable', reasonCode: 'query_failed' });

    const second = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[1][0], {
      ...SNAPSHOT, windows: [{ ...SNAPSHOT.windows[0], resetsAt: 1e20 }],
    }));
    expect(second.result.current.quota).toEqual({ ...SNAPSHOT, windows: [SNAPSHOT.windows[0]] });
  });

  it('leaves loading on refused bridge dispatch', () => {
    window.sendToJava = vi.fn(() => false);
    const { result } = renderHook(useGeminiPlanUsage);
    expect(result.current.quota).toEqual({ status: 'unavailable', reasonCode: 'query_failed' });
  });

  it('re-queries once the bridge handshake completes after a refused mount', () => {
    window.sendToJava = vi.fn(() => false);
    const { result } = renderHook(useGeminiPlanUsage);
    expect(result.current.quota).toEqual({ status: 'unavailable', reasonCode: 'query_failed' });

    const send = vi.fn();
    window.sendToJava = send;
    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);
    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(result.current.quota).toEqual(SNAPSHOT);
  });

  it('keeps the in-flight request when readiness follows a successful dispatch', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(useGeminiPlanUsage);
    expect(send).toHaveBeenCalledTimes(1);

    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);

    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(result.current.quota).toEqual(SNAPSHOT);
    act(() => window.dispatchEvent(new Event(BRIDGE_READY_EVENT)));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('times out if Java never replies, without polling or accepting the late response', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(useGeminiPlanUsage);
    act(() => vi.advanceTimersByTime(120_000));
    expect(send).toHaveBeenCalledTimes(1);
    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(result.current.quota).toEqual({ status: 'unavailable', reasonCode: 'timeout' });
  });

  it('only bypasses failures on explicit retry, with a new request id and no duplicate dispatch', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[0][0], { status: 'unavailable', reasonCode: 'auth_required' }));
    act(() => {
      result.current.retry();
      result.current.retry();
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatch(/^retry_gemini_plan_usage:\d+$/);
    expect(result.current.quota).toBeNull();
    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(result.current.quota).toBeNull();
    act(() => reply(send.mock.calls[1][0], ACCOUNT_QUOTA));
    expect(result.current.quota).toEqual(ACCOUNT_QUOTA);
  });

  it('skips the query when disabled', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(() => useGeminiPlanUsage({ enabled: false }));
    expect(send).not.toHaveBeenCalled();
    expect(result.current.quota).toBeNull();
  });
});

describe('geminiBillingFamily', () => {
  it('sends claude and gpt slugs to the third-party family and defaults to Gemini', () => {
    expect(geminiBillingFamily('claude-sonnet-4-6')).toBe('3p');
    expect(geminiBillingFamily('gpt-5.1')).toBe('3p');
    expect(geminiBillingFamily('gemini-3.7-flash-high')).toBe('gemini');
    expect(geminiBillingFamily('auto')).toBe('gemini');
    expect(geminiBillingFamily(undefined)).toBe('gemini');
  });
});

describe('planUsageSnapshotFromQuota', () => {
  it('shows only the selected billing family and flips remaining to used', () => {
    const snapshot = planUsageSnapshotFromQuota(ACCOUNT_QUOTA, 'gemini-3.7-flash-high');
    expect(snapshot.windows?.map((window) => window.id))
      .toEqual(['gemini-5h', 'gemini-weekly', 'gemini-argon-wtu-weekly']);
    // The 5h window binds the bar: used = 100 − remaining.
    expect(snapshot.capacityPct).toBe(58);
    expect(snapshot.periodType).toBe('5h');
    expect(snapshot.windows?.[1].usedPct).toBe(90);
    expect(snapshot.windows?.[0].resetAt).toBe(new Date(RESET_TIME).toISOString());
    expect(snapshot.provider).toBe('gemini');
    // The bar shows captions, not bucket slugs; the two weekly pools must differ.
    expect(snapshot.windows?.map((window) => window.label)).toEqual(['5h', '7d', 'Argon']);
    // Only the two Gemini pools need a family caption; Argon already names itself.
    expect(snapshot.windows?.map((window) => window.series)).toEqual(['gemini', 'gemini', undefined]);
  });

  it('follows claude and gpt slugs to the third-party family numbers', () => {
    for (const slug of ['claude-sonnet-4-6', 'gpt-5.1']) {
      const snapshot = planUsageSnapshotFromQuota(ACCOUNT_QUOTA, slug);
      expect(snapshot.windows?.map((window) => window.id)).toEqual(['3p-5h', '3p-weekly']);
      expect(snapshot.windows?.map((window) => window.series)).toEqual(['3p', '3p']);
      expect(snapshot.capacityPct).toBe(100);
      expect(snapshot.windows?.[1].usedPct).toBe(92.5);
    }
  });

  it('reports a family without buckets as unavailable data instead of an empty bar', () => {
    const thirdPartyOnly: GeminiQuotaSnapshot = {
      status: 'ok',
      fetchedAt: 1,
      windows: [{ id: '3p-5h', remainingPercent: 1 }],
    };
    expect(planUsageSnapshotFromQuota(thirdPartyOnly, 'gemini-3-pro').present).toBe(false);
    expect(planUsageSnapshotFromQuota({ status: 'unavailable', reasonCode: 'cli_missing' }, 'gemini-3-pro').present)
      .toBe(false);
  });
});

describe('useGeminiPlanUsageIndicator', () => {
  it.each([SNAPSHOT, { status: 'unavailable', reasonCode: 'timeout' }, { status: 'unavailable', reasonCode: 'auth_required' }, null])(
    'never polls a parked chat, even after a failed or lost response (%j)', (response) => {
      vi.useFakeTimers();
      const send = vi.fn();
      window.sendToJava = send;
      renderHook(() => useGeminiPlanUsageIndicator('gemini'));
      if (response) act(() => reply(send.mock.calls[0][0], response));
      act(() => vi.advanceTimersByTime(24 * 60 * 60_000));
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('defers hidden requests until visible without refreshing on unrelated visibility changes', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const { rerender } = renderHook((provider: string) => useGeminiPlanUsageIndicator(provider), {
        initialProps: 'gemini',
      });
      expect(send).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(send).toHaveBeenCalledTimes(1);
      act(() => reply(send.mock.calls[0][0], SNAPSHOT));
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(send).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(true);
      rerender('claude');
      rerender('gemini');
      rerender('claude');
      hidden.mockReturnValue(false);
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      hidden.mockRestore();
    }
  });

  it('updates the active bar after a panel retry and ignores an older bar reply', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const bar = renderHook(() => useGeminiPlanUsageIndicator('gemini'));
    const panel = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[1][0], { status: 'unavailable', reasonCode: 'auth_required' }));
    expect(bar.result.current.status).toBe('idle');
    act(() => panel.result.current.retry());
    act(() => reply(send.mock.calls[2][0], ACCOUNT_QUOTA));
    expect(bar.result.current.snapshot?.capacityPct).toBe(58);
    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(bar.result.current.snapshot?.capacityPct).toBe(58);
    panel.unmount();
    const fresh = renderHook(useGeminiPlanUsage);
    act(() => reply(send.mock.calls[3][0], { status: 'unavailable', reasonCode: 'query_failed' }));
    expect(bar.result.current.status).toBe('unavailable');
    expect(bar.result.current.snapshot?.present).toBe(false);
    fresh.unmount();
  });

  it('only resumes an inactive IDE tab on focus and never wakes an authentication failure', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(() => useGeminiPlanUsageIndicator('gemini'));
    act(() => reply(send.mock.calls[0][0], { status: 'unavailable', reasonCode: 'inactive' }));
    expect(result.current.status).toBe('idle');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(send).toHaveBeenCalledTimes(2);
    act(() => reply(send.mock.calls[1][0], { status: 'unavailable', reasonCode: 'auth_required' }));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('drops reset windows locally while idle without querying the CLI', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    window.sendToJava = send;
    const { result } = renderHook(() => useGeminiPlanUsageIndicator('gemini'));
    act(() => reply(send.mock.calls[0][0], {
      status: 'ok', fetchedAt: Date.now(), windows: [
        { id: 'gemini-5h', remainingPercent: 0, resetsAt: Date.now() + 1000 },
        { id: 'gemini-weekly', remainingPercent: 60, resetsAt: Date.now() + 2000 },
      ],
    }));
    expect(result.current.snapshot?.capacityPct).toBe(100);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.snapshot?.capacityPct).toBe(40);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.status).toBe('unavailable');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('waits for a fresh reply after switching back to Antigravity', () => {
    const send = vi.fn();
    window.sendToJava = send;
    const { result, rerender } = renderHook(
      ({ provider }) => useGeminiPlanUsageIndicator(provider, 'gemini-3-pro'),
      { initialProps: { provider: 'gemini' } },
    );
    act(() => reply(send.mock.calls[0][0], SNAPSHOT));
    expect(result.current.status).toBe('ready');

    rerender({ provider: 'claude' });
    rerender({ provider: 'gemini' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('idle');
    act(() => reply(send.mock.calls[1][0], ACCOUNT_QUOTA));
    expect(result.current.snapshot?.capacityPct).toBe(58);
  });

  it('re-reads the billing family from the held payload when the model switches', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    window.sendToJava = send;
    const { result, rerender } = renderHook(
      ({ slug }) => useGeminiPlanUsageIndicator('gemini', slug),
      { initialProps: { slug: 'gemini-3-pro' } },
    );
    act(() => reply(send.mock.calls[0][0], {
      status: 'ok', fetchedAt: 1, windows: [
        { id: 'gemini-5h', remainingPercent: 42 },
        { id: '3p-5h', remainingPercent: 0 },
      ],
    }));
    expect(result.current.snapshot?.capacityPct).toBe(58);
    rerender({ slug: 'claude-sonnet-4-6' });
    expect(result.current.snapshot?.capacityPct).toBe(100);
    expect(result.current.status).toBe('ready');
  });
});
