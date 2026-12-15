import { useSyncExternalStore } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import type { CapacityWindow, PlanUsageSnapshot } from '../utils/planUsagePace';
import type { PlanUsageIndicatorState } from './usePlanUsageIndicatorState';

const LOADING: PlanUsageIndicatorState = { status: 'loading', snapshot: null };
const UNAVAILABLE: PlanUsageIndicatorState = { status: 'unavailable', snapshot: null };
const REFRESH_MS = 5 * 60_000;
const listeners = new Set<() => void>();
let state = LOADING;
let sequence = 0;
let pending: string | undefined;
let timeout: number | undefined;
let nextRefresh: number | undefined;

function parseQuota(json: string): PlanUsageSnapshot | null {
  const data = JSON.parse(json);
  if (data?.status !== 'ok' || !Array.isArray(data.windows) || !Number.isFinite(data.fetchedAt)
    || !Number.isFinite(new Date(data.fetchedAt).getTime()) || data.fetchedAt <= 0) return null;
  const windows: CapacityWindow[] = [];
  const stale = data.stale === true;
  for (const row of data.windows) {
    if (!row || (stale ? row.id !== 'account' : row.id !== '1d' && row.id !== '7d') || windows.some(w => w.id === row.id)
      || !Number.isFinite(row.usedPct) || row.usedPct < 0 || row.usedPct > 100) continue;
    const reset = Number.isFinite(row.resetsAt) ? new Date(row.resetsAt) : null;
    if (reset && !(reset.getTime() > Date.now())) continue;
    windows.push({
      id: row.id, label: stale ? 'Devin' : undefined, periodType: stale ? null : row.id,
      usedPct: row.usedPct, resetAt: reset?.toISOString() ?? null,
    });
  }
  if (!windows.length) return null;
  const binding = windows.reduce((a, b) => b.usedPct > a.usedPct ? b : a);
  return {
    present: true, provider: 'devin', fetchedAt: data.fetchedAt, windows, stale,
    capacityPct: binding.usedPct, periodType: binding.periodType, resetAt: binding.resetAt,
  };
}

function publish(value: PlanUsageIndicatorState) {
  state = value;
  listeners.forEach(notify => notify());
}

function receive(id: string, json: string) {
  if (pending !== id) return;
  pending = undefined;
  window.clearTimeout(timeout);
  let snapshot: PlanUsageSnapshot | null = null;
  try {
    snapshot = parseQuota(json);
  } catch {
    // Never interpret a malformed reply as a full or empty allowance.
  }
  publish(snapshot ? { status: 'ready', snapshot } : UNAVAILABLE);
  const untilReset = snapshot?.windows?.map(w => w.resetAt ? Date.parse(w.resetAt) - Date.now() : Infinity) ?? [];
  nextRefresh = window.setTimeout(() => {
    if (!document.hidden) refreshDevinQuota();
  }, Math.max(1_000, Math.min(REFRESH_MS, ...untilReset)));
}

export function refreshDevinQuota() {
  if (pending || !listeners.size) return;
  window.clearTimeout(nextRefresh);
  const id = String(++sequence);
  pending = id;
  publish(LOADING);
  timeout = window.setTimeout(() => receive(id, '{}'), 40_000);
  if (!sendBridgeEvent('get_devin_plan_usage', id)) {
    receive(id, '{}');
    window.addEventListener(BRIDGE_READY_EVENT, refreshDevinQuota, { once: true });
  }
}

function checkVisibility() {
  if (document.hidden) return;
  const snapshot = state.snapshot;
  if (!snapshot?.fetchedAt || Date.now() - snapshot.fetchedAt >= 60_000
    || snapshot.windows?.some(w => w.resetAt && Date.parse(w.resetAt) <= Date.now())) {
    refreshDevinQuota();
  }
}

// The context ring and provider menu share a single request, reply and refresh timer.
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    window.updateDevinPlanUsage = receive;
    document.addEventListener('visibilitychange', checkVisibility);
  }
  checkVisibility();
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    document.removeEventListener('visibilitychange', checkVisibility);
    window.removeEventListener(BRIDGE_READY_EVENT, refreshDevinQuota);
    window.clearTimeout(timeout);
    window.clearTimeout(nextRefresh);
    delete window.updateDevinPlanUsage;
    pending = undefined;
    state = LOADING;
  };
}

export function useDevinPlanUsage() {
  return useSyncExternalStore(subscribe, () => state);
}
