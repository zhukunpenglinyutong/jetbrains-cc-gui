import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { bindSideQuestionSession } from '../utils/sideQuestionStore';
import { getTranscriptIdentity, subscribeTranscript } from '../utils/sessionTransitionState';
import { isCodexModelSwitchPending, setCodexModelSwitchPending, takeCodexModelRestore } from '../utils/codexModelSwitch';
import { useSession } from '../contexts/SessionContext';
import { useUIState } from '../contexts/UIStateContext';
import { sendBridgeEvent } from '../utils/bridge';
import { parseClaudeModelMappingEnv, setSessionClaudeModelMapping, setSessionClaudeModelMappingPending } from '../utils/claudeModelMapping';
import { setSessionClaudeModelCatalog, type SessionClaudeModelCatalog } from '../utils/sessionClaudeModelCatalog';

export interface SupplierEntry {
  id: string;
  name: string;
  available: boolean;
}

interface SupplierSnapshot {
  provider: string;
  requestId: string;
  sessionId?: string | null;
  bindingToken?: string;
  supplierId?: string;
  activeSupplierId?: string;
  modelId?: string;
  busy?: boolean;
  suppliers?: SupplierEntry[];
  modelMappingEnv?: Record<string, string>;
  modelCatalog?: SessionClaudeModelCatalog;
  thinkingEnabled?: boolean;
  error?: string;
}

declare global {
  interface Window {
    onSessionSuppliers?: (payload: string) => void;
  }
}

export interface SessionThinkingSettings {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}

export interface SessionSupplierState {
  provider: string;
  suppliers: SupplierEntry[];
  supplierId?: string;
  /** A live turn keeps this supplier even if the next turn's selection changes. */
  activeSupplierId?: string;
  bindingToken?: string;
  pending: boolean;
  busy: boolean;
  error: boolean;
  missing: boolean;
  deferred: boolean;
  refresh: () => void;
  selectSupplier: (supplierId: string, modelId?: string) => Promise<boolean>;
  thinkingSettings: SessionThinkingSettings | null;
}

