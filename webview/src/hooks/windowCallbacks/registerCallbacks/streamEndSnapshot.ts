import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, ClaudeRawMessage } from '../../../types';
import { getStreamingTurnRole, isCompactionRow } from '../../../utils/turnScope';
import { createStreamingAssistantMessage } from '../../useStreamingMessages';
import { chooseEndedStreamingContent } from '../messageSync';
import type { StreamRendering } from './streamRendering';
import type { StreamReplay } from './streamReplay';

export function acceptFinalSequence(sequence?: number | null) {
  // Manual stop has no sequence and the watchdog fallback sends -1.
  if (sequence == null || sequence < 0) return;
  window.__minAcceptedUpdateSequence = Math.max(window.__minAcceptedUpdateSequence ?? 0, sequence);
}

/** Recover the last turn's assistant and completed tools. Flush separate compaction rows before cancelling the batch. */
function readPendingSnapshot(messages: readonly ClaudeMessage[], provider: string) {
  let assistant: ClaudeMessage | undefined;
  const toolResults: Array<{ content: string; raw: ClaudeRawMessage }> = [];
  let hasCompaction = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    const role = getStreamingTurnRole(message);
    if (role === 'assistant') assistant = message;
    if (role === 'user' || (provider === 'claude' && isCompactionRow(message))) assistant = undefined;

    // A tool result belongs to the current turn even though its role is user.
    if (message.type === 'user' && typeof message.content === 'string' && message.content.trim() === '[tool_result]') {
      if (message.raw != null && typeof message.raw === 'object') {
        toolResults.push({ content: '[tool_result]', raw: message.raw });
      }
      continue;
    }

    if (provider === 'claude' || provider === 'gemini') {
      // Only native Gemini checkpoints need their own row flushed before the batch is cancelled.
      const raw = typeof message.raw === 'object' ? message.raw : undefined;
      const compactRow = provider === 'claude'
        ? isCompactionRow(message)
        : raw?.isCompactSummary && (raw.summarizeMetadata as { native?: boolean } | undefined)?.native === true;
      if (compactRow) {
        hasCompaction = true;
      } else if (role === 'user') {
        hasCompaction = false;
      }
    }
  }

  // A tool-only assistant may carry its entire payload in raw.
  const raw = assistant?.raw;
  return {
    assistant,
    content: typeof assistant?.content === 'string' ? assistant.content : '',
    raw: raw != null && (typeof raw === 'object' || typeof raw === 'string') ? raw : undefined,
    toolResults,
    hasCompaction,
  };
}

function consumePendingSnapshot(options: UseWindowCallbacksOptions) {
  // Recover the final assistant and completed tools before cancelling the queued batch.
  let pending: ReturnType<typeof readPendingSnapshot> | undefined;
  if (typeof window.__pendingUpdateJson === 'string' && window.__pendingUpdateJson.length > 0) {
    try {
      const parsed = JSON.parse(window.__pendingUpdateJson) as ClaudeMessage[];
      // Stop can consume this snapshot before its timer commits the sequence.
      if (Array.isArray(parsed)) acceptFinalSequence(window.__pendingUpdateSequence);
      pending = readPendingSnapshot(parsed, options.currentProviderRef.current);
    } catch (error) {
      // __pendingUpdateJson is produced internally by the bridge; a parse failure
      // indicates an upstream contract violation worth surfacing for diagnosis.
      console.warn('[Frontend] Failed to parse __pendingUpdateJson on stream end:', error);
    }
  }

  if (pending?.hasCompaction) {
    // Keep the compact rows in transcript order before cancelling the batch.
    // The assistant and tool-result extraction above cannot recover them.
    window.__flushPendingUpdateMessages?.();
  }
  if (typeof window.__cancelPendingUpdateMessages === 'function') {
    window.__cancelPendingUpdateMessages();
  }
  return pending;
}

