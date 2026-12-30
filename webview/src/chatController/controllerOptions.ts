import type { TFunction } from 'i18next';
import type { ChatScreenProps } from '../components/ChatScreen';
import type { PermissionMode } from '../components/ChatInputBox/types';
import type { useDialogs } from '../contexts/DialogContext';
import type { MessagesContextValue } from '../contexts/MessagesContext';
import type { SessionContextValue } from '../contexts/SessionContext';
import type { UIStateContextValue } from '../contexts/UIStateContext';
import type {
  UseMessageSenderOptions, UseWindowCallbacksOptions,
  useScrollBehavior, useSessionManagement, useStreamingMessages,
} from '../hooks';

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

export interface ControllerState {
  t: TFunction;
  model: ChatControllerModelSlice;
  dialogs: ReturnType<typeof useDialogs>;
  messageState: MessagesContextValue;
  session: SessionContextValue;
  ui: UIStateContextValue;
}

interface ControllerBindings extends ControllerState {
  scroll: ReturnType<typeof useScrollBehavior>;
  streaming: ReturnType<typeof useStreamingMessages>;
  sessions: ReturnType<typeof useSessionManagement>;
}

type UseSessionManagementOptions = Parameters<typeof useSessionManagement>[0];
type SessionActions = Pick<UseSessionManagementOptions,
  'loading' | 'setTaskEvents' | 'applyHistoryModel' | 'clearQueuedMessages'>;

export function createSessionOptions(
  { model, messageState, session, ui, t }: ControllerState,
  { loading, setTaskEvents, applyHistoryModel, clearQueuedMessages }: SessionActions,
): UseSessionManagementOptions {
  const {
    messages, setMessages, setStatus, setLoading, setIsThinking, setStreamingActive, setSubagentHistories,
  } = messageState;
  const {
    historyData, currentSessionId, currentSessionIdRef, setHistoryData, setRegeneratingTitleSessionIds,
    setCurrentSessionId, setCustomSessionTitle,
  } = session;
  const { currentProvider, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens } = model;
  const { setCurrentView, clearToasts, addToast } = ui;
  return {
    messages, loading, historyData, currentSessionId, currentSessionIdRef, currentProvider,
    setHistoryData, setRegeneratingTitleSessionIds, setMessages, setCurrentView, setCurrentSessionId,
    setCustomSessionTitle, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
    setStatus, setLoading, setIsThinking, setStreamingActive, setTaskEvents, setSubagentHistories,
    clearToasts, addToast, t, applyHistoryModel, clearQueuedMessages,
  };
}

export type SteerRefs = Required<Pick<UseWindowCallbacksOptions,
  'steerQueueRef' | 'steerSenderRef' | 'steerCallbacksRef' | 'steerTurnRef'>>;

type WindowActions = SteerRefs & Required<Pick<UseWindowCallbacksOptions,
  'applySteerCapabilities' | 'clearQueuedMessages' | 'setTaskEvents'
  | 'setPermissionDialogTimeoutSeconds' | 'setStartupHistoryLoadState'>>;

