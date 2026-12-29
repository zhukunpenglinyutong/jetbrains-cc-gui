import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOmpRoles } from './hooks/providers/useCliModels';
import {
  useThemeInit,
  useContextActions,
  useModelProviderState,
} from './hooks';
import type { MessageListRevealHandle } from './components/ConversationSearch/types';
import { ToastContainer } from './components/Toast';
import { CliUpdateProvider } from './components/CliUpdate/CliUpdateProvider';
import { ChatTimeProvider } from './components/ChatTimestamp';
import { AppHeader } from './components/AppHeader';
import { PreviewProvider } from './components/settings/preview/PreviewProvider';
import { AppSettingsOverlay } from './components/AppSettingsOverlay';
import { AppChatArea } from './components/AppChatArea';
import { RequestJournalProvider } from './components/RequestJournal';
import { AppDialogMounts } from './components/AppDialogMounts';
import SideQuestionPanel from './components/SideQuestionPanel';
import { useUIState } from './contexts/UIStateContext';
import { DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS } from './utils/permissionDialogTimeout';
import { createApplyHistoryModel } from './applyHistoryModel';
import { useAppGlobalEffects } from './useAppGlobalEffects';
import { useAppChatController } from './useAppChatController';
import { useSessionSuppliers } from './hooks/useSessionSuppliers';
import { SessionSupplierContext } from './contexts/SessionSupplierContext';
import { CodexSkillsProvider } from './contexts/CodexSkillsContext';
import { SubagentStateContext } from './contexts/SubagentContext';
import { ModelConfigTogglesContext } from './contexts/ModelConfigTogglesContext';
import { installChatZoomGestures } from './utils/chatZoomGesture';