function snapshotTurnTime() {
  // Snapshot turn start time BEFORE entering the updater
  const turnStartedAt = window.__turnStartedAt;
  window.__turnStartedAt = undefined;
  // Read the clock once before scheduling the update. A deferred render or
  // a StrictMode replay must use the same end time for duration and results.
  const streamEndedAt = Date.now();
  const durationMs = (typeof turnStartedAt === 'number' && turnStartedAt > 0)
    ? streamEndedAt - turnStartedAt
    : undefined;
  const toolResultTimestamp = new Date(streamEndedAt).toISOString();
  return { durationMs, toolResultTimestamp };
}

// Read the registered refs once. Replay callbacks and the current provider
// are resolved from options at dispatch time.
export function createStreamEndContext(
  options: UseWindowCallbacksOptions,
  replay: StreamReplay,
  rendering: StreamRendering,
) {
  const {
    streamingContentRef, streamingThinkingRef, streamingMessageIndexRef, streamingTurnIdRef,
    autoExpandedThinkingKeysRef, isStreamingRef, patchAssistantForStreaming,
  } = options;
  return {
    options, replay, rendering,
    streamingContentRef, streamingThinkingRef, streamingMessageIndexRef, streamingTurnIdRef,
    autoExpandedThinkingKeysRef, isStreamingRef, patchAssistantForStreaming,
  };
}

type StreamEndContext = ReturnType<typeof createStreamEndContext>;

export function captureReplay(ctx: StreamEndContext, currentTurnId: number) {
  const {
    options, streamingContentRef, streamingThinkingRef, streamingMessageIndexRef, patchAssistantForStreaming,
  } = ctx;
  const { state } = ctx.replay;
  const nativeProvider = options.currentProviderRef.current === 'codex';
  const replaySnapshotPending = options.replaySnapshotStateRef?.current != null;
  const endedAfterCompaction = state.segmentIndex > 0;
  // Reconcile compacted snapshots by row before extracting an answer. A
  // delayed snapshot may still end at the previous segment of this turn.
  // Native snapshots and the first replay also require the full transcript.
  if (nativeProvider || endedAfterCompaction || replaySnapshotPending || state.replay?.turnId === currentTurnId) {
    window.__flushPendingUpdateMessages?.();
  }
  const replaySnapshotMissing = options.replaySnapshotStateRef?.current != null;
  const replaySequence = state.activeReplaySequence;
  const isDeltaReplay = replaySequence != null && !nativeProvider;
  const hasReplayDeltas = isDeltaReplay && Boolean(streamingContentRef.current || streamingThinkingRef.current);
  // A replay can settle before any snapshot or render creates its assistant.
  // Capture the fallback now and use it only if the final updater needs a row.
  const recoveredReplayAssistant = hasReplayDeltas && (replaySnapshotMissing || streamingMessageIndexRef.current < 0)
    ? patchAssistantForStreaming({ ...createStreamingAssistantMessage(), __turnId: currentTurnId })
    : null;
  // Stop can beat a scheduled render on both live and replayed streams.
  // Capture the block offsets before clearing the refs used by React.
  const patchEndedAssistant = !nativeProvider && (streamingContentRef.current || streamingThinkingRef.current)
    ? options.captureStreamingAssistantPatch?.()
    : undefined;
  return {
    nativeProvider, endedAfterCompaction, replaySnapshotMissing, replaySequence,
    hasReplayDeltas, recoveredReplayAssistant, patchEndedAssistant,
  };
}

