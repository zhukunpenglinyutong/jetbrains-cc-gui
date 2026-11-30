import { sendBridgeEvent } from './bridge';

export interface CodexSubscriptionQuotaWindow {
  windowLabel: string;
  windowHours: number;
  usedPercent?: number | null;
  remainingPercent?: number | null;
  resetsAt?: number | null;
  usedTokens: number;
  limitTokens?: number | null;
  remainingTokens?: number | null;
  usedCost?: number | null;
  sessionCount?: number;
  lastUpdated?: number;
  source?: string;
}

export interface CodexSubscriptionQuotaSnapshot {
  status: 'ok' | 'unavailable' | 'error';
  fetchedAt: number;
  source?: string;
  error?: string;
  /** Cached reading returned after a failed refresh. */
  stale?: boolean;
  /** Machine-readable reason for unavailability, e.g. 'api_key_mode'. */
  reasonCode?: string;
  /** Plan tier reported by the account, shown in the usage tooltip. */
  planType?: string;
  windows: {
    fiveHour: CodexSubscriptionQuotaWindow;
    weekly: CodexSubscriptionQuotaWindow;
  };
}

type QuotaListener = (snapshot: CodexSubscriptionQuotaSnapshot | null) => void;

interface QuotaRequest {
  id: string;
  listeners: Set<QuotaListener>;
  timeout: number;
}

const REQUEST_TIMEOUT_MS = 60_000;
let nextRequestId = 0;
let pending: QuotaRequest | undefined;

function release(request: QuotaRequest): void {
  window.clearTimeout(request.timeout);
  pending = undefined;
}

function finish(request: QuotaRequest, snapshot: CodexSubscriptionQuotaSnapshot | null): void {
  if (pending !== request) return;
  release(request);
  for (const listener of request.listeners) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error('[codexSubscriptionQuotaCapabilities] Listener threw:', error);
    }
  }
}

function safeParseSnapshot(json: string): CodexSubscriptionQuotaSnapshot | null {
  try {
    const parsed = JSON.parse(json) as CodexSubscriptionQuotaSnapshot;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (!parsed.windows?.fiveHour || !parsed.windows?.weekly) {
      return null;
    }
    return parsed;
  } catch (error) {
    console.error('[codexSubscriptionQuotaCapabilities] Failed to parse snapshot:', error);
    return null;
  }
}

function receiveQuota(json: string, requestId?: string): void {
  const request = pending;
  if (request && request.id === requestId) finish(request, safeParseSnapshot(json));
}

/** Share an in-flight read, returning no cleanup when the bridge refuses dispatch. */
export function requestCodexSubscriptionQuota(listener: QuotaListener): (() => void) | undefined {
  window.updateCodexSubscriptionQuota = receiveQuota;
  let request = pending;
  if (request) {
    request.listeners.add(listener);
  } else {
    const id = String(++nextRequestId);
    const next: QuotaRequest = {
      id,
      listeners: new Set([listener]),
      timeout: window.setTimeout(() => finish(next, null), REQUEST_TIMEOUT_MS),
    };
    request = pending = next;
    if (!sendBridgeEvent('get_codex_subscription_quota', id)) {
      finish(next, null);
      return undefined;
    }
  }
  return () => {
    if (pending !== request) return;
    request.listeners.delete(listener);
    // A reopened view should start a fresh read once all previous viewers have left.
    if (request.listeners.size === 0) release(request);
  };
}
