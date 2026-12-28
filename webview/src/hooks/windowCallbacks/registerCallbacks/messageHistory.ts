import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { isStartupHistoryLoadState } from '../../../types/startupHistory';
import {
  advanceTranscriptIdentity,
  commitPendingSessionTransition,
  deferSessionTransitionCompletion,
  flushSessionTransitionCompletion,
  getSessionTransitionPending,
  isCurrentSessionTransitionCallback,
  isSessionTransitionPreparing,
} from '../../../utils/sessionTransitionState';
import { closeSideQuestion } from '../../../utils/sideQuestionStore';
import { isOlderSequence, parseSequence } from '../parseSequence';
import { clearDeferredTransitionUpdateMessages, releaseSessionTransition } from '../sessionTransition';
import { findUnresolvedToolUseIds } from '../unresolvedToolUses';
import type { PendingSnapshot } from './messageSnapshotBuffer';

export function registerStartupHistory({ currentSessionIdRef, setStartupHistoryLoadState }: UseWindowCallbacksOptions) {
  window.updateStartupHistoryLoadState = (json: string) => {
    try {
      const next = JSON.parse(json) as unknown;
      if (!isStartupHistoryLoadState(next)) return;
      if (currentSessionIdRef.current && next.sessionId !== currentSessionIdRef.current) return;
      setStartupHistoryLoadState((previous) => {
        if (previous?.sessionId === next.sessionId && previous.generation > next.generation) {
          return previous;
        }
        if (previous?.sessionId === next.sessionId && previous.generation === next.generation
          && (previous.status === 'loaded' || previous.status === 'missing'
            || (previous.status === 'loading' && next.status === 'unloaded'))) {
          return previous;
        }
        return next;
      });
    } catch {
      // Ignore malformed native state; a later refresh or retry will replace it.
    }
  };

  if (window.__pendingStartupHistoryLoadState) {
    const pending = window.__pendingStartupHistoryLoadState;
    window.__pendingStartupHistoryLoadState = undefined;
    window.updateStartupHistoryLoadState(pending);
  }
}

export function createHistoryRefresh(requestHistoryRenderCommit: (epoch: number) => void) {
  const requestNativeHistoryRefresh = () => {
    const refreshEpoch = (window.__historySurfaceRefreshEpoch ?? 0) + 1;
    window.__historySurfaceRefreshEpoch = refreshEpoch;
    requestHistoryRenderCommit(refreshEpoch);
  };

  const refreshRestoredHistoryIfPending = (acceptedMessageCount: number) => {
    if (window.__pendingHistoryRefreshMessageCount !== acceptedMessageCount) {
      return;
    }
    window.__pendingHistoryRefreshMessageCount = undefined;
    requestNativeHistoryRefresh();
  };

  return { requestNativeHistoryRefresh, refreshRestoredHistoryIfPending };
}

interface TranscriptReset {
  pending: Pick<PendingSnapshot, 'sequence' | 'clear'>;
  resetHistoryPages: () => void;
  followUps: { clear: () => void };
  resetTransientUiState: () => void;
}

export function registerTranscriptClear(
  { closeContextUsageDialog, setMessages }: UseWindowCallbacksOptions,
  { pending, resetHistoryPages, followUps, resetTransientUiState }: TranscriptReset,
) {
  window.clearMessages = (barrierSequenceArg, transitionToken) => {
    if (!isCurrentSessionTransitionCallback(transitionToken)) return;
    if (getSessionTransitionPending() && !isSessionTransitionPreparing()) return;
    const barrierSequence = parseSequence(barrierSequenceArg);
    // An explicit transition owns its clear. A delayed, unscoped clear must
    // not retire a more recent transcript or cancel its buffered render.
    if (!getSessionTransitionPending() && (isOlderSequence(barrierSequence, window.__minAcceptedUpdateSequence)
        || isOlderSequence(barrierSequence, pending.sequence))) return;
    advanceTranscriptIdentity(transitionToken);
    const committedTransition = commitPendingSessionTransition(transitionToken);
    // Advance the sequence barrier so any updateMessages still in flight from
    // the previous session are rejected. Such a snapshot may already have been
    // dispatched to JS and be sitting in the JCEF IPC channel, so neither the
    // backend's post-reset sequence check nor the __sessionTransitioning
    // time-window guard can stop it once that guard is released. The barrier is
    // the backend coalescer's post-reset updateSequence; stale snapshots carry a
    // strictly smaller sequence. Closes the "new session does not clear" race.
    if (barrierSequence != null) {
      window.__minAcceptedUpdateSequence = Math.max(
        window.__minAcceptedUpdateSequence ?? 0,
        barrierSequence,
      );
    }
    // Drop only STALE transition-stashed snapshots. A reordered clearMessages that
    // arrives AFTER the history load already stashed a post-barrier snapshot must
    // not wipe it — that was the "open history blank until switch away and back" bug.
    const deferred = window.__deferredTransitionUpdateMessages;
    if (deferred) {
      const deferredSeq = deferred.sequence;
      const isPostBarrier =
        barrierSequence != null
        && deferredSeq != null
        && deferredSeq >= barrierSequence;
      if (!isPostBarrier) {
        clearDeferredTransitionUpdateMessages();
      }
    }
    // Cancel any pending deferred updateMessages to prevent stale data from
    // being applied after messages are cleared.
    pending.clear();
    window.__deniedToolIds?.clear();
    resetHistoryPages();
    window.__messageBaseIndex = 0;
    window.__lastAcceptedMessageCount = undefined;
    window.__pendingHistoryRefreshMessageCount = undefined;
    window.__historySurfaceRefreshEpoch = (window.__historySurfaceRefreshEpoch ?? 0) + 1;
    followUps.clear();
    if (!committedTransition) resetTransientUiState();
    closeContextUsageDialog();
    closeSideQuestion();
    setMessages([]);
    flushSessionTransitionCompletion();
  };
}

