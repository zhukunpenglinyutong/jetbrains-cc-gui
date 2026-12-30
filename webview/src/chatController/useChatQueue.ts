import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { restoreQueuedCodexSkills } from '../components/ChatInputBox/providers/dollarCommandProvider';
import type { UIStateContextValue } from '../contexts/UIStateContext';
import {
  useMessageQueue, takeQueuedMessageForEdit,
  type UseMessageQueueReturn, type UseMessageSenderOptions, type useMessageSender,
} from '../hooks';
import { useCodexQuestionResponses } from '../hooks/useCodexQuestionResponses';
import { getCodexSupplierSwitchPending, subscribeCodexSupplierSwitch } from '../utils/codexSupplierSwitch';
import {
  getSessionTransitionPending, isTabRecoveryPending, subscribeSessionTransition,
} from '../utils/sessionTransitionState';
import type { ChatControllerModelSlice, SteerRefs } from './controllerOptions';
import { useChatSubmit, type TransitionQueueRefs } from './useChatSubmit';

type Sender = ReturnType<typeof useMessageSender>;

interface ChatQueueOptions extends SteerRefs, TransitionQueueRefs {
  t: TFunction;
  model: ChatControllerModelSlice;
  ui: Pick<UIStateContextValue, 'addToast' | 'setDraftInput' | 'setCurrentView'>;
  currentSessionId: string | null;
  chatInputRef: UseMessageSenderOptions['chatInputRef'];
  sender: Sender;
  forceCreateNewSession: () => void;
  loading: boolean;
  claudeFollowUpActive: boolean;
  turnBlocksSend: boolean;
  steerCapabilities: { steer: boolean };
}

// Hand the queue and sender APIs to the callback layer through its refs
// (registerWindowCallbacks runs once, before these hooks exist).
function bindSteerActions(
  { steerQueueRef, steerSenderRef, sender }: ChatQueueOptions,
  queue: UseMessageQueueReturn,
) {
  steerQueueRef.current = {
    peekQueuedMessage: queue.peekQueuedMessage,
    markSteering: queue.markSteering,
    markSteeredUnconfirmed: queue.markSteeredUnconfirmed,
    markSteeredFailed: queue.markSteeredFailed,
    restoreSteeredFailed: queue.restoreSteeredFailed,
    markSteeredRejected: queue.markSteeredRejected,
    removeSteeredRow: queue.removeSteeredRow,
    restore: queue.restore,
    isSteering: queue.isSteering,
  };
  steerSenderRef.current = { steerMessage: sender.steerMessage };
}

function useSendQueuedMessage(
  { model, currentSessionId, sender, turnBlocksSend }: ChatQueueOptions,
  { peekQueuedMessage, prioritizeForSend, recovery: queueRecovery }: UseMessageQueueReturn,
) {
  const { currentProvider } = model;
  const { interruptSession } = sender;
  const interruptPending = useRef(false);
  useEffect(() => {
    if (!turnBlocksSend) interruptPending.current = false;
  }, [turnBlocksSend]);
  useEffect(() => {
    interruptPending.current = false;
  }, [currentProvider, currentSessionId]);

  return useCallback((id: string) => {
    const item = peekQueuedMessage(id);
    // Only a waiting row may stop the turn: a steering or settled row is already in it.
    if (getSessionTransitionPending() || queueRecovery.paused || queueRecovery.busy || !item || item.dispatching
         || (item.status !== undefined && item.status !== 'queued')) return;
    if (turnBlocksSend && !interruptPending.current) {
      if (!interruptSession()) return;
      interruptPending.current = true;
    }
    prioritizeForSend(id);
  }, [
    peekQueuedMessage, prioritizeForSend, queueRecovery.paused,
    queueRecovery.busy, turnBlocksSend, interruptSession,
  ]);
}

function useEditQueuedMessage(
  { t, ui, chatInputRef, model }: ChatQueueOptions,
  { peekQueuedMessage, dequeueForEdit: dequeueQueuedMessageForEdit }: UseMessageQueueReturn,
) {
  const { currentProvider } = model;
  const { addToast, setDraftInput } = ui;
  // The edit flow has to look at a queued message before it removes it.
  const queuedEditSource = useMemo(
    () => ({ peek: peekQueuedMessage, take: dequeueQueuedMessageForEdit }),
    [peekQueuedMessage, dequeueQueuedMessageForEdit],
  );

  /**
   * Edit a queued message: dequeue it and restore its content and attachments
   * into the input draft as if it had never been sent. An unsent draft that is
   * still in the input is never overwritten — the queued message is appended
   * after it and its attachments are merged in, with a toast explaining the
   * merge. Nothing is removed while the restore could still fail.
   */
  return useCallback((id: string) => {
    const outcome = takeQueuedMessageForEdit(chatInputRef.current, queuedEditSource, id,
      currentProvider === 'codex' ? restoreQueuedCodexSkills : undefined);
    if (outcome.status === 'skills-blocked') {
      addToast(t('chat.queue.skillEditBlocked'), 'warning');
      return;
    }
    if (outcome.status === 'attachments-blocked') {
      // The message keeps its place: restoring it here would drop its files.
      addToast(t('chat.queue.editBlockedAttachments'), 'warning');
      return;
    }
    if (outcome.status === 'images-pending') {
      // Same wait as submit: writing the draft now would cancel the paste.
      addToast(t('chat.pasteImagePreparing'), 'info');
      return;
    }
    if (outcome.status !== 'restored') return;
    const restored = outcome.write;
    setDraftInput(restored.content);
    if (!restored.attachmentsApplied && restored.queuedAttachmentCount > 0) {
      addToast(t('chat.queue.attachmentsNotRestored'), 'warning');
    }
    if (restored.merged) {
      addToast(t('chat.queue.mergedIntoDraft'), 'info');
    }
  }, [queuedEditSource, chatInputRef, addToast, setDraftInput, t, currentProvider]);
}

