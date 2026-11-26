import { useEffect, useState } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { clampPercent, type CapacityWindow, type PlanUsageSnapshot } from '../utils/planUsagePace';

const BUCKET_IDS = ['gemini-5h', 'gemini-weekly', 'gemini-argon-wtu-weekly', '3p-5h', '3p-weekly'] as const;
// Allow for cold Node discovery and the bounded bridge probe before treating the reply as lost.
const REQUEST_TIMEOUT_MS = 90_000;
// Context-bar refresh cadence. Queries ride the shared Java QuotaReader, which
// dedupes overlapping consumers and pauses 10 minutes after a legacy model turn.
const BAR_POLL_MS = 120_000;

type BucketId = typeof BUCKET_IDS[number];

export interface GeminiQuotaWindow {
  id: BucketId;
  remainingPercent: number;
  resetsAt?: number;
}

export type GeminiQuotaSnapshot =
  | { status: 'ok'; fetchedAt: number; windows: GeminiQuotaWindow[] }
  | { status: 'unavailable'; reasonCode: string; minimumVersion?: string };

const UNAVAILABLE: GeminiQuotaSnapshot = { status: 'unavailable', reasonCode: 'query_failed' };
const pending = new Map<string, (json: string) => void>();
let nextRequestId = 0;

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime());
}

function parseSnapshot(json: string): GeminiQuotaSnapshot {
  const data = JSON.parse(json);
  if (data?.status === 'unavailable' && typeof data.reasonCode === 'string') {
    const minimumVersion = typeof data.minimumVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(data.minimumVersion)
      ? data.minimumVersion : undefined;
    if (data.reasonCode === 'cli_outdated' && !minimumVersion) return UNAVAILABLE;
    return { status: 'unavailable', reasonCode: data.reasonCode, minimumVersion };
  }
  if (data?.status !== 'ok' || !isTimestamp(data.fetchedAt) || !Array.isArray(data.windows)) {
    return UNAVAILABLE;
  }
  const byId = new Map<string, GeminiQuotaWindow>();
  for (const row of data.windows) {
    if (!row || !BUCKET_IDS.includes(row.id) || byId.has(row.id)
      || !Number.isFinite(row.remainingPercent) || row.remainingPercent < 0 || row.remainingPercent > 100) continue;
    byId.set(row.id, {
      id: row.id,
      remainingPercent: row.remainingPercent,
      resetsAt: isTimestamp(row.resetsAt) ? row.resetsAt : undefined,
    });
  }
  const windows = [...byId.values()];
  return windows.length ? { status: 'ok', fetchedAt: data.fetchedAt, windows } : UNAVAILABLE;
}

function receiveQuota(requestId: string, json: string) {
  pending.get(requestId)?.(json);
}

export interface GeminiPlanUsageOptions {
  /** Query at most once when omitted; re-query at this interval otherwise. */
  pollMs?: number;
  /** Skip querying entirely (the context bar polls only for the gemini provider). */
  enabled?: boolean;
}

/** Ask for quota only while the Antigravity panel is open. */
export function useGeminiPlanUsage(options: GeminiPlanUsageOptions = {}) {
  const { pollMs, enabled = true } = options;
  const [quota, setQuota] = useState<GeminiQuotaSnapshot | null>(null);

  useEffect(() => {
    if (!enabled) return;
    window.updateGeminiPlanUsage = receiveQuota;
    const cleanups: Array<() => void> = [];
    let disposed = false;

    const request = () => {
      const id = String(++nextRequestId);
      const timer = window.setTimeout(() => finish({ status: 'unavailable', reasonCode: 'timeout' }), REQUEST_TIMEOUT_MS);
      const finish = (snapshot: GeminiQuotaSnapshot) => {
        if (!pending.delete(id)) return;
        window.clearTimeout(timer);
        if (!disposed) setQuota(snapshot);
      };
      pending.set(id, (json) => {
        try {
          finish(parseSnapshot(json));
        } catch {
          finish(UNAVAILABLE);
        }
      });
      if (!sendBridgeEvent('get_gemini_plan_usage', id)) finish(UNAVAILABLE);
      cleanups.push(() => {
        pending.delete(id);
        window.clearTimeout(timer);
      });
    };

    request();
    if (pollMs && pollMs > 0) {
      const interval = window.setInterval(request, pollMs);
      cleanups.push(() => window.clearInterval(interval));
    }
    return () => {
      disposed = true;
      cleanups.forEach((run) => run());
    };
  }, [enabled, pollMs]);

  return quota;
}

