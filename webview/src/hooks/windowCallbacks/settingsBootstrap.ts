/**
 * settingsBootstrap.ts
 *
 * Handles initial configuration requests sent to the Java backend and the
 * processing of any values that arrived before the callbacks were registered
 * (stored in window.__pending* slots by main.tsx).
 */

import { sendBridgeEvent } from '../../utils/bridge';
import { BRIDGE_READY_EVENT } from '../../utils/bridgeStartup';

const preloaded = new Set<string>();
const scheduled = new Map<string, () => void>();

function scheduleRequest(type: string) {
  if (typeof window === 'undefined' || scheduled.has(type) || preloaded.delete(type)) return;
  const host = window;
  let bridgePolls = 0;
  let rejectedReads = 0;
  let timer: number;
  const cancel = () => {
    host.clearTimeout(timer);
    host.removeEventListener(BRIDGE_READY_EVENT, check);
    host.removeEventListener('pagehide', cancel);
    scheduled.delete(type);
  };
  const check = () => {
    host.clearTimeout(timer);
    if (typeof window === 'undefined' || window !== host) {
      cancel();
      return;
    }
    const ready = typeof host.sendToJava === 'function';
    if (ready && sendBridgeEvent(type)) {
      cancel();
      return;
    }
    // Waiting for injection must leave the full retry budget for a late bridge.
    const attempts = ready ? ++rejectedReads : ++bridgePolls;
    if (attempts < 30) {
      timer = host.setTimeout(check, Math.min(100 * attempts, 500));
    }
  };
  scheduled.set(type, cancel);
  window.addEventListener(BRIDGE_READY_EVENT, check);
  window.addEventListener('pagehide', cancel);
  timer = window.setTimeout(check, 200);
}

export function cancelSettingsRequests() {
  scheduled.forEach(cancel => cancel());
  preloaded.clear();
}

export function startInitialSettingsRequest() {
  scheduleRequest('get_streaming_enabled');
  scheduleRequest('get_send_shortcut');
  scheduleRequest('get_auto_open_file_enabled');
  scheduleRequest('get_permission_dialog_timeout');
}

export const startActiveProviderRequest = () => scheduleRequest('get_active_provider');
export const startModeRequest = () => scheduleRequest('get_mode');
export const startThinkingEnabledRequest = () => scheduleRequest('get_thinking_enabled');

/**
 * Drain any pending window.__pending* values captured by main.tsx before
 * the React callbacks were registered.  Must be called after the corresponding
 * window.updateXxx / window.onXxx callbacks have been assigned.
 */
export const drainPendingSettings = (applyMode?: (mode: string) => void): void => {
  if (typeof window === 'undefined') {
    return;
  }

  const w = window as unknown as Record<string, unknown>;

  const drain = (slot: string, request: string, key: string, apply?: (data: string) => void) => {
    const pending = w[slot];
    delete w[slot];
    if (typeof pending !== 'string' || !apply) return;
    try {
      const value = JSON.parse(pending)?.[key];
      const valid = key === 'sendShortcut' ? value === 'enter' || value === 'cmdEnter'
        : key === 'permissionDialogTimeoutSeconds' ? Number.isFinite(value) : typeof value === 'boolean';
      if (!valid) return;
      apply(pending);
      preloaded.add(request);
    } catch {
      // Malformed startup data must not suppress a fresh host read.
    }
  };
  drain('__pendingStreamingEnabled', 'get_streaming_enabled', 'streamingEnabled', window.updateStreamingEnabled);
  drain('__pendingSendShortcut', 'get_send_shortcut', 'sendShortcut', window.updateSendShortcut);
  drain('__pendingAutoOpenFileEnabled', 'get_auto_open_file_enabled', 'autoOpenFileEnabled', window.updateAutoOpenFileEnabled);
  drain('__pendingPermissionDialogTimeout', 'get_permission_dialog_timeout', 'permissionDialogTimeoutSeconds',
    window.updatePermissionDialogTimeout);

  if (typeof window.__pendingModeReceived === 'string') {
    const pending = window.__pendingModeReceived;
    delete window.__pendingModeReceived;
    (applyMode ?? window.onModeReceived)?.(pending);
  }
};

/**
 * Drain any dependency-status payload that arrived before the callback was
 * registered. The startup poller in main.tsx owns the initial request so this
 * callback registration cannot create a duplicate in-flight query.
 */
export const drainPendingDependencyStatus = (): void => {
  if (typeof window === 'undefined') {
    return;
  }

  const w = window as unknown as Record<string, unknown>;

  if (w.__pendingDependencyStatus) {
    const pending = w.__pendingDependencyStatus as string;
    delete w.__pendingDependencyStatus;
    window.updateDependencyStatus?.(pending);
  }
};
