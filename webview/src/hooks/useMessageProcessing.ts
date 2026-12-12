import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { createLocalizeMessage } from '../utils/localizationUtils';
import { projectCodexQuestionTranscript } from '../utils/codexQuestionTranscript';
import {
  normalizeBlocks as normalizeBlocksUtil,
  getMessageText as getMessageTextUtil,
  shouldShowMessage as shouldShowMessageUtil,
  getContentBlocks as getContentBlocksUtil,
  mergeConsecutiveAssistantMessages,
  attachCompactBoundaryMetadata,
  isTaskNotificationOnlyMessage,
  hasNonHumanOrigin,
  isCompactCommandMessage,
  MESSAGE_TYPES,
} from '../utils/messageUtils';
import type { ClaudeContentBlock, ClaudeMessage, ClaudeRawMessage } from '../types';

export interface UseMessageProcessingOptions {
  messages: ClaudeMessage[];
  currentSessionId: string | null;
  t: TFunction;
}

/**
 * Message utility functions with memoization and caching.
 * Handles normalizeBlocks, getMessageText, shouldShowMessage, getContentBlocks,
 * and computes mergedMessages.
 */
export function useMessageProcessing({ messages, currentSessionId, t }: UseMessageProcessingOptions) {
  const localizeMessage = useMemo(() => createLocalizeMessage(t), [t]);

  // Rotate caches before rendering a new session or locale. A post-render
  // reset would both reuse stale visibility and discard the first fresh pass.
  const cache = useMemo(() => ({
    blocks: new WeakMap<object, ClaudeContentBlock[]>(),
    compact: new WeakMap<ClaudeMessage, ClaudeMessage>(),
    visible: new WeakMap<ClaudeMessage, ClaudeMessage | null>(),
    merged: new Map<string, { source: ClaudeMessage[]; merged: ClaudeMessage }>(),
  }), [currentSessionId, t]);
  // Persistent storage: non-image attachment metadata from sent messages
  const sentAttachmentsRef = useRef(new Map<string, Array<{ fileName: string; mediaType: string }>>());
  const questionProjectionCache = useRef<Parameters<typeof projectCodexQuestionTranscript>[1]>(new WeakMap());

  useEffect(() => {
    sentAttachmentsRef.current.clear();
  }, [t, currentSessionId]);

  const normalizeBlocks = useCallback(
    (raw?: ClaudeRawMessage | string) => {
      if (!raw) return null;
      if (typeof raw === 'object') {
        const cached = cache.blocks.get(raw);
        if (cached) return cached;
        const result = normalizeBlocksUtil(raw, localizeMessage, t);
        if (result) {
          cache.blocks.set(raw, result);
        }
        return result;
      }
      return normalizeBlocksUtil(raw, localizeMessage, t);
    },
    [cache, localizeMessage, t]
  );

  const getMessageText = useCallback(
    (message: ClaudeMessage) => getMessageTextUtil(message, localizeMessage, t),
    [localizeMessage, t]
  );

  const getContentBlocks = useCallback(
    (message: ClaudeMessage) => {
      const blocks = getContentBlocksUtil(message, normalizeBlocks, localizeMessage);
      // Inject attachment blocks from persistent storage
      if (message.type === 'user' && !blocks.some(b => b.type === 'attachment')) {
        const meta = sentAttachmentsRef.current.get(message.content || '');
        if (meta && meta.length > 0) {
          const attachmentBlocks: ClaudeContentBlock[] = meta.map(a => ({
            type: 'attachment' as const,
            fileName: a.fileName,
            mediaType: a.mediaType,
          }));
          return [...attachmentBlocks, ...blocks];
        }
      }
      return blocks;
    },
    [normalizeBlocks, localizeMessage]
  );

  // Merge assistant fragments before visibility filtering so hidden boundary
  // messages still separate distinct turns in the rendered timeline.
  // Also transform non-human origin messages to have 'notification' type
  // instead of 'user' type so they render correctly (left-aligned, no bubble).
  // This includes task_notification, hook, agent, queue, channel, etc.
  const mergedMessages = useMemo(() => {
    // Pair compact_boundary system lines with their compact-summary user line
    // (attaches compactMetadata, drops the metadata-only boundary line).
    const withQuestions = projectCodexQuestionTranscript(messages, questionProjectionCache.current);
    const withBoundaries = attachCompactBoundaryMetadata(withQuestions, cache.compact).map((message) => {
      if (typeof message.raw !== 'object' || !message.raw?.isCompactSummary) return message;
      const cached = cache.visible.get(message);
      if (cached) return cached;
      const summary = { ...message, type: MESSAGE_TYPES.NOTIFICATION };
      cache.visible.set(message, summary);
      return summary;
    });
    const merged = mergeConsecutiveAssistantMessages(
      withBoundaries,
      normalizeBlocks,
      cache.merged
    );

    const visible: ClaudeMessage[] = [];

    for (const message of merged) {
      if (typeof message.raw === 'object' && message.raw?.isCompactSummary) {
        visible.push(message);
        continue;
      }
      // Preserve projected notification identities too. Null means this
      // immutable message was checked and hidden, undefined means unseen.
      let row = cache.visible.get(message);
      if (row === undefined) {
        if (!shouldShowMessageUtil(message, getMessageText, normalizeBlocks, t)) {
          row = null;
        } else if (isTaskNotificationOnlyMessage(message)) {
          row = { ...message, type: MESSAGE_TYPES.TASK_NOTIFICATION };
        } else if (hasNonHumanOrigin(message)) {
          row = { ...message, type: MESSAGE_TYPES.NOTIFICATION };
        } else {
          row = message;
        }
        cache.visible.set(message, row);
      }
      if (row) visible.push(row);
    }

    // Post-process: ensure /compact command appears before its compact
    // summary notification. In CLI output the isCompactSummary message can
    // precede the /compact command in the JSONL file, so after filtering
    // intermediate messages they may end up adjacent in the wrong order:
    // [notification, /compact user]. Swap them.
    //
    // Assumption: each /compact invocation produces exactly one summary, so
    // we only ever need to swap a single adjacent pair per cluster. After a
    // swap we advance by 2 (via `i += 2`) to avoid re-considering the just-
    // swapped notification as the `curr` of the next iteration, which would
    // otherwise undo the swap if a second compact pair follows immediately.
    for (let i = 0; i < visible.length - 1; i++) {
      const curr = visible[i];
      const next = visible[i + 1];
      const currRaw = curr.raw;
      if (curr.type === MESSAGE_TYPES.NOTIFICATION
        && currRaw && typeof currRaw === 'object' && currRaw.isCompactSummary
        && next.type === MESSAGE_TYPES.USER && isCompactCommandMessage(next)) {
        visible[i] = next;
        visible[i + 1] = curr;
        i++; // Skip the swapped pair to keep ordering stable for chained compacts
      }
    }

    return visible;
  }, [messages, cache, getMessageText, normalizeBlocks, t]);

  return {
    normalizeBlocks,
    getMessageText,
    getContentBlocks,
    mergedMessages,
    sentAttachmentsRef,
  };
}