// The registration persists for the life of the webview. Pass individual
// setters and refs so it never keeps a snapshot of the entire controller.
export function createWindowOptions(
  { t, model, messageState, session, ui, dialogs, scroll, streaming, sessions }: ControllerBindings,
  {
    setTaskEvents, setPermissionDialogTimeoutSeconds, setStartupHistoryLoadState, clearQueuedMessages,
    steerQueueRef, steerSenderRef, steerCallbacksRef, steerTurnRef, applySteerCapabilities,
  }: WindowActions,
): UseWindowCallbacksOptions {
  const { addToast, clearToasts, setContextInfo } = ui;
  const {
    setMessages, setStatus, setLoading, setLoadingStartTime, setIsThinking, setStreamingActive, setSubagentHistories,
  } = messageState;
  const {
    setHistoryData, setCurrentSessionId, customSessionTitleRef, currentSessionIdRef, historyDataRef,
    setCustomSessionTitle, setRegeneratingTitleSessionIds, setRestoredSessionTitle,
  } = session;
  const {
    setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
    setPermissionMode, setCurrentProvider, setClaudePermissionMode, setCodexPermissionMode,
    cliStateSetters, setTabRecoveryApplied, setCodexCollaborationMode,
    setSelectedClaudeModel, setSelectedCodexModel, setSelectedGeminiModel, setGeminiPermissionMode,
    setLongContextEnabled, setReasoningEffort, setClaudeUltracode, setGeminiSandbox, setCodexFastMode,
    setProviderConfigVersion, setActiveProviderConfig,
    setClaudeSettingsAlwaysThinkingEnabled, setStreamingEnabledSetting,
    setSendShortcut, setAutoOpenFileEnabled, setSdkStatus, setSdkStatusLoaded, setSdkStatusError,
    setSelectedAgent, currentProviderRef, syncActiveProviderModelMapping,
  } = model;
  const {
    setIsRewinding, setRewindDialogOpen, setCurrentRewindRequest,
    openPermissionDialog, openAskUserQuestionDialog, openPlanApprovalDialog,
    forceClosePermissionDialog, forceCloseAskUserQuestionDialog, forceClosePlanApprovalDialog,
    openContextUsageDialog, updateContextUsageData, closeContextUsageDialog,
  } = dialogs;
  const { messagesContainerRef, isUserAtBottomRef, userPausedRef } = scroll;
  const { suppressNextStatusToastRef, updateHistoryTitle, applyHistoryTitleLocal, settleTitleRegeneration } = sessions;

  return {
    t, addToast, clearToasts,
    setMessages, setStatus, setLoading, setLoadingStartTime,
    setIsThinking, setStreamingActive, setHistoryData,
    setCurrentSessionId, setUsagePercentage, setUsageUsedTokens, setUsageMaxTokens,
    setPermissionMode, setCurrentProvider, setClaudePermissionMode, setCodexPermissionMode,
    cliStateSetters, setTabRecoveryApplied, setCodexCollaborationMode,
    setSelectedClaudeModel, setSelectedCodexModel, setSelectedGeminiModel, setGeminiPermissionMode,
    setLongContextEnabled, setReasoningEffort, setClaudeUltracode, setGeminiSandbox, setCodexFastMode,
    setProviderConfigVersion, setActiveProviderConfig,
    setClaudeSettingsAlwaysThinkingEnabled, setStreamingEnabledSetting,
    setSendShortcut, setAutoOpenFileEnabled,
    setSdkStatus, setSdkStatusLoaded, setSdkStatusError,
    setIsRewinding, setRewindDialogOpen, setCurrentRewindRequest,
    setContextInfo, setSelectedAgent, setSubagentHistories, setTaskEvents,
    currentProviderRef, messagesContainerRef, isUserAtBottomRef, userPausedRef,
    suppressNextStatusToastRef,
    streamingContentRef: streaming.streamingContentRef,
    streamingThinkingRef: streaming.streamingThinkingRef,
    isStreamingRef: streaming.isStreamingRef,
    autoExpandedThinkingKeysRef: streaming.autoExpandedThinkingKeysRef,
    streamingMessageIndexRef: streaming.streamingMessageIndexRef,
    streamingTurnIdRef: streaming.streamingTurnIdRef,
    turnIdCounterRef: streaming.turnIdCounterRef,
    recordStreamingBlockReset: streaming.recordStreamingBlockReset,
    clearStreamingBlockResets: streaming.clearStreamingBlockResets,
    replaySnapshotStateRef: streaming.replaySnapshotStateRef,
    seedReplayStreamingBaseline: streaming.seedReplayStreamingBaseline,
    lastContentUpdateRef: streaming.lastContentUpdateRef,
    contentUpdateTimeoutRef: streaming.contentUpdateTimeoutRef,
    lastThinkingUpdateRef: streaming.lastThinkingUpdateRef,
    thinkingUpdateTimeoutRef: streaming.thinkingUpdateTimeoutRef,
    findLastAssistantIndex: streaming.findLastAssistantIndex,
    extractRawBlocks: streaming.extractRawBlocks,
    getOrCreateStreamingAssistantIndex: streaming.getOrCreateStreamingAssistantIndex,
    patchAssistantForStreaming: streaming.patchAssistantForStreaming,
    captureStreamingAssistantPatch: streaming.captureStreamingAssistantPatch,
    syncActiveProviderModelMapping,
    openPermissionDialog, openAskUserQuestionDialog, openPlanApprovalDialog,
    forceClosePermissionDialog, forceCloseAskUserQuestionDialog, forceClosePlanApprovalDialog,
    openContextUsageDialog, updateContextUsageData, closeContextUsageDialog,
    customSessionTitleRef, currentSessionIdRef, historyDataRef, updateHistoryTitle, applyHistoryTitleLocal,
    setCustomSessionTitle, setRegeneratingTitleSessionIds, settleTitleRegeneration, setRestoredSessionTitle,
    setPermissionDialogTimeoutSeconds, setStartupHistoryLoadState, clearQueuedMessages,
    // The callback layer owns receipts. The queue/sender APIs arrive
    // through refs once their hooks have been created.
    steerQueueRef, steerSenderRef, steerCallbacksRef, applySteerCapabilities, steerTurnRef,
    // A session/provider switch invalidates the previous runtime's answer. The
    // next turn's probe must advertise support again before the button renders.
    resetSteerCapabilities: () => {
      applySteerCapabilities({ steer: false });
      steerTurnRef.current = { threadId: '', turnId: '' };
    },
  };
}

