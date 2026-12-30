import type { ClaudeMessage } from '../../../types';
import { deepEqual } from '../../../utils/deepEqual';
import { reconstructTurnMetadata } from '../../../utils/turnMetadataReconstruction';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { createStreamingAssistantMessage } from '../../useStreamingMessages';
import {
  appendOptimisticMessageIfMissing,
  getRawUuid,
  isCodexMessageSnapshot,
  preserveLastAssistantIdentity,
  preserveLatestMessagesOnShrink,
  preserveStreamingAssistantContent,
  reconcileCompactionRows,
  stripDuplicateTrailingToolMessages,
} from '../messageSync';
import { alignSteerRows } from '../steerHistory';
import { hasStreamingStructureChanged } from '../streamingStructure';
import {
  captureSnapshotDispatch,
  finalizeMessageList,
  getPrependedHistoryMessageCount,
  isActiveDispatch,
  stampPendingAssistant,
  type SnapshotContext,
  type SnapshotDispatch,
} from './messageSnapshotContext';
import { acceptNativeSnapshots } from './nativeMessageSnapshots';

function captureReplay(
  ctx: SnapshotContext,
  backendMessages: ClaudeMessage[],
  sequence: number | null,
  { streamingAtDispatch, turnAtDispatch }: SnapshotDispatch,
) {
  const { options, patchAssistantForStreaming, streamingContentRef } = ctx;
  const replayState = options.replaySnapshotStateRef?.current;
  // A cut or stop freezes the buffer for its own replay sequence.
  // A newer snapshot must not inherit those deltas.
  const capturedReplay = replayState && typeof replayState === 'object' && replayState.sequence === sequence
    ? replayState : null;
  const isReplaySnapshot = typeof replayState === 'string' || capturedReplay != null;
  if (options.replaySnapshotStateRef) {
    options.replaySnapshotStateRef.current = null;
  }
  // A stream end in the same JavaScript batch clears the delta refs before
  // React runs this snapshot's updater. Capture the replayed row now so the
  // terminal updater can finish it by turn ID even when the index moved.
  let replayMessages = backendMessages;
  const patchReplayAssistant = capturedReplay?.patchAssistant
    ?? (isReplaySnapshot && streamingAtDispatch ? patchAssistantForStreaming : undefined);
  if (patchReplayAssistant && options.currentProviderRef.current !== 'codex') {
    const index = findStreamingAssistantIndex(backendMessages);
    const needsPlaceholder = !capturedReplay?.closed
      && (capturedReplay || streamingContentRef.current || options.streamingThinkingRef.current);
    if (index >= 0 || needsPlaceholder) {
      replayMessages = [...backendMessages];
      const assistant = index >= 0 ? replayMessages[index] : createStreamingAssistantMessage();
      replayMessages[index >= 0 ? index : replayMessages.length] = {
        ...patchReplayAssistant(assistant),
        __turnId: capturedReplay?.turnId ?? turnAtDispatch,
        isStreaming: streamingAtDispatch && !capturedReplay?.closed,
        ...(capturedReplay?.closed ? { __compactClosed: true } : {}),
        ...(capturedReplay?.durationMs != null ? { durationMs: capturedReplay.durationMs } : {}),
      };
    }
  }
  return { capturedReplay, isReplaySnapshot, replayMessages, streamingAtDispatch };
}

function mergeReplay(
  { findLastAssistantIndex, streamingMessageIndexRef }: SnapshotContext,
  prev: ClaudeMessage[],
  parsed: ClaudeMessage[],
  { capturedReplay, streamingAtDispatch }: ReturnType<typeof captureReplay>,
  provider: string,
  active: boolean,
) {
  // The numbered snapshot only replaces the prefix up to the first
  // cut. Later segments can already be visible before the next tail.
  let restored = parsed;
  if (capturedReplay?.closed) {
    const start = prev.findIndex(row => row.type === 'assistant' && row.__turnId === capturedReplay.turnId);
    if (start >= 0) {
      // Compaction can precede all output. Only consume a local row
      // if the replay actually replaces that closed assistant.
      const index = findLastAssistantIndex(parsed);
      const replaces = prev[start].__compactClosed && parsed[index]?.__turnId === capturedReplay.turnId;
      restored = parsed.concat(prev.slice(replaces ? start + 1 : start));
      if (replaces && prev[start].durationMs != null) {
        restored[index] = { ...parsed[index], durationMs: prev[start].durationMs };
      }
    }
    restored = reconstructTurnMetadata(restored, { provider, skipTrailingTurn: streamingAtDispatch });
  }
  const replayed = stripDuplicateTrailingToolMessages(
    appendOptimisticMessageIfMissing(prev, restored), provider,
  );
  if (active) {
    streamingMessageIndexRef.current = findStreamingAssistantIndex(replayed);
  }
  return replayed;
}

