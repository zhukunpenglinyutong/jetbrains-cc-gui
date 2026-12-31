import { sendBridgeEvent } from '../../utils/bridge';
import type { RemoteTargetsState } from '../../types/sshConnection';

const EMPTY_STATE: RemoteTargetsState = { connections: [], selectedId: '', locked: false };

let state: RemoteTargetsState = EMPTY_STATE;
const listeners = new Set<() => void>();

export function parseRemoteTargetsState(json: string): RemoteTargetsState | null {
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.connections)) {
      return null;
    }
    return {
      connections: parsed.connections.filter((c: unknown) => c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string'),
      selectedId: typeof parsed.selectedId === 'string' ? parsed.selectedId : '',
      locked: parsed.locked === true,
    };
  } catch {
    return null;
  }
}

/** Installed at module load so a push that arrives before React mounts is kept. */
function installCallback() {
  if (typeof window === 'undefined') return;
  window.updateRemoteTargets = (json: string) => {
    const next = parseRemoteTargetsState(json);
    if (!next) return;
    state = next;
    listeners.forEach((listener) => listener());
  };
}

installCallback();

export const remoteTargetsStore = {
  getSnapshot: (): RemoteTargetsState => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** Ask Java for a fresh state (connections and lock). */
  refresh() {
    sendBridgeEvent('get_ssh_connections');
  },
  select(connectionId: string) {
    sendBridgeEvent('set_remote_target', connectionId);
  },
  remove(connectionId: string) {
    sendBridgeEvent('delete_ssh_connection', connectionId);
  },
  /** Test hook. */
  reset() {
    state = EMPTY_STATE;
    installCallback();
  },
};
