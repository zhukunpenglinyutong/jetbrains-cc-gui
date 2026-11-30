import { useEffect, useMemo, useState } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { clampPercent, type CapacityWindow, type PlanUsageSnapshot } from '../utils/planUsagePace';

const BUCKET_IDS = ['gemini-5h', 'gemini-weekly', 'gemini-argon-wtu-weekly', '3p-5h', '3p-weekly'] as const;
// Allow for cold Node discovery and the bounded bridge probe before treating the reply as lost.
const REQUEST_TIMEOUT_MS = 90_000;
// Context-bar refresh cadence. Queries ride the shared Java QuotaReader, which
// dedupes overlapping consumers and pauses 10 minutes after a legacy model turn.
const BAR_POLL_MS = 120_000;

type BucketId = typeof BUCKET_IDS[number];

/**
 * Compact labels for the context bar, whose chip and tooltip lines are far
 * narrower than bucket slugs. Two weekly pools coexist (Gemini and Gemini
 * Argon), so a shared `7d` label would hide which one the bar is showing.
 */
const BUCKET_LABELS: Record<BucketId, string> = {
  'gemini-5h': '5h',
  'gemini-weekly': '7d',
  'gemini-argon-wtu-weekly': 'Argon',
  '3p-5h': '5h',
  '3p-weekly': '7d',
};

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

/** Read quota for an open panel or poll it while Antigravity is selected. */
export function useGeminiPlanUsage(options: GeminiPlanUsageOptions = {}) {
  const { pollMs, enabled = true } = options;
  const [quota, setQuota] = useState<GeminiQuotaSnapshot | null>(null);

  useEffect(() => {
    if (!enabled) {
      // The shared reader owns the cache. Wait for it to validate the runtime and age on return.
      setQuota(null);
      return;
    }
    window.updateGeminiPlanUsage = receiveQuota;
    // Keep timers only for in-flight requests so polling doesn't accumulate cleanup work.
    const timers = new Map<string, number>();

    const finish = (id: string, snapshot: GeminiQuotaSnapshot) => {
      const timer = timers.get(id);
      if (timer === undefined) return;
      pending.delete(id);
      window.clearTimeout(timer);
      timers.delete(id);
      setQuota(snapshot);
    };

    const request = () => {
      const id = String(++nextRequestId);
      timers.set(id, window.setTimeout(
        () => finish(id, { status: 'unavailable', reasonCode: 'timeout' }),
        REQUEST_TIMEOUT_MS,
      ));
      pending.set(id, (json) => {
        try {
          finish(id, parseSnapshot(json));
        } catch {
          finish(id, UNAVAILABLE);
        }
      });
      if (!sendBridgeEvent('get_gemini_plan_usage', id)) finish(id, UNAVAILABLE);
    };

    request();
    const interval = pollMs && pollMs > 0 ? window.setInterval(request, pollMs) : undefined;
    return () => {
      if (interval !== undefined) window.clearInterval(interval);
      // The pending map is shared with the quota panel, so release only our own ids.
      timers.forEach((timer, id) => {
        pending.delete(id);
        window.clearTimeout(timer);
      });
      timers.clear();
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
    // No `message`: the shared tooltip already has a translated "unavailable"
    // line, and a hardcoded English sentence would ignore the user's locale.
    return { present: false };
  }
  const family = geminiBillingFamily(selectedModel);
  const windows: CapacityWindow[] = quota.windows
    .filter((window) => window.id.startsWith(family))
    .map((window) => ({
      id: window.id,
      label: BUCKET_LABELS[window.id],
      usedPct: clampPercent(100 - window.remainingPercent),
      resetAt: typeof window.resetsAt === 'number' ? new Date(window.resetsAt).toISOString() : null,
      // Drives the pace time budget; the visible caption comes from BUCKET_LABELS.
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
 *
 * The snapshot is derived during render: it is a pure function of the held
 * quota and the selected model. Only "a reading was already shown" needs to
 * survive renders, so it is the single piece of state here.
 */
export function useGeminiPlanUsageIndicator(currentProvider: string, selectedModel?: string): GeminiPlanUsageIndicatorState {
  const isGemini = currentProvider === 'gemini';
  const quota = useGeminiPlanUsage(isGemini ? { pollMs: BAR_POLL_MS } : { enabled: false });
  const snapshot = useMemo(
    () => (isGemini && quota !== null ? planUsageSnapshotFromQuota(quota, selectedModel) : null),
    [isGemini, quota, selectedModel],
  );
  const [hasShownReading, setHasShownReading] = useState(false);

  useEffect(() => {
    // Leaving Antigravity forgets the reading so the next visit starts hidden.
    if (!isGemini) {
      setHasShownReading(false);
      return;
    }
    if (snapshot?.present) {
      setHasShownReading(true);
    }
  }, [isGemini, snapshot?.present]);

  // Waiting for the first reply (or viewing another provider) keeps the bar hidden.
  if (!isGemini || !snapshot) {
    return INDICATOR_HIDDEN;
  }
  if (snapshot.present) {
    return { status: 'ready', snapshot };
  }
  return hasShownReading ? { status: 'unavailable', snapshot } : INDICATOR_HIDDEN;
}