function reuseSettledRow(
  oldMsg: ClaudeMessage, newMsg: ClaudeMessage, deferTotals: boolean, originalRows: Set<ClaudeMessage> | null,
) {
  // Preserve live durations, but never copy a history subtotal from
  // a shorter prefix onto a row that no longer ends the turn.
  const derivedDuration = deferTotals && oldMsg.__turnId == null
    && typeof oldMsg.raw === 'object' && oldMsg.raw?.timestamp != null;
  if (!derivedDuration && oldMsg.type === 'assistant' && typeof oldMsg.durationMs === 'number' && newMsg.type === 'assistant') {
    // Regrouping a compacted prefix can shift a different assistant row into this slot.
    const oldUuid = getRawUuid(oldMsg);
    const newUuid = getRawUuid(newMsg);
    if (!oldUuid || !newUuid || oldUuid === newUuid) {
      newMsg = { ...newMsg, durationMs: oldMsg.durationMs };
    }
  }
  if (originalRows && !originalRows.has(oldMsg)) return newMsg;
  if (
    oldMsg.timestamp === newMsg.timestamp &&
    oldMsg.type === newMsg.type &&
    oldMsg.content === newMsg.content &&
    // Text can stay unchanged while history supplies steer flags,
    // tool results or usage. Reuse only a complete snapshot match.
    deepEqual(oldMsg, newMsg)
  ) {
    return oldMsg;
  }
  return newMsg;
}

function mergeSettledSnapshot(
  ctx: SnapshotContext,
  prev: ClaudeMessage[],
  parsed: ClaudeMessage[],
  { streamingAtDispatch, turnAtDispatch }: SnapshotDispatch,
  provider: string,
  deferTotals: boolean,
) {
  const { findLastAssistantIndex } = ctx;
  const { previousRows, localRows } = alignSteerRows(prev, parsed);
  // Synthetic rows created by alignSteerRows lack persisted raw metadata
  // (uuid, usage), so never let smartMerged return them instead of newMsg.
  const originalRows = previousRows === prev ? null : new Set(prev);
  // Smart merge: reuse old message objects for performance
  const restored = deferTotals
    ? reconstructTurnMetadata(preserveLatestMessagesOnShrink(previousRows, parsed, provider), { provider })
    : parsed;
  let smartMerged = restored.map((newMsg, i) => i < previousRows.length
    ? reuseSettledRow(previousRows[i], newMsg, deferTotals, originalRows)
    : newMsg);

  if (streamingAtDispatch) smartMerged = stampPendingAssistant(smartMerged, turnAtDispatch);
  const previousAssistantIdx = findLastAssistantIndex(previousRows);
  const previousAssistant = previousAssistantIdx >= 0 ? previousRows[previousAssistantIdx] : undefined;
  if (!originalRows || !previousAssistant || originalRows.has(previousAssistant)) {
    smartMerged = preserveLastAssistantIdentity(previousRows, smartMerged, findLastAssistantIndex);
  }
  if (!deferTotals) smartMerged = preserveLatestMessagesOnShrink(previousRows, smartMerged, provider);
  return finalizeMessageList(ctx, prev, appendOptimisticMessageIfMissing(localRows, smartMerged));
}

