import { getTranscriptIdentity } from '../../../utils/sessionTransitionState';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import type { ClaudeMessage } from '../../../types';
import { isOlderSequence, parseSequence } from '../parseSequence';
import { applyFullSnapshot } from './fullMessageSnapshot';
import { parseMessageSnapshot, type SnapshotContext } from './messageSnapshotContext';
import { applyMessageTail } from './messageTail';

function recordSnapshotTiming(sequence: number | null, start: number) {
  const snapshotMs = Math.round(performance.now() - start);
  if (sequence != null && snapshotMs > (window.__snapshotTiming?.snapshotMs ?? -1)) {
    window.__snapshotTiming = { snapshotSequence: sequence, snapshotMs };
  }
}

function rememberClaudeAssistant(ctx: SnapshotContext, rows: ClaudeMessage[], base: number) {
  if (!ctx.isStreamingRef.current || ctx.options.currentProviderRef.current !== 'claude') {
    ctx.claudeAssistant = null;
    return;
  }
  const index = findStreamingAssistantIndex(rows);
  if (index >= 0) {
    ctx.claudeAssistant = { index: base + index, row: rows[index] };
  } else if (ctx.claudeAssistant && ctx.claudeAssistant.index >= base) {
    ctx.claudeAssistant = null;
  }
}

interface BlockUpdate {
  baseSequence: number;
  index: number;
  blocks: number;
  chars: number;
}

function restoreClaudeAssistant(ctx: SnapshotContext, suffix: ClaudeMessage, update: BlockUpdate) {
  const base = ctx.claudeAssistant;
  if (!base || update.baseSequence !== window.__minAcceptedUpdateSequence || update.index !== base.index
      || suffix?.type !== 'assistant' || suffix.timestamp !== base.row.timestamp) return;
  const before = typeof base.row.raw === 'object' && base.row.raw?.message?.content;
  const raw = typeof suffix.raw === 'object' ? suffix.raw : undefined;
  const added = raw?.message?.content;
  const text = base.row.content ?? '';
  if (!raw || !Array.isArray(before) || !Array.isArray(added) || update.blocks > before.length
      || update.chars > text.length) return;
  const retained = update.blocks === before.length ? before : before.slice(0, update.blocks);
  return {
    index: update.index,
    row: {
      ...suffix,
      content: text.slice(0, update.chars) + (suffix.content ?? ''),
      raw: { ...raw, message: { ...raw.message, content: added.length ? retained.concat(added) : retained } },
    },
  };
}

function resetPendingFields() {
  window.__pendingUpdateTimer = null;
  window.__pendingUpdateJson = null;
  window.__pendingUpdateSequence = null;
}

export function cancelPreviousSnapshotTimer() {
  // During streaming, buffer updateMessages calls and process only the latest
  // one per short (~16ms) timer. Structural snapshots are sparse, but a single
  // snapshot can still be large enough to block the browser while parsing.
  //
  // Stored on `window` so that if registerMessageCallbacks is called again
  // (e.g., HMR, parent re-render), the previous pending timer is cancelled
  // first — preventing stale closures from executing.
  if (window.__pendingUpdateTimer != null) {
    clearTimeout(window.__pendingUpdateTimer);
    resetPendingFields();
  }
}

// Equal sequence corrections are valid within a turn. Once another turn
// starts, even the last snapshot of the old turn can no longer own its UI.
const isStaleUpdate = (sequence: number | null) => sequence != null
  && (sequence < (window.__minAcceptedUpdateSequence ?? 0)
    || (sequence > 0 && sequence <= (window.__previousTurnSequence ?? 0)));

const stashDeferredTransitionUpdate = (json: string, sequence: number | null = null) => {
  if (!json || isStaleUpdate(sequence)) return;
  // A newer snapshot may already be waiting for clear and history completion.
  if (isOlderSequence(sequence, window.__deferredTransitionUpdateMessages?.sequence)) return;
  window.__deferredTransitionUpdateMessages = { json, sequence };
};

