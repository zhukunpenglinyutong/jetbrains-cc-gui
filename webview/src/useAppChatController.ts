import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useScrollBehavior,
  useSessionManagement,
  useStreamingMessages,
  useWindowCallbacks,
  useRewindHandlers,
  useHistoryLoader,
  useMessageProcessing,
  useMessageSender,
  useChatComputations,
} from './hooks';
import type {
  SteerCallbacksApi,
  SteerQueueApi,
  SteerTurn,
  SteerSenderApi,
} from './hooks/useWindowCallbacks';
import { useHistoryToolCompletion } from './hooks/windowCallbacks/useHistoryToolCompletion';
import { useCodexTurnActivity } from './hooks/useCodexTurnActivity';
import { useClaudeFollowUpActivity } from './hooks/useClaudeFollowUpActivity';
import { useCodexCompactionStatus } from './hooks/useCodexCompactionStatus';
import type { ChatInputBoxHandle } from './components/ChatInputBox/types';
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
import { isTabRecoveryPending } from './utils/sessionTransitionState';
import {
  createSenderOptions, createSessionOptions, createWindowOptions,
  type ChatControllerModelSlice, type ControllerState,
} from './chatController/controllerOptions';
import { useChatQueue } from './chatController/useChatQueue';

export type { ChatControllerModelSlice } from './chatController/controllerOptions';

interface UseAppChatControllerOptions {
  model: ChatControllerModelSlice;
  applyHistoryModel: ApplyHistoryModel;
  setPermissionDialogTimeoutSeconds: Dispatch<SetStateAction<number>>;
}

