import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { sendBridgeEvent } from '../../../utils/bridge';
import {
  clearPendingStreamStart,
  isPendingStreamStartActive,
  scheduleLoadingResyncAfterImmunity,
} from '../../../utils/streamLifecycle';
import { isSessionTransitionPreparing } from '../../../utils/sessionTransitionState';
import { parseSequence } from '../parseSequence';
import { getStreamEndHandlingMode } from '../messageSync';
import { mergeEndedMessages } from './streamEndMessages';
import {
  acceptFinalSequence,
  captureFinal,
  captureReplay,
  createStreamEndContext,
  releaseStreamRefs,
} from './streamEndSnapshot';
import { finalizeUnresolvedToolUses } from './streamEndTools';
import type { StreamRendering } from './streamRendering';
import type { StreamReplay } from './streamReplay';

function createEndGuard(options: UseWindowCallbacksOptions, state: StreamReplay['state']) {
  const { isStreamingRef, streamingTurnIdRef } = options;
  return (sequence?: string | number, streamId?: string) => {
    // Before cleanup is accepted the old conversation still owns its stream.
    // Its observed terminal must remain valid if the attempted swap fails.
    if (window.__sessionTransitioning && !isSessionTransitionPreparing()) return;
    // An old flush or fallback may reach the page after another stream starts.
    // Check ownership before moving any sequence barrier or touching the live snapshot.
    if (streamId && state.activeStreamId && streamId !== state.activeStreamId
        && (isStreamingRef.current || streamingTurnIdRef.current > 0)) return;
    const parsedSequence = parseSequence(sequence);
    // An older, in-flight terminal event cannot end the replay that superseded it.
    if (state.activeReplaySequence != null && parsedSequence != null && parsedSequence >= 0
        && parsedSequence < state.activeReplaySequence) return;
    if (parsedSequence != null && parsedSequence > 0) {
      if (parsedSequence <= state.closedThroughSequence) return;
      state.closedThroughSequence = parsedSequence;
    }

    // The row guard only applies while the positive turn ID is still live.
    // An unsequenced stop may still need provider cleanup after the refs clear.
    const currentTurnId = streamingTurnIdRef.current;
    const handlingMode = getStreamEndHandlingMode(
      options.currentProviderRef.current,
      isStreamingRef.current,
      currentTurnId,
    );
    if (currentTurnId > 0 && window.__streamEndProcessedTurnId === currentTurnId) {
      return;
    }
    return { currentTurnId, parsedSequence, handlingMode };
  };
}

/** Deduplicate only the notification. Late snapshots still need minimal cleanup. */
function notifyTabCompletion(
  mode: 'full' | 'minimal',
  parsedSequence: number | null,
  streamId?: string,
  activeStreamId?: string,
) {
  const sequence = Math.max(0, parsedSequence ?? 0);
  if (mode === 'minimal') {
    const previous = window.__tabCompletion;
    // A tagged echo cannot claim the next request while it is booting.
    const closedStream = streamId && streamId === activeStreamId;
    // A startup failure can follow a stopped stream even when the queue
    // coalesced loading=true. Legacy hosts may send only numbered replies.
    const startup = previous?.streamed && streamId === '0';
    const newer = previous && previous.sequence > 0 && sequence > previous.sequence;
    if (closedStream || (previous && !startup && !newer)) {
      // Stop can precede the numbered final snapshot. Record its sequence so
      // the next independently numbered reply can still announce completion.
      if (previous?.sequence === 0 && sequence > 0 && (!closedStream || previous.streamed)) {
        previous.sequence = sequence;
      }
      return;
    }
  }
  window.__tabCompletion = { sequence, streamed: mode === 'full' };
  sendBridgeEvent('tab_status_changed', JSON.stringify({ status: 'completed' }));
}

function settleSteers(options: UseWindowCallbacksOptions) {
  options.steerCallbacksRef?.current?.settleUnsettledAtStreamEnd();
  if (options.currentProviderRef.current === 'codex') options.resetSteerCapabilities?.();
}

function finishWithoutStream(
  options: UseWindowCallbacksOptions,
  setMessages: UseWindowCallbacksOptions['setMessages'],
  flushDeferredInterTurnOutput?: () => void,
) {
  // No active stream to finalize (refs already cleared by a prior
  // onStreamEnd, OR the turn never streamed — a non-streaming turn or one
  // that failed before [STREAM_START]). Either way, still mark any dangling
  // tool_use as denied: on an errored/aborted turn the tool_result never
  // arrives, and without this the last tool card spins forever. Idempotent
  // (a no-op when everything is already resolved or already denied).
  finalizeUnresolvedToolUses(setMessages);
  // A turn that never streamed still ended: steers it never confirmed must
  // stop waiting for a receipt (R1-1). Settlement is delivered, not requeue.
  // While a freshly dispatched turn is still booting this end belongs to an
  // older turn, so its attempts stay pending.
  if (!(isPendingStreamStartActive() && !isSessionTransitionPreparing())) settleSteers(options);
  flushDeferredInterTurnOutput?.();
}

