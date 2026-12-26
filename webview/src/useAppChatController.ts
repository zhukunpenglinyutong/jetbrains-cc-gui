import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getSessionTransitionPending, getSessionTransitionToken, isTabRecoveryPending, subscribeSessionTransition } from './utils/sessionTransitionState';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useScrollBehavior,
  useSessionManagement,
  useStreamingMessages,
  useWindowCallbacks,
  useRewindHandlers,
  useHistoryLoader,
  useMessageQueue,
  takeQueuedMessageForEdit,
  useMessageProcessing,
  useMessageSender,
  useChatComputations,
} from './hooks';
import type { UseWindowCallbacksOptions, UseMessageSenderOptions } from './hooks';
import type {
  SteerCallbacksApi,
  SteerQueueApi,
  SteerTurn,
  SteerSenderApi,
} from './hooks/useWindowCallbacks';
import { isLocalContextCommand } from './hooks/useMessageSender';
import { restoreQueuedCodexSkills } from './components/ChatInputBox/providers/dollarCommandProvider';
import { hasNativeSideQuestionCommand } from './components/ChatInputBox/providers/slashCommandProvider';
import { isLocalSideQuestionCommand } from './utils/sideQuestion';
import { useCodexQuestionResponses } from './hooks/useCodexQuestionResponses';
import { isCodexEffortIndependentCommand, parseCodexCommand } from './hooks/codexCommandDispatcher';
import { isCodexUltraCapabilityUnconfirmed } from './utils/codexReasoningCapabilities';
import { getClaudeModelMappingPending } from './utils/claudeModelMapping';
import { useCodexTurnActivity } from './hooks/useCodexTurnActivity';
import { useClaudeFollowUpActivity } from './hooks/useClaudeFollowUpActivity';
import { useCodexCompactionStatus } from './hooks/useCodexCompactionStatus';
import type { ChatInputBoxHandle, PermissionMode } from './components/ChatInputBox/types';
import type { ChatScreenProps } from './components/ChatScreen';
import { useSubagentContextValues, useSetTaskEvents } from './contexts/SubagentContext';
import { useMessages } from './contexts/MessagesContext';
import { useSession } from './contexts/SessionContext';
import { useUIState } from './contexts/UIStateContext';
import { useDialogs } from './contexts/DialogContext';
import type { ApplyHistoryModel } from './applyHistoryModel';
import { startupHistoryStateForSession, type StartupHistoryLoadState } from './types/startupHistory';
import { useCodexPlanState } from './hooks/useCodexPlanState';
import { useFileUndo } from './hooks/useFileUndo';
import { sendBridgeEvent } from './utils/bridge';

/**
 * Subset of useModelProviderState's return consumed by this controller.
 * Field types are indexed from the option/props interfaces the values are
 * passed to (identical to what App.tsx wires today).
 */
