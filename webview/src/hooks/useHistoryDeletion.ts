import { useCallback, useEffect, useRef } from 'react';
import type { HistoryData } from '../types';
import { sendBridgeEvent } from '../utils/bridge';
import { sumKnownHistoryMessages } from '../utils/historyMessageCount';
import { getSessionTransitionToken } from '../utils/sessionTransitionState';
import type { UseSessionManagementOptions } from './sessionManagementTypes';
import type { useSessionCoordinator } from './useSessionCoordinator';
import { releaseSessionTransition } from './windowCallbacks/sessionTransition';

type DeleteCommand = 'delete_session' | 'delete_sessions';

/** Payload of window.onHistoryDeleteResult, sent once per delete request. */
interface HistoryDeleteResult {
  requestId?: string;
  provider?: string;
  sessionIds?: string[];
  deletedSessionIds?: string[];
  success?: boolean;
  errorCode?: string;
}

const createDeletionRequestId = () =>
  `delete-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// Codex keeps a persistent native writer. The backend may refuse an in-use
// thread, and an optimistic new session would force-release the very work
// that refusal protects, so Codex leaves a deleted session only once the
// backend reports that its files are gone.
const waitsForDeletionResult = (provider?: string) => provider === 'codex' || provider === 'claude';

function removeHistoryRows(
  previous: HistoryData | null,
  command: DeleteCommand,
  deleted: ReadonlySet<string>,
): HistoryData | null {
  if (!previous?.sessions) return previous;

  // A single removal debits the first matching row. Batch totals include all
  // matches. Native lists instead need fresh counts for every surviving row.
  const deletedMessageCount = command === 'delete_session'
    ? previous.sessions.find(session => deleted.has(session.sessionId))?.messageCount || 0
    : previous.sessions.reduce((sum, session) => (
      deleted.has(session.sessionId) ? sum + (session.messageCount || 0) : sum
    ), 0);
  const sessions = previous.sessions.filter(session => !deleted.has(session.sessionId));
  const total = previous.source === 'native' ? sumKnownHistoryMessages(sessions)
    : previous.total === undefined ? undefined
    : Math.max(0, previous.total - deletedMessageCount);
  return { ...previous, sessions, total };
}

type DeletionOptions = Pick<UseSessionManagementOptions,
  'historyData' | 'currentSessionId' | 'currentSessionIdRef' | 'currentProvider' | 'setHistoryData' | 'addToast' | 't'
>;

type SessionCoordinator = ReturnType<typeof useSessionCoordinator>;

/** Pair delete requests with this window's receipts, even after the selected provider changes. */
function useDeletionRequests(
  { currentSessionId, currentSessionIdRef, currentProvider, addToast, t }: DeletionOptions,
  { beginSessionTransition, dispatchTransition }: SessionCoordinator,
) {
  const suppressNextStatusToastRef = useRef(false);
  const awaitsDeletionResult = waitsForDeletionResult(currentProvider);
  /** Each current-session deletion holds its queue barrier through the outcome. */
  const pendingDeletionsRef = useRef(new Map<string, { provider?: string; transitionToken?: string }>());
  const localSessionIdRef = useRef(currentSessionId);
  useEffect(() => {
    localSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  const showSessionDeletedToast = useCallback((afterSessionTransition = false) => {
    const toast = { message: t('history.sessionDeleted'), type: 'success' as const };
    if (afterSessionTransition) {
      window.__pendingSessionTransitionToast = toast;
      return;
    }
    addToast(toast.message, toast.type);
  }, [addToast, t]);

  /** Send a delete request; returns false when the bridge refused it. */
  const requestHistoryDeletion = useCallback((type: DeleteCommand, sessionIds: string[]) => {
    const requestId = createDeletionRequestId();
    const activeId = (currentSessionIdRef ?? localSessionIdRef).current;
    const pauseCurrent = awaitsDeletionResult && !!activeId && sessionIds.includes(activeId);
    if (pauseCurrent && !beginSessionTransition(null, null, { waitForDeletion: true })) return false;
    const transitionToken = pauseCurrent ? getSessionTransitionToken() ?? undefined : undefined;
    // The provider travels with the request: native Codex history never tells
    // the backend which history view is open.
    const payload = type === 'delete_session'
      ? { sessionId: sessionIds[0], provider: currentProvider, requestId }
      : { sessionIds, provider: currentProvider, requestId };
    pendingDeletionsRef.current.set(requestId, { provider: currentProvider, transitionToken });
    if (sendBridgeEvent(type, JSON.stringify(payload))) {
      return true;
    }
    pendingDeletionsRef.current.delete(requestId);
    if (transitionToken) releaseSessionTransition(false, transitionToken);
    addToast(t('history.deleteFailed'), 'error');
    return false;
  }, [addToast, currentProvider, currentSessionIdRef, awaitsDeletionResult, beginSessionTransition, t]);

  const handleHistoryDeleteResult = useCallback((json: string) => {
    let result: HistoryDeleteResult;
    try {
      result = JSON.parse(json) as HistoryDeleteResult;
    } catch {
      return;
    }
    const requestId = result && typeof result === 'object' ? result.requestId : undefined;
    // Only this window's own pending requests may leave the session or announce an outcome.
    if (!requestId || !pendingDeletionsRef.current.has(requestId)) return;
    const pendingDeletion = pendingDeletionsRef.current.get(requestId)!;
    const awaited = waitsForDeletionResult(pendingDeletion.provider);
    pendingDeletionsRef.current.delete(requestId);

    const deleted = Array.isArray(result.deletedSessionIds) ? result.deletedSessionIds : [];
    const activeSessionId = (currentSessionIdRef ?? localSessionIdRef).current;
    const removedCurrent = awaited && activeSessionId != null && deleted.includes(activeSessionId);
    if (removedCurrent) {
      // Continue this deletion's barrier into the new-session transaction.
      // A later IDE action may already own another transition; never replace it.
      if (pendingDeletion.transitionToken && getSessionTransitionToken() !== pendingDeletion.transitionToken) return;
      if (!beginSessionTransition(null, null, { backendToken: pendingDeletion.transitionToken })) return;
      suppressNextStatusToastRef.current = true;
      dispatchTransition('create_new_session');
    } else if (pendingDeletion.transitionToken) {
      releaseSessionTransition(false, pendingDeletion.transitionToken);
    }
    if (result.success) {
      // Other providers already left the session and announced it optimistically.
      if (awaited) showSessionDeletedToast(removedCurrent);
      return;
    }
    // The backend reloaded history, restoring the rows that were removed optimistically.
    const inUse = result.errorCode === 'SESSION_RUNNING';
    const toast = { message: t(inUse ? 'history.sessionInUse' : 'history.deleteFailed'),
      type: inUse ? 'warning' as const : 'error' as const };
    if (removedCurrent) {
      window.__pendingSessionTransitionToast = toast;
    } else {
      addToast(toast.message, toast.type);
    }
  }, [addToast, beginSessionTransition, currentSessionIdRef, showSessionDeletedToast, t, dispatchTransition]);

  useEffect(() => {
    window.onHistoryDeleteResult = handleHistoryDeleteResult;
    return () => {
      if (window.onHistoryDeleteResult === handleHistoryDeleteResult) {
        window.onHistoryDeleteResult = undefined;
      }
    };
  }, [handleHistoryDeleteResult]);

  return { awaitsDeletionResult, requestHistoryDeletion, showSessionDeletedToast, suppressNextStatusToastRef };
}

export function useHistoryDeletion(options: DeletionOptions, transition: SessionCoordinator) {
  const { historyData, currentSessionId, setHistoryData } = options;
  const { beginSessionTransition, dispatchTransition } = transition;
  const { awaitsDeletionResult, requestHistoryDeletion, showSessionDeletedToast, suppressNextStatusToastRef } =
    useDeletionRequests(options, transition);

  const deleteSelected = useCallback((command: DeleteCommand, sessionIds: string[]) => {
    if (!requestHistoryDeletion(command, sessionIds)) return;
    let startedSessionTransition = false;

    // Immediately update frontend state, removing sessions from the latest history list.
    if (historyData?.sessions) {
      const deleted = new Set(sessionIds);
      setHistoryData(previous => removeHistoryRows(previous, command, deleted));

      // Claude and Codex keep the current writer until onHistoryDeleteResult.
      // Other providers interrupt live work through the new-session transition.
      const removesCurrent = command === 'delete_session'
        ? sessionIds[0] === currentSessionId
        : !!currentSessionId && deleted.has(currentSessionId);
      if (removesCurrent && !awaitsDeletionResult) {
        if (!beginSessionTransition(null, null)) return;
        startedSessionTransition = true;
        // Set flag to suppress next updateStatus toast
        suppressNextStatusToastRef.current = true;
        dispatchTransition('create_new_session');
      }
    }
    if (!awaitsDeletionResult) {
      showSessionDeletedToast(startedSessionTransition);
    }
  }, [
    historyData, currentSessionId, awaitsDeletionResult, requestHistoryDeletion,
    setHistoryData, beginSessionTransition, dispatchTransition, showSessionDeletedToast,
  ]);

  // Delete history session
  const deleteHistorySession = useCallback((sessionId: string) => {
    deleteSelected('delete_session', [sessionId]);
  }, [deleteSelected]);

  // Batch delete history sessions
  const deleteHistorySessions = useCallback((sessionIds: string[]) => {
    const uniqueSessionIds = Array.from(new Set(sessionIds.filter(Boolean)));
    if (uniqueSessionIds.length === 0) return;
    deleteSelected('delete_sessions', uniqueSessionIds);
  }, [deleteSelected]);

  return { suppressNextStatusToastRef, deleteHistorySession, deleteHistorySessions };
}
