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
import { parseRawMessage } from '../../../utils/rawMessage';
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
  const resetAppliedBaseline = () => {
    snapshots.appliedBaseline = null;
  };
  const resetHistoryPages = registerHistoryPageCallbacks(options, resetAppliedBaseline);
  const pending = registerSnapshotCallbacks(snapshots);

  // Registration drains the bridge's startup backlog in delivery order.
  registerMessageStatus(options);
  registerMessageUuid(options);
  registerTranscriptClear(options, {
    pending, resetHistoryPages, followUps, resetTransientUiState, resetAppliedBaseline,
  });
  registerMessageDialogs(options);
  registerHistoryCompletion(options, history.requestNativeHistoryRefresh);
  registerUserMessage(options);

  return followUps.flush;
}

function registerMessageUuid({ setMessages, extractRawBlocks }: UseWindowCallbacksOptions) {
  window.patchMessageUuid = (content, uuid, clientMessageId) => {
    if (window.__sessionTransitioning) return;
    if (!content || !uuid) return;

    setMessages((prev) => {
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        const message = prev[i];
        if (message.type !== 'user') continue;
        const raw = parseRawMessage(message.raw);
        if (typeof raw?.uuid === 'string' && raw.uuid) continue;

        // Only sends without an ID can fall back to text shared by multiple turns.
        if (clientMessageId) {
          if (raw?.clientMessageId !== clientMessageId) continue;
        } else if (message.content !== content) {
          const text = extractRawBlocks(message.raw)
            .flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
            .join('\n');
          if (text !== content) continue;
        }

        const next = [...prev];
        next[i] = {
          ...message,
          raw: raw ? { ...raw, uuid } : {
            uuid,
            message: { content: [{ type: 'text', text: message.content || content }] },
          },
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
