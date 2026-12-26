import { SPECIAL_PROVIDER_IDS } from '../types/provider';
import { BRIDGE_READY_EVENT } from '../utils/bridgeStartup';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { bindSideQuestionSession } from '../utils/sideQuestionStore';
import { getTranscriptIdentity, subscribeTranscript } from '../utils/sessionTransitionState';
import { isCodexModelSwitchPending, setCodexModelSwitchPending, getCodexModelRestore, expectCodexModel, queueCodexModelRestore } from '../utils/codexModelSwitch';
import { useSession } from '../contexts/SessionContext';
import { useUIState } from '../contexts/UIStateContext';
import { useTranslation } from 'react-i18next';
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
  explicitSupplier?: boolean;
  modelId?: string;
  busy?: boolean;
  suppliers?: SupplierEntry[];
  modelMappingEnv?: Record<string, string>;
  modelCatalog?: SessionClaudeModelCatalog;
  thinkingEnabled?: boolean;
  error?: string;
  errorCode?: string;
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
  /** The chat remains mounted while history is visible. */
  chatVisible?: boolean;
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
  const { currentSessionId, currentSessionIdRef } = useSession();
  const { currentView, addToast } = useUIState();
  const { t } = useTranslation();
  const warnUnsupportedSupplierSwitch = useEffectEvent(() => {
    addToast(t('toast.codexSupplierSwitchUnsupported'), 'warning');
  });
  const [snapshot, setSnapshot] = useState<SupplierSnapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const requestRef = useRef('');
  const selectionBinding = useRef<string | undefined>(undefined);
  const completeRequest = useRef<((success: boolean) => void) | null>(null);
  const responseTimer = useRef<number | undefined>(undefined);
  const snapshotRef = useRef<SupplierSnapshot | null>(null);
  const pendingRef = useRef(false);
  const boundSelection = useRef<{ supplierId: string; modelId?: string } | null>(null);
  const attemptedFallback = useRef<ReturnType<typeof getCodexModelRestore>>(undefined);
  const refreshAfterPending = useRef(false);
  const previousBusy = useRef(busy);
  const retryTimer = useRef<number | undefined>(undefined);
  const refusedReads = useRef(0);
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

  const request = useCallback((supplierId?: string, thinkingEnabled?: boolean, modelId?: string, restoreModel = false): Promise<boolean> => {
    if (!supported) return Promise.resolve(false);
    if (pendingRef.current) {
      if (selectionBinding.current && supplierId === undefined && thinkingEnabled === undefined) {
        refreshAfterPending.current = true;
      }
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
    const restore = getCodexModelRestore();
    if (syncModel && supplierId !== undefined && !restore) return Promise.resolve(false);
    if (provider === 'codex' && supplierId && (modelId || restore)) {
      boundSelection.current = { supplierId, modelId };
      if (!syncModel) setCodexModelSwitchPending(true);
    }
    const result = new Promise<boolean>(resolve => { completeRequest.current = resolve; });
    window.clearTimeout(retryTimer.current);
    const requestId = crypto.randomUUID();
    requestRef.current = requestId;
    selectionBinding.current = supplierId === undefined ? undefined : snapshotRef.current?.bindingToken;
    window.clearTimeout(responseTimer.current);
    setPending(true);
    pendingRef.current = true;
    // A send can run in the same event as a supplier change, before React renders.
    if (provider === 'claude') setSessionClaudeModelMappingPending(true);
    const sent = sendBridgeEvent(supplierId === undefined ? 'get_session_suppliers' : 'set_session_supplier', JSON.stringify({
      provider, requestId, supplierId, thinkingEnabled, modelId, restoreModel: restoreModel || undefined,
      syncModel: (syncModel && !supplierId) || undefined,
      resolveNativeModel: (provider === 'codex' && supplierId === SPECIAL_PROVIDER_IDS.CODEX_CLI_LOGIN && !!restore && !modelId) || undefined,
      sessionId: supplierId === undefined ? currentSessionId : snapshotRef.current?.sessionId ?? null,
      bindingToken: selectionBinding.current,
    }));
    if (sent === false) {
      if (boundSelection.current && !restore) setCodexModelSwitchPending(false);
      finishRequest(false);
      setError(true);
      if (supplierId === undefined && refusedReads.current < 4) {
        const delay = 100 * 2 ** refusedReads.current++;
        retryTimer.current = window.setTimeout(() => { void request(); }, delay);
      }
    } else if (pendingRef.current) {
      refusedReads.current = 0;
      responseTimer.current = window.setTimeout(() => {
        if (requestRef.current === requestId) {
          if (boundSelection.current && !getCodexModelRestore()) refreshAfterPending.current = true;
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
    let retriedMismatch = false;
    const receive = (payload: string) => {
      if (currentSessionIdRef && currentSessionIdRef.current !== currentSessionId) return;
      if (!pendingRef.current) return;
      let reply: SupplierSnapshot;
      try { reply = JSON.parse(payload) as SupplierSnapshot; } catch { return; }
      if (!reply || transcript !== getTranscriptIdentity() || reply.provider !== provider || reply.requestId !== requestRef.current) return;
      setError(Boolean(reply.error));
      if (reply.error) {
        if (reply.errorCode === 'CODEX_PROVIDER_SWITCH_UNSUPPORTED') {
          warnUnsupportedSupplierSwitch();
        }
        if (boundSelection.current && !getCodexModelRestore()) refreshAfterPending.current = true;
        finishRequest(false);
        return;
      }
      // An invalidated read must not publish a stale catalog or release queued work.
      // A selection still needs its acknowledgement before the follow-up read.
      const mismatch = (reply.sessionId || null) !== (currentSessionId || null);
      const supersededRead = refreshAfterPending.current && !selectionBinding.current;
      if (mismatch || supersededRead) {
        finishRequest(false);
        setError(mismatch);
        // A change during the corrective read still needs one fresh snapshot.
        if (!retriedMismatch || refreshAfterPending.current) {
          refreshAfterPending.current = false;
          retriedMismatch = mismatch;
          void request();
        }
        return;
      }
      retriedMismatch = false;
      if (provider === 'claude' && (!reply.bindingToken
        || (selectionBinding.current && selectionBinding.current !== reply.bindingToken))) {
        finishRequest(false);
        setError(true);
        return;
      }
      const restoring = provider === 'codex' ? getCodexModelRestore() : undefined;
      if (restoring && !boundSelection.current) {
        // A restored tab may explicitly override the model's default supplier.
        const target = reply.explicitSupplier ? reply.supplierId : restoring.supplierId;
        const nativeLogin = reply.explicitSupplier && target === SPECIAL_PROVIDER_IDS.CODEX_CLI_LOGIN;
        // During a provider switch, a snapshot can still contain the previous CLI's model.
        const resolveNative = nativeLogin && (restoring.source === 'provider-switch' || !reply.modelId);
        const restoredModel = nativeLogin && restoring.source !== 'fallback' ? reply.modelId : restoring.modelId;
        const available = reply.bindingToken && target && !reply.busy
          && reply.suppliers?.some(entry => entry.id === target && entry.available);
        if (resolveNative || !available || reply.supplierId !== target || reply.modelId !== restoredModel) {
          snapshotRef.current = reply;
          setSnapshot(reply);
          finishRequest(true);
          refreshAfterPending.current = false;
          if (!target || !available || (!resolveNative && !restoredModel)
              || (restoring.source === 'fallback' && (attemptedFallback.current === restoring || restoring.supplierId !== target))) {
            setError(true);
            return;
          }
          // Focus and catalog refreshes may observe a rejected fallback. Only
          // an explicit reselection can start another write for that choice.
          if (restoring.source === 'fallback') attemptedFallback.current = restoring;
          void request(target, undefined, resolveNative ? undefined : restoredModel, true);
          return;
        }
      }
      const selection = boundSelection.current;
      if (provider === 'codex' && isCodexModelSwitchPending()) {
        const mismatchedSelection = selection && ((selection.modelId !== undefined && reply.modelId !== selection.modelId)
          || reply.supplierId !== selection.supplierId || reply.bindingToken !== selectionBinding.current);
        if (!reply.modelId || !reply.bindingToken
          || !window.onModelConfirmed || mismatchedSelection) {
          if (selection && !restoring) refreshAfterPending.current = true;
          finishRequest(false);
          setError(true);
          return;
        }
        expectCodexModel(reply.modelId);
        setCodexModelSwitchPending(false);
        window.onModelConfirmed(reply.modelId, provider);
      }
      setSnapshot(reply);
      snapshotRef.current = reply;
      finishRequest(true);
      window.dispatchEvent(new CustomEvent('session-supplier-snapshot', { detail: {
        provider: reply.provider, supplierId: reply.supplierId, activeSupplierId: reply.activeSupplierId,
        bindingToken: reply.bindingToken, busy: reply.busy,
      } }));
      if (provider === 'claude') {
        if (reply.bindingToken && (reply.sessionId || null) === (currentSessionId || null)) {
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
    const onReady = () => {
      window.clearTimeout(timer);
      if (!snapshotRef.current && !pendingRef.current) load();
    };
    const refresh = () => {
      // Refocusing can be the only notification of an external settings change.
      if (pendingRef.current) {
        refreshAfterPending.current = true;
        return;
      }
      retriedMismatch = false;
      void request();
    };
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
    const cancelRetry = () => window.clearTimeout(retryTimer.current);
    window.addEventListener('pagehide', cancelRetry);
    window.addEventListener(BRIDGE_READY_EVENT, onReady);
    window.addEventListener('focus', refresh);
    window.addEventListener('session-suppliers-refresh', refresh);
    window.addEventListener('session-supplier-binding-changed', resetBinding);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(responseTimer.current);
      cancelRetry();
      refusedReads.current = 0;
      window.removeEventListener('pagehide', cancelRetry);
      window.removeEventListener(BRIDGE_READY_EVENT, onReady);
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
  const current = snapshot?.provider === provider && (snapshot.sessionId || null) === (currentSessionId || null) ? snapshot : null;
  const thinkingSettings = useMemo<SessionThinkingSettings | null>(() => (
    provider === 'claude' && typeof current?.thinkingEnabled === 'boolean'
      ? { enabled: current.thinkingEnabled, onChange: enabled => { void request(undefined, enabled); } } : null
  ), [provider, current, request]);

  useEffect(() => {
    const changed = previousBusy.current !== busy;
    previousBusy.current = busy;
    if (!changed || !window.sendToJava) return;
    if (pendingRef.current) refreshAfterPending.current = true;
    else void request();
  }, [busy, request]);

  const refresh = useCallback(() => { void request(); }, [request]);
  const selectSupplier = useCallback((supplierId: string, modelId?: string) => {
    const restore = provider === 'codex' ? getCodexModelRestore() : undefined;
    if (restore && !pendingRef.current && snapshotRef.current?.suppliers?.some(s => s.id === supplierId && s.available)) {
      // Native login must resolve its own model. Do not send the unavailable supplier's alias.
      if (supplierId === SPECIAL_PROVIDER_IDS.CODEX_CLI_LOGIN) {
        return request(supplierId, undefined, modelId);
      }
      // A deliberate replacement owns subsequent retries, including a lost acknowledgement.
      modelId ??= restore.modelId;
      queueCodexModelRestore(modelId, supplierId, false);
    }
    return request(supplierId, undefined, modelId);
  }, [provider, request]);

  return useMemo(() => {
    const suppliers = current?.suppliers ?? [];
    const supplierId = current?.supplierId;
    return {
      provider, suppliers, supplierId, activeSupplierId: current?.activeSupplierId,
      bindingToken: current?.bindingToken, pending, error,
      busy: Boolean(busy || current?.busy),
      chatVisible: currentView === 'chat',
      missing: !suppliers.some(entry => entry.id === supplierId && entry.available),
      deferred: Boolean((busy || current?.busy) && current?.activeSupplierId !== supplierId),
      refresh, selectSupplier, thinkingSettings,
    };
  }, [provider, current, pending, error, busy, currentView, refresh, selectSupplier, thinkingSettings]);
}
