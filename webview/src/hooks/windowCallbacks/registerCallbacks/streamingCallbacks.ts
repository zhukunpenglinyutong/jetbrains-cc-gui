/**
 * streamingCallbacks.ts
 *
 * Registers window bridge callbacks for streaming:
 * onStreamStart, onContentDelta, onThinkingDelta, onStreamEnd, onBlockReset, onCompactionBoundary,
 * onStreamingHeartbeat, onPermissionDenied, plus __flushDeferredStreamingRenders
 * (called after a pending structural snapshot is applied to resume delta rendering).
 */

import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { createStreamingAssistantMessage } from '../../useStreamingMessages';
import { countCompactionCutsInTurn } from '../messageSync';
import { registerStreamEnd } from './streamEnd';
import { createStreamReplay } from './streamReplay';
import { createStreamRendering } from './streamRendering';
import { registerStreamStart, streamingBubbleHasContent } from './streamStart';

export { collectUnresolvedToolUseIds } from './streamEndTools';

/**
 * Timeout (ms) for detecting a stalled stream.  If no content/thinking delta
 * arrives for this duration while isStreamingRef is still true, the frontend
 * auto-recovers by forcing the stream-end cleanup.  This guards against the
 * backend onStreamEnd signal being silently dropped by JCEF.
 *
 * Set to 60s to avoid false positives during long tool execution phases
 * (e.g., command execution, file operations) where no content deltas arrive
 * but the backend is still actively processing. The backend heartbeat keeps
 * __lastStreamActivityAt bumped without requiring another message snapshot.
 */
const STREAM_STALL_TIMEOUT_MS = 60_000;
const STREAM_STALL_CHECK_INTERVAL_MS = 5_000;

// ── Stream stall watchdog ──
// Tracks the last time we received any streaming activity (delta or
// updateMessages during streaming).  A periodic check auto-recovers
// if the backend's onStreamEnd signal was silently lost.
// Exposed on window so messageCallbacks can also bump this on updateMessages.
//
// The interval handle is stored on `window` so that if registerStreamingCallbacks
// is called again (e.g., HMR, parent re-render), the previous interval is
// cleared first — preventing multiple watchdogs from running simultaneously.
function createStallWatchdog({ isStreamingRef }: UseWindowCallbacksOptions) {
  const clearStallWatchdog = () => {
    if (window.__stallWatchdogInterval != null) {
      clearInterval(window.__stallWatchdogInterval);
      window.__stallWatchdogInterval = null;
    }
  };
  clearStallWatchdog();
  window.__lastStreamActivityAt = 0;

  const startStallWatchdog = () => {
    clearStallWatchdog();
    window.__lastStreamActivityAt = Date.now();
    window.__stallWatchdogInterval = setInterval(() => {
      if (!isStreamingRef.current) {
        clearStallWatchdog();
        return;
      }
      const elapsed = Date.now() - (window.__lastStreamActivityAt ?? 0);
      if (elapsed >= STREAM_STALL_TIMEOUT_MS) {
        console.warn(
          `[StreamWatchdog] Stream stalled for ${elapsed}ms — forcing stream-end recovery`,
        );
        clearStallWatchdog();
        // Trigger the same cleanup as onStreamEnd
        if (typeof window.onStreamEnd === 'function') {
          window.onStreamEnd();
        }
      }
    }, STREAM_STALL_CHECK_INTERVAL_MS);
  };

  return { clearStallWatchdog, startStallWatchdog };
}