/**
 * Billing family of an Antigravity model slug. `claude-*`/`gpt-*` slugs bill
 * the third-party family; unknown, `auto` or empty follow the CLI's default
 * Gemini routing, so third-party numbers never leak into the bar.
 */
export function geminiBillingFamily(selectedModel?: string): 'gemini' | '3p' {
  const slug = (selectedModel ?? '').trim().toLowerCase();
  return slug.startsWith('claude-') || slug.startsWith('gpt-') ? '3p' : 'gemini';
}

/**
 * Project the account-wide remaining-percent payload onto the shared
 * PlanUsageSnapshot of the context bar: only the selected model's billing
 * family is shown, and remaining becomes used (used = 100 − remaining).
 */
export function planUsageSnapshotFromQuota(quota: GeminiQuotaSnapshot, selectedModel?: string): PlanUsageSnapshot {
  if (quota.status !== 'ok') {
    return { present: false, message: 'Antigravity quota unavailable' };
  }
  const family = geminiBillingFamily(selectedModel);
  const windows: CapacityWindow[] = quota.windows
    .filter((window) => window.id.startsWith(family))
    .map((window) => ({
      id: window.id,
      usedPct: clampPercent(100 - window.remainingPercent),
      resetAt: typeof window.resetsAt === 'number' ? new Date(window.resetsAt).toISOString() : null,
      // Short period keeps tooltip labels readable and drives the pace time budget.
      periodType: window.id.endsWith('-5h') ? '5h' : 'weekly',
    }));
  // The 5h window binds the bar when reported; otherwise the reported window stands in.
  const binding = windows.find((window) => window.id.endsWith('-5h')) ?? windows[0];
  return {
    present: windows.length > 0,
    capacityPct: binding?.usedPct,
    resetAt: binding?.resetAt ?? null,
    periodType: binding?.periodType ?? null,
    windows,
    provider: 'gemini',
    source: 'antigravity',
  };
}

export type GeminiPlanUsageIndicatorState = {
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  snapshot: PlanUsageSnapshot | null;
};

const INDICATOR_HIDDEN: GeminiPlanUsageIndicatorState = { status: 'idle', snapshot: null };

/**
 * Context-bar feed for the shared PlanUsageIndicator. Stays hidden until the
 * first usable payload (installs without quota must not show a permanent
 * dash); once data has been shown, a failed refresh degrades to unavailable.
 */
export function useGeminiPlanUsageIndicator(currentProvider: string, selectedModel?: string): GeminiPlanUsageIndicatorState {
  const isGemini = currentProvider === 'gemini';
  const quota = useGeminiPlanUsage(isGemini ? { pollMs: BAR_POLL_MS } : { enabled: false });
  const [state, setState] = useState<GeminiPlanUsageIndicatorState>(INDICATOR_HIDDEN);

  useEffect(() => {
    if (!isGemini) {
      setState(INDICATOR_HIDDEN);
      return;
    }
    // Keep the current state while the first query is in flight.
    if (quota === null) return;
    const snapshot = planUsageSnapshotFromQuota(quota, selectedModel);
    setState((prev) => {
      if (snapshot.present) {
        return { status: 'ready', snapshot };
      }
      if (!prev.snapshot?.present) {
        return INDICATOR_HIDDEN;
      }
      return { status: 'unavailable', snapshot };
    });
  }, [quota, isGemini, selectedModel]);

  return state;
}
