import { useCallback, useEffect, useRef } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { getCodexModelRestore, isCodexModelSwitchPending, queueCodexModelRestore, setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { clearAllPersistedExpanded } from '../utils/expandedState';
import {
  acknowledgeSessionTransition,
  getSessionTransitionPending,
  getSessionTransitionToken,
  isRetiredSessionTransitionToken,
  isSessionTransitionAcknowledged,
  isSessionTransitionRetryable,
  markSessionTransitionTimedOut,
  prepareSessionTransition,
  retireSessionTransitionToken,
} from '../utils/sessionTransitionState';
import type { UseSessionManagementOptions } from './sessionManagementTypes';
import { releaseSessionTransition } from './windowCallbacks/sessionTransition';

const createSessionTransitionToken = () =>
  `transition-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

interface TransitionTarget {
  apply?: () => void;
  preserveDraft?: boolean;
  backendToken?: string;
  waitForDeletion?: boolean;
}

/** Commit the new view only when the matching clear confirms that Java released the old runtime. */
function useCommitSessionTransition({
  currentSessionIdRef, clearToasts, setStatus, setLoading: setLoadingState, setIsThinking,
  setStreamingActive, setMessages, clearQueuedMessages, setTaskEvents, setSubagentHistories,
  setCurrentSessionId, setCustomSessionTitle, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
}: UseSessionManagementOptions) {
  return useCallback((nextSessionId: string | null, nextTitle: string | null, target?: TransitionTarget) => {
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
  }, [
    clearToasts, currentSessionIdRef, setStatus, setLoadingState, setIsThinking, setStreamingActive,
    setMessages, setCurrentSessionId, setCustomSessionTitle, setUsagePercentage, setUsageUsedTokens,
    setUsageMaxTokens, setTaskEvents, setSubagentHistories, clearQueuedMessages,
  ]);
}

function useTransitionTimeout({ addToast, t }: UseSessionManagementOptions) {
  const transitionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (transitionTimeoutRef.current !== null) clearTimeout(transitionTimeoutRef.current);
    releaseSessionTransition(false, getSessionTransitionToken() ?? undefined);
  }, []);

  return useCallback((token: string, waitForDeletion: boolean) => {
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
      acknowledgeSessionTransition(token);
    }
    transitionTimeoutRef.current = setTimeout(() => {
      transitionTimeoutRef.current = null;
      if (window.__sessionTransitioning && window.__sessionTransitionToken === token) {
        markSessionTransitionTimedOut(token ?? undefined);
        addToast(t('chat.sessionTransitionTakingLonger', {
          defaultValue: 'The session change is taking longer than expected. You can try opening it again; queued messages are paused.',
        }), 'info');
      }
    }, 15_000); // 15 seconds — generous enough for slow history loads
  }, [addToast, t]);
}

export function useSessionCoordinator(options: UseSessionManagementOptions) {
  const { addToast, t, currentProvider } = options;
  const commit = useCommitSessionTransition(options);
  const startTimeout = useTransitionTimeout(options);

  const beginSessionTransition = useCallback((
    nextSessionId: string | null,
    nextTitle: string | null,
    target?: TransitionTarget,
  ) => {
    const { backendToken, waitForDeletion = false } = target ?? {};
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
    const carry = currentProvider === 'codex' && !nextSessionId && !target?.preserveDraft
      && isCodexModelSwitchPending();
    const restore = carry ? getCodexModelRestore() : undefined;
    prepareSessionTransition(
      nextSessionId,
      () => {
        if (restore) queueCodexModelRestore(restore.modelId, restore.supplierId, false, restore.source);
        else if (carry) setCodexModelSwitchPending(true);
        commit(nextSessionId, nextTitle, target);
      },
      window.__sessionTransitionToken,
      target?.preserveDraft,
    );
    startTimeout(window.__sessionTransitionToken, waitForDeletion);
    return true;
  }, [addToast, t, currentProvider, commit, startTimeout]);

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
      beginSessionTransition(nextId || null, title || null, { backendToken: token });
    };
    window.sessionTransitionStarted = onStarted;
    return () => {
      if (window.sessionTransitionStarted === onStarted) delete window.sessionTransitionStarted;
    };
  }, [beginSessionTransition]);

  const dispatchTransition = useCallback((type: 'create_new_session' | 'load_session', payload: Record<string, unknown> = {}) => {
    const token = getSessionTransitionToken();
    const sent = sendBridgeEvent(type, JSON.stringify({ ...payload, ...(token ? { transitionToken: token } : {}) }));
    if (!sent) {
      const error = t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' });
      if (window.sessionTransitionFailed) {
        window.sessionTransitionFailed(error, token ?? undefined);
      } else {
        releaseSessionTransition(false, token ?? undefined);
        addToast(error, 'error');
      }
    }
    return sent;
  }, [addToast, t]);

  return { beginSessionTransition, dispatchTransition };
}
