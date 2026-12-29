import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { clearPendingStreamStart } from '../../../utils/streamLifecycle';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { parseSequence } from '../parseSequence';
import type { StreamRendering } from './streamRendering';
import type { StreamReplay } from './streamReplay';

/**
 * Whether a streaming assistant bubble has any renderable content yet.
 * An empty bubble (no text, no raw blocks) is an unfilled placeholder that can
 * be safely reused for a new turn instead of being left behind as a ghost.
 */
export function streamingBubbleHasContent(message: ClaudeMessage): boolean {
  if (typeof message.content === 'string' && message.content.trim().length > 0) {
    return true;
  }
  const raw = message.raw;
  if (raw && typeof raw === 'object') {
    const content = (raw as { message?: { content?: unknown }; content?: unknown }).message?.content
      ?? (raw as { content?: unknown }).content;
    if (Array.isArray(content) && content.length > 0) return true;
  }
  return false;
}

function clearPreviousTurn() {
  // Clear any stale pending updateMessages from previous turn.
  // This prevents onStreamEnd from using outdated snapshot data.
  if (typeof window.__cancelPendingUpdateMessages === 'function') {
    window.__cancelPendingUpdateMessages();
  }
  // Explicit null in case the timer already executed (clearing
  // __pendingUpdateTimer) but __pendingUpdateJson was not yet cleared by its
  // callback.
  window.__pendingUpdateJson = null;
  // Clear the previous stream-ended marker when a new turn starts
  window.__lastStreamEndedTurnId = undefined;
  window.__lastStreamEndedAt = undefined;
  // Clear idempotency guard for the new turn
  window.__streamEndProcessedTurnId = undefined;
}

type RecordIndex = (index: number) => void;

function openStreamBubble(
  prev: ClaudeMessage[],
  currentTurnId: number,
  isReplayStart: boolean,
  replay: StreamReplay,
  recordIndex: RecordIndex,
): ClaudeMessage[] {
  const { state, resumeReplay } = replay;
  const last = prev[prev.length - 1];
  if (isReplayStart && last?.type === 'assistant') {
    if (state.replay?.prefixLength !== undefined) resumeReplay(last, currentTurnId);
    recordIndex(prev.length - 1);
    const updated = [...prev];
    updated[prev.length - 1] = {
      ...updated[prev.length - 1],
      isStreaming: true,
      __turnId: currentTurnId,
    };
    return updated;
  }

  // If the last streaming assistant belongs to an OLDER turn, its onStreamEnd
  // was likely dropped (e.g., JCEF async chain breakage). Handle it so new
  // deltas land on a fresh bubble rather than appending to the previous
  // turn's message. This must stay BELOW the replay branch: a replay start
  // reuses the last assistant bubble, and finalizing it here instead would
  // strand the replayed turn's earlier content in a duplicate bubble.
  const olderTurn = last?.type === 'assistant' && last.isStreaming && typeof last.__turnId === 'number'
    && last.__turnId > 0 && last.__turnId < currentTurnId;
  if (olderTurn && !streamingBubbleHasContent(last)) {
    // An EMPTY older streaming bubble is an unfilled placeholder — a
    // duplicate/redundant STREAM_START, or a start that produced no deltas
    // before the next one. Reuse it for this turn instead of finalizing it
    // and appending a second bubble, which would leave a blank ghost behind
    // (and, once the real content lands, read as a duplicated response).
    const reused = [...prev];
    reused[prev.length - 1] = {
      ...last,
      content: '',
      isStreaming: true,
      timestamp: new Date().toISOString(),
      __turnId: currentTurnId,
    };
    recordIndex(prev.length - 1);
    return reused;
  }

  const next = [...prev];
  if (olderTurn) {
    // A non-empty older bubble carries real content from a turn whose
    // stream-end was lost — finalize it and open a fresh bubble.
    next[prev.length - 1] = { ...last, isStreaming: false };
  }
  recordIndex(next.length);
  next.push({
    type: 'assistant',
    content: '',
    isStreaming: true,
    timestamp: new Date().toISOString(),
    __turnId: currentTurnId,
  });
  return next;
}

function reuseReplayBubble(
  prev: ClaudeMessage[],
  currentTurnId: number,
  previousTurnId: number | undefined,
  matchesReplay: (message: ClaudeMessage) => boolean,
  recordIndex: RecordIndex,
): ClaudeMessage[] {
  const assistantIndex = previousTurnId != null && previousTurnId > 0 ? findStreamingAssistantIndex(prev) : -1;
  return prev.map((message, index) => {
    if (message.type !== 'assistant') return message;
    if (index === assistantIndex && matchesReplay(message)) {
      recordIndex(index);
      return { ...message, __turnId: currentTurnId, isStreaming: true };
    }
    return message.isStreaming ? { ...message, isStreaming: false } : message;
  });
}