export function registerStreamingCallbacks(
  options: UseWindowCallbacksOptions,
  flushDeferredInterTurnOutput?: () => void,
): () => void {
  const {
    setMessages, streamingContentRef, streamingThinkingRef, isStreamingRef,
    autoExpandedThinkingKeysRef, streamingTurnIdRef, recordStreamingBlockReset,
    lastContentUpdateRef, lastThinkingUpdateRef,
  } = options;
  const { clearStallWatchdog, startStallWatchdog } = createStallWatchdog(options);
  window.__previousTurnSequence = 0;
  const replay = createStreamReplay(options);
  const rendering = createStreamRendering(options, replay);
  const { state, clearReplaySnapshotTimeout } = replay;
  const { resetAssistantSegment } = rendering;

  registerStreamStart(options, replay, rendering, startStallWatchdog);
  window.__flushDeferredStreamingRenders = rendering.flushDeferredStreamingRenders;
  window.onContentDelta = rendering.onContentDelta;
  window.onThinkingDelta = rendering.onThinkingDelta;
  registerStreamEnd(options, replay, rendering, clearStallWatchdog, flushDeferredInterTurnOutput);

  // Streaming heartbeat — lightweight signal from backend during tool execution
  // phases where no content deltas arrive.  Keeps the stall watchdog alive.
  window.onStreamingHeartbeat = () => {
    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }
  };

  // Permission denied callback — kept as a no-op for backward compatibility.
  //
  // ClaudeChatWindow.interruptDueToPermissionDenial sends onStreamEnd
  // immediately after this callback in the same EDT invokeLater block.
  // The merged end updater checks for interrupted tools after it recovers
  // pending results. A separate update here would scan the earlier list
  // and could deny a tool whose result is about to arrive (Issue #1315).
  window.onPermissionDenied = () => {};

  // Block reset callback — marks the start offset of a new assistant block while
  // keeping cumulative delta buffers intact. The streaming renderer uses these
  // offsets to split consecutive thinking/text blocks before the backend snapshot
  // reaches the webview.
  window.onBlockReset = () => {
    if (!isStreamingRef.current) {
      // Stream not active, ignore (could be stale signal after stream ended)
      return;
    }
    recordStreamingBlockReset?.();
    // Block resets keep the same row and its pending render, even if the next block is a tool.
    lastContentUpdateRef.current = 0;
    lastThinkingUpdateRef.current = 0;
    // Clear auto-expanded thinking keys for the new turn
    autoExpandedThinkingKeysRef.current.clear();
  };

  window.onCompactionBoundary = () => {
    if (window.__sessionTransitioning || !isStreamingRef.current) return;
    // An already queued replay belongs to the old buffers, even if its timer
    // would otherwise fire after the next segment's first delta or stop.
    window.__flushPendingUpdateMessages?.();
    const currentTurnId = streamingTurnIdRef.current;
    const currentSegmentIndex = ++state.segmentIndex;
    const patchSegment = options.captureStreamingAssistantPatch?.();
    // The replay may have seeded buffers without mounting an assistant yet.
    // Only its original sequence may use this patch, even after another cut.
    const pendingReplay = options.replaySnapshotStateRef;
    const closingReplay = pendingReplay && typeof pendingReplay.current === 'string';
    if (closingReplay && state.activeReplaySequence != null && patchSegment) {
      pendingReplay.current = {
        sequence: state.activeReplaySequence, turnId: currentTurnId, closed: true, patchAssistant: patchSegment,
      };
    }
    const buffered = patchSegment && (streamingContentRef.current || streamingThinkingRef.current)
      ? createStreamingAssistantMessage() : undefined;
    setMessages((prev) => {
      const target = findStreamingAssistantIndex(prev);
      // A second boundary can beat the first render of the continuation, and
      // the first boundary can beat segment 0's transition. Skip the fallback
      // only when a snapshot already committed this cut for the turn.
      const live = target >= 0 && prev[target]?.__turnId === currentTurnId ? prev[target] : undefined;
      const shouldCreateBuffered = closingReplay || countCompactionCutsInTurn(prev, currentTurnId) < currentSegmentIndex;
      const existing = live ?? (shouldCreateBuffered ? buffered : undefined);
      if (!existing) return prev;
      const patched = patchSegment ? patchSegment(existing) : existing;
      if (!streamingBubbleHasContent(patched)) {
        return live ? prev.filter((_, index) => index !== target) : prev;
      }
      const next = [...prev];
      next[live ? target : next.length] = { ...patched, __turnId: currentTurnId, isStreaming: false, __compactClosed: true };
      return next;
    });
    resetAssistantSegment();
  };

  return clearReplaySnapshotTimeout;
}
