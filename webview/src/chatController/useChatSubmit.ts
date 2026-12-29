import { useCallback, useEffect, type RefObject } from 'react';
import type { TFunction } from 'i18next';
import type { ChatScreenProps } from '../components/ChatScreen';
import type { Attachment } from '../components/ChatInputBox/types';
import { hasNativeSideQuestionCommand } from '../components/ChatInputBox/providers/slashCommandProvider';
import type { UIStateContextValue } from '../contexts/UIStateContext';
import type { UseMessageQueueReturn, useMessageSender } from '../hooks';
import { isLocalContextCommand } from '../hooks/useMessageSender';
import { isCodexEffortIndependentCommand, parseCodexCommand } from '../hooks/codexCommandDispatcher';
import { isCodexUltraCapabilityUnconfirmed } from '../utils/codexReasoningCapabilities';
import { getCodexSupplierSwitchPending } from '../utils/codexSupplierSwitch';
import { getClaudeModelMappingPending } from '../utils/claudeModelMapping';
import { isLocalSideQuestionCommand } from '../utils/sideQuestion';
import {
  getSessionTransitionPending, getSessionTransitionToken, isTabRecoveryPending, subscribeSessionTransition,
} from '../utils/sessionTransitionState';
import type { ChatControllerModelSlice } from './controllerOptions';

export interface TransitionQueueRefs {
  clearMessageQueueRef: RefObject<() => void>;
  queuedTransitionTokens: RefObject<Map<string, string | null>>;
}

function useTransitionQueue(
  { clearMessageQueueRef, queuedTransitionTokens }: TransitionQueueRefs,
  clearQueue: UseMessageQueueReturn['clearQueue'],
) {
  // Point the session-transition indirection at the real clearQueue.
  useEffect(() => {
    clearMessageQueueRef.current = () => {
      const token = getSessionTransitionToken();
      clearQueue(item => queuedTransitionTokens.current.get(item.id) === token);
    };
  }, [clearQueue, clearMessageQueueRef, queuedTransitionTokens]);

  // Once the switch settles, those messages belong to whichever session won.
  // A later reset drops them.
  useEffect(() => subscribeSessionTransition(() => {
    if (!getSessionTransitionPending()) queuedTransitionTokens.current.clear();
  }), [queuedTransitionTokens]);
}

interface LocalCommandActions {
  currentProvider: string;
  handleModeSelect: ChatControllerModelSlice['handleModeSelect'];
  setCurrentView: UIStateContextValue['setCurrentView'];
  addToast: UIStateContextValue['addToast'];
  t: TFunction;
  hookHandleSubmit: ReturnType<typeof useMessageSender>['handleSubmit'];
}

// Session ownership is resolved before this point. Local commands work even while loading.
function handleLocalCommand(
  text: string,
  content: string,
  attachments: Attachment[] | undefined,
  { currentProvider, handleModeSelect, setCurrentView, addToast, t, hookHandleSubmit }: LocalCommandActions,
): boolean {
  if (!text.startsWith('/')) return false;
  const parsedCommand = parseCodexCommand(text);
  // /resume - open history view
  if (parsedCommand?.kind === 'resume') {
    setCurrentView('history');
    return true;
  }
  // /plan - switch to plan mode (Claude only; Codex sends as normal text).
  // Claude keeps the legacy behavior for `/plan <args>`: switch the mode
  // instead of leaking the literal command text to the model.
  if (parsedCommand?.kind === 'plan' && currentProvider === 'claude') {
    handleModeSelect('plan');
    addToast(t('chat.planModeEnabled', { defaultValue: 'Plan mode enabled' }), 'info');
    return true;
  }
  // /context answered by the plugin works even while loading. OMP's own /context is an ordinary message.
  if (isLocalContextCommand(text, currentProvider)) {
    hookHandleSubmit(content, attachments);
    return true;
  }
  // Workspace/settings reads remain available while native work is waiting.
  if (currentProvider === 'codex' && ['diff', 'approvals'].includes(parsedCommand?.kind ?? '')) {
    hookHandleSubmit(content, attachments);
    return true;
  }
  return false;
}

