import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';
import { isChatZoomActive, shouldReplayPageZoom } from './chatZoomGesture';
import { stepChatZoom } from './chatZoomPreference';

// Second line of defence behind the wheel interception in chatZoomGesture. Should a
// native gesture change the browser page zoom without passing through the page (the
// JS interception cannot rule that out for every JCEF input mode), the whole plugin
// is rescaled. When that happens Java puts the zoom level back to 100% and the change
// is replayed as a conversation zoom step instead.

const REQUEST_TIMEOUT_MS = 2000;
const ZOOM_EPSILON = 0.0001;

let trackedDpr: number | null = null;
let mediaQuery: MediaQueryList | null = null;
let sequence = 0;
let inFlight: { id: string; replay: boolean } | null = null;
let pendingReplay: boolean | null = null;
let requestTimer: number | null = null;

function readDpr(): number {
  return window.devicePixelRatio || 1;
}

function clearRequest(): void {
  if (requestTimer !== null) window.clearTimeout(requestTimer);
  requestTimer = null;
  inFlight = null;
}

function flushReset(): void {
  if (inFlight || pendingReplay === null) return;
  const request = { id: String(++sequence), replay: pendingReplay };
  pendingReplay = null;
  inFlight = request;
  requestTimer = window.setTimeout(() => {
    clearRequest();
    flushReset();
  }, REQUEST_TIMEOUT_MS);
  if (!sendBridgeEvent('reset_page_zoom', request.id)) {
    clearRequest();
    pendingReplay = request.replay;
  }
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
  if (syncTrackedDpr()) {
    pendingReplay = shouldReplayPageZoom();
    flushReset();
  }
}

/**
 * Java callback carrying the zoom level that was just put back to 0. A non-zero level
 * means the user's gesture changed the page zoom, so it is replayed as one zoom step.
 */
export function handlePageZoomReset(payload: string | { requestId?: unknown; previousZoomLevel?: unknown }): void {
  let parsed: unknown = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
  }
  if (!inFlight || !parsed || typeof parsed !== 'object' || !('requestId' in parsed)
      || parsed.requestId !== inFlight.id) return;
  const { replay } = inFlight;
  clearRequest();
  const level = 'previousZoomLevel' in parsed ? parsed.previousZoomLevel : undefined;
  if (replay && isChatZoomActive() && typeof level === 'number' && Number.isFinite(level)
      && Math.abs(level) >= ZOOM_EPSILON) {
    stepChatZoom(level > 0 ? 1 : -1);
  }
  flushReset();
}

let installed: (() => void) | null = null;

export function installChatZoomPageGuard(target: Window = window): () => void {
  if (installed) return installed;
  syncTrackedDpr();
  target.addEventListener('resize', onDprSignal);

  // Chromium's trackpad pinch changes the visual viewport without changing DPR
  // or CefBrowser.getZoomLevel(). Its passive wheel already zoomed the messages.
  const viewport = target.visualViewport;
  const resetPinch = () => {
    if (isChatZoomActive() && viewport && viewport.scale > 1 + ZOOM_EPSILON) {
      sendBridgeEvent('reset_pinch_zoom');
    }
  };
  viewport?.addEventListener('resize', resetPinch);
  target.addEventListener(BRIDGE_READY_EVENT, resetPinch);
  target.addEventListener(BRIDGE_READY_EVENT, flushReset);

  const uninstall = () => {
    target.removeEventListener('resize', onDprSignal);
    viewport?.removeEventListener('resize', resetPinch);
    target.removeEventListener(BRIDGE_READY_EVENT, resetPinch);
    target.removeEventListener(BRIDGE_READY_EVENT, flushReset);
    mediaQuery?.removeEventListener('change', onDprSignal);
    mediaQuery = null;
    clearRequest();
    pendingReplay = null;
    trackedDpr = null;
    installed = null;
  };
  installed = uninstall;
  return uninstall;
}
