import { useEffect, useSyncExternalStore } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';

// The IDE owns the preference. Each page only receives its own rendered crop.
const wallpaperUrl = /^https:\/\/cc-gui-webview\.local\/background\/[0-9a-f-]{36}\.png$/;
const listeners = new Set<() => void>();
let enabled = false;
let pendingSave = false;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function applyBackground(next: boolean, url: string) {
  const root = document.documentElement;
  const active = next && wallpaperUrl.test(url);
  root.toggleAttribute('data-ide-background', active);
  if (active) {
    root.style.setProperty('--ide-background', `url("${url}")`);
  } else {
    root.style.removeProperty('--ide-background');
  }
  if (enabled !== next) {
    enabled = next;
    listeners.forEach(listener => listener());
  }
}

function savePreference(next: boolean) {
  applyBackground(next, '');
  pendingSave = !sendBridgeEvent('set_ide_background', String(next));
}

export function useIdeBackgroundPreference() {
  return [useSyncExternalStore(subscribe, () => enabled), savePreference] as const;
}

export function useIdeBackground() {
  useEffect(() => {
    window.onIdeBackgroundChanged = applyBackground;
    const sync = () => {
      if (pendingSave) savePreference(enabled);
      else sendBridgeEvent('get_ide_background');
    };
    window.addEventListener(BRIDGE_READY_EVENT, sync);
    if (window.sendToJava) sync();

    return () => {
      window.removeEventListener(BRIDGE_READY_EVENT, sync);
      delete window.onIdeBackgroundChanged;
      applyBackground(false, '');
      pendingSave = false;
    };
  }, []);
}
