import type { ClaudeMessage } from '../../../types';
import { sendBridgeEvent } from '../../../utils/bridge';
import { getTranscriptIdentity } from '../../../utils/sessionTransitionState';
import { reconstructTurnMetadata } from '../../../utils/turnMetadataReconstruction';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import {
  appendOptimisticMessageIfMissing,
  getSteerIdOfMessage,
  hasCompactionInTurn,
  hasOverlappingUserIdentity,
  isCodexMessageSnapshot,
  isWebviewOnlySteerRow,
  preserveLastAssistantIdentity,
  preserveLatestMessagesOnShrink,
  preserveStreamingAssistantContent,
  reconcileCompactionRows,
  sliceBackendPrefix,
  sliceBackendWindow,
} from '../messageSync';
import { alignSteerRows } from '../steerHistory';
import {
  captureSnapshotDispatch,
  finalizeMessageList,
  getPrependedHistoryMessageCount,
  isActiveDispatch,
  stampPendingAssistant,
  type SnapshotContext,
  type SnapshotDispatch,
} from './messageSnapshotContext';
import { acceptNativeSnapshots, reviseMatchingNativeTail } from './nativeMessageSnapshots';

function requestTranscriptReplay(ctx: SnapshotContext, version: number, transcript: string) {
  // A deferred updater may run after a full snapshot was dispatched or the
  // transcript was cleared. Neither case still needs the old tail's replay.
  const isCurrent = () => ctx.fullSnapshotVersion === version && getTranscriptIdentity() === transcript;
  if (!isCurrent()) return;
  ctx.pendingReplayTranscript = transcript;
  queueMicrotask(() => {
    if (isCurrent() && !sendBridgeEvent('request_transcript_replay')) {
      ctx.pendingReplayTranscript = null;
    }
  });
}

function locateTailPrefix(prev: ClaudeMessage[], tail: ClaudeMessage[], baseIndex: number) {
  const prependedCount = getPrependedHistoryMessageCount(prev.length);
  const storedBaseIndex = window.__messageBaseIndex;
  const currentBaseIndex = typeof storedBaseIndex === 'number' && Number.isSafeInteger(storedBaseIndex)
    ? Math.max(0, storedBaseIndex)
    : 0;
  // Count backend slots while locating the splice. Only an empty page
  // or an existing tail window may start without the full prefix.
  const fullPrefix = currentBaseIndex === 0
    ? sliceBackendPrefix(prev, prependedCount, baseIndex, tail)
    : undefined;
  if (!fullPrefix && currentBaseIndex === 0 && prev.length > 0) return;
  // Folding assistant rows can shift the cut past a prompt already in the tail.
  if (fullPrefix && hasOverlappingUserIdentity(fullPrefix, tail)) return;
  const prefix = fullPrefix ?? prev.slice(0, prependedCount);
  return { prefix, hasFullPrefix: fullPrefix !== undefined, nextBaseIndex: fullPrefix ? 0 : baseIndex };
}

/**
 * Record the backend range the page now reflects. The offset and the sequence
 * move only after a splice succeeded, so a rejected update cannot make the
 * page claim a baseline it never applied.
 */
function commitAppliedBaseline(
  ctx: SnapshotContext,
  start: number,
  end: number,
  sequence?: number | null,
) {
  window.__messageBaseIndex = start;
  ctx.appliedBaseline = { start, end };
  if (sequence != null) {
    window.__minAcceptedUpdateSequence = Math.max(window.__minAcceptedUpdateSequence ?? 0, sequence);
  }
}

function mergeTailRows(
  ctx: SnapshotContext,
  prev: ClaudeMessage[],
  tail: ClaudeMessage[],
  merged: ClaudeMessage[],
  { streamingAtDispatch, turnAtDispatch, segment }: SnapshotDispatch,
  active: boolean,
) {
  const { options, findLastAssistantIndex, isStreamingRef, streamingMessageIndexRef } = ctx;
  // A tail can persist just the first of several cuts on the same row.
  const localRows = tail.some(row => getSteerIdOfMessage(row))
    ? alignSteerRows(prev, merged).localRows : prev;
  merged = appendOptimisticMessageIfMissing(localRows, merged);
  if (options.currentProviderRef.current === 'claude') {
    if (streamingAtDispatch) {
      merged = reconcileCompactionRows(prev, merged, turnAtDispatch).rows;
    } else if (tail.length && (hasCompactionInTurn(prev) || hasCompactionInTurn(merged))) {
      // The backend may still be persisting the pre-cut assistant when
      // the webview has already rendered and stopped its continuation.
      merged = preserveLatestMessagesOnShrink(prev, merged, 'claude');
    }
  }
  if (streamingAtDispatch && !active) {
    merged = stampPendingAssistant(merged, turnAtDispatch);
  }
  merged = preserveLastAssistantIdentity(prev, merged, findLastAssistantIndex);
  if (active) {
    merged = preserveStreamingAssistantContent(
      prev, merged, isStreamingRef, segment.content, findStreamingAssistantIndex, segment.patch,
    );
    const assistantIndex = findStreamingAssistantIndex(merged);
    if (assistantIndex >= 0 && merged[assistantIndex]?.type === 'assistant') {
      streamingMessageIndexRef.current = assistantIndex;
      if (turnAtDispatch > 0 && merged[assistantIndex].__turnId !== turnAtDispatch) {
        merged[assistantIndex] = segment.patch({
          ...merged[assistantIndex],
          __turnId: turnAtDispatch,
        });
      }
    }
  }

  merged = reconstructTurnMetadata(
    merged,
    { skipTrailingTurn: active, provider: options.currentProviderRef.current },
  );
  return finalizeMessageList(ctx, prev, merged);
}