function collapseThinking(
  setExpandedThinking: UseWindowCallbacksOptions['setExpandedThinking'],
  keysToCollapse: ReadonlySet<string>,
) {
  // Collapse auto-expanded thinking blocks using the pre-clear snapshot
  if (setExpandedThinking && keysToCollapse.size > 0) {
    setExpandedThinking((prev) => {
      const next = { ...prev };
      keysToCollapse.forEach((key) => {
        next[key] = false;
      });
      return next;
    });
  }
}

export function registerStreamEnd(
  options: UseWindowCallbacksOptions,
  replay: StreamReplay,
  rendering: StreamRendering,
  clearStallWatchdog: () => void,
  flushDeferredInterTurnOutput?: () => void,
) {
  const {
    setMessages, setStreamingActive, setLoading, setLoadingStartTime,
    setIsThinking, setExpandedThinking, findLastAssistantIndex,
  } = options;
  window.__tabCompletion = undefined;
  const acceptTerminal = createEndGuard(options, replay.state);
  const ctx = createStreamEndContext(options, replay, rendering);

  const resetLoading = () => {
    setLoading(false);
    setLoadingStartTime(null);
    setIsThinking(false);
  };

  const finishMinimal = (currentTurnId: number, suppressLoadingReset: boolean) => {
    if (typeof window.__cancelPendingUpdateMessages === 'function') {
      window.__cancelPendingUpdateMessages();
    }
    flushDeferredInterTurnOutput?.();
    if (!suppressLoadingReset) {
      // This branch resets the loading state, so the pending-stream-start
      // marker has served its purpose.
      clearPendingStreamStart();
      setStreamingActive(false);
      resetLoading();
    }
    window.__streamEndProcessedTurnId = currentTurnId > 0 ? currentTurnId : undefined;
  };

  window.onStreamEnd = (sequence, streamId) => {
    const terminal = acceptTerminal(sequence, streamId);
    if (!terminal) return;
    const { currentTurnId, parsedSequence, handlingMode } = terminal;
    if (handlingMode === 'skip') {
      finishWithoutStream(options, setMessages, flushDeferredInterTurnOutput);
      return;
    }

    // A dispatched turn that has not streamed yet owns the loading state; an
    // onStreamEnd arriving within that window belongs to an older (e.g.
    // interrupted) turn — its loading reset would tear the new turn's state
    // down and re-arm the message-queue drain mid-boot (repeat sends).
    // Finalize the old turn's bubble below, but keep the marker and the
    // loading state; the dispatched turn's own stream end will reset both.
    const suppressLoadingReset = isPendingStreamStartActive() && !isSessionTransitionPreparing();
    if (suppressLoadingReset) scheduleLoadingResyncAfterImmunity();

    clearStallWatchdog();
    const captured = captureReplay(ctx, currentTurnId);
    acceptFinalSequence(parsedSequence);
    notifyTabCompletion(handlingMode, parsedSequence, streamId, replay.state.activeStreamId);

    if (handlingMode === 'minimal') {
      finishMinimal(currentTurnId, suppressLoadingReset);
      return;
    }

    const end = captureFinal(ctx, captured);
    releaseStreamRefs(ctx, end, parsedSequence);
    setMessages(prev => mergeEndedMessages(prev, end, findLastAssistantIndex));

    collapseThinking(setExpandedThinking, end.keysToCollapse);

    // Queue the UI flag after the message update. The live ref was already
    // cleared synchronously, even if React still has both updates pending.
    setStreamingActive(false);
    flushDeferredInterTurnOutput?.();

    // FIX: onStreamEnd is the authoritative signal that streaming has ended.
    // Reset loading state here to prevent race conditions where showLoading("false")
    // arrives before onStreamEnd and gets ignored by the isStreamingRef guard,
    // while the flush callback's showLoading("false") may be delayed or lost
    // (e.g., due to slow message serialization or multi-hop async chains).
    // Suppressed while a freshly dispatched turn awaits its stream start: the
    // onStreamEnd then belongs to an older turn, whose bubble was finalized
    // above but whose loading reset must not claim the new turn's state.
    if (!suppressLoadingReset) {
      clearPendingStreamStart();
      resetLoading();
    }

    // A steer this turn never confirmed will never get a receipt now: settle it
    // as delivered (never requeue — the CLI may already have read it). The
    // attempt map is session-scoped, so this settles only the turn that ended.
    // A suppressed end belongs to an older turn, whose steers stay pending.
    if (!suppressLoadingReset) settleSteers(options);

    // Mark this turn as processed — idempotency guard for dual-path delivery
    window.__streamEndProcessedTurnId = end.endedStreamingTurnId;
  };
}
