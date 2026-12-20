import { useCallback, useRef, useState } from 'react';
import { sendBridgeEvent } from '../utils/bridge';

/** Capabilities the live provider runtime advertises for the current turn. */
export interface ProviderCapabilities {
  /** Whether the runtime can inject a steer into the running turn. */
  steer: boolean;
}

const DEFAULT_CAPABILITIES: ProviderCapabilities = { steer: false };

export interface UseProviderCapabilitiesReturn {
  capabilities: ProviderCapabilities;
  /** Apply an `onSteerCapabilities` answer (the only source of `steer`). */
  applyCapabilities: (next: ProviderCapabilities) => void;
  /** Reset to `{ steer: false }` when the session/turn changes. */
  resetCapabilities: () => void;
  /**
   * Ask the host to probe the live runtime. Sent once per foreground turn on
   * `onStreamStart`; the answer arrives through `onSteerCapabilities`.
   * A refused bridge is ignored — the next turn probes again.
   */
  requestCapabilities: () => void;
  /** Whether a probe is already in flight for this turn (dedupe guard). */
  isProbePending: () => boolean;
}

/**
 * Holds runtime provider capabilities advertised by the daemon.
 *
 * `capabilities.steer` comes only from `onSteerCapabilities`, which Java
 * produces from the provider daemon's capability result (design §2.1). Nothing
 * is cached across turns: a stale `steer:true` would render a button every
 * steer would then reject.
 */
export function useProviderCapabilities(): UseProviderCapabilitiesReturn {
  const [capabilities, setCapabilities] = useState<ProviderCapabilities>(DEFAULT_CAPABILITIES);
  // One probe per turn. Reset when a probe is answered or a new turn starts.
  const probePendingRef = useRef(false);

  const applyCapabilities = useCallback((next: ProviderCapabilities) => {
    probePendingRef.current = false;
    setCapabilities({ steer: next.steer === true });
  }, []);

  const resetCapabilities = useCallback(() => {
    probePendingRef.current = false;
    setCapabilities(DEFAULT_CAPABILITIES);
  }, []);

  const requestCapabilities = useCallback(() => {
    if (probePendingRef.current) return;
    probePendingRef.current = true;
    // A refused dispatch leaves the flag set so the same turn cannot spam the
    // host; the next `onStreamStart` clears it through resetCapabilities.
    sendBridgeEvent('steerCapabilitiesRequest', '');
  }, []);

  const isProbePending = useCallback(() => probePendingRef.current, []);

  return { capabilities, applyCapabilities, resetCapabilities, requestCapabilities, isProbePending };
}
