import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';
import { stepChatZoom } from './chatZoomPreference';

// Second line of defence behind the wheel interception in chatZoomGesture. Should a
// native gesture change the browser page zoom without passing through the page (the
// JS interception cannot rule that out for every JCEF input mode), the whole plugin
// is rescaled. When that happens Java puts the zoom level back to 100% and the change
// is replayed as a conversation zoom step instead.

const REQUEST_TIMEOUT_MS = 2000;
const ZOOM_EPSILON = 0.0001;

type ResetReason = 'startup' | 'zoom-change';

let trackedDpr: number | null = null;
let mediaQuery: MediaQueryList | null = null;
let inFlightReason: ResetReason | null = null;
let requestTimer: number | null = null;

function readDpr(): number {
  return window.devicePixelRatio || 1;
}

function clearRequest(): void {
  if (requestTimer !== null) window.clearTimeout(requestTimer);
  requestTimer = null;
  inFlightReason = null;
}

function requestReset(reason: ResetReason): void {
  // Java reads the live zoom level, so one request also covers changes still pending.
  if (inFlightReason !== null) return;
  inFlightReason = reason;
  sendBridgeEvent('reset_page_zoom', JSON.stringify({ reason }));
  // A lost reply must not wedge the guard.
  requestTimer = window.setTimeout(clearRequest, REQUEST_TIMEOUT_MS);
}

function syncTrackedDpr(): boolean {
  const dpr = readDpr();
  if (dpr === trackedDpr) return false;
  trackedDpr = dpr;
  if (typeof window.matchMedia !== 'function') return true;
  // Page zoom changes devicePixelRatio, which re-evaluates the resolution media query.
  mediaQuery?.removeEventListener('change', onDprSignal);
  mediaQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
  mediaQuery.addEventListener('change', onDprSignal);
  return true;
}

function onDprSignal(): void {
  // Resizes also fire for plain window drags; only a real ratio change counts.
  if (syncTrackedDpr()) requestReset('zoom-change');
}

/**
 * Java callback carrying the zoom level that was just put back to 0. A non-zero level
 * means the user's gesture changed the page zoom, so it is replayed as one zoom step.
 */
export function handlePageZoomReset(payload: string | { previousZoomLevel?: unknown }): void {
  const reason = inFlightReason;
  clearRequest();
  // The startup request only clears a zoom level persisted by an earlier session.
  if (reason !== 'zoom-change') return;
  let parsed: unknown = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
  }
  const level = parsed && typeof parsed === 'object'
    ? (parsed as { previousZoomLevel?: unknown }).previousZoomLevel
    : undefined;
  if (typeof level !== 'number' || !Number.isFinite(level) || Math.abs(level) < ZOOM_EPSILON) return;
  stepChatZoom(level > 0 ? 1 : -1);
}

let installed: (() => void) | null = null;

export function installChatZoomPageGuard(target: Window = window): () => void {
  if (installed) return installed;
  syncTrackedDpr();
  target.addEventListener('resize', onDprSignal);

  // Chromium can restore a zoom level from an earlier session; it must not become the baseline.
  const requestStartupReset = () => requestReset('startup');
  target.addEventListener(BRIDGE_READY_EVENT, requestStartupReset);
  if ((target as Window & { sendToJava?: unknown }).sendToJava) {
    requestStartupReset();
  }

  const uninstall = () => {
    target.removeEventListener('resize', onDprSignal);
    target.removeEventListener(BRIDGE_READY_EVENT, requestStartupReset);
    mediaQuery?.removeEventListener('change', onDprSignal);
    mediaQuery = null;
    clearRequest();
    trackedDpr = null;
    installed = null;
  };
  installed = uninstall;
  return uninstall;
}