export function captureFinal(ctx: StreamEndContext, captured: ReturnType<typeof captureReplay>) {
  const {
    options, autoExpandedThinkingKeysRef, streamingTurnIdRef, streamingMessageIndexRef, streamingContentRef,
  } = ctx;
  const { state } = ctx.replay;
  const pending = consumePendingSnapshot(options);

  // Clear pending timer callbacks — their content is already in streamingContentRef
  ctx.rendering.resetStreamingRenderTimers();

  // Snapshot keys that need collapsing before releasing the live refs.
  const keysToCollapse = new Set(autoExpandedThinkingKeysRef.current);
  const { durationMs, toolResultTimestamp } = snapshotTurnTime();

  // Snapshot streaming state BEFORE clearing refs - used for post-stream merge guard
  const endedStreamingTurnId = streamingTurnIdRef.current;
  const replayBeforeRender = state.replay?.turnId === endedStreamingTurnId ? state.replay : undefined;
  state.replay = undefined;
  window.__seedStreamingReplay = undefined;
  const endedStreamingMessageIndex = streamingMessageIndexRef.current;

  // Initialize denied tool ids set if not exists
  if (!window.__deniedToolIds) {
    window.__deniedToolIds = new Set<string>();
  }
  // The delta buffer wins when it is ahead of, or unrelated to, the snapshot:
  // a stale coalescer push must not chop a newer suffix. When the snapshot
  // is that same buffer plus a tail the webview never applied, keep the tail.
  const endedStreamingContent = chooseEndedStreamingContent(
    streamingContentRef.current,
    pending?.content,
  );
  return {
    ...captured,
    keysToCollapse, durationMs, toolResultTimestamp,
    endedStreamingTurnId, endedStreamingMessageIndex, replayBeforeRender, endedStreamingContent,
    endedBackendRaw: pending?.raw,
    backendSnapshotAssistant: pending?.assistant,
    pendingContent: pending?.content,
    pendingToolResultMsgs: pending?.toolResults ?? [],
    hasCompaction: pending?.hasCompaction,
  };
}

export type StreamEndSnapshot = Readonly<ReturnType<typeof captureFinal>>;

export function releaseStreamRefs(
  ctx: StreamEndContext,
  end: StreamEndSnapshot,
  parsedSequence: number | null,
) {
  const { options, isStreamingRef, streamingTurnIdRef } = ctx;
  const {
    endedStreamingTurnId, replaySnapshotMissing, patchEndedAssistant, hasReplayDeltas, replaySequence, durationMs,
  } = end;
  // Release live refs before scheduling the message update. Clearing them
  // inside a React updater left a window where a timer or a delayed JCEF
  // updateMessages callback could still modify the previous assistant.
  // An updater could also run after the next turn had taken over these refs.
  //
  // The updater uses the captured patch, contents, identity and timestamps.
  // Synchronously retire the streaming flag and reset the segment together
  // so future bridge callbacks can't see an inactive stream with a stale index.
  isStreamingRef.current = false;

  // The next turn owns any index, content and thinking written after this reset.
  ctx.rendering.resetAssistantSegment();
  const pendingReplay = options.replaySnapshotStateRef?.current;
  // A late baseline still belongs to the closed segment. The final updater
  // below owns the continuation and its duration.
  const waitingForClosedSegment = pendingReplay && typeof pendingReplay === 'object' && pendingReplay.closed
    && (parsedSequence == null || parsedSequence < 0 || parsedSequence === pendingReplay.sequence);
  if (options.replaySnapshotStateRef && !waitingForClosedSegment) {
    // The replay snapshot may still contain only the baseline. Reapply the
    // captured suffix when it eventually supplies the transcript structure.
    options.replaySnapshotStateRef.current = replaySnapshotMissing && patchEndedAssistant
      && hasReplayDeltas && replaySequence != null
      ? {
        turnId: endedStreamingTurnId,
        sequence: parsedSequence != null && parsedSequence >= 0 ? parsedSequence : replaySequence,
        durationMs,
        patchAssistant: patchEndedAssistant,
      }
      : null;
  }
  ctx.replay.clearReplaySnapshotTimeout();
  streamingTurnIdRef.current = -1;

  // Mark that streaming just ended - used by mergeConsecutiveAssistantMessages to
  // distinguish recently-ended streaming messages from true history messages.
  window.__lastStreamEndedTurnId = endedStreamingTurnId;
  window.__lastStreamEndedAt = Date.now();
}