interface SubmitOptions extends TransitionQueueRefs {
  model: Pick<ChatControllerModelSlice,
    'currentProvider' | 'selectedModel' | 'reasoningEffort' | 'handleModeSelect' | 'tabRecoveryApplied'>;
  ui: Pick<UIStateContextValue, 'setCurrentView' | 'addToast'>;
  t: TFunction;
  sender: Pick<ReturnType<typeof useMessageSender>, 'handleSubmit' | 'queueRetryKey'>;
  queue: Pick<UseMessageQueueReturn, 'enqueue' | 'clearQueue' | 'noteDirectSend' | 'shouldEnqueue'>;
  turnBlocksSend: boolean;
  forceCreateNewSession: () => void;
}

/** Route lifecycle commands first, then local actions and finally provider turns. */
export function useChatSubmit({
  model, ui, t, sender, queue, turnBlocksSend, forceCreateNewSession,
  clearMessageQueueRef, queuedTransitionTokens,
}: SubmitOptions) {
  const { currentProvider, selectedModel, reasoningEffort, handleModeSelect } = model;
  const { addToast, setCurrentView } = ui;
  const { handleSubmit: hookHandleSubmit, queueRetryKey } = sender;
  const { enqueue: enqueueMessage, clearQueue, shouldEnqueue, noteDirectSend } = queue;
  useTransitionQueue({ clearMessageQueueRef, queuedTransitionTokens }, clearQueue);

  return useCallback<ChatScreenProps['onSubmit']>((content, attachments, metadata, target) => {
    const text = content.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (!text && !hasAttachments) return;
    if (isTabRecoveryPending(model.tabRecoveryApplied) && target !== 'outgoing') return;
    // Only an advertised native /btw may enter a provider's main queue, including during a switch.
    if (isLocalSideQuestionCommand(text) && (currentProvider === 'claude' || !hasNativeSideQuestionCommand())) {
      if (target !== 'outgoing' && !getSessionTransitionPending()) hookHandleSubmit(content, attachments);
      return;
    }
    if (target === 'outgoing') {
      enqueueMessage(content, attachments, metadata);
      return;
    }
    // A timed-out swap can be explicitly retried; /new is a lifecycle action
    // and must not become a queued model message behind that same swap.
    if (parseCodexCommand(text)?.kind === 'new') {
      forceCreateNewSession();
      return;
    }
    if (getSessionTransitionPending()) {
      queuedTransitionTokens.current.set(enqueueMessage(content, attachments, metadata), getSessionTransitionToken());
      return;
    }

    if (handleLocalCommand(text, content, attachments, {
      currentProvider, handleModeSelect, setCurrentView, addToast, t, hookHandleSubmit,
    })) return;

    // A switch can begin after the composer clears its draft. Keep the row
    // for explicit retry so a failed switch never routes it to the old supplier.
    const needsCodexModel = currentProvider === 'codex' && !isCodexEffortIndependentCommand(parseCodexCommand(text));
    if (needsCodexModel && getCodexSupplierSwitchPending()) {
      enqueueMessage(content, attachments, metadata, 'refused');
      addToast(t('chat.codexSupplierSwitchPending'), 'info');
      return;
    }
    // The input defers dispatch after clearing its draft. If capabilities were
    // invalidated in that gap, preserve this submission in the paused queue.
    const capabilitiesPending = (currentProvider === 'claude' && getClaudeModelMappingPending())
      || needsCodexModel && isCodexUltraCapabilityUnconfirmed(selectedModel, reasoningEffort);
    if (shouldEnqueue() || turnBlocksSend || capabilitiesPending) {
      enqueueMessage(content, attachments, metadata);
      return;
    }
    const dispatch = hookHandleSubmit(content, attachments, metadata?.fileReferences, metadata);
    if (dispatch === 'blocked' || dispatch === 'refused') {
      enqueueMessage(content, attachments, metadata, dispatch === 'refused' ? 'refused' : { retryKey: queueRetryKey });
    } else if (dispatch === 'started') {
      noteDirectSend(content, attachments, metadata);
    }
  }, [
    shouldEnqueue, turnBlocksSend, enqueueMessage, noteDirectSend, hookHandleSubmit, queueRetryKey,
    forceCreateNewSession, currentProvider, selectedModel, reasoningEffort, handleModeSelect,
    setCurrentView, addToast, t, model.tabRecoveryApplied, queuedTransitionTokens,
  ]);
}