export function registerHistoryCompletion(
  { setMessages, addToast }: UseWindowCallbacksOptions,
  requestNativeHistoryRefresh: () => void,
) {
  // History load complete callback — triggers Markdown re-rendering
  // Use full shallow copy to ensure all messages trigger re-render regardless of batching timing
  // Also clear stream-ended markers since history messages don't have __turnId
  const refreshLoadedHistoryMessages = () => {
    window.__lastStreamEndedTurnId = undefined;
    window.__lastStreamEndedAt = undefined;
    // FIX: A replayed session may include aborted turns where some function_call
    // entries never received a function_call_output (user pressed STOP, write_stdin
    // was filtered out, etc.). Without this scan, BashToolGroupBlock / EditToolGroupBlock
    // render those tool_use blocks as perpetual loading spinners because parseBashItem
    // treats `result == null` as "still running". onStreamEnd is NEVER fired during
    // history replay, so the equivalent cleanup there does not help here.
    if (!window.__deniedToolIds) {
      window.__deniedToolIds = new Set<string>();
    }
    // Compute orphans inside the updater (needs the latest message list) but keep
    // the __deniedToolIds mutation OUTSIDE it — a setMessages updater must stay
    // pure, and React StrictMode double-invokes it. Mirrors onStreamEnd's pattern.
    let orphanIds: string[] = [];
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      orphanIds = findUnresolvedToolUseIds(prev, 'all', window.__deniedToolIds);
      // Shallow copy forces ChatMessages to re-render so the now-denied IDs are
      // picked up by BashToolGroupBlock's deniedToolIds prop.
      return prev.map(m => ({ ...m }));
    });
    for (const id of orphanIds) {
      window.__deniedToolIds.add(id);
    }
  };

  window.codexHistoryPageRenderComplete = refreshLoadedHistoryMessages;

  window.historyLoadComplete = (expectedMessageCountArg, transitionToken) => {
    if (deferSessionTransitionCompletion(transitionToken,
      () => window.historyLoadComplete?.(expectedMessageCountArg, transitionToken))) return;
    if (!releaseSessionTransition(true, transitionToken)) return;
    const pendingToast = window.__pendingSessionTransitionToast;
    if (pendingToast) {
      window.__pendingSessionTransitionToast = undefined;
      addToast(pendingToast.message, pendingToast.type);
    }
    refreshLoadedHistoryMessages();

    const expectedMessageCount = typeof expectedMessageCountArg === 'number'
      ? expectedMessageCountArg
      : typeof expectedMessageCountArg === 'string' && expectedMessageCountArg.trim().length > 0
        ? Number.parseInt(expectedMessageCountArg, 10)
        : Number.NaN;
    if (Number.isSafeInteger(expectedMessageCount) && expectedMessageCount >= 0) {
      const emptyHistoryNeedsNoSnapshot = expectedMessageCount === 0
        && window.__lastAcceptedMessageCount === undefined;
      if (window.__lastAcceptedMessageCount === expectedMessageCount || emptyHistoryNeedsNoSnapshot) {
        if (emptyHistoryNeedsNoSnapshot) {
          window.__lastAcceptedMessageCount = 0;
        }
        window.__pendingHistoryRefreshMessageCount = undefined;
        requestNativeHistoryRefresh();
      } else {
        window.__pendingHistoryRefreshMessageCount = expectedMessageCount;
      }
    }
  };

  const pendingHistoryLoadComplete = window.__pendingHistoryLoadComplete;
  if (pendingHistoryLoadComplete) {
    window.__pendingHistoryLoadComplete = undefined;
    window.historyLoadComplete(pendingHistoryLoadComplete.expectedMessageCount, pendingHistoryLoadComplete.transitionToken);
  }
}
