import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CliToolId } from '../../types/cliTool';
import { sendBridgeEvent } from '../../utils/bridge';

export interface CliUpdate {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  homebrew: boolean;
}

const prefix = 'cli-update-v1:';
const enabledKey = prefix + 'enabled';
const SNOOZE_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CHECK_DEADLINE_MS = 60_000;
const preferencesChanged = 'cli-update-preferences-changed';
const memory = new Map<string, string>();

function subscribe(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(preferencesChanged, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(preferencesChanged, listener);
  };
}

function read(key: string) {
  if (memory.has(key)) return memory.get(key);
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    memory.delete(key);
  } catch {
    // Honor the preference in this webview even if persistent storage is unavailable.
    memory.set(key, value);
  }
  window.dispatchEvent(new Event(preferencesChanged));
}

export const useAutoChecks = () => useSyncExternalStore(subscribe, () => read(enabledKey) !== 'false');
export const setAutoChecks = (enabled: boolean) => save(enabledKey, String(enabled));

function isDismissed(id: CliToolId, version?: string) {
  const [target, until] = (read(prefix + id) ?? '').split('/');
  return target === version && (until === 'skip' || Number(until) > Date.now());
}

export function useDismissal(id: CliToolId, version?: string) {
  const dismissed = useSyncExternalStore(subscribe, () => isDismissed(id, version));
  const dismiss = (skip: boolean) => {
    const value = version + '/' + (skip ? 'skip' : Date.now() + SNOOZE_MS);
    save(prefix + id, value);
  };
  return { dismissed, dismiss, restore: () => save(prefix + id, '') };
}

// A settings window can have several expanded rows with checks in flight.
const pending = new Map<string, (id: string, result: CliUpdate | null) => void>();
function receive(json: string) {
  try {
    const { requestId, id, result } = JSON.parse(json);
    pending.get(requestId)?.(id, result);
  } catch {
    // Missing or malformed replies expire with the request.
  }
}

export function useCliUpdate(id: CliToolId | undefined, automatic: boolean, paused = false) {
  const [response, setResponse] = useState<{ id: CliToolId; data: CliUpdate | null }>();
  const result = response && response.id === id ? response.data : undefined;
  const [checking, setChecking] = useState(false);
  const lastCheck = useRef(-Infinity);
  const cancel = useRef<(() => void) | undefined>(undefined);

  const reset = useCallback(() => {
    cancel.current?.();
    lastCheck.current = -Infinity;
    setResponse(undefined);
    setChecking(false);
  }, []);
  const check = useCallback((manual = !automatic) => {
    if (!id) return;
    const toolId = id;
    cancel.current?.();
    const requestId = crypto.randomUUID();
    // Above the IDE's worst case: Homebrew catalog refresh and info (40 s) plus the local probe.
    const timeout = setTimeout(() => finish(null), CHECK_DEADLINE_MS);
    const cleanup = () => {
      clearTimeout(timeout);
      pending.delete(requestId);
      cancel.current = undefined;
    };
    function finish(data: CliUpdate | null) {
      cleanup();
      lastCheck.current = Date.now();
      setChecking(false);
      const valid = data && typeof data.updateAvailable === 'boolean' && typeof data.homebrew === 'boolean'
        && typeof data.currentVersion === 'string' && typeof data.latestVersion === 'string';
      setResponse({ id: toolId, data: valid ? data : null });
    }
    cancel.current = cleanup;
    setChecking(true);
    window.onCliUpdateCheck = receive;
    pending.set(requestId, (tool, data) => {
      if (tool === id) finish(data);
    });
    if (!sendBridgeEvent('check_cli_update', JSON.stringify({ id, requestId, manual }))) {
      finish(null);
    }
  }, [id, automatic]);

  useEffect(() => {
    reset();
    return () => cancel.current?.();
  }, [id, reset]);

  useEffect(() => {
    if (!id || !automatic || checking || paused) return;
    const refresh = () => {
      if (document.hidden || cancel.current) return;
      // Recheck locally on focus if the user may have followed the update instructions.
      const visibleUpdate = result?.updateAvailable && !isDismissed(id, result.latestVersion);
      const delay = visibleUpdate ? 30_000 : result ? CHECK_INTERVAL_MS : 15 * 60_000;
      if (Date.now() - lastCheck.current >= delay) check();
    };
    // Schedule from completion so an in-flight request never shortens the registry TTL.
    const timer = setTimeout(refresh, result === undefined ? 1500 : CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [automatic, check, checking, id, result, paused]);
  return { result, checking, check, reset };
}
