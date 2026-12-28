import { useCallback } from 'react';
import type { Attachment, PermissionMode, QueueMessageMetadata } from '../../components/ChatInputBox/types';
import { unsupportedCodexAttachment } from '../../components/ChatInputBox/utils/codexAttachments';
import type { ClaudeContentBlock, ClaudeMessage } from '../../types';
import { sendBridgeEvent } from '../../utils/bridge';
import { getClaudeModelMappingPending } from '../../utils/claudeModelMapping';
import { isOversizedReview, messageText } from '../../utils/claudeMessageText';
import { isCodexModelSwitchPending } from '../../utils/codexModelSwitch';
import { getCodexReasoningCapabilities, isCodexUltraCapabilityUnconfirmed } from '../../utils/codexReasoningCapabilities';
import { getSessionTransitionPending, isTabRecoveryPending } from '../../utils/sessionTransitionState';
import { clearPendingStreamStart, markPendingStreamStart, trackSendPreflight } from '../../utils/streamLifecycle';
import { codexRequiresManualFileReview } from '../modelProviderStateHelpers';
import type { MessageDispatchResult } from '../useMessageQueue';
import type { UseMessageSenderOptions } from '../useMessageSender';
import { createMessageRequestId, fileTagsFromReferences, notifyBridgeUnavailable } from './bridge';
import { useSendMessageToBackend } from './payload';

function buildUserContentBlocks(text: string, attachments?: Attachment[]): ClaudeContentBlock[] {
  const blocks: ClaudeContentBlock[] = [];

  const hasImageAttachments = Array.isArray(attachments) &&
    attachments.some(att => att.mediaType?.startsWith('image/'));

  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (att.mediaType?.startsWith('image/')) {
        blocks.push({
          type: 'image',
          src: `data:${att.mediaType};base64,${att.data}`,
          mediaType: att.mediaType,
        });
      } else {
        blocks.push({
          type: 'attachment',
          fileName: att.fileName,
          mediaType: att.mediaType,
        });
      }
    }
  }

  // Filter placeholder text: skip if there are image attachments and text is placeholder
  const isPlaceholderText = text && text.trim().startsWith('[Uploaded ');

  if (text && !(hasImageAttachments && isPlaceholderText)) {
    blocks.push({ type: 'text', text });
  }

  return blocks;
}

type TurnChecks = Pick<UseMessageSenderOptions,
  | 't' | 'addToast' | 'currentProvider' | 'selectedModel' | 'reasoningEffort'
  | 'codexApprovalPreset' | 'codexSandboxSelection' | 'sdkStatusLoading'
  | 'currentSdkInstalled' | 'setSettingsInitialTab' | 'setCurrentView'
>;

/** Recheck capabilities synchronously, including for callbacks captured before a catalog refresh. */
function canStartTurn({
  t, addToast, currentProvider, selectedModel, reasoningEffort,
  codexApprovalPreset, codexSandboxSelection, sdkStatusLoading, currentSdkInstalled,
  setSettingsInitialTab, setCurrentView,
}: TurnChecks, turnMode: PermissionMode, attachments?: Attachment[]): boolean {
  if (currentProvider === 'codex' && isCodexUltraCapabilityUnconfirmed(selectedModel, reasoningEffort)) {
    addToast(t(getCodexReasoningCapabilities().status === 'unavailable'
      ? 'chat.codexUltraCapabilitiesUnavailable' : 'chat.codexUltraCapabilitiesLoading', {
      defaultValue: getCodexReasoningCapabilities().status === 'unavailable'
        ? 'Could not verify Ultra availability. Retry loading models or choose another effort.'
        : 'Checking Ultra availability. Try sending again when model loading finishes.',
    }), 'info');
    return false;
  }

  // Read the live state: a queued or edited draft can be dispatched after
  // the render that captured `claudeCapabilitiesPending` went stale.
  if (currentProvider === 'claude' && getClaudeModelMappingPending()) {
    return false;
  }

  // Suggest enforces human review and read-only access regardless of saved
  // preferences. A /plan message can override the picker for this turn.
  if (currentProvider === 'codex'
    && !codexRequiresManualFileReview(turnMode)
    && (turnMode === 'auto' || codexApprovalPreset === 'auto')
    && codexSandboxSelection === 'danger-full-access') {
    addToast(t('chat.codexSandboxConflict', {
      defaultValue: 'Codex automatic review cannot use danger-full-access. Choose workspace-write or request approval.',
    }), 'warning');
    return false;
  }

  // Same gate as the input box: a provider that is already installed must
  // not wait on the shared Claude/Codex SDK query.
  if (sdkStatusLoading && !currentSdkInstalled) {
    addToast(t('chat.sdkStatusLoading'), 'info');
    return false;
  }
  if (!currentSdkInstalled) {
    addToast(
      t('chat.sdkNotInstalled', { provider: currentProvider === 'codex' ? 'Codex' : 'Claude Code' }) + ' ' + t('chat.goInstallSdk'),
      'warning'
    );
    setSettingsInitialTab('dependencies');
    setCurrentView('settings');
    return false;
  }

  const unsupported = currentProvider === 'codex' && unsupportedCodexAttachment(attachments);
  if (unsupported) {
    addToast(t('chat.codexImageRequired', { file: unsupported.fileName }), 'warning');
    return false;
  }
  return true;
}

type OptimisticTurn = Pick<UseMessageSenderOptions,
  | 'currentProvider' | 'setMessages' | 'setLoading' | 'setLoadingStartTime'
  | 'isUserAtBottomRef' | 'userPausedRef' | 'messagesContainerRef'
>;

