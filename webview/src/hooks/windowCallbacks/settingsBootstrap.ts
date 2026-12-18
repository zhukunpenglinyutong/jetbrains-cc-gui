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
  let attempts = 0;
  let timer: number;
  const cancel = () => {
    window.clearTimeout(timer);
    window.removeEventListener(BRIDGE_READY_EVENT, check);
    window.removeEventListener('pagehide', cancel);
    scheduled.delete(type);
  };
  const check = () => {
    window.clearTimeout(timer);
    if (window.sendToJava) {
      cancel();
      sendBridgeEvent(type);
    } else if (++attempts < 30) {
      timer = window.setTimeout(check, 100);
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
export const drainPendingSettings = (): void => {
  if (typeof window === 'undefined') {
    return;
  }

  const w = window as unknown as Record<string, unknown>;

  if (w.__pendingStreamingEnabled) {
    const pending = w.__pendingStreamingEnabled as string;
    preloaded.add('get_streaming_enabled');
    delete w.__pendingStreamingEnabled;
    window.updateStreamingEnabled?.(pending);
  }

  if (w.__pendingSendShortcut) {
    const pending = w.__pendingSendShortcut as string;
    preloaded.add('get_send_shortcut');
    delete w.__pendingSendShortcut;
    window.updateSendShortcut?.(pending);
  }

  if (w.__pendingAutoOpenFileEnabled) {
    const pending = w.__pendingAutoOpenFileEnabled as string;
    preloaded.add('get_auto_open_file_enabled');
    delete w.__pendingAutoOpenFileEnabled;
    window.updateAutoOpenFileEnabled?.(pending);
  }

  if (w.__pendingPermissionDialogTimeout) {
    const pending = w.__pendingPermissionDialogTimeout as string;
    preloaded.add('get_permission_dialog_timeout');
    delete w.__pendingPermissionDialogTimeout;
    window.updatePermissionDialogTimeout?.(pending);
  }

  if (w.__pendingModeReceived) {
    const pending = w.__pendingModeReceived as string;
    preloaded.add('get_mode');
    delete w.__pendingModeReceived;
    window.onModeReceived?.(pending);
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
