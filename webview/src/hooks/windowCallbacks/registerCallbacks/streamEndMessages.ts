import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { resolveReplayContent } from '../rawMessageBlocks';
import {
  chooseEndedStreamingContent,
  ensureRawTextCovers,
  getRawUuid,
  isCodexMessageSnapshot,
  mergeRawBlocksForFinalization,
} from '../messageSync';
import type { StreamEndSnapshot } from './streamEndSnapshot';
import { markInterruptedTools, recoverToolResults } from './streamEndTools';
import { withReplayPrefix } from './streamReplay';

/** UUIDs distinguish existing backend rows from local placeholders. */
type MessageIdentity = 'same' | 'conflict' | 'unknown';

function compareMessageIdentity(
  candidate: ClaudeMessage | undefined,
  incoming: ClaudeMessage,
): MessageIdentity {
  const candidateUuid = candidate ? getRawUuid(candidate) : undefined;
  const incomingUuid = getRawUuid(incoming);
  if (!candidateUuid || !incomingUuid) return 'unknown';
  return candidateUuid === incomingUuid ? 'same' : 'conflict';
}

function belongsToEndedTurn(
  message: ClaudeMessage | undefined,
  turnId: number,
  snapshot: ClaudeMessage | undefined,
): boolean {
  if (message?.type !== 'assistant' || message.__compactClosed) return false;
  // A tool loop can rotate the backend UUID before the final flush reaches
  // the live bubble. A turn stamp takes precedence over that UUID.
  if (message.__turnId != null) return message.__turnId === turnId;
  return !snapshot || compareMessageIdentity(message, snapshot) !== 'conflict';
}

/** A UUID match prevents a duplicate append even if its turn stamp forbids writing. */
function findEndedAssistantIndex(
  messages: ClaudeMessage[],
  preferredIndex: number,
  turnId: number,
  snapshot: ClaudeMessage | undefined,
  findLastAssistantIndex: UseWindowCallbacksOptions['findLastAssistantIndex'],
): number {
  // A replay can leave an unstamped historical answer at the old index.
  if (turnId > 0 && (messages[preferredIndex]?.__turnId !== turnId || messages[preferredIndex]?.__compactClosed)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.type === 'assistant' && !message.__compactClosed && message.__turnId === turnId) return i;
    }
  }
  if (belongsToEndedTurn(messages[preferredIndex], turnId, snapshot)) return preferredIndex;
  if (!snapshot) return -1;

  const lastIndex = findLastAssistantIndex(messages);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === 'assistant' && !messages[i].__compactClosed
        && compareMessageIdentity(messages[i], snapshot) === 'same') return i;
  }
  // A local streaming placeholder may not yet have a comparable UUID.
  const last = messages[lastIndex];
  if (last?.isStreaming && compareMessageIdentity(last, snapshot) === 'unknown'
      && belongsToEndedTurn(last, turnId, snapshot)) return lastIndex;
  return -1;
}

function finalizeAssistant(
  message: ClaudeMessage,
  nativeTarget: boolean,
  end: StreamEndSnapshot,
): ClaudeMessage {
  const {
    replayBeforeRender, endedStreamingContent, endedBackendRaw, patchEndedAssistant,
    pendingContent, endedStreamingTurnId, durationMs,
  } = end;
  // A replay can stop before its deltas or pending snapshot catch up
  // with the visible row. Native Codex corrections may shorten the answer.
  const visibleContent = message.content ?? '';
  let finalContent = nativeTarget ? visibleContent : chooseEndedStreamingContent(
    replayBeforeRender
      ? withReplayPrefix(visibleContent, endedStreamingContent, replayBeforeRender.prefixLength)
      : endedStreamingContent,
    visibleContent,
  );
  // Merge backend structure into the latest frontend raw instead of choosing by
  // text length. A tool-only assistant can contain more structural information
  // while having fewer text characters than the locally accumulated snapshot.
  let finalRaw = message.raw;
  if (!nativeTarget && endedBackendRaw != null) {
    finalRaw = mergeRawBlocksForFinalization(finalRaw, endedBackendRaw) as ClaudeMessage['raw'];
  }
  if (patchEndedAssistant) {
    finalRaw = patchEndedAssistant({ ...message, content: finalContent, raw: finalRaw }).raw;
  }
  // A replay may already be visible or still be queued. In both cases, let its
  // confirmed split supply the answer, otherwise protect the newer local suffix.
  if (!nativeTarget && finalContent) {
    const snapshot = pendingContent ?? visibleContent;
    finalContent = resolveReplayContent(finalRaw, finalContent, snapshot) ?? finalContent;
    finalRaw = ensureRawTextCovers(finalRaw, finalContent) as ClaudeMessage['raw'];
  }
  return {
    ...message,
    content: finalContent,
    raw: finalRaw,
    isStreaming: false,
    __turnId: endedStreamingTurnId, // Keep __turnId for merge guard
    ...(durationMs != null ? { durationMs } : {}),
  };
}

