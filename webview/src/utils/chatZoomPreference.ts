import { sendBridgeEvent } from './bridge';
import { BRIDGE_READY_EVENT } from './bridgeStartup';
import { showChatZoomIndicator } from './chatZoomIndicator';

// Conversation-only zoom. The gesture scales message content through `--chat-zoom`
// while the global `--font-scale` (a whole-app zoom driven by Settings) stays
// untouched, so the input area never resizes with the gesture.
export const CHAT_ZOOM_CHANGED_EVENT = 'chat-zoom-changed';
export const MIN_CHAT_ZOOM = 0.5;
export const MAX_CHAT_ZOOM = 2;
export const CHAT_ZOOM_STEP = 0.1;
export const DEFAULT_CHAT_ZOOM = 1;

const CHAT_ZOOM_STORAGE_KEY = 'chatZoom';

let pendingZoom: number | null = null;
let currentZoom: number | null = null;
let hasExplicitSelection = false;
let selectionSequence = 0;
let latestRequestId: string | null = null;

function readCachedZoom(): number | null {
  try {
    return normalizeChatZoom(localStorage.getItem(CHAT_ZOOM_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Rounds to whole percent and rejects anything outside the supported range. */
export function normalizeChatZoom(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) return null;
  const rounded = Math.round(number * 100) / 100;
  return rounded >= MIN_CHAT_ZOOM && rounded <= MAX_CHAT_ZOOM ? rounded : null;
}

export function getChatZoom(): number {
  return currentZoom ?? readCachedZoom() ?? DEFAULT_CHAT_ZOOM;
}

export function subscribeChatZoom(onChange: (zoom: number) => void): () => void {
  const handler = (event: Event) => onChange((event as CustomEvent<{ zoom: number }>).detail.zoom);
  window.addEventListener(CHAT_ZOOM_CHANGED_EVENT, handler);
  return () => window.removeEventListener(CHAT_ZOOM_CHANGED_EVENT, handler);
}

function applyZoom(zoom: number): void {
  const previousZoom = getChatZoom();
  currentZoom = zoom;
  try {
    localStorage.setItem(CHAT_ZOOM_STORAGE_KEY, String(zoom));
  } catch {
    // Browser storage is a cache; quota or origin restrictions must not block Java persistence.
  }
  const token = String(zoom);
  if (document.documentElement.style.getPropertyValue('--chat-zoom') !== token) {
    document.documentElement.style.setProperty('--chat-zoom', token);
  }
  if (previousZoom !== zoom) {
    window.dispatchEvent(new CustomEvent(CHAT_ZOOM_CHANGED_EVENT, { detail: { zoom } }));
  }
}

function publishPendingZoom(): void {
  if (pendingZoom !== null) {
    sendBridgeEvent('set_chat_zoom', JSON.stringify({
      chatZoom: pendingZoom,
      chatZoomRequestId: latestRequestId,
    }));
  }
}

// Startup font injection can precede bridge readiness, including legacy migration.
window.addEventListener(BRIDGE_READY_EVENT, publishPendingZoom);

export function saveChatZoom(zoom: number): number {
  const normalized = normalizeChatZoom(zoom);
  if (normalized === null) return getChatZoom();
  hasExplicitSelection = true;
  latestRequestId = `${Date.now()}-${++selectionSequence}`;
  pendingZoom = normalized;
  applyZoom(normalized);
  publishPendingZoom();
  return normalized;
}

/** Apply a signed number of notches with at most one write to the IDE. */
export function stepChatZoom(steps: number): number {
  const current = getChatZoom();
  const requested = Math.round((current + steps * CHAT_ZOOM_STEP) * 100) / 100;
  const next = Math.max(MIN_CHAT_ZOOM, Math.min(MAX_CHAT_ZOOM, requested));
  if (next !== current) saveChatZoom(next);
  showChatZoomIndicator(next);
  return next;
}

export function resetChatZoom(): void {
  showChatZoomIndicator(saveChatZoom(DEFAULT_CHAT_ZOOM));
}

/** Restore the backend preference without letting a late bootstrap undo a new selection. */
export function restoreChatZoom(zoom: unknown, isStartup = false, requestId?: unknown): void {
  // Bootstrap is cached per page generation and may arrive after a save acknowledgement.
  if (isStartup && hasExplicitSelection) return;
  // Values alone cannot identify acknowledgements when a user selects A, B, A.
  if (requestId !== undefined && requestId !== latestRequestId) return;
  if (pendingZoom !== null && (zoom !== pendingZoom || requestId !== latestRequestId)) return;
  if (zoom === undefined) {
    // A failed read omits the field. Display the cache without publishing a choice.
    if (currentZoom === null) {
      const cached = readCachedZoom();
      if (cached !== null) applyZoom(cached);
    }
    return;
  }
  if (zoom === null) {
    // Migrate only an explicit cached choice, never pin the current default on startup.
    const cached = readCachedZoom();
    if (cached !== null && cached !== DEFAULT_CHAT_ZOOM) {
      saveChatZoom(cached);
    }
    return;
  }
  const normalized = normalizeChatZoom(zoom);
  if (normalized === null) return;
  pendingZoom = null;
  applyZoom(normalized);
}
