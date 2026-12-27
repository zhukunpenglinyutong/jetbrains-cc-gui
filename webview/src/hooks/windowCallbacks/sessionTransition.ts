/**
 * sessionTransition.ts
 *
 * Helpers for session transition guard management and transient UI state reset.
 * These functions encapsulate the logic that coordinates the React state setters
 * and streaming refs when a new session is initiated.
 */

import type { MutableRefObject } from 'react';
import type { ReplaySnapshotState } from '../useStreamingMessages';
import type { StartupHistoryLoadState } from '../../types/startupHistory';
import { forceWebviewRepaint } from '../../utils/forceWebviewRepaint';
import { resetClaudeBackgroundTasks } from '../../utils/claudeBackgroundTasks';
import { clearPendingStreamStart } from '../../utils/streamLifecycle';
import { setClaudeFollowUpSession } from '../useClaudeFollowUpActivity';
import { closeSideQuestion } from '../../utils/sideQuestionStore';
import { finishSessionTransition, isCurrentSessionTransitionCallback, isSessionTransitionPreparing } from '../../utils/sessionTransitionState';

export interface ResetTransientUiStateOptions {
  clearToasts: () => void;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setLoadingStartTime: React.Dispatch<React.SetStateAction<number | null>>;
  setIsThinking: React.Dispatch<React.SetStateAction<boolean>>;
  setStreamingActive: React.Dispatch<React.SetStateAction<boolean>>;

  // Streaming refs
  isStreamingRef: MutableRefObject<boolean>;
  streamingMessageIndexRef: MutableRefObject<number>;
  streamingContentRef: MutableRefObject<string>;
  streamingThinkingRef: MutableRefObject<string>;
  clearStreamingBlockResets?: () => void;
  replaySnapshotStateRef?: MutableRefObject<ReplaySnapshotState>;
  autoExpandedThinkingKeysRef: MutableRefObject<Set<string>>;
  contentUpdateTimeoutRef: MutableRefObject<number | null>;
  thinkingUpdateTimeoutRef: MutableRefObject<number | null>;

  // Turn tracking ref (for streaming assistant isolation)
  streamingTurnIdRef: MutableRefObject<number>;

  /**
   * Discards messages still waiting in the send queue. Every session-reset
   * path funnels through this reset (beginSessionTransition AND the
   * Java-driven clearMessages callback), so queueing the cleanup here keeps
   * queued messages from firing into a freshly cleared/replaced session.
   */
  clearQueuedMessages?: () => void;

  /**
   * Drops the restored-history banner. Java retires the restore on every
   * session swap, so its state never belongs to the session that follows.
   */
  setStartupHistoryLoadState?: (state: StartupHistoryLoadState | null) => void;

  /**
   * Releases steer attempts (timers and recovery copies) of the session being
   * left. Only the accepted transition path reaches this reset, so a failed
   * swap keeps its attempts for the session that is still on screen.
   */
  resetSteerState?: () => void;

  /**
   * Clear the live steer capability on session/provider switch. A `steer:true`
   * from the previous session must not render a button in the new one before
   * the daemon has advertised support for it.
   */
  resetSteerCapabilities?: () => void;
}

/**
 * Clear all transient UI state (streaming refs + React state flags).
 * Called on clearMessages and exposed as window.__resetTransientUiState so
 * useSessionManagement can invoke it synchronously during session transitions.
 */
export const buildResetTransientUiState = (opts: ResetTransientUiStateOptions) => {
  return () => {
    resetClaudeBackgroundTasks();
    setClaudeFollowUpSession(null);
    closeSideQuestion();
    opts.clearToasts();
    opts.setStatus('');
    opts.setLoading(false);
    opts.setLoadingStartTime(null);
    opts.setIsThinking(false);
    opts.setStreamingActive(false);
    // Dropping the queue alongside loading keeps the queue-auto-execute effect
    // (idle && non-empty) from dispatching stale entries into the reset session.
    if (opts.clearQueuedMessages) {
      opts.clearQueuedMessages();
    }
    opts.setStartupHistoryLoadState?.(null);
    // Steer attempts belong to the session being left: their timers must not
    // fire into the next one, and a late receipt must not settle its rows.
    // A failed swap never reaches this reset, so its attempts stay intact.
    opts.resetSteerState?.();
    // Capabilities belong to the session/provider that advertised them: a
    // stale `steer:true` would render a button that the new session rejects.
    opts.resetSteerCapabilities?.();
    // The old send's loading immunity and resync timer end with its transcript.
    clearPendingStreamStart();
    opts.isStreamingRef.current = false;
    opts.streamingMessageIndexRef.current = -1;
    opts.streamingContentRef.current = '';
    opts.streamingThinkingRef.current = '';
    opts.clearStreamingBlockResets?.();
    if (opts.replaySnapshotStateRef) opts.replaySnapshotStateRef.current = null;
    opts.autoExpandedThinkingKeysRef.current.clear();
    // Reset active turn ID to prevent stale streaming assistant recovery.
    // NOTE: turnIdCounterRef is intentionally NOT reset — it must stay monotonically
    // increasing across sessions so that stale messages from an old session can never
    // collide with a new session's turn IDs (and React keys like "turn-N" stay unique).
    opts.streamingTurnIdRef.current = -1;
    window.__resetActiveInterTurnId?.();
    // Clear stream-end idempotency guard to avoid stale state across sessions.
    window.__streamEndProcessedTurnId = undefined;
    window.__tabCompletion = undefined;
    if (opts.contentUpdateTimeoutRef.current != null) {
      clearTimeout(opts.contentUpdateTimeoutRef.current);
      opts.contentUpdateTimeoutRef.current = null;
    }
    if (opts.thinkingUpdateTimeoutRef.current != null) {
      clearTimeout(opts.thinkingUpdateTimeoutRef.current);
      opts.thinkingUpdateTimeoutRef.current = null;
    }
    // Cancel any updateMessages deferred during the outgoing session's streaming.
    // beginSessionTransition reaches this via window.__resetTransientUiState
    // (not clearMessages, which cancels them itself), so without this a buffered
    // frame would later fire its deferred processUpdateMessages — with
    // isStreamingRef already cleared here — and resurrect the cleared messages.
    if (typeof window.__cancelPendingUpdateMessages === 'function') {
      window.__cancelPendingUpdateMessages();
    }
    // Clear JCEF native-rendering ghosting left by the outgoing session's overlays
    // and input-box content after the transition unmounts/reflows them.
    forceWebviewRepaint('session-transition');
  };
};

/**
 * Release the session transition guard flags set by beginSessionTransition
 * (useSessionManagement). Flushes any history snapshot that arrived while the
 * guard was active so updateMessages racing the transition is not lost.
 */
export const releaseSessionTransition = (accepted = true, token?: string): boolean => {
  if (!isCurrentSessionTransitionCallback(token) || accepted && isSessionTransitionPreparing()) return false;
  if (window.__sessionTransitioning) {
    window.__sessionTransitioning = false;
  }
  window.__sessionTransitionToken = null;
  finishSessionTransition();
  if (typeof window.__flushDeferredTransitionUpdateMessages === 'function') {
    window.__flushDeferredTransitionUpdateMessages();
  }
  return true;
};

/** Drop a deferred transition snapshot (new transition / clearMessages). */
export const clearDeferredTransitionUpdateMessages = (): void => {
  window.__deferredTransitionUpdateMessages = null;
};