export interface ChatControllerModelSlice {
  currentProvider: ChatScreenProps['currentProvider'];
  selectedModel: UseMessageSenderOptions['selectedModel'];
  permissionMode: UseMessageSenderOptions['permissionMode'];
  selectedAgent: UseMessageSenderOptions['selectedAgent'];
  sdkStatusLoading: UseMessageSenderOptions['sdkStatusLoading'];
  currentSdkInstalled: UseMessageSenderOptions['currentSdkInstalled'];
  codexNativeAutoReviewAvailable: UseMessageSenderOptions['codexNativeAutoReviewAvailable'];
  reasoningEffort: UseMessageSenderOptions['reasoningEffort'];
  claudeUltracode?: UseMessageSenderOptions['claudeUltracode'];
  geminiSandbox?: UseMessageSenderOptions['geminiSandbox'];
  codexFastMode: UseMessageSenderOptions['codexFastMode'];
  codexCollaborationMode: UseMessageSenderOptions['codexCollaborationMode'];
  codexApprovalPreset: UseMessageSenderOptions['codexApprovalPreset'];
  codexSandboxSelection: UseMessageSenderOptions['codexSandboxSelection'];
  dshPreset: UseMessageSenderOptions['dshPreset'];
  ompApprovalMode: UseMessageSenderOptions['ompApprovalMode'];
  longContextEnabled: UseMessageSenderOptions['longContextEnabled'];
  handleModeSelect: (mode: PermissionMode) => void;
  handleProviderSelect: (providerId: string) => void;
  currentProviderRef: UseWindowCallbacksOptions['currentProviderRef'];
  syncActiveProviderModelMapping: UseWindowCallbacksOptions['syncActiveProviderModelMapping'];
  setPermissionMode: UseWindowCallbacksOptions['setPermissionMode'];
  setCurrentProvider: UseWindowCallbacksOptions['setCurrentProvider'];
  setTabRecoveryApplied?: UseWindowCallbacksOptions['setTabRecoveryApplied'];
  setCodexCollaborationMode?: UseWindowCallbacksOptions['setCodexCollaborationMode'];
  tabRecoveryApplied?: boolean;
  setClaudePermissionMode: UseWindowCallbacksOptions['setClaudePermissionMode'];
  setCodexPermissionMode: UseWindowCallbacksOptions['setCodexPermissionMode'];
  setSelectedClaudeModel: UseWindowCallbacksOptions['setSelectedClaudeModel'];
  setSelectedCodexModel: UseWindowCallbacksOptions['setSelectedCodexModel'];
  setSelectedGeminiModel?: UseWindowCallbacksOptions['setSelectedGeminiModel'];
  setGeminiPermissionMode?: UseWindowCallbacksOptions['setGeminiPermissionMode'];
  cliStateSetters?: UseWindowCallbacksOptions['cliStateSetters'];
  setLongContextEnabled: UseWindowCallbacksOptions['setLongContextEnabled'];
  setReasoningEffort: UseWindowCallbacksOptions['setReasoningEffort'];
  setClaudeUltracode?: UseWindowCallbacksOptions['setClaudeUltracode'];
  setGeminiSandbox?: UseWindowCallbacksOptions['setGeminiSandbox'];
  setCodexFastMode: UseWindowCallbacksOptions['setCodexFastMode'];
  setProviderConfigVersion: UseWindowCallbacksOptions['setProviderConfigVersion'];
  setActiveProviderConfig: UseWindowCallbacksOptions['setActiveProviderConfig'];
  setClaudeSettingsAlwaysThinkingEnabled: UseWindowCallbacksOptions['setClaudeSettingsAlwaysThinkingEnabled'];
  setStreamingEnabledSetting: UseWindowCallbacksOptions['setStreamingEnabledSetting'];
  setSendShortcut: UseWindowCallbacksOptions['setSendShortcut'];
  setAutoOpenFileEnabled: UseWindowCallbacksOptions['setAutoOpenFileEnabled'];
  setSdkStatus: UseWindowCallbacksOptions['setSdkStatus'];
  setSdkStatusLoaded: UseWindowCallbacksOptions['setSdkStatusLoaded'];
  setSdkStatusError: UseWindowCallbacksOptions['setSdkStatusError'];
  setSelectedAgent: UseWindowCallbacksOptions['setSelectedAgent'];
  setUsagePercentage: UseWindowCallbacksOptions['setUsagePercentage'];
  setUsageUsedTokens: UseWindowCallbacksOptions['setUsageUsedTokens'];
  setUsageMaxTokens: UseWindowCallbacksOptions['setUsageMaxTokens'];
}

interface UseAppChatControllerOptions {
  model: ChatControllerModelSlice;
  applyHistoryModel: ApplyHistoryModel;
  setPermissionDialogTimeoutSeconds: Dispatch<SetStateAction<number>>;
}

/**
 * Chat orchestration extracted verbatim from App.tsx: scroll/streaming state,
 * session management, bridge window callbacks, message processing/sending,
 * the message queue, chat-view computations, and rewind handlers. Context
 * values are consumed directly here (same convention as ChatScreen /
 * AppDialogs) so App only receives the values its layout regions need.
 */