export function applyMessageTail(
  ctx: SnapshotContext,
  tail: ClaudeMessage[],
  baseIndex: number,
  sequence?: number | null,
) {
  const { options, setMessages, findLastAssistantIndex } = ctx;
  const dispatch = captureSnapshotDispatch(ctx, tail);
  const { streamingAtDispatch, turnAtDispatch } = dispatch;
  const version = ctx.fullSnapshotVersion;
  const transcript = getTranscriptIdentity();
  setMessages(prev => {
    // Java has already advanced past the rejected tail. Even a subsequent
    // suffix that fits by length would splice into the wrong local rows.
    if (version === ctx.fullSnapshotVersion && ctx.pendingReplayTranscript === transcript) return prev;
    const splice = locateTailPrefix(prev, tail, baseIndex);
    if (!splice) {
      requestTranscriptReplay(ctx, version, transcript);
      return prev;
    }
    const { prefix, hasFullPrefix, nextBaseIndex } = splice;
    commitAppliedBaseline(ctx, nextBaseIndex, baseIndex + tail.length, sequence);
    const active = isActiveDispatch(ctx, dispatch);
    if (options.currentProviderRef.current === 'codex' && hasFullPrefix && active && turnAtDispatch > 0) {
      const revised = reviseMatchingNativeTail(ctx, prev, tail, prefix.length, turnAtDispatch);
      if (revised) return revised;
    }

    const merged = prefix.concat(tail);
    if (options.currentProviderRef.current === 'codex'
        && isCodexMessageSnapshot(merged[findLastAssistantIndex(merged)])) {
      return acceptNativeSnapshots(ctx, prev, merged, streamingAtDispatch, turnAtDispatch);
    }
    return mergeTailRows(ctx, prev, tail, merged, dispatch, active);
  });
}

/**
 * Apply a range update: replace the changed middle window, keep the unchanged
 * suffix on the page, and append any rows that arrived after the old end.
 *
 * The page must hold the exact backend baseline the range was computed against
 * (the suffix extends to the page's last backend row). Any mismatch — a missed
 * update, or displayed rows that diverged from Java's list — requests a full
 * replay instead of splicing into the wrong rows.
 */
export function applyMessageRange(
  ctx: SnapshotContext,
  tail: ClaudeMessage[],
  baseIndex: number,
  replacementCount: number,
  suffixLength: number,
  sequence?: number | null,
) {
  const { options, setMessages, findLastAssistantIndex } = ctx;
  const dispatch = captureSnapshotDispatch(ctx, tail);
  const { streamingAtDispatch, turnAtDispatch } = dispatch;
  const version = ctx.fullSnapshotVersion;
  const transcript = getTranscriptIdentity();
  setMessages(prev => {
    if (version === ctx.fullSnapshotVersion && ctx.pendingReplayTranscript === transcript) return prev;
    const baseline = ctx.appliedBaseline;
    const expectedEnd = baseIndex + replacementCount + suffixLength;
    if (!baseline || baseIndex < baseline.start || baseline.end !== expectedEnd) {
      requestTranscriptReplay(ctx, version, transcript);
      return prev;
    }
    const prependedCount = getPrependedHistoryMessageCount(prev.length);
    const fullPrefix = baseline.start === 0
      ? sliceBackendPrefix(prev, prependedCount, baseIndex, tail)
      : undefined;
    if (baseline.start === 0
        && (!fullPrefix || hasOverlappingUserIdentity(fullPrefix, tail))) {
      requestTranscriptReplay(ctx, version, transcript);
      return prev;
    }
    const suffixRows = sliceBackendWindow(
      prev,
      prependedCount,
      baseline.start,
      baseIndex + replacementCount,
      suffixLength,
    );
    if (!suffixRows) {
      requestTranscriptReplay(ctx, version, transcript);
      return prev;
    }

    const persistedSteerIds = new Set<string>();
    for (const row of tail) {
      const id = getSteerIdOfMessage(row);
      if (id) persistedSteerIds.add(id);
    }
    const withoutPersistedBubbles = (rows: ClaudeMessage[]) => persistedSteerIds.size === 0
      ? rows
      : rows.filter(row => !isWebviewOnlySteerRow(row) || !persistedSteerIds.has(row.steerId));
    const prefix = fullPrefix
      ? withoutPersistedBubbles(fullPrefix)
      : prev.slice(0, prependedCount);
    const retainedSuffix = withoutPersistedBubbles(suffixRows);
    const nextBaseIndex = fullPrefix ? 0 : baseIndex;
    commitAppliedBaseline(ctx, nextBaseIndex, baseIndex + suffixLength + tail.length, sequence);

    const merged = prefix.concat(
      tail.slice(0, replacementCount),
      retainedSuffix,
      tail.slice(replacementCount),
    );
    const active = isActiveDispatch(ctx, dispatch);
    if (options.currentProviderRef.current === 'codex'
        && isCodexMessageSnapshot(merged[findLastAssistantIndex(merged)])) {
      return acceptNativeSnapshots(ctx, prev, merged, streamingAtDispatch, turnAtDispatch);
    }
    return mergeTailRows(ctx, prev, tail, merged, dispatch, active);
  });
}