export function registerStreamStart(
  options: UseWindowCallbacksOptions,
  replay: StreamReplay,
  rendering: StreamRendering,
  startStallWatchdog: () => void,
) {
  const {
    setMessages, setStreamingActive, isStreamingRef, streamingTurnIdRef, streamingMessageIndexRef,
    streamingContentRef, streamingThinkingRef, turnIdCounterRef,
  } = options;
  const { state, prepareReplaySnapshot, readReplayPrefix, resumeReplay } = replay;

  window.onStreamStart = (mode, replayBaseline, replaySequence, streamId) => {
    if (window.__sessionTransitioning) return;
    // The dispatched turn now owns the loading state — late cleanup echoes
    // from a previously interrupted turn must no longer be suppressed.
    clearPendingStreamStart();
    const isReplayStart = mode === 'replay' || mode === true;
    const sameStream = streamId && state.activeStreamId ? streamId === state.activeStreamId : undefined;
    // The local watchdog can finish a bubble while its Java stream is still running.
    const previousTurnId = isStreamingRef.current ? streamingTurnIdRef.current
      : sameStream ? window.__streamEndProcessedTurnId : undefined;
    const previousContent = streamingContentRef.current;
    const previousThinking = streamingThinkingRef.current;
    state.activeStreamId = streamId;
    if (!isReplayStart) {
      state.closedThroughSequence = Math.max(state.closedThroughSequence, window.__minAcceptedUpdateSequence ?? 0);
      window.__previousTurnSequence = state.closedThroughSequence;
    }
    clearPreviousTurn();
    // A replay or a missing end can leave a timer bound to the previous buffers.
    rendering.resetAssistantSegment();
    const firstReplaySequence = isReplayStart ? parseSequence(replaySequence) : null;
    const replaySnapshotPending = prepareReplaySnapshot(
      firstReplaySequence, replayBaseline, rendering.scheduleContentRender,
    );
    const baselineContent = streamingContentRef.current;
    const baselineThinking = streamingThinkingRef.current;
    // Older hosts have no stream ID. A matching, nonempty prefix can still
    // identify an active reply, including one rendered entirely from a snapshot.
    const matchesPrefix = (content: string, thinking: string) => Boolean(content || thinking)
      && baselineContent.startsWith(content) && baselineThinking.startsWith(thinking);
    const continuesTurn = sameStream ?? (previousContent || previousThinking
      ? matchesPrefix(previousContent, previousThinking) : undefined);
    if (!isReplayStart || !isStreamingRef.current || (replaySnapshotPending && continuesTurn === false) || !window.__turnStartedAt) {
      window.__turnStartedAt = Date.now();
    }
    isStreamingRef.current = true;
    startStallWatchdog();
    setStreamingActive(true);

    window.__resetActiveInterTurnId?.();
    turnIdCounterRef.current += 1;
    const currentTurnId = turnIdCounterRef.current;
    streamingTurnIdRef.current = currentTurnId;
    state.segmentIndex = 0;
    const length = Number(replayBaseline);
    state.replay = isReplayStart && !replaySnapshotPending && options.currentProviderRef.current !== 'codex'
      ? { turnId: currentTurnId, prefixLength: Number.isSafeInteger(length) && length >= 0 ? length : undefined }
      : undefined;
    window.__seedStreamingReplay = state.replay ? (snapshot) => {
      const last = snapshot.at(-1);
      if (streamingTurnIdRef.current !== currentTurnId || last?.type !== 'assistant') return;
      // Stamp the freshly parsed row before React can defer this update past
      // onStreamEnd. The finalizer can then find it even after the refs reset.
      snapshot[snapshot.length - 1] = { ...last, __turnId: currentTurnId };
      resumeReplay(last, currentTurnId);
    } : undefined;

    // React can defer the start updater until after stop. The finalizer
    // still needs the original turn stamp, but the live index has moved on.
    const recordIndex = (index: number) => {
      if (streamingTurnIdRef.current === currentTurnId) streamingMessageIndexRef.current = index;
    };
    if (replaySnapshotPending) {
      const matchesReplay = (message: ClaudeMessage) => {
        if (message.__turnId !== previousTurnId) return false;
        if (continuesTurn != null) return continuesTurn;
        // A legacy start can leave a placeholder before the first delta.
        if (!streamingBubbleHasContent(message)) return true;
        const { content, thinking } = readReplayPrefix(message);
        return matchesPrefix(content, thinking);
      };
      setMessages(prev => reuseReplayBubble(prev, currentTurnId, previousTurnId, matchesReplay, recordIndex));
      return;
    }
    setMessages(prev => openStreamBubble(prev, currentTurnId, isReplayStart, replay, recordIndex));
  };
}
