import { useCallback, useEffect, useRef, useState } from 'react';
import { isCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { sendBridgeEvent } from '../utils/bridge';

export interface CodexPlanItem {
  id: string;
  threadId: string;
  turnId?: string | null;
  text: string;
  status?: string | null;
  authoritative?: boolean;
}

interface CodexRuntimeEvent {
  kind?: string;
  threadId?: string | null;
  turnId?: string | null;
  rootThreadId?: string | null;
  payload?: { item?: CodexPlanItem; authoritative?: boolean; state?: string; outcome?: string };
}

interface CodexPlanStateOptions {
  provider: string;
  threadId: string | null;
  cwd?: string;
  permissionMode?: string;
  turnActive?: boolean;
}

/** Tracks the current native plan item independently from turn/plan TODOs. */
export function useCodexPlanState({ provider, threadId, cwd = '', permissionMode, turnActive = false }: CodexPlanStateOptions) {
  const [plan, setPlan] = useState<CodexPlanItem | null>(null);
  const [executionPending, setExecutionPending] = useState(false);
  const executionPendingRef = useRef<string | null>(null);
  const supplier = useRef<string | undefined>(undefined);
  const activeSupplier = useRef<string | undefined>(undefined);
  const turn = useRef<{ id: string; threadId: string; supplier?: string; retired?: boolean } | null>(null);
  const currentPlan = useRef<CodexPlanItem | null>(null);
  const planSupplier = useRef<string | undefined>(undefined);

  useEffect(() => {
    // Binding the first native root can share a React batch with its plan.
    setPlan(current => provider === 'codex' && current?.threadId === threadId ? current : null);
    executionPendingRef.current = null;
    setExecutionPending(false);
    if (provider !== 'codex' || (turn.current && turn.current.threadId !== threadId)
      || (currentPlan.current && currentPlan.current.threadId !== threadId)) {
      supplier.current = undefined;
      activeSupplier.current = undefined;
      planSupplier.current = undefined;
      turn.current = null;
      currentPlan.current = null;
    }
  }, [provider, threadId]);

  useEffect(() => {
    const handleRuntimeEvent = (event: Event) => {
      if (provider !== 'codex') return;
      const detail = (event as CustomEvent<CodexRuntimeEvent>).detail;
      if (threadId && detail?.rootThreadId && detail.rootThreadId !== threadId) return;
      if (detail?.kind === 'runtimeReset' || detail?.kind === 'runtimeStateChanged' && detail.payload?.state === 'failed') {
        turn.current = null;
        currentPlan.current = null;
        setPlan(null);
      } else if (detail?.kind === 'operationDone' && detail.threadId === threadId
        && ['failed', 'interrupted', 'cancelled'].includes(detail.payload?.outcome ?? '')) {
        if (currentPlan.current?.turnId === detail.turnId) currentPlan.current = null;
        setPlan(current => current?.turnId === detail.turnId ? null : current);
      }
      if (detail?.kind === 'turnStarted') {
        if (threadId && detail.threadId && detail.threadId !== threadId) return;
        if (detail.turnId && detail.threadId && detail.turnId !== turn.current?.id) {
          turn.current = { id: detail.turnId, threadId: detail.threadId, supplier: activeSupplier.current };
        }
        if (currentPlan.current?.turnId !== detail.turnId) currentPlan.current = null;
        setPlan(current => current && current.threadId === detail.threadId && current.turnId !== detail.turnId ? null : current);
        return;
      }
      if (!detail || detail.kind !== 'planUpdated' || !detail.payload?.item) return;
      if (threadId && detail.threadId && detail.threadId !== threadId) return;
      const item = detail.payload.item;
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      const resolvedThreadId = detail.threadId ?? item.threadId;
      if (!item.id || !text || !resolvedThreadId) return;
      const turnId = detail.turnId ?? item.turnId;
      if (detail.turnId && item.turnId && detail.turnId !== item.turnId) return;
      if (turn.current && (turn.current.retired || turn.current.threadId !== resolvedThreadId || turn.current.id !== turnId)) return;
      const owner = turn.current?.supplier ?? activeSupplier.current;
      if (owner !== supplier.current) return;
      planSupplier.current = owner;
      currentPlan.current = {
        ...item,
        turnId,
        threadId: resolvedThreadId,
        text,
        authoritative: detail.payload.authoritative === true || item.authoritative === true,
      };
      setPlan(currentPlan.current);
    };
    const handleCommandResult = (event: Event) => {
      if (!executionPendingRef.current) return;
      const detail = (event as CustomEvent<string | Record<string, unknown>>).detail;
      let result: Record<string, unknown> = {};
      if (typeof detail === 'string') {
        try { result = JSON.parse(detail) as Record<string, unknown>; } catch { return; }
      } else if (detail && typeof detail === 'object') {
        result = detail;
      }
      if (result.requestType !== 'execute_codex_plan' || result.requestId !== executionPendingRef.current) return;
      executionPendingRef.current = null;
      setExecutionPending(false);
      if (typeof result.error === 'string' && result.error) window.addToast?.(result.error, 'error');
    };
    const onSupplier = (event: Event) => {
      const detail = (event as CustomEvent<{ provider: string; supplierId?: string; activeSupplierId?: string }>).detail;
      if (detail?.provider !== 'codex') return;
      supplier.current = detail.supplierId;
      activeSupplier.current = detail.activeSupplierId ?? detail.supplierId;
      if (turn.current) {
        turn.current.supplier ??= activeSupplier.current;
        if (turn.current.supplier !== supplier.current) turn.current.retired = true;
      }
      if (!currentPlan.current) return;
      planSupplier.current ??= activeSupplier.current;
      if (planSupplier.current !== detail.supplierId || planSupplier.current !== activeSupplier.current) {
        currentPlan.current = null;
        setPlan(null);
      }
    };
    window.addEventListener('session-supplier-snapshot', onSupplier);
    window.addEventListener('codex-runtime-event', handleRuntimeEvent);
    window.addEventListener('codex-interaction-response', handleCommandResult);
    return () => {
      window.removeEventListener('session-supplier-snapshot', onSupplier);
      window.removeEventListener('codex-runtime-event', handleRuntimeEvent);
      window.removeEventListener('codex-interaction-response', handleCommandResult);
    };
  }, [provider, threadId]);

  const executePlan = useCallback(() => {
    if (provider !== 'codex' || !threadId || !plan?.authoritative || plan.threadId !== threadId
      || currentPlan.current !== plan || planSupplier.current !== supplier.current || planSupplier.current !== activeSupplier.current
      || executionPendingRef.current || turnActive || isCodexModelSwitchPending()) {
      return false;
    }
    const requestId = `execute-plan-${crypto.randomUUID()}`;
    const sent = sendBridgeEvent('execute_codex_plan', JSON.stringify({
      requestId,
      threadId,
      cwd,
      supplierId: planSupplier.current,
      planItemId: plan.id,
      planText: plan.text,
      ...(permissionMode ? { permissionMode } : {}),
    }));
    if (!sent) return false;
    executionPendingRef.current = requestId;
    setExecutionPending(true);
    return true;
  }, [cwd, permissionMode, plan, provider, threadId, turnActive]);

  return { plan, executionPending, executePlan };
}