export function useChatQueue(options: ChatQueueOptions) {
  const {
    t, model, ui, sender, currentSessionId, loading, turnBlocksSend, claudeFollowUpActive,
    steerTurnRef, steerCallbacksRef, steerCapabilities,
    forceCreateNewSession, clearMessageQueueRef, queuedTransitionTokens,
  } = options;
  const { currentProvider } = model;
  const { addToast } = ui;
  const { handleSubmit: hookHandleSubmit, reasoningCapabilitiesUnconfirmed, queueRetryKey } = sender;
  const sessionTransitionPending = useSyncExternalStore(subscribeSessionTransition, getSessionTransitionPending)
    || isTabRecoveryPending(model.tabRecoveryApplied);
  const checkingSupplier = useSyncExternalStore(subscribeCodexSupplierSwitch, getCodexSupplierSwitchPending);
  const queuePaused = sessionTransitionPending || reasoningCapabilitiesUnconfirmed
    || (currentProvider === 'codex' && checkingSupplier);
  const queue = useMessageQueue({
    // Grace while a steer is still waiting for its receipt: the next queued row
    // must not dispatch into the turn that steer belongs to. Only `steering`
    // counts — `steered` / `steered-failed` are settled (design §3.1).
    // The value is read per render; every attempt transition commits queue
    // state, which re-renders this component.
    isLoading: turnBlocksSend || queuePaused
      || (steerCallbacksRef.current?.hasUnsettledSteers() ?? false),
    onExecute: hookHandleSubmit,
    retryKey: queueRetryKey,
    recoveryScope: {
      provider: currentProvider,
      sessionId: currentSessionId,
      transitioning: sessionTransitionPending,
    },
  });
  const { recovery: queueRecovery } = queue;
  bindSteerActions(options, queue);

  // The steer action is only offered during a live turn the runtime can accept
  // it into (design §2.1: the daemon owns the capability, nothing is cached).
  const canSteer = !queueRecovery.paused && !queueRecovery.busy
    && (currentProvider === 'claude' || ((currentProvider === 'codex' || currentProvider === 'pi')
      && steerTurnRef.current.provider === currentProvider
      && !!steerTurnRef.current.turnId && !!steerTurnRef.current.runtimeSessionEpoch))
    && loading && !claudeFollowUpActive && !sessionTransitionPending && steerCapabilities.steer;
  const handleSteerFromQueue = useCallback(
    (id: string) => canSteer ? steerCallbacksRef.current?.handleSteerFromQueue(id) ?? 'blocked' : 'blocked',
    [canSteer, steerCallbacksRef],
  );
  const sendQueuedMessage = useSendQueuedMessage(options, queue);
  const handleEditQueuedMessage = useEditQueuedMessage(options, queue);

  const onCodexAnswerUndelivered = useCallback(() => addToast(t('askUserQuestion.answerNotSent', {
    defaultValue: 'Your answer to the Codex question was not sent because another chat is open now. '
      + 'Return to that chat and send the answer again.',
  }), 'error'), [addToast, t]);
  useCodexQuestionResponses({
    provider: currentProvider,
    threadId: currentSessionId,
    enqueue: queue.enqueue,
    onUndelivered: onCodexAnswerUndelivered,
  });

  const handleSubmit = useChatSubmit({
    model, ui, t, sender, queue, turnBlocksSend, forceCreateNewSession,
    clearMessageQueueRef, queuedTransitionTokens,
  });

  return {
    sessionTransitionPending,
    actions: {
      handleSubmit,
      interruptSession: sender.interruptSession,
      messageQueue: queue.queue,
      queueRecovery,
      dequeueMessage: queue.dequeue,
      handleEditQueuedMessage,
      reorderMessageQueue: queue.reorder,
      requeueMessageQueue: queue.requeue,
      canSteer,
      handleSteerFromQueue,
      handleSendQueuedMessage: queuePaused
        || queueRecovery.paused || queueRecovery.busy ? undefined : sendQueuedMessage,
    },
  };
}
