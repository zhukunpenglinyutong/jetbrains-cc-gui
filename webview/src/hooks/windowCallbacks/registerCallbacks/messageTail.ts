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
  preserveMessageIdentity,
  preserveLatestMessagesOnShrink,
  preserveStreamingAssistantContent,
  reconcileCompactionRows,
  sliceBackendPrefix,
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

function requestTranscriptReplay(ctx: SnapshotContext, batch: SnapshotContext['tailBatch'], transcript: string, order: number) {
  // A deferred updater may run after a full snapshot was dispatched or the
  // transcript was cleared. Neither case still needs the old tail's replay.
  const isCurrent = () => ctx.tailBatch === batch && getTranscriptIdentity() === transcript;
  if (!isCurrent()) return;
  if (batch.replay?.transcript === transcript) {
    batch.replay.from = Math.min(batch.replay.from, order);
    return;
  }
  batch.replay = { transcript, from: order };
  queueMicrotask(() => {
    if (isCurrent() && !sendBridgeEvent('request_transcript_replay')) {
      batch.replay = null;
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
  window.__messageBaseIndex = fullPrefix ? 0 : baseIndex;
  return { prefix, hasFullPrefix: fullPrefix !== undefined };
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
  ctx: SnapshotContext, tail: ClaudeMessage[] | null, baseIndex: number,
  replacement?: SnapshotContext['claudeAssistant'],
) {
  const { options, setMessages, findLastAssistantIndex } = ctx;
  const batch = ctx.tailBatch;
  const order = ++batch.count;
  const transcript = getTranscriptIdentity();
  const reject = () => requestTranscriptReplay(ctx, batch, transcript, order);
  if (!tail) return reject();
  const dispatch = captureSnapshotDispatch(ctx, tail);
  const { streamingAtDispatch, turnAtDispatch } = dispatch;
  setMessages(prev => {
    // React can reapply earlier tools after a deferred delta. Only the
    // failed update and its dependants have lost their baseline.
    if (batch.replay?.transcript === transcript && order >= batch.replay.from) return prev;
    const splice = locateTailPrefix(prev, tail, baseIndex);
    if (!splice) {
      reject();
      return prev;
    }
    const { prefix, hasFullPrefix } = splice;
    const active = isActiveDispatch(ctx, dispatch);
    if (replacement) {
      const index = findStreamingAssistantIndex(prefix);
      const prependedCount = getPrependedHistoryMessageCount(prev.length);
      let backendIndex = index - prependedCount;
      if (backendIndex !== replacement.index) {
        for (let i = prependedCount; i < index; i++) {
          if (isWebviewOnlySteerRow(prefix[i])) backendIndex--;
        }
      }
      const previous = prefix[index];
      if (!hasFullPrefix || backendIndex !== replacement.index || !previous || turnAtDispatch <= 0
          || (previous.__turnId != null && previous.__turnId !== turnAtDispatch)) {
        reject();
        return prev;
      }
      // The captured segment belongs to this dispatch even when stream end
      // has already cleared the live refs before React runs the updater.
      prefix[index] = dispatch.segment.patch({
        ...replacement.row, __turnId: turnAtDispatch,
      });
      // A complete prefix already contains the settled history, local steers and attachments.
      // Only the live assistant changes, and the appended receipts cannot open another turn.
      if (active && prefix.length === prev.length) {
        prefix[index] = preserveMessageIdentity(previous, prefix[index]);
        ctx.streamingMessageIndexRef.current = index;
        prefix.push(...tail);
        return preserveStreamingAssistantContent(
          prev, prefix, ctx.isStreamingRef, dispatch.segment.content, findStreamingAssistantIndex, dispatch.segment.patch,
        );
      }
    }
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
