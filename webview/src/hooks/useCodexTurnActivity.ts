import { useEffect, useRef, useState } from 'react';

/** Keeps the native FIFO occupied while non-modal interactions remain visible. */
export function useCodexTurnActivity(provider: string, threadId: string | null) {
  const operationsRef = useRef(new Set<string>());
  const scopeRef = useRef({ provider, threadId });
  const [active, setActive] = useState(false);
  const [replayedPlan, setReplayedPlan] = useState<{ threadId: string; requestId: string } | null>(null);
  useEffect(() => {
    // The replay may arrive in the same batch as the initial provider and thread binding.
    const onResponse = (event: Event) => {
      let reply: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof reply === 'string') {
        try { reply = JSON.parse(reply); } catch { return; }
      }
      if (!reply || typeof reply !== 'object') return;
      const { requestType, threadId, requestId } = reply as Record<string, unknown>;
      if (typeof threadId !== 'string' || typeof requestId !== 'string' || !threadId || !requestId) return;
      if (requestType === 'codex_plan_in_progress') {
        setReplayedPlan({ threadId, requestId });
      } else if (requestType === 'execute_codex_plan') {
        setReplayedPlan(plan => plan && plan.requestId === requestId && plan.threadId === threadId ? null : plan);
      }
    };
    window.addEventListener('codex-interaction-response', onResponse);
    return () => window.removeEventListener('codex-interaction-response', onResponse);
  }, []);
  useEffect(() => {
    const previous = scopeRef.current;
    // Binding the first native id must retain the operation queued before it;
    // leaving an existing root must forget its busy state in the new chat.
    if (previous.provider !== provider || (previous.threadId && previous.threadId !== threadId)) {
      operationsRef.current.clear();
      setActive(false);
      setReplayedPlan(plan => provider === 'codex' && plan?.threadId === threadId ? plan : null);
    }
    scopeRef.current = { provider, threadId };
  }, [provider, threadId]);
  useEffect(() => {
    if (provider !== 'codex') return;
    const onRuntime = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; clientOperationId?: string;
        rootThreadId?: string; payload?: { state?: string } }>).detail;
      if (!detail || (threadId && detail.rootThreadId && detail.rootThreadId !== threadId)) return;
      if (detail.kind === 'runtimeReset' || detail.payload?.state === 'failed') {
        operationsRef.current.clear();
        setReplayedPlan(null);
      } else if (detail.clientOperationId && ['operationQueued', 'turnStarted'].includes(detail.kind ?? '')) {
        operationsRef.current.add(detail.clientOperationId);
      } else if (detail.kind === 'operationDone' && detail.clientOperationId) {
        operationsRef.current.delete(detail.clientOperationId);
      }
      setActive(operationsRef.current.size > 0);
    };
    window.addEventListener('codex-runtime-event', onRuntime);
    return () => window.removeEventListener('codex-runtime-event', onRuntime);
  }, [provider, threadId]);
  return active || (provider === 'codex' && replayedPlan !== null && replayedPlan.threadId === threadId);
}
