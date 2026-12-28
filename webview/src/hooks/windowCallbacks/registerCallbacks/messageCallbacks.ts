/**
 * messageCallbacks.ts
 *
 * Registers window bridge callbacks for message management:
 * updateMessages, updateStatus, showLoading, showThinkingStatus,
 * setHistoryData, clearMessages, addErrorMessage,
 * historyLoadComplete, addUserMessage.
 */

import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { getRawUuid } from '../messageSync';
import { registerClaudeFollowUpCallbacks } from './claudeFollowUpCallbacks';
import { registerHistoryPageCallbacks } from './historyPageCallbacks';
import {
  createHistoryRefresh,
  registerHistoryCompletion,
  registerStartupHistory,
  registerTranscriptClear,
} from './messageHistory';
import { cancelPreviousSnapshotTimer, registerSnapshotCallbacks } from './messageSnapshotBuffer';
import { createSnapshotContext } from './messageSnapshotContext';
import { registerMessageDialogs, registerMessageStatus } from './messageStatus';

export function registerMessageCallbacks(
  options: UseWindowCallbacksOptions,
  resetTransientUiState: () => void,
  requestHistoryRenderCommit: (refreshEpoch: number) => void,
): () => void {
  const history = createHistoryRefresh(requestHistoryRenderCommit);
  const snapshots = createSnapshotContext(options, history.refreshRestoredHistoryIfPending);
  registerStartupHistory(options);
  cancelPreviousSnapshotTimer();

  const followUps = registerClaudeFollowUpCallbacks(options);
  const resetHistoryPages = registerHistoryPageCallbacks(options);
  const pending = registerSnapshotCallbacks(snapshots);

  // Registration drains the bridge's startup backlog in delivery order.
  registerMessageStatus(options);
  registerMessageUuid(options);
  registerTranscriptClear(options, { pending, resetHistoryPages, followUps, resetTransientUiState });
  registerMessageDialogs(options);
  registerHistoryCompletion(options, history.requestNativeHistoryRefresh);
  registerUserMessage(options);

  return followUps.flush;
}

function registerMessageUuid({ setMessages, extractRawBlocks }: UseWindowCallbacksOptions) {
  window.patchMessageUuid = (content, uuid) => {
    if (window.__sessionTransitioning) return;
    if (!content || !uuid) return;

    setMessages((prev) => {
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        const message = prev[i];
        if (message.type !== 'user') continue;
        if (getRawUuid(message)) continue;

        const rawTextParts: string[] = [];
        for (const block of extractRawBlocks(message.raw)) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            rawTextParts.push(String(block.text));
          }
        }
        const rawText = rawTextParts.join('\n');
        if ((message.content || '') !== content && rawText !== content) continue;

        const raw: ClaudeMessage['raw'] =
          typeof message.raw === 'object' && message.raw
            ? { ...message.raw, uuid }
            : {
                uuid,
                message: {
                  content: [{ type: 'text' as const, text: message.content || content }],
                },
              };

        const next = [...prev];
        next[i] = {
          ...message,
          raw,
        };
        return next;
      }

      console.debug('[patchMessageUuid] no matching unresolved user message found for content:', content);
      return prev;
    });
  };
}

function registerUserMessage(options: UseWindowCallbacksOptions) {
  const { userPausedRef, isUserAtBottomRef, messagesContainerRef, setMessages } = options;
  window.addUserMessage = (content: string) => {
    if (window.__sessionTransitioning) return;
    window.__resetActiveInterTurnId?.();
    const userMessage: ClaudeMessage = {
      type: 'user',
      content: content || '',
      timestamp: new Date().toISOString(),
    };
    setMessages((prev) => {
      // If the last message is an optimistic message with matching content,
      // skip adding — the frontend already rendered the optimistic copy.
      // Otherwise addUserMessage + optimistic create a brief duplicate until
      // the next updateMessages deduplicates them.
      const lastMsg = prev[prev.length - 1];
      if (lastMsg?.isOptimistic && lastMsg.type === 'user' && lastMsg.content === content) {
        return prev;
      }
      return [...prev, userMessage];
    });
    userPausedRef.current = false;
    isUserAtBottomRef.current = true;
    requestAnimationFrame(() => {
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
    });
  };
}