const App = () => {
  const { t } = useTranslation();

  // Toast queue + current view drive the top-level layout regions below;
  // everything else from UIStateContext is consumed inside the extracted
  // components/hooks (same convention as ChatScreen / AppDialogs).
  const { toasts, dismissToast, currentView, setCurrentView, addToast } = useUIState();
  useLayoutEffect(() => {
    if (currentView === 'chat') return installChatZoomGestures();
  }, [currentView]);

  useLayoutEffect(() => {
    // Remount the chat input before the backend replays pending reviews.
    // Settings replaces the chat subtree, so its input callbacks are absent.
    const showChat = () => setCurrentView('chat');
    window.showArtifactReviewChat = showChat;
    return () => { if (window.showArtifactReviewChat === showChat) delete window.showArtifactReviewChat; };
  }, [setCurrentView]);

  // ── Permission dialog timeout (synced with backend config) ──
  const [permissionDialogTimeoutSeconds, setPermissionDialogTimeoutSeconds] = useState(DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS);

  // StatusPanel collapse state — kept in App.tsx because forceStatusUpdate is
  // intentionally local: a tiny re-render trigger paired with userCollapsedRef.
  const userCollapsedRef = useRef(false);
  const [, forceStatusUpdate] = useState(0);

  // Message anchor node registry for the turn directory
  const messageNodeMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const handleMessageNodeRef = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) { messageNodeMapRef.current.set(id, node); }
    else { messageNodeMapRef.current.delete(id); }
  }, []);

  // Imperative handle for the in-page search panel to expand collapsed earlier messages.
  const messageListRef = useRef<MessageListRevealHandle | null>(null);

  // ── Theme & context actions ──
  useThemeInit();
  useContextActions();

  // ── Model/Provider state ──
  const model = useModelProviderState({ addToast, t });

  // Dynamic omp model roles (listModels payload; static smol/slow/plan until
  // loaded) — needed by applyHistoryModel's omp mode⇔model unification.
  const ompRoles = useOmpRoles();

  // ── Global effects: diff theme, drag interception, search hotkey, slash
  // command preloading, task-event recovery, Fable SDK warning ──
  useAppGlobalEffects({ model });

  const applyHistoryModel = createApplyHistoryModel({ modelState: model, ompRoles });

  // ── Chat orchestration: scroll/streaming, session management, bridge window
  // callbacks, message processing/sending, queue, computations, rewind ──
  const {
    cliUpdateBusy, supplierBusy, sessionTitle, mergedMessages, getMessageText, getContentBlocks,
    findToolResult, getToolResultRaw, subagents, allSubagents, globalTodos,
    filteredFileChanges, rewindableMessages,
    subagentHistoryCtxValue, sessionIdCtxValue,
    startupHistoryLoadState,
    chatInputRef, messagesContainerRef, messagesEndRef, inputAreaRef, isAutoScrollingRef, isUserAtBottomRef,
    fileUndo, handleKeepAll,
    handleSubmit, interruptSession, messageQueue, queueRecovery, dequeueMessage, handleEditQueuedMessage, reorderMessageQueue,
    requeueMessageQueue,
    canSteer, handleSteerFromQueue,
    handleSendQueuedMessage,
    handleOpenRewindSelectDialog, handleNavigateToProviderSettings, wrappedHandleProviderSelect,
    createNewSession, loadHistorySession, deleteHistorySession, deleteHistorySessions,
    exportHistorySession, toggleFavoriteSession, updateHistoryTitle,
    regenerateHistoryTitle, convertToCliSession, regeneratingTitleSessionIds,
    showNewSessionConfirm, handleConfirmNewSession, handleCancelNewSession,
    showInterruptConfirm, handleConfirmInterrupt, handleCancelInterrupt,
    handleRewindSelect, handleRewindSelectCancel, handleRewindConfirm, handleRewindCancel,
    codexPlan, codexPlanExecutionPending, onExecuteCodexPlan, onContinueCodexPlan,
    codexCompactionPending,
    codexCompactionStartedAt,
    codexTurnActive,
    claudeFollowUpActive,
  } = useAppChatController({ model, applyHistoryModel, setPermissionDialogTimeoutSeconds });
  // Settings replaces ChatScreen, but an in-flight supplier check still belongs to this chat.
  const sessionSuppliers = useSessionSuppliers(model.currentProvider, supplierBusy);

  const statusPanelExpanded = !userCollapsedRef.current;
  const modelConfigTogglesCtxValue = useMemo(() => ({
    geminiSandbox: model.geminiSandbox,
    onGeminiSandboxChange: model.handleGeminiSandboxChange,
  }), [model.geminiSandbox, model.handleGeminiSandboxChange]);

  // ── Render ──
  return (
    <PreviewProvider>
    <ChatTimeProvider messageCount={mergedMessages.length}>
    <SubagentStateContext.Provider value={allSubagents}>
      <ModelConfigTogglesContext.Provider value={modelConfigTogglesCtxValue}>
      <RequestJournalProvider provider={model.currentProvider}>
      <ToastContainer messages={toasts} onDismiss={dismissToast} />
      <AppHeader
        sessionTitle={sessionTitle}
        onNewSession={createNewSession}
        onUpdateHistoryTitle={updateHistoryTitle}
        onRegenerateTitle={regenerateHistoryTitle}
        regeneratingTitleSessionIds={regeneratingTitleSessionIds}
        canRegenerateTitle={model.currentProvider === 'claude'}
      />

      <CodexSkillsProvider provider={model.currentProvider} sessionId={sessionIdCtxValue.currentSessionId}>
      <CliUpdateProvider provider={model.currentProvider} sessionId={sessionIdCtxValue.currentSessionId}
        busy={cliUpdateBusy} chat={currentView === 'chat'}>
      {currentView === 'settings' ? (
        <AppSettingsOverlay
          currentProvider={model.currentProvider}
          streamingEnabled={model.streamingEnabledSetting}
          onStreamingEnabledChange={model.handleStreamingEnabledChange}
          sendShortcut={model.sendShortcut}
          onSendShortcutChange={model.handleSendShortcutChange}
          autoOpenFileEnabled={model.autoOpenFileEnabled}
          onAutoOpenFileEnabledChange={model.handleAutoOpenFileEnabledChange}
          permissionDialogTimeoutSeconds={permissionDialogTimeoutSeconds}
          onPermissionDialogTimeoutChange={setPermissionDialogTimeoutSeconds}
          codexPermissionMode={model.codexPermissionMode}
          codexSandboxSelection={model.codexSandboxSelection}
          codexSandboxSource={model.codexSandboxSource}
          codexSandboxEffective={model.codexEffectiveSandbox}
          onCodexSandboxSelectionChange={model.handleCodexSandboxSelectionChange}
        />
      ) : (
        <SessionSupplierContext.Provider value={sessionSuppliers}>
        <AppChatArea
          mergedMessages={mergedMessages}
          sessionTitle={sessionTitle}
          getMessageText={getMessageText}
          getContentBlocks={getContentBlocks}
          findToolResult={findToolResult}
          getToolResultRaw={getToolResultRaw}
          subagents={subagents}
          globalTodos={globalTodos}
          filteredFileChanges={filteredFileChanges}
          subagentHistoryCtxValue={subagentHistoryCtxValue}
          sessionIdCtxValue={sessionIdCtxValue}
          startupHistoryLoadState={startupHistoryLoadState}
          chatInputRef={chatInputRef}
          messagesContainerRef={messagesContainerRef}
          messagesEndRef={messagesEndRef}
          inputAreaRef={inputAreaRef}
          messageNodeMapRef={messageNodeMapRef}
          userCollapsedRef={userCollapsedRef}
          messageListRef={messageListRef}
          isAutoScrollingRef={isAutoScrollingRef}
          isUserAtBottomRef={isUserAtBottomRef}
          onMessageNodeRef={handleMessageNodeRef}
          statusPanelExpanded={statusPanelExpanded}
          forceStatusUpdate={forceStatusUpdate}
          fileUndo={fileUndo}
          onKeepAll={handleKeepAll}
          onSubmit={handleSubmit}
          onInterrupt={interruptSession}
          onRewind={handleOpenRewindSelectDialog}
          onNavigateToProviderSettings={handleNavigateToProviderSettings}
          onProviderSelect={wrappedHandleProviderSelect}
          currentProvider={model.currentProvider}
          selectedModel={model.selectedModel}
          permissionMode={model.permissionMode}
          codexNativeAutoReviewAvailable={model.codexNativeAutoReviewAvailable}
          selectedAgent={model.selectedAgent}
          sdkStatusLoading={model.sdkStatusLoading}
          sdkStatusError={model.sdkStatusError}
          onRetrySdkStatus={model.retrySdkStatus}
          currentSdkInstalled={model.currentSdkInstalled}
          activeProviderConfig={model.activeProviderConfig}
          claudeSettingsAlwaysThinkingEnabled={model.claudeSettingsAlwaysThinkingEnabled}
          reasoningEffort={model.reasoningEffort}
          claudeUltracode={model.claudeUltracode}
          onClaudeUltracodeChange={model.handleClaudeUltracodeChange}
          codexFastMode={model.codexFastMode}
          dshPreset={model.dshPreset}
          ompApprovalMode={model.ompApprovalMode}
          streamingEnabledSetting={model.streamingEnabledSetting}
          sendShortcut={model.sendShortcut}
          autoOpenFileEnabled={model.autoOpenFileEnabled}
          longContextEnabled={model.longContextEnabled}
          usagePercentage={model.usagePercentage}
          usageUsedTokens={model.usageUsedTokens}
          usageMaxTokens={model.usageMaxTokens}
          onModeSelect={model.handleModeSelect}
          onModelSelect={model.handleModelSelect}
          onAgentSelect={model.handleAgentSelect}
          onReasoningChange={model.handleReasoningChange}
          onCodexFastModeChange={model.handleCodexFastModeChange}
          onDshPresetChange={model.handleDshPresetChange}
          onOmpApprovalModeChange={model.handleOmpApprovalModeChange}
          onToggleThinking={model.handleToggleThinking}
          onStreamingEnabledChange={model.handleStreamingEnabledChange}
          onAutoOpenFileEnabledChange={model.handleAutoOpenFileEnabledChange}
          onLongContextChange={model.handleLongContextChange}
          messageQueue={messageQueue}
          queueRecovery={queueRecovery}
          onRemoveFromQueue={dequeueMessage}
          onSendFromQueue={handleSendQueuedMessage}
          onEditFromQueue={handleEditQueuedMessage}
          onReorderQueue={reorderMessageQueue}
          onRequeue={requeueMessageQueue}
          onSteer={handleSteerFromQueue}
          canSteer={canSteer}
          codexPlan={codexPlan}
          codexPlanExecutionPending={codexPlanExecutionPending}
          codexCompactionPending={codexCompactionPending}
          codexCompactionStartedAt={codexCompactionStartedAt}
          codexTurnActive={codexTurnActive}
          claudeFollowUpActive={claudeFollowUpActive}
          onExecuteCodexPlan={onExecuteCodexPlan}
          onContinueCodexPlan={onContinueCodexPlan}
          onLoadSession={loadHistorySession}
          onDeleteSession={deleteHistorySession}
          onDeleteSessions={deleteHistorySessions}
          onExportSession={exportHistorySession}
          onToggleFavorite={toggleFavoriteSession}
          onUpdateTitle={updateHistoryTitle}
          onRegenerateTitle={regenerateHistoryTitle}
          regeneratingTitleSessionIds={regeneratingTitleSessionIds}
          onConvertToCliSession={convertToCliSession}
        />
        </SessionSupplierContext.Provider>
      )}
      </CliUpdateProvider>
      </CodexSkillsProvider>

      <AppDialogMounts
        showNewSessionConfirm={showNewSessionConfirm}
        onConfirmNewSession={handleConfirmNewSession}
        onCancelNewSession={handleCancelNewSession}
        showInterruptConfirm={showInterruptConfirm}
        onConfirmInterrupt={handleConfirmInterrupt}
        onCancelInterrupt={handleCancelInterrupt}
        rewindableMessages={rewindableMessages}
        onRewindSelect={handleRewindSelect}
        onRewindSelectCancel={handleRewindSelectCancel}
        onRewindConfirm={handleRewindConfirm}
        onRewindCancel={handleRewindCancel}
        currentProvider={model.currentProvider}
        permissionDialogTimeoutSeconds={permissionDialogTimeoutSeconds}
      />
      {currentView !== 'settings' ? (
        <SideQuestionPanel
          selectedModel={model.selectedModel}
          longContextEnabled={model.longContextEnabled}
        />
      ) : null}
      </RequestJournalProvider>
      </ModelConfigTogglesContext.Provider>
    </SubagentStateContext.Provider>
    </ChatTimeProvider>
    </PreviewProvider>
  );
};

export default App;
