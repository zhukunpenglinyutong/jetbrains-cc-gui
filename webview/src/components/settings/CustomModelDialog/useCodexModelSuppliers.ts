import { useEffect, useState } from 'react';
import type { SupplierEntry } from '../../../hooks/useSessionSuppliers';
import { sendBridgeEvent } from '../../../utils/bridge';

declare global {
  interface Window {
    onCodexModelSuppliers?: (payload: string) => void;
  }
}

export function useCodexModelSuppliers(enabled: boolean) {
  const [suppliers, setSuppliers] = useState<SupplierEntry[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setSuppliers([]);
    setFailed(false);
    if (!enabled) return;
    const requestId = crypto.randomUUID();
    const timer = window.setTimeout(() => setFailed(true), 10000);
    const receive = (payload: string) => {
      try {
        const reply = JSON.parse(payload);
        if (reply?.requestId !== requestId) return;
        window.clearTimeout(timer);
        if (!Array.isArray(reply.suppliers)) {
          setFailed(true);
          return;
        }
        setFailed(false);
        setSuppliers(reply.suppliers);
      } catch {
        setFailed(true);
      }
    };
    window.onCodexModelSuppliers = receive;
    if (sendBridgeEvent('get_codex_model_suppliers', requestId) === false) {
      window.clearTimeout(timer);
      setFailed(true);
    }
    return () => {
      window.clearTimeout(timer);
      if (window.onCodexModelSuppliers === receive) delete window.onCodexModelSuppliers;
    };
  }, [enabled]);
  return { suppliers, failed };
}