type FindLastAssistant = UseWindowCallbacksOptions['findLastAssistantIndex'];

function recoverMissingAssistant(
  prev: ClaudeMessage[],
  end: StreamEndSnapshot,
  findLastAssistantIndex: FindLastAssistant,
): ClaudeMessage[] {
  const {
    backendSnapshotAssistant, recoveredReplayAssistant, endedStreamingTurnId, patchEndedAssistant,
    hasCompaction, endedAfterCompaction, toolResultTimestamp, durationMs,
  } = end;
  if (backendSnapshotAssistant) return [...prev, { ...backendSnapshotAssistant, isStreaming: false }];
  if (recoveredReplayAssistant) return [...prev, recoveredReplayAssistant];

  const last = findLastAssistantIndex(prev);
  const closed = prev[last]?.__compactClosed && prev[last].__turnId === endedStreamingTurnId;
  if (patchEndedAssistant && (closed || hasCompaction || endedAfterCompaction)) {
    // Compaction can replace the initial empty placeholder before the first delta.
    return [...prev, { type: 'assistant', timestamp: toolResultTimestamp, raw: { message: { content: [] } } }];
  }
  if (!closed || durationMs == null) return prev;
  // A stop in the gap finishes the turn without reopening the closed row.
  const next = [...prev];
  next[last] = { ...prev[last], durationMs };
  return next;
}

function mergeEndedAssistant(
  prev: ClaudeMessage[],
  end: StreamEndSnapshot,
  findLastAssistantIndex: FindLastAssistant,
) {
  const { nativeProvider, endedStreamingTurnId, endedStreamingMessageIndex, backendSnapshotAssistant } = end;
  const nativeAssistantIndex = nativeProvider ? findLastAssistantIndex(prev) : -1;
  const nativeTarget = nativeAssistantIndex >= 0 && isCodexMessageSnapshot(prev[nativeAssistantIndex])
    && prev[nativeAssistantIndex].__turnId === endedStreamingTurnId;
  let idx = findEndedAssistantIndex(
    prev, nativeTarget ? nativeAssistantIndex : endedStreamingMessageIndex,
    endedStreamingTurnId, backendSnapshotAssistant, findLastAssistantIndex,
  );

  let next: ClaudeMessage[];
  if (idx < 0) {
    next = recoverMissingAssistant(prev, end, findLastAssistantIndex);
    // Only an appended row belongs to the new segment. A duration-only update
    // must leave a compacted answer closed.
    idx = prev.length;
    if (next[idx]?.type !== 'assistant') return next;
  } else {
    if (!belongsToEndedTurn(prev[idx], endedStreamingTurnId, backendSnapshotAssistant)) return prev;
    next = [...prev];
  }
  next[idx] = finalizeAssistant(next[idx], nativeTarget, end);
  return next;
}

// Issue #1315: A separate interrupted-tool update could overwrite the final
// assistant if it rebuilt the list from a stale snapshot. Recover the final
// assistant and completed tool results in one functional update, then check
// for missing results on that same list. A tool can finish in the pending
// snapshot even when it still looks interrupted in the visible transcript.
//
// React may defer or replay this updater. Code immediately after setMessages
// cannot rely on a list of tool IDs assigned here being ready. Keep the
// existing idempotent denied-ID write next to the scan that produced it.
export function mergeEndedMessages(
  prev: ClaudeMessage[],
  end: StreamEndSnapshot,
  findLastAssistantIndex: FindLastAssistant,
) {
  const messages = mergeEndedAssistant(prev, end, findLastAssistantIndex);
  const merged = recoverToolResults(prev, messages, end);
  markInterruptedTools(merged);
  return merged;
}