function beginOptimisticTurn({
  currentProvider, setMessages, setLoading, setLoadingStartTime,
  isUserAtBottomRef, userPausedRef, messagesContainerRef,
}: OptimisticTurn, text: string, userContentBlocks: ClaudeContentBlock[]) {
  const clientMessageId = createMessageRequestId();
  const userMessage: ClaudeMessage = {
    type: 'user',
    content: text || '',
    timestamp: new Date().toISOString(),
    isOptimistic: true,
    raw: { clientMessageId, message: { content: userContentBlocks } },
  };
  window.__resetActiveInterTurnId?.();
  setMessages((prev) => [...prev, userMessage]);

  // Set loading state
  setLoading(true);
  setLoadingStartTime(Date.now());
  // Arm the pending-stream-start marker: until this turn's [STREAM_START]
  // (or an error snapshot) arrives, late backend cleanup echoes from a just
  // interrupted turn must not reset the loading state (see streamLifecycle.ts).
  markPendingStreamStart(currentProvider === 'codex' || currentProvider === 'claude' ? clientMessageId : undefined);

  // Scroll to bottom
  userPausedRef.current = false;
  isUserAtBottomRef.current = true;
  requestAnimationFrame(() => {
    if (messagesContainerRef.current) {
      messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
    }
  });
  return { clientMessageId, userMessage };
}

function rollbackTurn({
  setMessages, setLoading, setLoadingStartTime, setStreamingActive,
}: Pick<UseMessageSenderOptions,
  'setMessages' | 'setLoading' | 'setLoadingStartTime' | 'setStreamingActive'
>, userMessage: ClaudeMessage) {
  clearPendingStreamStart();
  setLoading(false);
  setLoadingStartTime(null);
  setStreamingActive(false);
  // The queue/draft still owns refused work; remove only this speculative
  // bubble so retrying it cannot produce a duplicate user message.
  const id = typeof userMessage.raw === 'object' ? userMessage.raw?.clientMessageId : undefined;
  setMessages(prev => prev.filter(message => message !== userMessage
    && !(id && message.isOptimistic && typeof message.raw === 'object' && message.raw?.clientMessageId === id)));
}

/** Both direct and queued submissions reach this same turn boundary. */
export function useExecuteMessage(options: UseMessageSenderOptions) {
  const sendMessageToBackend = useSendMessageToBackend(options);
  const {
    currentProvider, selectedModel, reasoningEffort, sdkStatusLoading, currentSdkInstalled,
    codexApprovalPreset = 'request', codexSandboxSelection = 'workspace-write',
    tabRecoveryApplied, permissionMode, selectedAgent, addToast, t,
    setSettingsInitialTab, setCurrentView, chatInputRef, messagesContainerRef,
    isUserAtBottomRef, userPausedRef, setMessages, setLoading, setLoadingStartTime, setStreamingActive,
  } = options;

  // The controller owns stable setters and refs. Keep the callback tied to
  // dispatch inputs, independent of the options object allocated per render.
  return useCallback(function executeMessage(
    content: string,
    attachments?: Attachment[],
    fileReferences?: Record<string, string>,
    permissionModeOverride?: PermissionMode,
    metadata?: QueueMessageMetadata,
  ): MessageDispatchResult {
    if (isTabRecoveryPending(tabRecoveryApplied) || getSessionTransitionPending()
      || (currentProvider === 'codex' && isCodexModelSwitchPending())) return 'blocked';
    // Expand inline quote chips (tokens) into their full Markdown blockquotes.
    const text = messageText(content, currentProvider === 'claude' ? fileReferences : undefined);
    if (isOversizedReview(text)) {
      addToast(t('markdownReview.tooLarge'), 'warning');
      return 'blocked';
    }
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    const turnMode = permissionModeOverride ?? permissionMode;
    if (!canStartTurn({
      t, addToast, currentProvider, selectedModel, reasoningEffort, sdkStatusLoading, currentSdkInstalled,
      codexApprovalPreset, codexSandboxSelection, setSettingsInitialTab, setCurrentView,
    }, turnMode, attachments)) return 'blocked';

    const userContentBlocks = buildUserContentBlocks(text, attachments);
    if (userContentBlocks.length === 0) return 'handled';
    const { clientMessageId, userMessage } = beginOptimisticTurn({
      currentProvider, setMessages, setLoading, setLoadingStartTime,
      isUserAtBottomRef, userPausedRef, messagesContainerRef,
    }, text, userContentBlocks);

    const providerSynced = sendBridgeEvent('set_provider', currentProvider);
    const agent = selectedAgent ? {
      id: selectedAgent.id,
      name: selectedAgent.name,
      prompt: selectedAgent.prompt,
    } : null;

    const fileTags = metadata?.fileTags ?? (fileReferences === undefined
      ? (chatInputRef.current?.getFileTags() ?? []).map(({ displayPath, absolutePath }) => ({ displayPath, absolutePath }))
      : fileTagsFromReferences(fileReferences));

    const sent = providerSynced && sendMessageToBackend({
      text, attachments, agent, fileTags: fileTags.length ? fileTags : null,
      permissionMode: turnMode, clientMessageId, skills: metadata?.skills,
    });
    const rollback = () => rollbackTurn({ setMessages, setLoading, setLoadingStartTime, setStreamingActive }, userMessage);
    if (sent) {
      trackSendPreflight(clientMessageId, rollback);
      return 'started';
    }

    rollback();
    notifyBridgeUnavailable({ addToast, t });
    return 'refused';
  }, [
    sdkStatusLoading, currentSdkInstalled, tabRecoveryApplied, currentProvider, selectedModel, reasoningEffort,
    permissionMode, codexApprovalPreset, codexSandboxSelection, selectedAgent, sendMessageToBackend, addToast, t,
  ]);
}
