import { useEffect, useMemo, useRef, useState } from 'react';
import { useSessionSupplier } from '../contexts/SessionSupplierContext';
import { sendBridgeEvent } from '../utils/bridge';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import { clampPercent, type CapacityWindow, type PlanUsageSnapshot } from '../utils/planUsagePace';
import { usePlanUsageIndicatorState, type PlanUsageIndicatorState } from './usePlanUsageIndicatorState';

const BUCKET_IDS = ['gemini-5h', 'gemini-weekly', 'gemini-argon-wtu-weekly', '3p-5h', '3p-weekly'] as const;
// Allow for cold Node discovery and the bounded bridge probe before treating the reply as lost.
const REQUEST_TIMEOUT_MS = 90_000;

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

/**
 * Billing family captioned in the tooltip. The two weekly pools are both `7d`,
 * so the family is the only thing that distinguishes a Gemini week from a
 * Claude/GPT week. Argon keeps its own caption and needs no prefix.
 */
const BUCKET_SERIES: Partial<Record<BucketId, string>> = {
  'gemini-5h': 'gemini',
  'gemini-weekly': 'gemini',
  '3p-5h': '3p',
  '3p-weekly': '3p',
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
// A panel refresh also updates the mounted bar in this webview. Java owns the
// runtime-scoped cache, so nothing is replayed to newly opened chats or panels.
const barListeners = new Set<(id: number, snapshot: GeminiQuotaSnapshot) => void>();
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
  enabled?: boolean;
  /** Only the context bar follows turns. A menu always requests its own reading. */
  contextBar?: { busy: boolean; chatVisible?: boolean };
}

/** Query on selection, turn completion or menu open. Only the retry button bypasses a failure. */
export function useGeminiPlanUsage({ enabled = true, contextBar }: GeminiPlanUsageOptions = {}) {
  const [quota, setQuota] = useState<GeminiQuotaSnapshot | null>(null);
  const requestRef = useRef<((manual: boolean) => void) | null>(null);
  const isBar = contextBar !== undefined;
  const busy = contextBar?.busy ?? false;
  const visible = contextBar?.chatVisible ?? true;

  useEffect(() => {
    if (!enabled) {
      setQuota(null);
      return;
    }
    if (!visible) return;
    window.updateGeminiPlanUsage = receiveQuota;
    let inFlight: string | undefined;
    let timer: number | undefined;
    let deferred: 'retry' | 'get' | undefined;
    let latestId = nextRequestId + 1;

    const accept = (id: number, snapshot: GeminiQuotaSnapshot) => {
      if (id < latestId) return;
      latestId = id;
      deferred = undefined;
      setQuota(snapshot);
    };
    const clearRequest = () => {
      if (inFlight) pending.delete(inFlight);
      window.clearTimeout(timer);
      inFlight = undefined;
    };
    const request = (manual: boolean) => {
      if (inFlight) return;
      if (document.hidden) {
        deferred = manual ? 'retry' : 'get';
        return;
      }
      deferred = undefined;
      const id = ++nextRequestId;
      latestId = id;
      const key = String(id);
      inFlight = key;
      if (manual) setQuota(null);
      const finish = (snapshot: GeminiQuotaSnapshot) => {
        if (inFlight !== key) return;
        clearRequest();
        if (snapshot.status === 'unavailable' && snapshot.reasonCode === 'inactive') {
          if (id >= latestId) deferred = 'get';
          return;
        }
        accept(id, snapshot);
        if (!isBar) barListeners.forEach(listener => listener(id, snapshot));
      };
      timer = window.setTimeout(
        () => finish({ status: 'unavailable', reasonCode: 'timeout' }),
        REQUEST_TIMEOUT_MS,
      );
      pending.set(key, (json) => {
        try {
          finish(parseSnapshot(json));
        } catch {
          finish(UNAVAILABLE);
        }
      });
      if (!sendBridgeEvent(manual ? 'retry_gemini_plan_usage' : 'get_gemini_plan_usage', key)) {
        finish(UNAVAILABLE);
        deferred = manual ? 'retry' : 'get';
      }
    };

    // Only resume work the bridge or an inactive tab deferred before probing.
    const resume = () => {
      if (deferred && !document.hidden) request(deferred === 'retry');
    };
    requestRef.current = request;
    if (isBar) barListeners.add(accept);
    window.addEventListener(BRIDGE_READY_EVENT, resume);
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      requestRef.current = null;
      barListeners.delete(accept);
      window.removeEventListener(BRIDGE_READY_EVENT, resume);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      clearRequest();
    };
  }, [enabled, isBar, visible]);

  useEffect(() => {
    if (enabled && visible && !busy) requestRef.current?.(false);
  }, [enabled, visible, busy]);

  // Retire expired readings locally. A reset must never start a background CLI.
  useEffect(() => {
    if (quota?.status !== 'ok') return;
    const nextReset = Math.min(...quota.windows.map(row => row.resetsAt ?? Infinity));
    if (!Number.isFinite(nextReset)) return;
    let timer: number;
    const expire = () => {
      const now = Date.now();
      if (nextReset > now) {
        timer = window.setTimeout(expire, Math.min(nextReset - now, 2_147_483_647));
        return;
      }
      const windows = quota.windows.filter(row => row.resetsAt === undefined || row.resetsAt > now);
      setQuota(current => current !== quota ? current : windows.length
        ? { ...quota, windows }
        : { status: 'unavailable', reasonCode: 'reset' });
    };
    expire();
    return () => window.clearTimeout(timer);
  }, [quota]);

  return { quota, retry: () => requestRef.current?.(true) };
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
      series: BUCKET_SERIES[window.id],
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
    fetchedAt: quota.fetchedAt,
  };
}

/**
 * Context-bar feed for the shared PlanUsageIndicator. The snapshot is derived
 * during render: it is a pure function of the held quota and the selected
 * model. Visibility and failure degradation live in the shared state machine.
 */
export function useGeminiPlanUsageIndicator(currentProvider: string, selectedModel?: string): PlanUsageIndicatorState {
  const isGemini = currentProvider === 'gemini';
  const session = useSessionSupplier();
  const { quota } = useGeminiPlanUsage({
    enabled: isGemini,
    contextBar: { busy: session?.provider === 'gemini' && session.busy, chatVisible: session?.chatVisible },
  });
  const snapshot = useMemo(
    () => (isGemini && quota !== null ? planUsageSnapshotFromQuota(quota, selectedModel) : null),
    [isGemini, quota, selectedModel],
  );
  return usePlanUsageIndicatorState(isGemini, snapshot);
}
