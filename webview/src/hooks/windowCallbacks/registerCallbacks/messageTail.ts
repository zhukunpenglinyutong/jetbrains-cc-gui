import type { ClaudeMessage } from '../../../types';
import { reconstructTurnMetadata } from '../../../utils/turnMetadataReconstruction';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import {
  appendOptimisticMessageIfMissing,
  getSteerIdOfMessage,
  hasCompactionInTurn,
  isCodexMessageSnapshot,
  preserveLastAssistantIdentity,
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

export function applyMessageTail(ctx: SnapshotContext, tail: ClaudeMessage[], baseIndex: number) {
  const { options, setMessages, findLastAssistantIndex } = ctx;
  const dispatch = captureSnapshotDispatch(ctx, tail);
  const { streamingAtDispatch, turnAtDispatch } = dispatch;
  setMessages(prev => {
    const splice = locateTailPrefix(prev, tail, baseIndex);
    if (!splice) return prev;
    const { prefix, hasFullPrefix } = splice;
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