export const useAppChatController = ({
  model,
  applyHistoryModel,
  setPermissionDialogTimeoutSeconds,
}: UseAppChatControllerOptions) => {
  const { t } = useTranslation();

  // ── Dialog management (DialogContext) ──
  const {
    openPermissionDialog,
    openAskUserQuestionDialog,
    openPlanApprovalDialog,
    forceClosePermissionDialog,
    forceCloseAskUserQuestionDialog,
    forceClosePlanApprovalDialog,
    openContextUsageDialog,
    updateContextUsageData,
    closeContextUsageDialog,
    setRewindDialogOpen, setCurrentRewindRequest,
    isRewinding, setIsRewinding, setRewindSelectDialogOpen,
  } = useDialogs();

  // ── Messages flow state (MessagesContext) ──
  const {
    messages, setMessages,
    subagentHistories, setSubagentHistories,
    setStatus,
    loading, setLoading, setLoadingStartTime,
    setIsThinking,
    streamingActive, setStreamingActive,
  } = useMessages();

  // task_events live in TaskEventProvider (SubagentContext) so their updates do
  // not re-render every MessagesContext consumer.
  const setTaskEvents = useSetTaskEvents();

  // ── Session state (SessionContext) ──
  const {
    currentSessionId, setCurrentSessionId,
    customSessionTitle, setCustomSessionTitle,
    restoredSessionTitle, setRestoredSessionTitle,
    historyData, setHistoryData,
    regeneratingTitleSessionIds, setRegeneratingTitleSessionIds,
    currentSessionIdRef, customSessionTitleRef, historyDataRef,
  } = useSession();

  // ── UI state (UIStateContext) ──
  const {
    currentView, setCurrentView,
    setSettingsInitialTab,
    addToast, clearToasts,
    setContextInfo,
    setDraftInput,
  } = useUIState();

  const chatInputRef = useRef<ChatInputBoxHandle>(null);
  const [startupHistoryLoadState, setStartupHistoryLoadState] = useState<StartupHistoryLoadState | null>(null);

  useEffect(() => {
    setStartupHistoryLoadState(previous => startupHistoryStateForSession(previous, currentSessionId));
  }, [currentSessionId]);

  const {
    currentProvider, selectedModel, permissionMode,
    selectedAgent, sdkStatusLoading, currentSdkInstalled,
    codexNativeAutoReviewAvailable,
    reasoningEffort, claudeUltracode, geminiSandbox, codexFastMode, codexCollaborationMode, codexApprovalPreset,
    codexSandboxSelection, dshPreset, ompApprovalMode, longContextEnabled,
    handleModeSelect, handleProviderSelect,
    currentProviderRef, syncActiveProviderModelMapping,
    setPermissionMode, setCurrentProvider,
    setClaudePermissionMode, setCodexPermissionMode,
    setSelectedClaudeModel, setSelectedCodexModel, setSelectedGeminiModel, setGeminiPermissionMode,
    setLongContextEnabled, setReasoningEffort, setClaudeUltracode, setGeminiSandbox, setCodexFastMode,
    setProviderConfigVersion, setActiveProviderConfig,
    setClaudeSettingsAlwaysThinkingEnabled, setStreamingEnabledSetting,
    setSendShortcut, setAutoOpenFileEnabled,
    setSdkStatus, setSdkStatusLoaded, setSdkStatusError, setSelectedAgent,
    setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
  } = model;

  const codexTurnActive = useCodexTurnActivity(currentProvider, currentSessionId);
  // A background follow-up turn occupies the Claude runtime without ever
  // claiming `loading`; keep the stop button and the submission queue alive.
  const claudeFollowUpActive = useClaudeFollowUpActivity(currentProvider, currentSessionId);
  const foregroundOrFollowUpActive = loading || claudeFollowUpActive;
  const { pending: codexCompactionPending, startedAt: codexCompactionStartedAt,
    startCompaction: startCodexCompaction } = useCodexCompactionStatus({
    provider: currentProvider, threadId: currentSessionId, t, setMessages, setLoading, setLoadingStartTime,
  });
  const {
    plan: codexPlan,
    executionPending: codexPlanExecutionPending,
    executePlan: executeCodexPlan,
  } = useCodexPlanState({
    provider: currentProvider,
    threadId: currentSessionId,
    permissionMode,
    turnActive: loading || codexTurnActive || codexCompactionPending,
  });

  // ── Scroll behavior ──
  const {
    messagesContainerRef, messagesEndRef, inputAreaRef,
    isUserAtBottomRef, isAutoScrollingRef, userPausedRef,
  } = useScrollBehavior({ currentView, messages, loading, streamingActive });

  // ── Streaming messages ──
  const {
    streamingContentRef, streamingThinkingRef, isStreamingRef,
    streamingMessageIndexRef, contentUpdateTimeoutRef, thinkingUpdateTimeoutRef,
    lastContentUpdateRef, lastThinkingUpdateRef, autoExpandedThinkingKeysRef,
    streamingTurnIdRef, turnIdCounterRef, recordStreamingBlockReset,
    clearStreamingBlockResets,
    replaySnapshotStateRef, seedReplayStreamingBaseline,
    findLastAssistantIndex, extractRawBlocks,
    getOrCreateStreamingAssistantIndex, patchAssistantForStreaming,
    captureStreamingAssistantPatch,
  } = useStreamingMessages();

  // Ref indirection breaks a hook-ordering cycle: useSessionManagement wants the
  // message queue's clearQueue, but that hook sits further down the chain
  // (useMessageQueue needs executeMessage, which needs forceCreateNewSession
  // from useSessionManagement). The stable wrapper keeps beginSessionTransition's
  // useCallback from re-creating on every render.
  const clearMessageQueueRef = useRef<() => void>(() => {});
  // A retry can supersede a slow load without lifting the queue barrier.
  // Only the accepted request can take its queued messages to the new chat.
  const queuedTransitionTokens = useRef(new Map<string, string | null>());
  const clearQueuedMessages = useCallback(() => {
    clearMessageQueueRef.current();
  }, []);

  // ── Steer wiring ──
  // The callback layer registers once on mount, before the queue and sender
  // hooks exist, so both reach it through refs (filled in below).
  const steerQueueRef = useRef<SteerQueueApi | null>(null);
  const steerSenderRef = useRef<SteerSenderApi | null>(null);
  const steerCallbacksRef = useRef<SteerCallbacksApi | null>(null);
  // Live steer capability advertised by the daemon (`onSteerCapabilities`).
  // It gates the steer action only; a stale copy would be a permission nobody
  // enforces, so nothing is cached beyond the current turn.
  const [steerCapabilities, setSteerCapabilities] = useState<{ steer: boolean }>({ steer: false });
  // Native thread/turn the latest capability probe answered for. A steer is
  // dispatched under this identity so a click that lags a turn change is
  // refused by the daemon instead of rewriting the next turn (opinion 1).
  const steerTurnRef = useRef<SteerTurn>({ threadId: '', turnId: '' });
  useEffect(() => {
    const target = steerTurnRef.current;
    if ((target.threadId && target.threadId !== currentSessionId)
        || (target.sessionId && target.sessionId !== currentSessionId)
        || (currentProvider !== 'codex' && (target.requestId || target.runtimeSessionEpoch))) {
      steerTurnRef.current = { threadId: '', turnId: '' };
      setSteerCapabilities({ steer: false });
    }
  }, [currentSessionId, currentProvider]);

  // ── Session management ──
  const {
    showNewSessionConfirm, showInterruptConfirm,
    suppressNextStatusToastRef,
    createNewSession, forceCreateNewSession,
    forceCreateNewSessionWithProvider,
    handleConfirmNewSession, handleCancelNewSession,
    handleConfirmInterrupt, handleCancelInterrupt,
    loadHistorySession, deleteHistorySession, deleteHistorySessions, exportHistorySession,
    toggleFavoriteSession, updateHistoryTitle, applyHistoryTitleLocal, regenerateHistoryTitle,
    settleTitleRegeneration, convertToCliSession,
  } = useSessionManagement({
    messages, loading: foregroundOrFollowUpActive, historyData, currentSessionId, currentSessionIdRef, currentProvider,
    setHistoryData, setRegeneratingTitleSessionIds, setMessages, setCurrentView, setCurrentSessionId,
    setCustomSessionTitle, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
    setStatus, setLoading, setIsThinking, setStreamingActive,
    setTaskEvents,
    setSubagentHistories,
    clearToasts, addToast, t,
    applyHistoryModel,
    clearQueuedMessages,
  });

  useHistoryLoader({ currentView, currentProvider });

  // ── Window callbacks (bridge communication) ──
  useWindowCallbacks({
    t, addToast, clearToasts,
    setMessages, setStatus, setLoading, setLoadingStartTime,
    setIsThinking, setStreamingActive, setHistoryData,
    setCurrentSessionId, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
    setPermissionMode, setCurrentProvider, setClaudePermissionMode, setCodexPermissionMode,
    cliStateSetters: model.cliStateSetters,
    setTabRecoveryApplied: model.setTabRecoveryApplied,
    setCodexCollaborationMode: model.setCodexCollaborationMode,
    setSelectedClaudeModel, setSelectedCodexModel, setSelectedGeminiModel, setGeminiPermissionMode,
    setLongContextEnabled, setReasoningEffort, setClaudeUltracode, setGeminiSandbox, setCodexFastMode,
    setProviderConfigVersion, setActiveProviderConfig,
    setClaudeSettingsAlwaysThinkingEnabled, setStreamingEnabledSetting,
    setSendShortcut, setAutoOpenFileEnabled,
    setSdkStatus, setSdkStatusLoaded, setSdkStatusError,
    setIsRewinding, setRewindDialogOpen, setCurrentRewindRequest,
    setContextInfo, setSelectedAgent,
    setSubagentHistories,
    setTaskEvents,
    currentProviderRef, messagesContainerRef, isUserAtBottomRef, userPausedRef,
    suppressNextStatusToastRef,
    streamingContentRef, streamingThinkingRef, isStreamingRef,
    autoExpandedThinkingKeysRef,
    streamingMessageIndexRef,
    streamingTurnIdRef, turnIdCounterRef, recordStreamingBlockReset,
    clearStreamingBlockResets,
    replaySnapshotStateRef, seedReplayStreamingBaseline,
    lastContentUpdateRef, contentUpdateTimeoutRef,
    lastThinkingUpdateRef, thinkingUpdateTimeoutRef,
    findLastAssistantIndex, extractRawBlocks,
    getOrCreateStreamingAssistantIndex, patchAssistantForStreaming,
    captureStreamingAssistantPatch,
    syncActiveProviderModelMapping,
    openPermissionDialog, openAskUserQuestionDialog, openPlanApprovalDialog,
    forceClosePermissionDialog, forceCloseAskUserQuestionDialog, forceClosePlanApprovalDialog,
    openContextUsageDialog, updateContextUsageData,
    closeContextUsageDialog,
    customSessionTitleRef, currentSessionIdRef, historyDataRef, updateHistoryTitle, applyHistoryTitleLocal,
    setCustomSessionTitle,
    setRegeneratingTitleSessionIds, settleTitleRegeneration,
    setRestoredSessionTitle,
    setPermissionDialogTimeoutSeconds,
    setStartupHistoryLoadState,
    clearQueuedMessages,
    // Steer: the callback layer owns receipts; the queue/sender APIs arrive
    // through refs once their hooks below have been created.
    steerQueueRef,
    steerSenderRef,
    steerCallbacksRef,
    applySteerCapabilities: setSteerCapabilities,
    steerTurnRef,
    // A session/provider switch invalidates the previous runtime's answer; the
    // next turn's probe must advertise support again before the button renders.
    resetSteerCapabilities: () => {
      setSteerCapabilities({ steer: false });
      steerTurnRef.current = { threadId: '', turnId: '' };
    },
  });

  // ── Message processing ──
  const {
    getMessageText, getContentBlocks,
    mergedMessages,
  } = useMessageProcessing({ messages, currentSessionId, t });

  // ── Message sender ──
  // A CLI switch starts a new conversation but keeps the unsent draft in place.
  const wrappedHandleProviderSelect = useCallback((providerId: string) => {
    if (isTabRecoveryPending(model.tabRecoveryApplied) || providerId === currentProvider) return;
    forceCreateNewSessionWithProvider(providerId, () => handleProviderSelect(providerId));
  }, [currentProvider, forceCreateNewSessionWithProvider, handleProviderSelect, model.tabRecoveryApplied]);

  const {
    handleSubmit: hookHandleSubmit,
    steerMessage: hookSteerMessage,
    interruptSession,
    reasoningCapabilitiesUnconfirmed,
    queueRetryKey,
  } = useMessageSender({
    t, addToast,
    currentProvider, selectedModel, permissionMode, reasoningEffort, claudeUltracode, geminiSandbox, selectedAgent, codexFastMode,
    tabRecoveryApplied: model.tabRecoveryApplied,
    codexCollaborationMode, codexApprovalPreset, codexSandboxSelection,
    codexNativeAutoReviewAvailable, dshPreset, ompApprovalMode,
    sdkStatusLoading, currentSdkInstalled,
    chatInputRef, messagesContainerRef,
    isUserAtBottomRef, userPausedRef, isStreamingRef,
    setMessages, setLoading, setLoadingStartTime, setStreamingActive,
    setSettingsInitialTab, setCurrentView,
    forceCreateNewSession,
    handleModeSelect,
    longContextEnabled,
    openContextUsageDialog,
    closeContextUsageDialog,
    startCodexCompaction,
    codexTurnActive,
    codexCompactionPending,
  });

  // ── Message queue ──
  const sessionTransitionPending = useSyncExternalStore(subscribeSessionTransition, getSessionTransitionPending)
    || isTabRecoveryPending(model.tabRecoveryApplied);
  const turnBlocksSend = foregroundOrFollowUpActive || codexTurnActive || codexPlanExecutionPending || codexCompactionPending;
  const {
    queue: messageQueue,
    enqueue: enqueueMessage,
    dequeue: dequeueMessage,
    dequeueForEdit: dequeueQueuedMessageForEdit,
    peekQueuedMessage,
    clearQueue,
    reorder: reorderMessageQueue,
    recovery: queueRecovery,
    shouldEnqueue,
    requeue: requeueMessageQueue,
    markSteering: markQueuedSteering,
    markSteered: markQueuedSteered,
    markSteeredUnconfirmed: markQueuedSteeredUnconfirmed,
    markSteeredFailed: markQueuedSteeredFailed,
    markSteeredRejected: markQueuedSteeredRejected,
    removeSteeredRow: removeQueuedSteeredRow,
    restore: restoreQueuedMessage,
    isSteering: isQueuedRowSteering,
    prioritizeForSend,
    noteDirectSend,
  } = useMessageQueue({
    // Grace while a steer is still waiting for its receipt: the next queued row
    // must not dispatch into the turn that steer belongs to. Only `steering`
    // counts — `steered` / `steered-failed` are settled (design §3.1).
    // The value is read per render; every attempt transition commits queue
    // state, which re-renders this component.
    isLoading: turnBlocksSend || reasoningCapabilitiesUnconfirmed || sessionTransitionPending
      || (steerCallbacksRef.current?.hasUnsettledSteers() ?? false),
    onExecute: hookHandleSubmit, retryKey: queueRetryKey,
    recoveryScope: { provider: currentProvider, sessionId: currentSessionId, transitioning: sessionTransitionPending } });

  // Hand the queue and sender APIs to the callback layer through its refs
  // (registerWindowCallbacks runs once, before these hooks exist).
  steerQueueRef.current = {
    peekQueuedMessage,
    markSteering: markQueuedSteering,
    markSteered: markQueuedSteered,
    markSteeredUnconfirmed: markQueuedSteeredUnconfirmed,
    markSteeredFailed: markQueuedSteeredFailed,
    markSteeredRejected: markQueuedSteeredRejected,
    removeSteeredRow: removeQueuedSteeredRow,
    restore: restoreQueuedMessage,
    isSteering: isQueuedRowSteering,
  };
  steerSenderRef.current = { steerMessage: hookSteerMessage };

  // The steer action is only offered during a live turn the runtime can accept
  // it into (design §2.1: the daemon owns the capability, nothing is cached).
  const canSteer = !queueRecovery.paused && !queueRecovery.busy
    && (currentProvider === 'claude' || (currentProvider === 'codex' && !!steerTurnRef.current.runtimeSessionEpoch)) && loading && !claudeFollowUpActive
    && !sessionTransitionPending && steerCapabilities.steer;
  const handleSteerFromQueue = useCallback(
    (id: string) => canSteer ? steerCallbacksRef.current?.handleSteerFromQueue(id) ?? 'blocked' : 'blocked',
    [canSteer],
  );

  const interruptPending = useRef(false);
  useEffect(() => {
    if (!turnBlocksSend) interruptPending.current = false;
  }, [turnBlocksSend]);
  useEffect(() => {
    interruptPending.current = false;
  }, [currentProvider, currentSessionId]);

  const handleSendQueuedMessage = useCallback((id: string) => {
    const item = peekQueuedMessage(id);
    // Only a waiting row may stop the turn: a steering or settled row is already in it.
    if (getSessionTransitionPending() || queueRecovery.paused || queueRecovery.busy || !item || item.dispatching
         || (item.status !== undefined && item.status !== 'queued')) return;
    if (turnBlocksSend && !interruptPending.current) {
      if (!interruptSession()) return;
      interruptPending.current = true;
    }
    prioritizeForSend(id);
  }, [peekQueuedMessage, prioritizeForSend, queueRecovery.paused, queueRecovery.busy, turnBlocksSend, interruptSession]);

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
  const handleEditQueuedMessage = useCallback((id: string) => {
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
  }, [queuedEditSource, addToast, setDraftInput, t, currentProvider]);

  const onCodexAnswerUndelivered = useCallback(() => addToast(t('askUserQuestion.answerNotSent', {
    defaultValue: 'Your answer to the Codex question was not sent because another chat is open now. '
      + 'Return to that chat and send the answer again.',
  }), 'error'), [addToast, t]);
  useCodexQuestionResponses({ provider: currentProvider, threadId: currentSessionId,
    enqueue: enqueueMessage, onUndelivered: onCodexAnswerUndelivered });

  // Point the session-transition indirection at the real clearQueue.
  useEffect(() => {
    clearMessageQueueRef.current = () => {
      const token = getSessionTransitionToken();
      clearQueue(item => queuedTransitionTokens.current.get(item.id) === token);
    };
  }, [clearQueue]);
  // Once the switch settles, those messages belong to whichever session won; a later reset drops them.
  useEffect(() => subscribeSessionTransition(() => {
    if (!getSessionTransitionPending()) queuedTransitionTokens.current.clear();
  }), []);

  // handleSubmit with queue support (new session and local commands bypass loading check)
  const handleSubmit = useCallback<ChatScreenProps['onSubmit']>((content, attachments, metadata, target) => {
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
    // Local commands work even while loading
    if (text.startsWith('/')) {
      const parsedCommand = parseCodexCommand(text);
      // /resume - open history view
      if (parsedCommand?.kind === 'resume') {
        setCurrentView('history');
        return;
      }
      // /plan - switch to plan mode (Claude only; Codex sends as normal text).
      // Claude keeps the legacy behavior for `/plan <args>`: switch the mode
      // instead of leaking the literal command text to the model.
      if (parsedCommand?.kind === 'plan' && currentProvider === 'claude') {
        handleModeSelect('plan');
        addToast(t('chat.planModeEnabled', { defaultValue: 'Plan mode enabled' }), 'info');
        return;
      }
      // /context answered by the plugin works even while loading; OMP's own /context is an ordinary message
      if (isLocalContextCommand(text, currentProvider)) {
        hookHandleSubmit(content, attachments);
        return;
      }
      // Workspace/settings reads remain available while native work is waiting.
      if (currentProvider === 'codex' && ['diff', 'approvals'].includes(parsedCommand?.kind ?? '')) {
        hookHandleSubmit(content, attachments);
        return;
      }
    }
    // The input defers dispatch after clearing its draft. If capabilities were
    // invalidated in that gap, preserve this submission in the paused queue.
    const capabilitiesPending = (currentProvider === 'claude' && getClaudeModelMappingPending())
      || currentProvider === 'codex'
      && !isCodexEffortIndependentCommand(parseCodexCommand(text))
      && isCodexUltraCapabilityUnconfirmed(selectedModel, reasoningEffort);
    if (shouldEnqueue() || turnBlocksSend || capabilitiesPending) {
      enqueueMessage(content, attachments, metadata);
      return;
    }
    const dispatch = hookHandleSubmit(content, attachments, metadata?.fileReferences, metadata);
    if (dispatch === 'blocked' || dispatch === 'refused') {
      enqueueMessage(content, attachments, metadata, dispatch === 'refused' ? 'refused' : { retryKey: queueRetryKey });
    } else if (dispatch === 'started') {
      noteDirectSend();
    }
  }, [shouldEnqueue, turnBlocksSend, enqueueMessage, noteDirectSend, hookHandleSubmit, queueRetryKey, forceCreateNewSession, currentProvider, selectedModel, reasoningEffort, handleModeSelect, setCurrentView, addToast, t, model.tabRecoveryApplied]);

  // ── Chat-view computations (stage 5 of TASK-P1-01) ──
  const {
    findToolResult, getToolResultRaw,
    fileChangeMgmt,
    filteredFileChanges, subagents, allSubagents, globalTodos, rewindableMessages, sessionTitle, resolvedSessionTitle,
  } = useChatComputations({
    t, messages, mergedMessages, subagentHistories, customSessionTitle, restoredSessionTitle,
    streamingActive, currentProvider,
    currentSessionId, currentSessionIdRef, currentProviderRef,
    getMessageText, getContentBlocks,
  });

  // Only the header knows the winning title. An empty title lets the IDE use
  // the current prompt instead of the localized new-session placeholder.
  useEffect(() => {
    if (currentProvider !== 'claude' || !currentSessionId || sessionTransitionPending) return;
    sendBridgeEvent('sync_completion_title', JSON.stringify({
      sessionId: currentSessionId, title: resolvedSessionTitle,
    }));
  }, [currentProvider, currentSessionId, sessionTransitionPending, resolvedSessionTitle]);

  const { handleKeepAll } = fileChangeMgmt;
  const fileUndo = useFileUndo({
    sessionId: currentSessionId, provider: currentProvider,
    sessionIdRef: currentSessionIdRef, providerRef: currentProviderRef,
    onUndoFile: fileChangeMgmt.handleUndoFile, onUndoFiles: fileChangeMgmt.handleDiscardAll,
  });

  // Stabilize context value references for SubagentContext consumers.
  const { subagentHistoryCtxValue, sessionIdCtxValue } = useSubagentContextValues(
    subagentHistories,
    currentSessionId,
    currentProvider,
  );

  const handleNavigateToProviderSettings = useCallback(() => {
    setSettingsInitialTab('providers');
    setCurrentView('settings');
  }, [setSettingsInitialTab, setCurrentView]);

  const handleContinueCodexPlan = useCallback(() => {
    if (!codexPlan?.text || currentProvider !== 'codex') return;
    chatInputRef.current?.setValue(
      `${t('chat.continueRefiningPlan', { defaultValue: 'Continue refining this plan:' })}\n\n${codexPlan.text}`);
    chatInputRef.current?.focus();
  }, [codexPlan, currentProvider, t]);

  // ── Rewind handlers ──
  const {
    handleRewindConfirm, handleRewindCancel,
    handleOpenRewindSelectDialog, handleRewindSelect, handleRewindSelectCancel,
  } = useRewindHandlers({
    t, addToast, currentSessionId, mergedMessages, getMessageText,
    setCurrentRewindRequest, setRewindDialogOpen, setRewindSelectDialogOpen,
    setIsRewinding, isRewinding,
  });

  return {
    // Computed message data
    sessionTitle, mergedMessages, getMessageText, getContentBlocks,
    findToolResult, getToolResultRaw, subagents, allSubagents, globalTodos,
    filteredFileChanges, rewindableMessages,
    subagentHistoryCtxValue, sessionIdCtxValue,
    startupHistoryLoadState,
    // Refs
    chatInputRef, messagesContainerRef, messagesEndRef, inputAreaRef, isAutoScrollingRef, isUserAtBottomRef,
    cliUpdateBusy: turnBlocksSend || streamingActive || sessionTransitionPending
      || messageQueue.some(row => !row.status || row.status === 'queued' || row.status === 'steering'),
    // Message actions
    fileUndo, handleKeepAll,
    handleSubmit, interruptSession, messageQueue, queueRecovery, dequeueMessage, handleEditQueuedMessage, reorderMessageQueue,
    requeueMessageQueue, canSteer, handleSteerFromQueue,
    handleSendQueuedMessage: sessionTransitionPending || reasoningCapabilitiesUnconfirmed || queueRecovery.paused || queueRecovery.busy
      ? undefined : handleSendQueuedMessage,
    handleOpenRewindSelectDialog, handleNavigateToProviderSettings, wrappedHandleProviderSelect,
    codexPlan, codexPlanExecutionPending,
    codexCompactionPending,
    codexTurnActive,
    claudeFollowUpActive,
    onExecuteCodexPlan: executeCodexPlan,
    codexCompactionStartedAt,
    onContinueCodexPlan: handleContinueCodexPlan,
    // Session management
    createNewSession, forceCreateNewSession, loadHistorySession, deleteHistorySession, deleteHistorySessions,
    exportHistorySession, toggleFavoriteSession, updateHistoryTitle, applyHistoryTitleLocal,
    regenerateHistoryTitle, convertToCliSession,
    regeneratingTitleSessionIds,
    showNewSessionConfirm, handleConfirmNewSession, handleCancelNewSession,
    showInterruptConfirm, handleConfirmInterrupt, handleCancelInterrupt,
    // Rewind
    handleRewindSelect, handleRewindSelectCancel, handleRewindConfirm, handleRewindCancel,
  };
};