function processUpdateMessages(
  ctx: SnapshotContext,
  json: string,
  sequence: number | null = null,
  forceSnapshot = false,
) {
  // Re-check the session-transition guard inside processUpdateMessages so the
  // timer-deferred path (window.updateMessages → setTimeout → processUpdateMessages)
  // cannot resurrect cleared messages when a transition starts between the
  // entry-point check and the deferred fire. This also catches synchronous
  // callers that bypass the entry point — addUserMessage already guards,
  // but processUpdateMessages is the canonical setter and should be
  // self-defending.
  //
  // FIX: Do not silently drop history snapshots. While transitioning, stash
  // the latest payload and apply it when historyLoadComplete / setSessionId
  // releases the guard (Grok full teardown races were losing the transcript).
  if (window.__sessionTransitioning) {
    stashDeferredTransitionUpdate(json, sequence);
    return;
  }
  if (isStaleUpdate(sequence)) return;

  try {
    const start = performance.now();
    const backendMessages = parseMessageSnapshot(json);
    if (!backendMessages) return;
    if (sequence != null) {
      window.__minAcceptedUpdateSequence = sequence;
    }
    window.__messageBaseIndex = 0;
    rememberClaudeAssistant(ctx, backendMessages, 0);
    applyFullSnapshot(ctx, backendMessages, sequence, forceSnapshot);
    recordSnapshotTiming(sequence, start);
    window.__lastAcceptedMessageCount = backendMessages.length;
    ctx.refreshRestoredHistoryIfPending(backendMessages.length);
  } catch (error) {
    console.error('[Frontend] Failed to parse messages:', error);
  }
}

function createPendingSnapshot(ctx: SnapshotContext) {
  let pendingUpdateJson: string | null = null;
  let pendingUpdateTimer: number | null = null;
  let pendingUpdateSequence: number | null = null;

  const clearPendingSnapshot = () => {
    if (pendingUpdateTimer !== null) {
      clearTimeout(pendingUpdateTimer);
    }
    pendingUpdateTimer = null;
    pendingUpdateJson = null;
    pendingUpdateSequence = null;
    resetPendingFields();
  };

  const flushPendingUpdateMessages = (forceSnapshot = true) => {
    const json = pendingUpdateJson;
    const sequence = pendingUpdateSequence;
    clearPendingSnapshot();
    if (json) processUpdateMessages(ctx, json, sequence, forceSnapshot);
    // A tail can flush a boundary-only snapshot before its timer resumes the continuation.
    window.__flushDeferredStreamingRenders?.();
  };

  const queue = (json: string, sequence: number | null) => {
    pendingUpdateJson = json;
    pendingUpdateSequence = sequence;
    window.__pendingUpdateJson = json;
    window.__pendingUpdateSequence = sequence;
    if (pendingUpdateTimer === null) {
      const timerId = setTimeout(() => flushPendingUpdateMessages(false), 16);
      pendingUpdateTimer = timerId as unknown as number;
      window.__pendingUpdateTimer = pendingUpdateTimer;
    }
  };

  return {
    queue,
    flush: flushPendingUpdateMessages,
    clear: () => {
      clearPendingSnapshot();
      ctx.claudeAssistant = null;
    },
    get sequence() { return pendingUpdateSequence; },
  };
}

export type PendingSnapshot = ReturnType<typeof createPendingSnapshot>;

function drainPendingMessages(updateMessages: NonNullable<Window['updateMessages']>) {
  const pendingMessages = window.__pendingUpdateMessages;
  if (typeof pendingMessages === 'string' && pendingMessages.length > 0) {
    delete window.__pendingUpdateMessages;
    updateMessages(pendingMessages);
  } else if (
    pendingMessages &&
    typeof pendingMessages === 'object' &&
    typeof pendingMessages.json === 'string'
  ) {
    delete window.__pendingUpdateMessages;
    updateMessages(pendingMessages.json, pendingMessages.sequence ?? undefined);
  }
}