// Keep the title sent to the IDE, the file actions and the subagent context
// tied to the same processed transcript as the visible chat.
function useChatView(
  { t, model, messageState, session }: ControllerState,
  { mergedMessages, getMessageText, getContentBlocks }: ReturnType<typeof useMessageProcessing>,
  sessionTransitionPending: boolean,
) {
  const { messages, subagentHistories, streamingActive } = messageState;
  const { currentProvider, currentProviderRef } = model;
  const { currentSessionId, currentSessionIdRef, customSessionTitle, restoredSessionTitle } = session;
  const {
    findToolResult, getToolResultRaw, repeatedToolIds,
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

  return {
    computed: {
      sessionTitle, mergedMessages, getMessageText, getContentBlocks,
      findToolResult, getToolResultRaw, subagents, allSubagents, globalTodos,
      filteredFileChanges, rewindableMessages,
      subagentHistoryCtxValue, sessionIdCtxValue,
    },
    repeatedToolIds,
    fileUndo,
    handleKeepAll,
  };
}

/**
 * Chat orchestration extracted from App.tsx: scroll/streaming state,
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

  const dialogs = useDialogs();
  const messageState = useMessages();
  // task_events live in TaskEventProvider (SubagentContext) so their updates do
  // not re-render every MessagesContext consumer.
  const setTaskEvents = useSetTaskEvents();
  const session = useSession();
  const ui = useUIState();
  const state = { t, model, dialogs, messageState, session, ui };
  const { messages, setMessages, loading, setLoading, setLoadingStartTime, streamingActive } = messageState;
  const { currentSessionId, regeneratingTitleSessionIds } = session;
  const { currentView, setCurrentView, addToast, setSettingsInitialTab } = ui;
  const { currentProvider, permissionMode, handleProviderSelect } = model;

  const chatInputRef = useRef<ChatInputBoxHandle>(null);
  const [startupHistoryLoadState, setStartupHistoryLoadState] = useState<StartupHistoryLoadState | null>(null);

  useEffect(() => {
    setStartupHistoryLoadState(previous => startupHistoryStateForSession(previous, currentSessionId));
  }, [currentSessionId]);

  const codexTurnActive = useCodexTurnActivity(currentProvider, currentSessionId);
  // A background follow-up turn occupies the Claude runtime without ever
  // claiming `loading`; keep the stop button and the submission queue alive.
  const claudeFollowUpActive = useClaudeFollowUpActivity(currentProvider, currentSessionId);
  const foregroundOrFollowUpActive = loading || claudeFollowUpActive;
  const {
    pending: codexCompactionPending,
    startedAt: codexCompactionStartedAt,
    startCompaction: startCodexCompaction,
  } = useCodexCompactionStatus({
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

  const scroll = useScrollBehavior({ currentView, messages, loading, streamingActive });
  const { messagesContainerRef, messagesEndRef, inputAreaRef, isAutoScrollingRef, isUserAtBottomRef } = scroll;
  const streaming = useStreamingMessages();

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
        || (target.provider && target.provider !== currentProvider)
        || (currentProvider !== 'codex' && currentProvider !== 'pi' && (target.requestId || target.runtimeSessionEpoch))) {
      steerTurnRef.current = { threadId: '', turnId: '' };
      setSteerCapabilities({ steer: false });
    }
  }, [currentSessionId, currentProvider]);

  const sessions = useSessionManagement(createSessionOptions(state, {
    loading: foregroundOrFollowUpActive, setTaskEvents, applyHistoryModel, clearQueuedMessages,
  }));
  const {
    showNewSessionConfirm, showInterruptConfirm,
    createNewSession, forceCreateNewSession, forceCreateNewSessionWithProvider,
    handleConfirmNewSession, handleCancelNewSession,
    handleConfirmInterrupt, handleCancelInterrupt,
    loadHistorySession, deleteHistorySession, deleteHistorySessions, exportHistorySession,
    toggleFavoriteSession, updateHistoryTitle, applyHistoryTitleLocal, regenerateHistoryTitle, convertToCliSession,
  } = sessions;
  useHistoryLoader({ currentView, currentProvider });

  const bindings = { ...state, scroll, streaming, sessions };
  const steerRefs = { steerQueueRef, steerSenderRef, steerCallbacksRef, steerTurnRef };
  const windowOptions = createWindowOptions(bindings, {
    setTaskEvents, setPermissionDialogTimeoutSeconds, setStartupHistoryLoadState,
    clearQueuedMessages, ...steerRefs, applySteerCapabilities: setSteerCapabilities,
  });
  const historyTools = useHistoryToolCompletion(messages, windowOptions, currentProvider === 'codex' && codexTurnActive);
  windowOptions.historyTools = historyTools;
  useWindowCallbacks(windowOptions);

  // ── Message processing ──
  const processed = useMessageProcessing({ messages, currentSessionId, t });

  // ── Message sender ──
  // A CLI switch starts a new conversation but keeps the unsent draft in place.
  const wrappedHandleProviderSelect = useCallback((providerId: string) => {
    if (isTabRecoveryPending(model.tabRecoveryApplied) || providerId === currentProvider) return;
    forceCreateNewSessionWithProvider(providerId, () => handleProviderSelect(providerId));
  }, [currentProvider, forceCreateNewSessionWithProvider, handleProviderSelect, model.tabRecoveryApplied]);

  const sender = useMessageSender(createSenderOptions(bindings, {
    chatInputRef, startCodexCompaction, codexTurnActive, codexCompactionPending,
  }));

  const turnBlocksSend = foregroundOrFollowUpActive || codexTurnActive
    || codexPlanExecutionPending || codexCompactionPending;
  const { sessionTransitionPending, actions: queueActions } = useChatQueue({
    t, model, ui, currentSessionId, chatInputRef, sender, forceCreateNewSession,
    loading, claudeFollowUpActive, turnBlocksSend, steerCapabilities, ...steerRefs,
    clearMessageQueueRef, queuedTransitionTokens,
  });

  const { computed, fileUndo, handleKeepAll, repeatedToolIds } = useChatView(state, processed, sessionTransitionPending);

  const resolveHistoryTools = useEffectEvent(() => historyTools.resolve(computed.getToolResultRaw, repeatedToolIds));
  useLayoutEffect(() => resolveHistoryTools(), [computed.getToolResultRaw, repeatedToolIds]);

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
    setCurrentRewindRequest, setRewindDialogOpen, setRewindSelectDialogOpen, setIsRewinding, isRewinding,
  } = dialogs;
  const {
    handleRewindConfirm, handleRewindCancel,
    handleOpenRewindSelectDialog, handleRewindSelect, handleRewindSelectCancel,
  } = useRewindHandlers({
    t, addToast, currentSessionId,
    mergedMessages: processed.mergedMessages,
    getMessageText: processed.getMessageText,
    setCurrentRewindRequest, setRewindDialogOpen, setRewindSelectDialogOpen,
    setIsRewinding, isRewinding,
  });

  return {
    // Computed message data
    ...computed,
    startupHistoryLoadState,
    // Refs
    chatInputRef, messagesContainerRef, messagesEndRef, inputAreaRef, isAutoScrollingRef, isUserAtBottomRef,
    supplierBusy: turnBlocksSend || streamingActive,
    cliUpdateBusy: turnBlocksSend || streamingActive || sessionTransitionPending
      || queueActions.messageQueue.some(row => !row.status || row.status === 'queued' || row.status === 'steering'),
    // Message actions
    fileUndo, handleKeepAll,
    ...queueActions,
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