type SenderState = Pick<UseMessageSenderOptions,
  'chatInputRef' | 'startCodexCompaction' | 'codexTurnActive' | 'codexCompactionPending'>;

export function createSenderOptions(
  { t, model, messageState, ui, dialogs, scroll, streaming, sessions, session }: ControllerBindings,
  { chatInputRef, startCodexCompaction, codexTurnActive, codexCompactionPending }: SenderState,
): UseMessageSenderOptions {
  const {
    currentProvider, selectedModel, permissionMode, reasoningEffort, claudeUltracode, geminiSandbox,
    selectedAgent, codexFastMode, tabRecoveryApplied, codexCollaborationMode, codexApprovalPreset,
    codexSandboxSelection, codexNativeAutoReviewAvailable, dshPreset, ompApprovalMode,
    sdkStatusLoading, currentSdkInstalled, handleModeSelect, longContextEnabled,
  } = model;
  const { addToast, setSettingsInitialTab, setCurrentView } = ui;
  const { messagesContainerRef, isUserAtBottomRef, userPausedRef } = scroll;
  const { isStreamingRef } = streaming;
  const { setMessages, setLoading, setLoadingStartTime, setStreamingActive } = messageState;
  const { forceCreateNewSession } = sessions;
  const { openContextUsageDialog, closeContextUsageDialog } = dialogs;
  return {
    t, addToast, currentSessionId: session.currentSessionId, currentSessionIdRef: session.currentSessionIdRef,
    currentProvider, selectedModel, permissionMode, reasoningEffort, claudeUltracode, geminiSandbox,
    selectedAgent, codexFastMode, tabRecoveryApplied, codexCollaborationMode, codexApprovalPreset,
    codexSandboxSelection, codexNativeAutoReviewAvailable, dshPreset, ompApprovalMode,
    sdkStatusLoading, currentSdkInstalled,
    chatInputRef, messagesContainerRef, isUserAtBottomRef, userPausedRef, isStreamingRef,
    setMessages, setLoading, setLoadingStartTime, setStreamingActive, setSettingsInitialTab, setCurrentView,
    forceCreateNewSession, handleModeSelect, longContextEnabled,
    openContextUsageDialog, closeContextUsageDialog,
    startCodexCompaction, codexTurnActive, codexCompactionPending,
  };
}