export function registerSnapshotCallbacks(ctx: SnapshotContext): PendingSnapshot {
  const { options, isStreamingRef } = ctx;
  const pending = createPendingSnapshot(ctx);
  window.__cancelPendingUpdateMessages = () => {
    pending.clear();
    window.__streamingDeltaRenderDeferred = false;
  };

  const flushDeferredTransitionUpdateMessages = () => {
    const deferred = window.__deferredTransitionUpdateMessages;
    window.__deferredTransitionUpdateMessages = null;
    if (!deferred?.json) return;
    // Guard must already be false (caller released transition first).
    processUpdateMessages(ctx, deferred.json, deferred.sequence);
  };

  window.__stashDeferredTransitionUpdateMessages = (json, sequence = null) =>
    stashDeferredTransitionUpdate(json, sequence);
  window.__flushDeferredTransitionUpdateMessages = flushDeferredTransitionUpdateMessages;
  window.__flushPendingUpdateMessages = pending.flush;

  window.updateMessages = (json, sequenceArg) => {
    const sequence = parseSequence(sequenceArg);
    // During session transition, stash (do not apply) the latest snapshot so
    // history load that finishes before the guard is released is not lost.
    // Stale pre-transition snapshots are still rejected via sequence barrier
    // after clearMessages advances __minAcceptedUpdateSequence.
    if (window.__sessionTransitioning) {
      stashDeferredTransitionUpdate(json, sequence);
      return;
    }
    if (isStaleUpdate(sequence) || isOlderSequence(sequence, pending.sequence)) return;

    // FIX: Bump stream stall watchdog — receiving updateMessages proves the
    // backend→frontend bridge is alive even between content deltas (e.g.,
    // during tool execution phases where no text is produced).
    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }

    // During streaming, coalesce rapid updateMessages calls into one per ~16ms
    // timer. The backend coalescer may push every 50ms; JSON.parse of large
    // payloads (100KB+ for long conversations) blocks the main thread and
    // causes dropped frames ("fake freeze"). Deferring to a short timer ensures
    // we only parse the latest payload and yield to the browser between renders.
    if (isStreamingRef.current) {
      pending.queue(json, sequence);
      // Stream end can consume just the final answer and discard the timer.
      // A replay must restore the prefix and user IDs before that happens.
      if (ctx.tailBatch.replay?.transcript === getTranscriptIdentity()) pending.flush();
      return;
    }

    processUpdateMessages(ctx, json, sequence);
  };

  const processMessageTail = (
    json: string,
    baseIndexArg: string | number,
    sequenceArg?: string | number,
    update?: BlockUpdate,
  ) => {
    if (window.__sessionTransitioning) return;
    const sequence = parseSequence(sequenceArg);
    // A tail extends the backend's last delivered baseline, which may still be waiting on our timer.
    pending.flush();
    if (options.replaySnapshotStateRef?.current != null || ctx.tailBatch.replay?.transcript === getTranscriptIdentity()) return;
    if (isStaleUpdate(sequence)) return;
    // A block update extends a live Claude stream baseline. Updates that arrive after stream end
    // or the next turn must not mutate the closed row or request a replay of the finished turn.
    if (update && (options.currentProviderRef.current !== 'claude' || !isStreamingRef.current
        || sequence === window.__minAcceptedUpdateSequence)) return;

    if (isStreamingRef.current && window.__lastStreamActivityAt !== undefined) {
      window.__lastStreamActivityAt = Date.now();
    }

    const baseIndex = Number(baseIndexArg);
    if (!Number.isSafeInteger(baseIndex) || baseIndex < 0) return;

    try {
      const start = performance.now();
      const rows = parseMessageSnapshot(json);
      if (!rows) return;
      const replacement = update && restoreClaudeAssistant(ctx, rows[0], update);
      if (update && !replacement) {
        applyMessageTail(ctx, null, baseIndex);
        return;
      }
      const tail = replacement ? rows.slice(1) : rows;
      if (replacement) ctx.claudeAssistant = replacement;
      else rememberClaudeAssistant(ctx, tail, baseIndex);
      if (sequence != null) {
        window.__minAcceptedUpdateSequence = sequence;
      }
      applyMessageTail(ctx, tail, baseIndex, replacement);
      recordSnapshotTiming(sequence, start);
    } catch (error) {
      console.error('[Frontend] Failed to parse message tail:', error);
    }
  };
  window.updateMessageTail = processMessageTail;
  window.updateClaudeBlocks = (json, base, sequence, previous, index, blocks, chars) =>
    processMessageTail(json, base, sequence, {
      baseSequence: Number(previous), index: Number(index), blocks: Number(blocks), chars: Number(chars),
    });
  drainPendingMessages(window.updateMessages);
  return pending;
}