function mergeActiveSnapshot(
  ctx: SnapshotContext,
  prev: ClaudeMessage[],
  parsed: ClaudeMessage[],
  { turnAtDispatch, segment }: SnapshotDispatch,
  policy: { forceSnapshot: boolean; afterCompaction?: boolean },
) {
  const { options, isStreamingRef, streamingMessageIndexRef, findLastAssistantIndex, extractRawBlocks } = ctx;
  if (findStreamingAssistantIndex(parsed) < 0) {
    return finalizeMessageList(
      ctx,
      prev,
      preserveLatestMessagesOnShrink(
        prev,
        appendOptimisticMessageIfMissing(prev, parsed),
        options.currentProviderRef.current,
      ),
    );
  }

  // A coalesced snapshot supplies the structure. Live deltas can already
  // contain a longer reply, even on a turn without tool calls.
  let patched = [...parsed];
  patched = appendOptimisticMessageIfMissing(prev, patched);
  patched = preserveLastAssistantIdentity(prev, patched, findLastAssistantIndex);
  patched = preserveStreamingAssistantContent(
    prev,
    patched,
    isStreamingRef,
    segment.content,
    findStreamingAssistantIndex,
    segment.patch,
  );
  patched = preserveLatestMessagesOnShrink(prev, patched, options.currentProviderRef.current);

  const patchedAssistantIdx = findStreamingAssistantIndex(patched);
  if (patchedAssistantIdx >= 0 && patched[patchedAssistantIdx]?.type === 'assistant') {
    const patchedAssistant = patched[patchedAssistantIdx];
    const isStaleSnapshot = turnAtDispatch > 0 && patchedAssistant.__turnId !== undefined
      && patchedAssistant.__turnId !== turnAtDispatch;
    if (!isStaleSnapshot) {
      streamingMessageIndexRef.current = patchedAssistantIdx;
      patched[patchedAssistantIdx] = segment.patch({
        ...patchedAssistant,
        __turnId: turnAtDispatch,
      });
    }
  }

  if (!policy.forceSnapshot) {
    // A final snapshot can beat stream-end by a timer tick and supply text never sent as a delta.
    const answer = patched[patchedAssistantIdx]?.content;
    const snapshotAhead = policy.afterCompaction && answer && answer !== prev[patchedAssistantIdx]?.content
      && answer.length > segment.content.current.length && answer.startsWith(segment.content.current);
    if (!snapshotAhead && !hasStreamingStructureChanged(prev, patched, extractRawBlocks)) return prev;
  }

  return finalizeMessageList(ctx, prev, patched);
}

export function applyFullSnapshot(
  ctx: SnapshotContext,
  backendMessages: ClaudeMessage[],
  sequence: number | null,
  forceSnapshot: boolean,
) {
  const { options, setMessages, findLastAssistantIndex } = ctx;
  ctx.fullSnapshotVersion += 1;
  ctx.pendingReplayTranscript = null;
  const dispatch = captureSnapshotDispatch(ctx, backendMessages);
  const { streamingAtDispatch, turnAtDispatch } = dispatch;
  const replay = captureReplay(ctx, backendMessages, sequence, dispatch);
  const { replayMessages, capturedReplay, isReplaySnapshot } = replay;

  setMessages(prev => {
    // A full snapshot always reflects Java's complete list, whatever local
    // rows (optimistic sends, stripped duplicates) the merge happens to keep.
    ctx.appliedBaseline = { start: 0, end: backendMessages.length };
    const active = isActiveDispatch(ctx, dispatch);
    const prependedCount = getPrependedHistoryMessageCount(prev.length);
    const incoming = prependedCount > 0
      ? [...prev.slice(0, prependedCount), ...replayMessages] : replayMessages;
    const provider = options.currentProviderRef.current;
    // A delayed prefix can end at a summary. Its last answer is not the
    // turn's footer owner until any missing continuation has been restored.
    const deferTotals = !active && !isReplaySnapshot && provider === 'claude';
    const rows = deferTotals || capturedReplay?.closed ? incoming : reconstructTurnMetadata(incoming, {
      skipTrailingTurn: isReplaySnapshot ? streamingAtDispatch : active, provider,
    });
    const compaction = streamingAtDispatch && !capturedReplay?.closed && provider === 'claude'
      ? reconcileCompactionRows(prev, rows, turnAtDispatch) : undefined;
    const parsed = compaction?.rows ?? rows;
    if (options.currentProviderRef.current === 'codex'
        && isCodexMessageSnapshot(parsed[findLastAssistantIndex(parsed)])) {
      return acceptNativeSnapshots(ctx, prev, parsed, streamingAtDispatch, turnAtDispatch);
    }
    if (isReplaySnapshot) {
      return mergeReplay(ctx, prev, parsed, replay, provider, active);
    }
    if (!active) {
      return mergeSettledSnapshot(ctx, prev, parsed, dispatch, provider, deferTotals);
    }
    return mergeActiveSnapshot(ctx, prev, parsed, dispatch, {
      forceSnapshot,
      afterCompaction: compaction?.afterCompaction,
    });
  });
}
