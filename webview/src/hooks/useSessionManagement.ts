import { getCodexModelRestore, isCodexModelSwitchPending, queueCodexModelRestore, setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage, HistoryData, SubagentHistoryResponse, TaskEventMap } from '../types';
import { sendBridgeEvent } from '../utils/bridge';
import { getSkipNewSessionConfirm } from '../utils/skipNewSessionConfirm';
import { clearAllPersistedExpanded } from '../utils/expandedState';
import { normalizeClaudeModelForBridge } from '../utils/customClaudeModels';
import { sumKnownHistoryMessages } from '../utils/historyMessageCount';
import { getSessionTransitionPending, getSessionTransitionToken, isRetiredSessionTransitionToken,
  isSessionTransitionRetryable, markSessionTransitionTimedOut, prepareSessionTransition,
  acknowledgeSessionTransition, isSessionTransitionAcknowledged, retireSessionTransitionToken } from '../utils/sessionTransitionState';
import { releaseSessionTransition } from './windowCallbacks/sessionTransition';

type ViewMode = 'chat' | 'history' | 'settings';

type ToastType = 'info' | 'success' | 'warning' | 'error';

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

const createSessionTransitionToken = () =>
  `transition-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// Backend title regeneration times out after 90s; this fallback clears the
// spinner state a bit later so the UI never gets stuck without a result.
const TITLE_REGENERATION_TIMEOUT_MS = 100000;

interface UseSessionManagementOptions {
  messages: ClaudeMessage[];
  loading: boolean;
  historyData: HistoryData | null;
  currentSessionId: string | null;
  currentSessionIdRef?: React.MutableRefObject<string | null>;
  currentProvider?: string;
  setHistoryData: React.Dispatch<React.SetStateAction<HistoryData | null>>;
  /** Shared AI-title regeneration spinners (history list + chat header refresh buttons). */
  setRegeneratingTitleSessionIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setMessages: React.Dispatch<React.SetStateAction<ClaudeMessage[]>>;
  setCurrentView: (view: ViewMode) => void;
  setCurrentSessionId: (id: string | null) => void;
  setCustomSessionTitle: (title: string | null) => void;
  setUsagePercentage: (percent: number) => void;
  setUsageUsedTokens: (tokens: number | undefined) => void;
  setUsageMaxTokens: (tokens: number | undefined) => void;
  setStatus: (status: string) => void;
  setLoading: (loading: boolean) => void;
  setIsThinking: (thinking: boolean) => void;
  setStreamingActive: (active: boolean) => void;
  /** Clears async subagent task events so stale completions cannot leak across sessions. */
  setTaskEvents?: React.Dispatch<React.SetStateAction<TaskEventMap>>;
  /** Clears polled sidechain histories so stale transcripts cannot leak across sessions. */
  setSubagentHistories?: React.Dispatch<React.SetStateAction<Record<string, SubagentHistoryResponse>>>;
  clearToasts: () => void;
  addToast: (message: string, type?: ToastType) => void;
  t: TFunction;
  /**
   * Apply model (and optional agent) from a history row so the input bar
   * matches the session being opened.
   */
  applyHistoryModel?: (provider: string, model: string, agent?: string | null) => void;
  /**
   * Discards messages still waiting in the send queue. Queued messages belong
   * to the session they were typed in, so they must not leak into the next
   * session when the user switches away.
   */
  clearQueuedMessages?: () => void;
}

interface UseSessionManagementReturn {
  showNewSessionConfirm: boolean;
  showInterruptConfirm: boolean;
  suppressNextStatusToastRef: React.MutableRefObject<boolean>;
  createNewSession: () => void;
  forceCreateNewSession: () => void;
  forceCreateNewSessionWithProvider: (providerId: string, onAccepted?: () => void) => void;
  handleConfirmNewSession: () => void;
  handleCancelNewSession: () => void;
  handleConfirmInterrupt: () => void;
  handleCancelInterrupt: () => void;
  loadHistorySession: (sessionId: string, provider?: string, model?: string, agent?: string) => void;
  deleteHistorySession: (sessionId: string) => void;
  deleteHistorySessions: (sessionIds: string[]) => void;
  exportHistorySession: (sessionId: string, title: string) => void;
  toggleFavoriteSession: (sessionId: string) => void;
  updateHistoryTitle: (sessionId: string, newTitle: string) => void;
  applyHistoryTitleLocal: (sessionId: string, newTitle: string) => void;
  regenerateHistoryTitle: (sessionId: string) => void;
  /** Ends an in-flight regeneration (clears spinner state + fallback timer). */
  settleTitleRegeneration: (sessionId: string) => void;
  convertToCliSession: (sessionId: string) => void;
}

/**
 * Hook for managing session operations (create, load, delete, export, etc.)
 */
export function useSessionManagement({
  messages,
  loading,
  historyData,
  currentSessionId,
  currentSessionIdRef,
  currentProvider,
  setHistoryData,
  setRegeneratingTitleSessionIds,
  setMessages,
  setCurrentView,
  setCurrentSessionId,
  setCustomSessionTitle,
  setUsagePercentage,
  setUsageUsedTokens,
  setUsageMaxTokens,
  setStatus,
  setLoading: setLoadingState,
  setIsThinking,
  setStreamingActive,
  setTaskEvents,
  setSubagentHistories,
  clearToasts,
  addToast,
  t,
  applyHistoryModel,
  clearQueuedMessages,
}: UseSessionManagementOptions): UseSessionManagementReturn {
  const [showNewSessionConfirm, setShowNewSessionConfirm] = useState(false);
  const [showInterruptConfirm, setShowInterruptConfirm] = useState(false);
  const pendingActionRef = useRef<'newSession' | null>(null);
  const suppressNextStatusToastRef = useRef(false);
  const transitionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const historyDataRef = useRef(historyData);
  useEffect(() => {
    historyDataRef.current = historyData;
  }, [historyData]);
  const showSessionDeletedToast = useCallback((afterSessionTransition = false) => {
    const toast = { message: t('history.sessionDeleted'), type: 'success' as const };
    if (afterSessionTransition) {
      window.__pendingSessionTransitionToast = toast;
      return;
    }
    addToast(toast.message, toast.type);
  }, [addToast, t]);

  const beginSessionTransition = useCallback((nextSessionId: string | null, nextTitle: string | null,
    target?: { apply?: () => void; preserveDraft?: boolean }, backendToken?: string, waitForDeletion = false) => {
    if (getSessionTransitionPending() && !backendToken && !isSessionTransitionRetryable()) {
      addToast(t('chat.sessionTransitionInProgress', {
        defaultValue: 'A session change is already in progress. Please wait a moment.',
      }), 'info');
      return false;
    }
    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = backendToken || createSessionTransitionToken();
    // Discard any deferred snapshot from a prior transition / outgoing session.
    window.__deferredTransitionUpdateMessages = null;
    // Keep the old conversation and queued drafts until Java confirms that
    // retiring its runtime succeeded. Failure must not leave an empty old chat.
    // A new transcript inherits the pending choice, but never a history load or an engine change.
    const carry = currentProvider === 'codex' && !nextSessionId && !target?.preserveDraft
      && isCodexModelSwitchPending();
    const restore = carry ? getCodexModelRestore() : undefined;
    prepareSessionTransition(nextSessionId, () => {
      if (restore) queueCodexModelRestore(restore.modelId, restore.supplierId, false, restore.source);
      else if (carry) setCodexModelSwitchPending(true);
      // Clear expand/collapse cache on session switch to avoid unbounded growth
      clearAllPersistedExpanded();
      // Use the single cleanup entry point exposed by useWindowCallbacks.
      // This clears both React state AND internal streaming refs in one shot.
      if (typeof window.__resetTransientUiState === 'function') {
        window.__resetTransientUiState();
      } else {
        // Fallback if useWindowCallbacks hasn't mounted yet (e.g. during SSR/tests)
        clearToasts();
        setStatus('');
        setLoadingState(false);
        setIsThinking(false);
        setStreamingActive(false);
      }
      setMessages([]);
      // Queued messages were typed against the outgoing session — dropping them
      // here keeps them from firing into the freshly opened one. The reset via
      // window.__resetTransientUiState above already clears the queue too (it
      // also covers the Java-driven clearMessages path); this explicit call only
      // guards the fallback branch where that global isn't registered yet.
      // A plain interrupt (no transition) intentionally keeps the queue so the
      // pending messages still get sent once the turn ends.
      if (clearQueuedMessages) {
        clearQueuedMessages();
      }
      // Drop async subagent events from the prior session: tool_use_ids are
      // globally unique so stale entries cannot mislabel the new session's
      // agents, but leaving them would grow the map without bound.
      if (setTaskEvents) {
        setTaskEvents({});
      }
      // Sidechain histories carry full transcript arrays (potentially large).
      // Clear them on session switch for the same unbounded-growth reason; an
      // expanded card will re-fetch the sidechain it actually needs via polling.
      if (setSubagentHistories) {
        setSubagentHistories({});
      }
      if (currentSessionIdRef) {
        currentSessionIdRef.current = nextSessionId;
      }
      setCurrentSessionId(nextSessionId);
      setCustomSessionTitle(nextTitle);
      setUsagePercentage(0);
      setUsageUsedTokens(undefined);
      setUsageMaxTokens(undefined);
      target?.apply?.();
    }, window.__sessionTransitionToken, target?.preserveDraft);

    // A slow/missing reply is not evidence that Java abandoned this swap. Keep
    // the queue barrier, but let an explicit retry supersede this generation.
    if (transitionTimeoutRef.current !== null) {
      clearTimeout(transitionTimeoutRef.current);
      transitionTimeoutRef.current = null;
    }
    // A deletion owns the writer barrier until its explicit outcome. Its timer
    // only lets a new session supersede the hold; queued writes stay paused.
    if (waitForDeletion) {
      // This is only a writer hold; deletion has its own result callback and
      // does not issue a lifecycle Started acknowledgement.
      acknowledgeSessionTransition(window.__sessionTransitionToken);
    }
    const token = window.__sessionTransitionToken;
    transitionTimeoutRef.current = setTimeout(() => {
      transitionTimeoutRef.current = null;
      if (window.__sessionTransitioning && window.__sessionTransitionToken === token) {
        markSessionTransitionTimedOut(token ?? undefined);
        addToast(t('chat.sessionTransitionTakingLonger', {
          defaultValue: 'The session change is taking longer than expected. You can try opening it again; queued messages are paused.',
        }), 'info');
      }
    }, 15_000); // 15 seconds — generous enough for slow history loads
    return true;
  }, [addToast, t, clearToasts, currentSessionIdRef, setStatus, setLoadingState, setIsThinking, setStreamingActive, setMessages, setCurrentSessionId, setCustomSessionTitle, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens, setTaskEvents, setSubagentHistories, clearQueuedMessages, currentProvider]);

  useEffect(() => () => {
    if (transitionTimeoutRef.current !== null) clearTimeout(transitionTimeoutRef.current);
    releaseSessionTransition(false, getSessionTransitionToken() ?? undefined);
  }, []);

  useEffect(() => {
    const onStarted = (nextId: string, title: string, token?: string) => {
      if (!token || isRetiredSessionTransitionToken(token)) return;
      if (getSessionTransitionToken() === token) {
        acknowledgeSessionTransition(token);
        return;
      }
      // Requests initiated in this webview already installed their transaction.
      // An unknown frontend token is a late reply, not a new IDE action.
      if (!token.startsWith('backend:')) return;
      // Java queues Started at generation acceptance, before cleanup. Until
      // our own request is acknowledged, an earlier queued IDE Started cannot
      // supersede the user's newer local intent. Subsequent IDE actions arrive
      // after that acknowledgement and can legitimately take ownership.
      if (getSessionTransitionPending() && !isSessionTransitionAcknowledged()) {
        retireSessionTransitionToken(token);
        return;
      }
      beginSessionTransition(nextId || null, title || null, undefined, token);
    };
    window.sessionTransitionStarted = onStarted;
    return () => { if (window.sessionTransitionStarted === onStarted) delete window.sessionTransitionStarted; };
  }, [beginSessionTransition]);

  const dispatchTransition = useCallback((type: 'create_new_session' | 'load_session', payload: Record<string, unknown> = {}) => {
    const token = getSessionTransitionToken();
    const sent = sendBridgeEvent(type, JSON.stringify({ ...payload, ...(token ? { transitionToken: token } : {}) }));
    if (!sent) {
      const error = t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' });
      if (window.sessionTransitionFailed) window.sessionTransitionFailed(error, token ?? undefined);
      else { releaseSessionTransition(false, token ?? undefined); addToast(error, 'error'); }
    }
    return sent;
  }, [addToast, t]);

  // Codex keeps a persistent native writer. The backend may refuse an in-use
  // thread, and an optimistic new session would force-release the very work
  // that refusal protects, so Codex leaves a deleted session only once the
  // backend reports that its files are gone.
  const awaitsDeletionResult = currentProvider === 'codex' || currentProvider === 'claude';
  /** Each current-session deletion holds its queue barrier through the outcome. */
  const pendingDeletionsRef = useRef(new Map<string, { provider?: string; transitionToken?: string }>());
  const localSessionIdRef = useRef(currentSessionId);
  useEffect(() => {
    localSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  /** Send a delete request; returns false when the bridge refused it. */
  const requestHistoryDeletion = useCallback((type: 'delete_session' | 'delete_sessions', sessionIds: string[]) => {
    const requestId = createDeletionRequestId();
    const activeId = (currentSessionIdRef ?? localSessionIdRef).current;
    const pauseCurrent = awaitsDeletionResult && !!activeId && sessionIds.includes(activeId);
    if (pauseCurrent && !beginSessionTransition(null, null, undefined, undefined, true)) return false;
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
    const awaited = ['codex', 'claude'].includes(pendingDeletion.provider ?? '');
    pendingDeletionsRef.current.delete(requestId);

    const deleted = Array.isArray(result.deletedSessionIds) ? result.deletedSessionIds : [];
    const activeSessionId = (currentSessionIdRef ?? localSessionIdRef).current;
    const removedCurrent = awaited && activeSessionId != null && deleted.includes(activeSessionId);
    if (removedCurrent) {
      // Continue this deletion's barrier into the new-session transaction.
      // A later IDE action may already own another transition; never replace it.
      if (pendingDeletion.transitionToken && getSessionTransitionToken() !== pendingDeletion.transitionToken) return;
      if (!beginSessionTransition(null, null, undefined, pendingDeletion.transitionToken)) return;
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

  // Sibling callbacks can share the same closure context. Only capture the
  // confirmation decision so a long-lived command cannot retain old rows.
  const hasMessages = messages.length > 0;
  const createNewSession = useCallback(() => {
    // [FIX] Prioritize loading check - if AI is responding, must interrupt first
    // This prevents creating new session without stopping the current conversation
    if (loading) {
      // If loading (AI is responding), show interrupt confirmation.
      // NOTE: The "don't ask again" preference deliberately does NOT apply here —
      // interrupting an in-progress AI response is a more dangerous operation
      // and must always require explicit confirmation.
      pendingActionRef.current = 'newSession';
      setShowInterruptConfirm(true);
    } else if (hasMessages) {
      // If the user previously ticked "don't ask again", skip the dialog and
      // proceed directly. Preference is read fresh each call so the setting
      // page toggle takes effect immediately.
      if (getSkipNewSessionConfirm()) {
        if (!beginSessionTransition(null, null)) return;
        dispatchTransition('create_new_session');
        return;
      }
      // If there are messages but not loading, show new session confirmation
      pendingActionRef.current = 'newSession';
      setShowNewSessionConfirm(true);
    } else {
      // If empty and not loading, directly create new session
      if (!beginSessionTransition(null, null)) return;
      dispatchTransition('create_new_session');
    }
  }, [beginSessionTransition, hasMessages, loading, dispatchTransition]);

  // Force create new session (no confirmation, used by /clear /new /reset commands)
  const forceCreateNewSession = useCallback(() => {
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
  }, [beginSessionTransition, dispatchTransition]);

  const forceCreateNewSessionWithProvider = useCallback((providerId: string, onAccepted?: () => void) => {
    if (!beginSessionTransition(null, null, { apply: onAccepted, preserveDraft: true })) return;
    dispatchTransition('create_new_session', { provider: providerId });
  }, [beginSessionTransition, dispatchTransition]);

  // Confirm new session
  const handleConfirmNewSession = useCallback(() => {
    setShowNewSessionConfirm(false);
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
    pendingActionRef.current = null;
  }, [beginSessionTransition, dispatchTransition]);

  // Cancel new session
  const handleCancelNewSession = useCallback(() => {
    setShowNewSessionConfirm(false);
    pendingActionRef.current = null;
  }, []);

  // Confirm interrupt
  const handleConfirmInterrupt = useCallback(() => {
    setShowInterruptConfirm(false);
    // The backend transition owns interruption and resource release.
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
    pendingActionRef.current = null;
  }, [beginSessionTransition, dispatchTransition]);

  // Cancel interrupt
  const handleCancelInterrupt = useCallback(() => {
    setShowInterruptConfirm(false);
    pendingActionRef.current = null;
  }, []);

  // Load history session
  const loadHistorySession = useCallback((
    sessionId: string,
    provider?: string,
    model?: string,
    agent?: string,
  ) => {
    const session = historyDataRef.current?.sessions?.find(s => s.sessionId === sessionId);
    const effectiveProvider = provider || session?.provider || currentProvider || 'claude';
    const effectiveModel = (model || session?.model || '').trim();
    const effectiveAgent = (agent || session?.agent || '').trim();

    const applyTargetModel = () => {
      if (effectiveModel && applyHistoryModel) {
        applyHistoryModel(effectiveProvider, effectiveModel, effectiveAgent || null);
      }
    };

    // Java stores the payload model verbatim, so normalize it here where the
    // custom model list lives: custom ids stay untouched, retired built-in ids
    // are mapped to their live replacement (same rule applyHistoryModel uses).
    const bridgeModel = effectiveModel
      ? (effectiveProvider === 'claude' ? normalizeClaudeModelForBridge(effectiveModel) : effectiveModel)
      : '';

    // Re-opening the session already active: soft-reload only — do NOT
    // beginSessionTransition (which clears messages and holds the transition
    // guard). The backend routes same-session (Claude and Codex alike) to the
    // in-place transcript refresh, which defers while a turn streams instead
    // of clearing the page under the live reply.
    const isSameSession = sessionId === currentSessionId;
    if (isSameSession && !getSessionTransitionPending()) {
      applyTargetModel();
      sendBridgeEvent('load_session', JSON.stringify({
        sessionId,
        provider: effectiveProvider,
        ...(bridgeModel ? { model: bridgeModel } : {}),
      }));
      setCurrentView('chat');
      return;
    }

    // Switching to a different session: interrupt first
    // if the AI is mid-reply, then do a full session swap.
    if (!beginSessionTransition(sessionId, session?.title ?? null, { apply: applyTargetModel })) return;
    dispatchTransition('load_session', {
      sessionId,
      provider: effectiveProvider,
      ...(bridgeModel ? { model: bridgeModel } : {}),
    });
    setCurrentView('chat');
  }, [applyHistoryModel, beginSessionTransition, currentProvider, setCurrentView, currentSessionId, dispatchTransition]);

  // Delete history session
  const deleteHistorySession = useCallback((sessionId: string) => {
    if (!requestHistoryDeletion('delete_session', [sessionId])) return;
    let startedSessionTransition = false;

    // Immediately update frontend state, remove session from history list
    if (historyData && historyData.sessions) {
      setHistoryData(prevHistoryData => {
        if (!prevHistoryData?.sessions) {
          return prevHistoryData;
        }

        const deletedSession = prevHistoryData.sessions.find(s => s.sessionId === sessionId);
        const sessions = prevHistoryData.sessions.filter(s => s.sessionId !== sessionId);
        return {
          ...prevHistoryData,
          sessions,
          total: prevHistoryData.source === 'native' ? sumKnownHistoryMessages(sessions)
            : prevHistoryData.total === undefined ? undefined
            : Math.max(0, prevHistoryData.total - (deletedSession?.messageCount || 0))
        };
      });

      // If deleted session is current session, clear messages and reset state.
      // Codex waits for onHistoryDeleteResult instead.
      if (sessionId === currentSessionId && !awaitsDeletionResult) {
        // [FIX] Send interrupt signal if AI is responding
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
  }, [historyData, currentSessionId, awaitsDeletionResult, requestHistoryDeletion, setHistoryData, beginSessionTransition, dispatchTransition, showSessionDeletedToast]);

  // Batch delete history sessions
  const deleteHistorySessions = useCallback((sessionIds: string[]) => {
    const uniqueSessionIds = Array.from(new Set(sessionIds.filter(Boolean)));
    if (uniqueSessionIds.length === 0) {
      return;
    }

    if (!requestHistoryDeletion('delete_sessions', uniqueSessionIds)) return;
    let startedSessionTransition = false;

    if (historyData && historyData.sessions) {
      const deletedSessionIds = new Set(uniqueSessionIds);
      setHistoryData(prevHistoryData => {
        if (!prevHistoryData?.sessions) {
          return prevHistoryData;
        }

        const deletedMessageCount = prevHistoryData.sessions.reduce((sum, session) => (
          deletedSessionIds.has(session.sessionId) ? sum + (session.messageCount || 0) : sum
        ), 0);
        const sessions = prevHistoryData.sessions.filter(session => !deletedSessionIds.has(session.sessionId));

        return {
          ...prevHistoryData,
          sessions,
          total: prevHistoryData.source === 'native' ? sumKnownHistoryMessages(sessions)
            : prevHistoryData.total === undefined ? undefined
            : Math.max(0, prevHistoryData.total - deletedMessageCount)
        };
      });

      if (currentSessionId && deletedSessionIds.has(currentSessionId) && !awaitsDeletionResult) {
        if (!beginSessionTransition(null, null)) return;
        startedSessionTransition = true;
        suppressNextStatusToastRef.current = true;
        dispatchTransition('create_new_session');
      }

    }
    if (!awaitsDeletionResult) {
      showSessionDeletedToast(startedSessionTransition);
    }
  }, [historyData, currentSessionId, awaitsDeletionResult, requestHistoryDeletion, setHistoryData, beginSessionTransition, showSessionDeletedToast, dispatchTransition]);

  // Export history session
  const exportHistorySession = useCallback((sessionId: string, title: string) => {
    const session = historyDataRef.current?.sessions?.find(s => s.sessionId === sessionId);
    const exportData = JSON.stringify({
      sessionId,
      title,
      provider: session?.provider || currentProvider || 'claude',
    });
    sendBridgeEvent('export_session', exportData);
  }, [currentProvider]);

  // Toggle favorite status
  const toggleFavoriteSession = useCallback((sessionId: string) => {
    // Send favorite toggle request to backend
    sendBridgeEvent('toggle_favorite', sessionId);

    // Immediately update frontend state
    if (historyData && historyData.sessions) {
      // Counts may arrive before React commits another render, so edit the latest rows.
      setHistoryData(previous => {
        if (!previous?.sessions) return previous;
        const sessions = previous.sessions.map(session => {
          if (session.sessionId !== sessionId) return session;
          const isFavorited = !session.isFavorited;
          return { ...session, isFavorited, favoritedAt: isFavorited ? Date.now() : undefined };
        });
        return { ...previous, sessions };
      });

      // Show toast
      const session = historyData.sessions.find(s => s.sessionId === sessionId);
      if (session?.isFavorited) {
        addToast(t('history.unfavorited'), 'success');
      } else {
        addToast(t('history.favorited'), 'success');
      }
    }
  }, [historyData, setHistoryData, addToast, t]);

  // Update session title
  const updateHistoryTitle = useCallback((sessionId: string, newTitle: string) => {
    // Send update title request to backend
    const updateData = JSON.stringify({ sessionId, customTitle: newTitle });
    sendBridgeEvent('update_title', updateData);

    // The chat header derives its title from customSessionTitle, which only the
    // header editor used to update. Retitle the session on screen when the edit
    // comes from the history list.
    if (sessionId === currentSessionId) {
      setCustomSessionTitle(newTitle);
    }

    // Immediately update frontend state. Marking hasCustomTitle here hides the
    // refresh-title buttons right away (a manual title now wins over any AI
    // title), matching what HistoryLoadService reports after the next reload.
    if (historyData && historyData.sessions) {
      setHistoryData(previous => previous?.sessions ? {
        ...previous,
        sessions: previous.sessions.map(session => session.sessionId === sessionId
          ? { ...session, title: newTitle, hasCustomTitle: true }
          : session),
      } : previous);

      // Show success toast
      addToast(t('history.titleUpdated'), 'success');
    }
  }, [historyData, setHistoryData, addToast, t, currentSessionId, setCustomSessionTitle]);

  // AI-generated titles are already persisted by saveAiTitle to the JSONL
  // session file. This skips the round-trip through the customTitle endpoint,
  // which would otherwise reject titles over its length limit.
  const applyHistoryTitleLocal = useCallback((sessionId: string, newTitle: string) => {
    setHistoryData(previous => previous?.sessions ? {
      ...previous,
      sessions: previous.sessions.map(session => session.sessionId === sessionId ? { ...session, title: newTitle } : session),
    } : previous);
  }, [setHistoryData]);

  // Request AI regeneration of a session title from its conversation content.
  // The backend relays the outcome via window.onTitleRegenerated (registered
  // once in sessionCallbacks), which applies the new title, clears the shared
  // spinner state, and shows the result toast.
  // Safety net: if the backend never answers (daemon lost, callback dropped),
  // the fallback timer removes the spinner so it cannot spin forever. The
  // backend timeout (90s) plus relay margin fits comfortably below it.
  const titleRegenerationTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    const timers = titleRegenerationTimeoutsRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // Clears the in-flight bookkeeping (timeout map + spinner set) when the
  // result callback arrives. The fallback timer calls the same cleanup, so
  // both completion paths keep the map and set in agreement.
  const settleTitleRegeneration = useCallback((sessionId: string) => {
    const timer = titleRegenerationTimeoutsRef.current.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      titleRegenerationTimeoutsRef.current.delete(sessionId);
    }
    setRegeneratingTitleSessionIds(prev => {
      if (!prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.delete(sessionId);
      return next;
    });
  }, [setRegeneratingTitleSessionIds]);

  const regenerateHistoryTitle = useCallback((sessionId: string) => {
    // The timeout map is the source of truth for in-flight regenerations: an
    // entry exists until the result callback (or the fallback timer) removes
    // it, so a second trigger while one is running is a no-op.
    if (titleRegenerationTimeoutsRef.current.has(sessionId)) return;

    setRegeneratingTitleSessionIds(prev => new Set(prev).add(sessionId));
    const timer = setTimeout(() => {
      titleRegenerationTimeoutsRef.current.delete(sessionId);
      setRegeneratingTitleSessionIds(prev => {
        if (!prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
      addToast(t('history.titleRegenerateFailed.generic'), 'error');
    }, TITLE_REGENERATION_TIMEOUT_MS);
    titleRegenerationTimeoutsRef.current.set(sessionId, timer);

    sendBridgeEvent('regenerate_session_title', JSON.stringify({ sessionId }));
  }, [setRegeneratingTitleSessionIds, addToast, t]);

  // Convert SDK-created session to CLI-recognizable session.
  // The backend sends an onConversionResult callback with success/failure;
  // the registered handler in sessionCallbacks shows the appropriate toast
  // and triggers a deep-search reload on failure to restore the correct state.
  // We optimistically change the entrypoint from 'sdk-cli' to 'cli' so the badge disappears
  // immediately.  Functional update avoids depending on historyData directly,
  // keeping the callback reference stable across renders.
  const convertToCliSession = useCallback((sessionId: string) => {
    sendBridgeEvent('convert_to_cli_session', sessionId);

    // Optimistically change entrypoint while the backend works.
    setHistoryData(prev => {
      if (!prev?.sessions) return prev;
      return {
        ...prev,
        sessions: prev.sessions.map(s =>
          s.sessionId === sessionId ? { ...s, entrypoint: 'cli' } : s
        ),
      };
    });
  }, [setHistoryData]);

  return {
    showNewSessionConfirm,
    showInterruptConfirm,
    suppressNextStatusToastRef,
    createNewSession,
    forceCreateNewSession,
    forceCreateNewSessionWithProvider,
    handleConfirmNewSession,
    handleCancelNewSession,
    handleConfirmInterrupt,
    handleCancelInterrupt,
    loadHistorySession,
    deleteHistorySession,
    deleteHistorySessions,
    exportHistorySession,
    toggleFavoriteSession,
    updateHistoryTitle,
    applyHistoryTitleLocal,
    regenerateHistoryTitle,
    settleTitleRegeneration,
    convertToCliSession,
  };
}