/** Backend owns the binding; menu choices never write a global supplier default. */
export function useSessionSuppliers(provider: string, busy: boolean): SessionSupplierState {
  const transcript = useSyncExternalStore(subscribeTranscript, getTranscriptIdentity);
  const { currentSessionId } = useSession();
  const { currentView } = useUIState();
  const [snapshot, setSnapshot] = useState<SupplierSnapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const requestRef = useRef('');
  const selectionBinding = useRef<string | undefined>(undefined);
  const completeRequest = useRef<((success: boolean) => void) | null>(null);
  const responseTimer = useRef<number | undefined>(undefined);
  const snapshotRef = useRef<SupplierSnapshot | null>(null);
  const pendingRef = useRef(false);
  const boundSelection = useRef<{ supplierId: string; modelId: string } | null>(null);
  const refreshAfterPending = useRef(false);
  const previousBusy = useRef(busy);
  const supported = provider === 'claude' || provider === 'codex';

  const finishRequest = useCallback((success: boolean) => {
    window.clearTimeout(responseTimer.current);
    requestRef.current = '';
    selectionBinding.current = undefined;
    pendingRef.current = false;
    boundSelection.current = null;
    setPending(false);
    completeRequest.current?.(success);
    completeRequest.current = null;
  }, []);

  const request = useCallback((supplierId?: string, thinkingEnabled?: boolean, modelId?: string): Promise<boolean> => {
    if (!supported) return Promise.resolve(false);
    if (pendingRef.current) {
      if (supplierId === undefined && thinkingEnabled === undefined) refreshAfterPending.current = true;
      return Promise.resolve(false);
    }
    if (thinkingEnabled !== undefined) {
      if (!snapshotRef.current?.supplierId) return Promise.resolve(false);
      supplierId = snapshotRef.current.supplierId;
    }
    // A selection must use an acknowledged binding, including its epoch fence.
    if (supplierId !== undefined && (!snapshotRef.current?.bindingToken
      || !snapshotRef.current.suppliers?.some(entry => entry.id === supplierId && entry.available))) {
      return Promise.resolve(false);
    }
    const syncModel = provider === 'codex' && isCodexModelSwitchPending();
    if (syncModel && supplierId !== undefined) return Promise.resolve(false);
    if (provider === 'codex' && supplierId && modelId) {
      boundSelection.current = { supplierId, modelId };
      setCodexModelSwitchPending(true);
    }
    const result = new Promise<boolean>(resolve => { completeRequest.current = resolve; });
    const requestId = crypto.randomUUID();
    requestRef.current = requestId;
    selectionBinding.current = supplierId === undefined ? undefined : snapshotRef.current?.bindingToken;
    window.clearTimeout(responseTimer.current);
    setPending(true);
    pendingRef.current = true;
    // A send can run in the same event as a supplier change, before React renders.
    if (provider === 'claude') setSessionClaudeModelMappingPending(true);
    const sent = sendBridgeEvent(supplierId === undefined ? 'get_session_suppliers' : 'set_session_supplier', JSON.stringify({
      provider, requestId, supplierId, thinkingEnabled, modelId, syncModel: syncModel || undefined,
      sessionId: currentSessionId, bindingToken: selectionBinding.current,
    }));
    if (sent === false) {
      if (boundSelection.current) setCodexModelSwitchPending(false);
      finishRequest(false);
      setError(true);
    } else if (pendingRef.current) {
      responseTimer.current = window.setTimeout(() => {
        if (requestRef.current === requestId) {
          if (boundSelection.current) refreshAfterPending.current = true;
          finishRequest(false);
          setError(true);
        }
      }, 10000);
    }
    return result;
  }, [provider, currentSessionId, supported, finishRequest]);

  useEffect(() => {
    if (!pending && refreshAfterPending.current) {
      refreshAfterPending.current = false;
      request();
    }
  }, [pending, request]);

  useEffect(() => {
    if (provider !== 'claude') bindSideQuestionSession(null);
    if (!supported) return;
    snapshotRef.current = null;
    setSnapshot(null);
    setPending(false);
    setError(false);
    const receive = (payload: string) => {
      if (!pendingRef.current) return;
      let reply: SupplierSnapshot;
      try { reply = JSON.parse(payload) as SupplierSnapshot; } catch { return; }
      if (!reply || transcript !== getTranscriptIdentity() || reply.provider !== provider || reply.requestId !== requestRef.current) return;
      setError(Boolean(reply.error));
      if (reply.error) {
        if (boundSelection.current) refreshAfterPending.current = true;
        finishRequest(false);
        return;
      }
      // Validate ownership before publishing any catalog or unblocking queued work.
      if (provider === 'claude' && ((reply.sessionId ?? null) !== currentSessionId
        || !reply.bindingToken || (selectionBinding.current && selectionBinding.current !== reply.bindingToken))) {
        finishRequest(false);
        setError(true);
        return;
      }
      if (provider === 'codex' && (reply.sessionId ?? null) !== currentSessionId) {
        refreshAfterPending.current = Boolean(boundSelection.current);
        finishRequest(false);
        setError(true);
        return;
      }
      const restoring = provider === 'codex' && !boundSelection.current ? takeCodexModelRestore() : undefined;
      if (restoring && reply.bindingToken && (reply.sessionId ?? null) === currentSessionId) {
        snapshotRef.current = reply;
        setSnapshot(reply);
        finishRequest(true);
        refreshAfterPending.current = false;
        setCodexModelSwitchPending(false);
        if (!reply.suppliers?.some(entry => entry.id === restoring.supplierId && entry.available)) {
          setError(true);
          setCodexModelSwitchPending(true);
          return;
        }
        void request(restoring.supplierId, undefined, restoring.modelId);
        return;
      }
      const selection = boundSelection.current;
      if (provider === 'codex' && isCodexModelSwitchPending()) {
        const mismatchedSelection = selection && (reply.modelId !== selection.modelId
          || reply.supplierId !== selection.supplierId || reply.bindingToken !== selectionBinding.current);
        if ((reply.sessionId ?? null) !== currentSessionId || !reply.modelId || !reply.bindingToken
          || !window.onModelConfirmed || mismatchedSelection) {
          if (selection) refreshAfterPending.current = true;
          finishRequest(false);
          setError(true);
          return;
        }
        window.onModelConfirmed(reply.modelId, provider);
        setCodexModelSwitchPending(false);
      }
      setSnapshot(reply);
      snapshotRef.current = reply;
      finishRequest(true);
      window.dispatchEvent(new CustomEvent('session-supplier-snapshot', { detail: {
        provider: reply.provider, supplierId: reply.supplierId, bindingToken: reply.bindingToken, busy: reply.busy,
      } }));
      if (provider === 'claude') {
        if (reply.bindingToken && (reply.sessionId ?? null) === currentSessionId) {
          bindSideQuestionSession({
            sessionId: reply.sessionId ?? null,
            runtimeSessionEpoch: reply.bindingToken,
            supplierId: reply.activeSupplierId ?? null,
          });
        }
        setSessionClaudeModelMapping(parseClaudeModelMappingEnv(reply.modelMappingEnv));
        setSessionClaudeModelCatalog(reply.modelCatalog ?? { models: [], defaultModel: null, replaceBuiltInOptions: false });
      }
    };
    window.onSessionSuppliers = receive;
    let attempts = 0;
    const load = () => {
      if (window.sendToJava) {
        if (!pendingRef.current) request();
      }
      else if (++attempts < 20) timer = window.setTimeout(load, 100);
      else setError(true);
    };
    let timer = window.setTimeout(load, 0);
    const refresh = () => request();
    const resetBinding = () => {
      bindSideQuestionSession(null);
      window.clearTimeout(timer);
      window.clearTimeout(responseTimer.current);
      requestRef.current = '';
      finishRequest(false);
      refreshAfterPending.current = false;
      snapshotRef.current = null;
      setSnapshot(null);
      setError(false);
      setSessionClaudeModelMapping(null);
      setSessionClaudeModelCatalog(null);
      request();
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('session-suppliers-refresh', refresh);
    window.addEventListener('session-supplier-binding-changed', resetBinding);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(responseTimer.current);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('session-suppliers-refresh', refresh);
      window.removeEventListener('session-supplier-binding-changed', resetBinding);
      if (window.onSessionSuppliers === receive) delete window.onSessionSuppliers;
      requestRef.current = '';
      pendingRef.current = false;
      boundSelection.current = null;
      completeRequest.current?.(false);
      completeRequest.current = null;
      refreshAfterPending.current = false;
      setSessionClaudeModelMapping(null);
      setSessionClaudeModelCatalog(null);
    };
  }, [provider, currentSessionId, currentView, transcript, request, supported, finishRequest]);

  // A same-provider history switch can render before the effect requests the next binding.
  const current = snapshot?.provider === provider && (snapshot.sessionId ?? null) === currentSessionId ? snapshot : null;
  const thinkingSettings = useMemo<SessionThinkingSettings | null>(() => (
    provider === 'claude' && typeof current?.thinkingEnabled === 'boolean'
      ? { enabled: current.thinkingEnabled, onChange: enabled => { void request(undefined, enabled); } } : null
  ), [provider, current, request]);

  useEffect(() => {
    const changed = previousBusy.current !== busy;
    previousBusy.current = busy;
    if (changed && window.sendToJava) request();
  }, [busy, request]);

  const refresh = useCallback(() => { void request(); }, [request]);
  const selectSupplier = useCallback((supplierId: string, modelId?: string) => request(supplierId, undefined, modelId), [request]);

  return useMemo(() => {
    const suppliers = current?.suppliers ?? [];
    const supplierId = current?.supplierId;
    return {
      provider, suppliers, supplierId, activeSupplierId: current?.activeSupplierId,
      bindingToken: current?.bindingToken, pending, error,
      busy: Boolean(busy || current?.busy),
      missing: !suppliers.some(entry => entry.id === supplierId && entry.available),
      deferred: Boolean((busy || current?.busy) && current?.activeSupplierId !== supplierId),
      refresh, selectSupplier, thinkingSettings,
    };
  }, [provider, current, pending, error, busy, refresh, selectSupplier, thinkingSettings]);
}
