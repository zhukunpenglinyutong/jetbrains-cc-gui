import { useJournalKeys } from './RequestJournal';
import { QueueRecoveryNotice } from './QueueRecoveryNotice';
import { type RefObject, useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatInputBox } from './ChatInputBox';
import { useSessionSuppliers } from '../hooks/useSessionSuppliers';
import { SessionSupplierContext } from '../contexts/SessionSupplierContext';
import type {
  ChatInputBoxHandle,
  ChatInputBoxProps,
} from './ChatInputBox/types';
import { TurnDirectory } from './TurnDirectory';
import { HistoryTurn } from './HistoryTurn';
import { useHistoryDirectory } from '../hooks/useHistoryDirectory';
import { MessageList, type TurnWindow } from './MessageList';
import { ScrollControl } from './ScrollControl';
import { StatusPanel, StatusPanelErrorBoundary } from './StatusPanel';
import { ClaudeBackgroundTasksPanel } from './StatusPanel/ClaudeBackgroundTasksPanel';
import { getBackgroundSnapshot, subscribeBackgroundTasks } from '../utils/backgroundTasks';
import { WelcomeScreen } from './WelcomeScreen';
import { ConversationSearch } from './ConversationSearch';
import type { MessageListRevealHandle } from './ConversationSearch/types';
import {
  SessionIdContext,
  SubagentHistoryContext,
  ToolResultRawContext,
} from '../contexts/SubagentContext';
import { useMessages } from '../contexts/MessagesContext';
import { useSession } from '../contexts/SessionContext';
import { CliUpdateNotice } from './CliUpdate';
import { useUIState } from '../contexts/UIStateContext';
import { extractMarkdownContent } from '../utils/copyUtils';
import type { ClaudeMessage, TodoItem, ToolResultBlock } from '../types';
import type { useMessageProcessing, useFileChanges, useSubagents, useFileChangesManagement, useModelProviderState, useMessageQueue } from '../hooks';
import type { GetToolResultRawFn } from '../contexts/SubagentContext';
import { CodexPetStatusBridge } from './codexPet/CodexPetStatusBridge';
import { shouldToggleCodexPet } from './codexPet/petState';
import { useCodexPetPreference } from './codexPet/useCodexPetPreference';
import { reconcileMessageKeys } from '../utils/messageUtils';
import { getTranscriptSnapshot, subscribeTranscript } from '../utils/sessionTransitionState';
import { StartupHistoryLoadBanner } from './StartupHistoryLoadBanner';
import type { StartupHistoryLoadState } from '../types/startupHistory';
import { CodexPlanActions } from './CodexPlanActions';
import type { CodexPlanItem } from '../hooks/useCodexPlanState';
import type { StatusPanelProps } from './StatusPanel/types';

type SubagentHistoryMap = ReturnType<typeof useMessages>['subagentHistories'];
type ProviderState = ReturnType<typeof useModelProviderState>;
type MessageQueueValue = ReturnType<typeof useMessageQueue>['queue'];
type SubagentList = ReturnType<typeof useSubagents>;
type FileChangeList = ReturnType<typeof useFileChanges>;
type FileChangeMgmt = ReturnType<typeof useFileChangesManagement>;

export interface ChatScreenProps {
  // Computed message data
  mergedMessages: ClaudeMessage[];
  sessionTitle: string;
  getMessageText: (message: ClaudeMessage) => string;
  getContentBlocks: ReturnType<typeof useMessageProcessing>['getContentBlocks'];
  findToolResult: (toolUseId?: string, messageIndex?: number) => ToolResultBlock | null;
  getToolResultRaw: GetToolResultRawFn;

  // Subagent / status panel data
  subagents: SubagentList;
  globalTodos: TodoItem[];
  filteredFileChanges: FileChangeList;
  subagentHistoryCtxValue: SubagentHistoryMap;
  sessionIdCtxValue: { currentSessionId: string | null; currentProvider: string };
  startupHistoryLoadState: StartupHistoryLoadState | null;

  // Refs
  chatInputRef: RefObject<ChatInputBoxHandle | null>;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  messagesEndRef: RefObject<HTMLDivElement | null>;
  inputAreaRef: RefObject<HTMLDivElement | null>;
  messageNodeMapRef: RefObject<Map<string, HTMLDivElement>>;
  userCollapsedRef: RefObject<boolean>;
  /** Imperative handle exposing `revealAll()` to the in-page search panel. */
  messageListRef: RefObject<MessageListRevealHandle | null>;
  /** Cooperate with useScrollBehavior to avoid pausing auto-follow during search scrolls. */
  isAutoScrollingRef?: React.RefObject<boolean>;

  isUserAtBottomRef: RefObject<boolean>;
  onMessageNodeRef: (id: string, node: HTMLDivElement | null) => void;

  // Status panel
  statusPanelExpanded: boolean;
  forceStatusUpdate: React.Dispatch<React.SetStateAction<number>>;
  fileUndo: StatusPanelProps['fileUndo'];
  onKeepAll: FileChangeMgmt['handleKeepAll'];

  // Submit / interrupt / nav
  onSubmit: NonNullable<ChatInputBoxProps['onSubmit']>;
  onInterrupt: () => void;
  onRewind: () => void;
  onNavigateToProviderSettings: () => void;
  onProviderSelect: (providerId: string) => void;

  // Model / provider state (slice from useModelProviderState)
  currentProvider: ProviderState['currentProvider'];
  selectedModel: ProviderState['selectedModel'];
  permissionMode: ProviderState['permissionMode'];
  codexNativeAutoReviewAvailable?: ProviderState['codexNativeAutoReviewAvailable'];
  selectedAgent: ProviderState['selectedAgent'];
  sdkStatusLoading: ProviderState['sdkStatusLoading'];
  sdkStatusError: ProviderState['sdkStatusError'];
  onRetrySdkStatus: ProviderState['retrySdkStatus'];
  currentSdkInstalled: ProviderState['currentSdkInstalled'];
  activeProviderConfig: ProviderState['activeProviderConfig'];
  claudeSettingsAlwaysThinkingEnabled: ProviderState['claudeSettingsAlwaysThinkingEnabled'];
  reasoningEffort: ProviderState['reasoningEffort'];
  claudeUltracode?: boolean;
  onClaudeUltracodeChange?: (enabled: boolean) => void;
  codexFastMode: ProviderState['codexFastMode'];
  dshPreset: ProviderState['dshPreset'];
  ompApprovalMode: ProviderState['ompApprovalMode'];
  streamingEnabledSetting: ProviderState['streamingEnabledSetting'];
  sendShortcut: ProviderState['sendShortcut'];
  autoOpenFileEnabled: ProviderState['autoOpenFileEnabled'];
  longContextEnabled: ProviderState['longContextEnabled'];
  usagePercentage: ProviderState['usagePercentage'];
  usageUsedTokens: ProviderState['usageUsedTokens'];
  usageMaxTokens: ProviderState['usageMaxTokens'];

  // Model handlers
  onModeSelect: ProviderState['handleModeSelect'];
  onModelSelect: ProviderState['handleModelSelect'];
  onAgentSelect: ProviderState['handleAgentSelect'];
  onReasoningChange: ProviderState['handleReasoningChange'];
  onCodexFastModeChange: ProviderState['handleCodexFastModeChange'];
  onDshPresetChange: ProviderState['handleDshPresetChange'];
  onOmpApprovalModeChange: ProviderState['handleOmpApprovalModeChange'];
  onToggleThinking: ProviderState['handleToggleThinking'];
  onStreamingEnabledChange: ProviderState['handleStreamingEnabledChange'];
  onAutoOpenFileEnabledChange: ProviderState['handleAutoOpenFileEnabledChange'];
  onLongContextChange: ProviderState['handleLongContextChange'];

  // Message queue
  messageQueue: MessageQueueValue;
  queueRecovery?: ReturnType<typeof useMessageQueue>['recovery'];
  onRemoveFromQueue: (id: string) => void;
  onSendFromQueue?: (id: string) => void;
  /** Edit queued message: dequeue it and restore its draft into the input */
  onEditFromQueue: (id: string) => void;
  /** Drag-sort callback; orderedIds[0] is the next message to execute */
  onReorderQueue?: (orderedIds: string[]) => void;
  /** Put a `steered-failed` row back in the queue as `queued` (in place) */
  onRequeue?: (id: string) => void;
  /** Inject a queued row into the running turn */
  onSteer?: (id: string) => void;
  /** Whether the live runtime accepts steers (capability gate) */
  canSteer?: boolean;

  // Native Codex plan actions
  codexPlan?: CodexPlanItem | null;
  codexPlanExecutionPending?: boolean;
  codexCompactionPending?: boolean;
  codexCompactionStartedAt?: number | null;
  codexTurnActive?: boolean;
  /** A background follow-up turn is producing output outside any user turn. */
  claudeFollowUpActive?: boolean;
  onExecuteCodexPlan?: () => void;
  onContinueCodexPlan?: () => void;
}

/**
 * Renders the chat view (messages list, status panel, input box, scroll control).
 * Reads loading / streaming flags directly from MessagesContext, navigation
 * actions from UIStateContext, and currentSessionId from SessionContext to
 * avoid prop drilling those fields from App.tsx.
 *
 * Stage 5 of TASK-P1-01.
 */
export const ChatScreen = ({
  mergedMessages, sessionTitle, getMessageText, getContentBlocks, findToolResult, getToolResultRaw,
  subagents, globalTodos, filteredFileChanges,
  subagentHistoryCtxValue, sessionIdCtxValue, startupHistoryLoadState,
  chatInputRef, messagesContainerRef, messagesEndRef, inputAreaRef,
  messageNodeMapRef, userCollapsedRef, messageListRef, isAutoScrollingRef,
  isUserAtBottomRef, onMessageNodeRef,
  statusPanelExpanded, forceStatusUpdate,
  fileUndo, onKeepAll,
  onSubmit, onInterrupt, onRewind,
  onNavigateToProviderSettings, onProviderSelect,
  currentProvider, selectedModel, permissionMode, selectedAgent,
  codexNativeAutoReviewAvailable = true,
  sdkStatusLoading, sdkStatusError, onRetrySdkStatus, currentSdkInstalled,
  activeProviderConfig, claudeSettingsAlwaysThinkingEnabled,
  reasoningEffort, claudeUltracode, onClaudeUltracodeChange, codexFastMode, dshPreset, ompApprovalMode, streamingEnabledSetting, sendShortcut, autoOpenFileEnabled,
  longContextEnabled, usagePercentage, usageUsedTokens, usageMaxTokens,
  onModeSelect, onModelSelect, onAgentSelect, onReasoningChange, onCodexFastModeChange, onDshPresetChange, onOmpApprovalModeChange, onToggleThinking,
  onStreamingEnabledChange,
  onAutoOpenFileEnabledChange, onLongContextChange,
  messageQueue, queueRecovery, onRemoveFromQueue, onSendFromQueue, onEditFromQueue, onReorderQueue, onRequeue, onSteer,
  canSteer = false,
  codexPlan = null, codexPlanExecutionPending = false,
  codexCompactionPending = false,
  codexCompactionStartedAt = null,
  codexTurnActive = false,
  claudeFollowUpActive = false,
  onExecuteCodexPlan, onContinueCodexPlan,
}: ChatScreenProps) => {
  const { t } = useTranslation();
  const { messages, status, loading, isThinking, streamingActive, loadingStartTime, subagentHistories } = useMessages();
  // Native stream cleanup can precede the control reply without ending its wait.
  // codexTurnActive mirrors the native FIFO (operationQueued → operationDone), so
  // a turn that is really running — including plan execution, which never
  // claims `loading` — keeps its stop button even when `loading` missed the
  // stream lifecycle. claudeFollowUpActive does the same for a background
  // follow-up turn, which streams via inter-turn fragments without `loading`.
  const waiting = loading || codexCompactionPending || codexTurnActive || claudeFollowUpActive;
  const { currentSessionId } = useSession();
  // Long-running tasks can outlive a reply. Keep the composer active without blocking new sends.
  const backgroundTaskCount = useSyncExternalStore(subscribeBackgroundTasks,
    // The input's idle Stop button interrupts Claude work. ACP only cancels a foreground prompt.
    () => currentProvider === 'claude' ? getBackgroundSnapshot(currentProvider, currentSessionId).tasks.length : 0);
  const sessionSuppliers = useSessionSuppliers(currentProvider,
    loading || streamingActive || codexTurnActive || codexPlanExecutionPending || codexCompactionPending || claudeFollowUpActive);
  const sessionThinking = sessionSuppliers.thinkingSettings;
  const [turns, setTurns] = useState<TurnWindow>({ startIndexes: [], hiddenTurns: 0 });
  const directory = useHistoryDirectory(currentProvider, currentSessionId, turns.page);
  const returnToLatest = useCallback(() => {
    directory.clear();
    isUserAtBottomRef.current = true;
    const container = messagesContainerRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [directory.clear, isUserAtBottomRef, messagesContainerRef]);
  const previousMessageKeySnapshotRef = useJournalKeys();
  const { identity, firstSessionId } = useSyncExternalStore(subscribeTranscript, getTranscriptSnapshot);
  const messageKeySnapshot = useMemo(() => {
    const previous = previousMessageKeySnapshotRef.current;
    let scope = `${currentProvider}:${currentSessionId ?? 'active-session'}`;
    if (currentProvider === 'claude') {
      // Preserve the anonymous turn on first assignment. A clear always starts a new transcript.
      const anonymous = `claude:${identity}`;
      const keepsAnonymous = !currentSessionId
        || (previous?.scope === anonymous && currentSessionId === firstSessionId);
      scope = keepsAnonymous ? anonymous : `${anonymous}:${currentSessionId}`;
    }
    return reconcileMessageKeys(mergedMessages, previous, scope);
  }, [currentProvider, currentSessionId, identity, firstSessionId, mergedMessages, previousMessageKeySnapshotRef]);
  useLayoutEffect(() => {
    previousMessageKeySnapshotRef.current = messageKeySnapshot;
  }, [messageKeySnapshot, previousMessageKeySnapshotRef]);
  const {
    currentView, setSettingsInitialTab, setCurrentView, setSettingsProviderSubTab,
    contextInfo, setContextInfo,
    setAddModelDialogOpen,
    addToast,
    draftInput, setDraftInput, pendingRecovery,
    openChangelogDialog,
    searchOpen, setSearchOpen,
  } = useUIState();
  const openCliSettings = useCallback(() => {
    setSettingsInitialTab('providers');
    setSettingsProviderSubTab('cli');
    setCurrentView('settings');
  }, [setSettingsInitialTab, setSettingsProviderSubTab, setCurrentView]);
  const { enabled: petEnabled, toggle: togglePet } = useCodexPetPreference();
  const codexPetErrorCount = useMemo(
    () => messages.reduce((count, message) => count + (message.type === 'error' ? 1 : 0), 0),
    [messages],
  );
  const handleSubmit = useCallback<ChatScreenProps['onSubmit']>((content, attachments, metadata, target) => {
    if (shouldToggleCodexPet(currentProvider, content, attachments?.length ?? 0)) {
      togglePet();
      setDraftInput('');
      addToast(
        petEnabled ? t('codexPet.hidden', 'Codex pet hidden') : t('codexPet.shown', 'Codex pet shown'),
        'success',
      );
      return;
    }
    onSubmit(content, attachments, metadata, target);
  }, [addToast, currentProvider, onSubmit, petEnabled, setDraftInput, t, togglePet]);

  // Signal that the search hook can listen to for re-scanning. Combines
  // length + last timestamp + streaming flag + last-message content size.
  //
  // The content size is REQUIRED because during streaming the last assistant
  // message accumulates content while length / timestamp / isStreaming all
  // stay the same — without this sub-signal the hook would never re-scan the
  // new chunks (see code review feedback).
  //
  // ClaudeMessage.content is `string | undefined` at the top level, but the
  // streaming pipeline actually appends to `raw.message.content[]` (an array
  // of content blocks: text / tool_use / tool_result). Assistant tool-calling
  // messages are ALWAYS array-shaped on `raw`, so measuring ONLY top-level
  // string content silently freezes the signal in the most common streaming
  // case. We measure both shapes by summing inner text lengths.
  const searchSignal = useMemo(() => {
    const last = mergedMessages[mergedMessages.length - 1];
    let lastLen = 0;
    if (typeof last?.content === 'string') {
      lastLen = last.content.length;
    }
    // Walk raw blocks (text/tool_use/tool_result) and sum their textual size.
    // `raw` is either an object with `content[]` or `message.content[]`, or
    // sometimes a plain string. We use a tolerant shape with `unknown`.
    const rawHolder = last?.raw as
      | { content?: unknown; message?: { content?: unknown } }
      | string
      | undefined;
    const rawBlocks =
      typeof rawHolder === 'object' && rawHolder !== null
        ? rawHolder.content ?? rawHolder.message?.content
        : undefined;
    if (Array.isArray(rawBlocks)) {
      for (const block of rawBlocks) {
        const b = block as { text?: unknown; content?: unknown };
        if (typeof b.text === 'string') lastLen += b.text.length;
        else if (typeof b.content === 'string') lastLen += b.content.length;
      }
    }
    return `${mergedMessages.length}|${last?.timestamp ?? ''}|${last?.isStreaming ? 'S' : 'F'}|${lastLen}`;
  }, [mergedMessages]);

  const handleSearchClose = useCallback(() => {
    setSearchOpen(false);
  }, [setSearchOpen]);

  const handleNavigateToDependencySettings = useCallback(() => {
    setSettingsInitialTab('dependencies');
    setCurrentView('settings');
  }, [setCurrentView, setSettingsInitialTab]);

  return (
    <>
      <div className="messages-shell">
        {!searchOpen && (turns.startIndexes.length + directory.earlier.length > 1 || !!directory.status
          || directory.available) && (
          <TurnDirectory
            key={messageKeySnapshot.scope}
            turns={turns}
            directory={directory}
            messages={mergedMessages}
            messageKeys={messageKeySnapshot.keys}
            getMessageText={getMessageText}
            containerRef={messagesContainerRef}
            messageNodeMap={messageNodeMapRef}
            messageListRef={messageListRef}
            isUserAtBottomRef={isUserAtBottomRef}
          />
        )}
        <ConversationSearch
          open={searchOpen}
          onClose={handleSearchClose}
          containerRef={messagesContainerRef}
          messagesSignal={searchSignal}
          messageListRef={messageListRef}
          isAutoScrollingRef={isAutoScrollingRef}
        />
        <div className="messages-container" ref={messagesContainerRef}>
          <StartupHistoryLoadBanner state={startupHistoryLoadState} currentSessionId={currentSessionId} />
          {messages.length === 0 && (
            <WelcomeScreen
              currentProvider={currentProvider}
              t={t}
              onProviderChange={onProviderSelect}
              onVersionClick={openChangelogDialog}
            />
          )}

          <SessionIdContext.Provider value={sessionIdCtxValue}>
            <SubagentHistoryContext.Provider value={subagentHistoryCtxValue}>
              <ToolResultRawContext.Provider value={getToolResultRaw}>
                <MessageList
                  ref={messageListRef}
                  messages={mergedMessages}
                  messageKeys={messageKeySnapshot.keys}
                  messageScope={currentProvider === 'claude' ? messageKeySnapshot.scope : undefined}
                  streamingActive={streamingActive}
                  isThinking={isThinking}
                  loading={waiting}
                  loadingStartTime={codexCompactionPending ? codexCompactionStartedAt : loadingStartTime}
                  waitingLabel={codexCompactionPending ? t('chat.compactSummary.nativeInProgress') : undefined}
                  t={t}
                  getMessageText={getMessageText}
                  getContentBlocks={getContentBlocks}
                  findToolResult={findToolResult}
                  extractMarkdownContent={extractMarkdownContent}
                  messagesEndRef={messagesEndRef}
                  onMessageNodeRef={onMessageNodeRef}
                  onTurnWindowChange={setTurns}
                  earlierPromptCount={directory.earlier.length || undefined}
                  historyTurn={currentSessionId && directory.selection && (
                    <HistoryTurn key={directory.selection.prompt.id} selection={directory.selection}
                      provider={currentProvider} sessionId={currentSessionId}
                      ordinal={directory.selectedIndex + 1} onReturn={returnToLatest} />
                  )}
                  onNavigateToProviderSettings={onNavigateToProviderSettings}
                  onNavigateToDependencySettings={handleNavigateToDependencySettings}
                  currentProvider={currentProvider}
                  currentSessionId={currentSessionId}
                />
              </ToolResultRawContext.Provider>
            </SubagentHistoryContext.Provider>
          </SessionIdContext.Provider>
        </div>
        <CodexPetStatusBridge
          key={currentProvider}
          active={petEnabled && (currentProvider === 'codex' || currentProvider === 'claude')}
          loading={waiting}
          streamingActive={streamingActive}
          isThinking={isThinking}
          status={status}
          errorCount={codexPetErrorCount}
          provider={currentProvider}
          model={selectedModel}
          tabTitle={sessionTitle.trim() || undefined}
        />
      </div>

      <div className="chat-controls">
      <ScrollControl containerRef={messagesContainerRef} inputAreaRef={inputAreaRef} />

      {/* Zero-height anchor: its pill rides the status tabs' top border. */}
      <ClaudeBackgroundTasksPanel provider={currentProvider} sessionId={currentSessionId}
        foregroundActive={waiting} onStop={onInterrupt} />

      <StatusPanelErrorBoundary>
        <StatusPanel
          todos={globalTodos}
          fileChanges={filteredFileChanges}
          subagents={subagents}
          subagentHistories={subagentHistories}
          currentSessionId={currentSessionId}
          currentProvider={currentProvider}
          expanded={statusPanelExpanded}
          isStreaming={streamingActive}
          fileUndo={fileUndo}
          onKeepAll={onKeepAll}
        />
      </StatusPanelErrorBoundary>

      {currentProvider === 'codex' && onExecuteCodexPlan && onContinueCodexPlan && (
        <CodexPlanActions
          plan={codexPlan}
          executionPending={codexPlanExecutionPending}
          onExecute={onExecuteCodexPlan}
          onContinue={onContinueCodexPlan}
        />
      )}

      <div className="input-area" ref={inputAreaRef}>
        {pendingRecovery && (
          <div className="draft-recovery" role="status">
            <button type="button" onClick={pendingRecovery.restore}>{t('chat.mergeRecoveredDraft')}</button>
            <button type="button" onClick={pendingRecovery.discard}>{t('chat.discardRecoveredDraft')}</button>
          </div>
        )}
        {currentView === 'chat' && (
          <CliUpdateNotice onOpenSettings={openCliSettings} />
        )}
        <SessionSupplierContext.Provider value={sessionSuppliers}>
          <ChatInputBox
            ref={chatInputRef}
            isLoading={waiting}
            backgroundTaskCount={backgroundTaskCount}
            selectedModel={selectedModel}
            permissionMode={permissionMode}
            codexNativeAutoReviewAvailable={codexNativeAutoReviewAvailable}
            currentProvider={currentProvider}
            usagePercentage={usagePercentage}
            usageUsedTokens={usageUsedTokens}
            usageMaxTokens={usageMaxTokens}
            showUsage={true}
            alwaysThinkingEnabled={sessionThinking?.enabled ?? activeProviderConfig?.settingsConfig?.alwaysThinkingEnabled ?? claudeSettingsAlwaysThinkingEnabled}
            placeholder={sendShortcut === 'cmdEnter' ? t('chat.inputPlaceholderCmdEnter') : t('chat.inputPlaceholderEnter')}
            sdkInstalled={currentSdkInstalled}
            sdkStatusLoading={sdkStatusLoading}
            sdkStatusError={sdkStatusError !== null}
            onRetrySdkStatus={onRetrySdkStatus}
            onInstallSdk={() => {
              setSettingsInitialTab('dependencies');
              setCurrentView('settings');
            }}
            value={draftInput}
            onInput={setDraftInput}
            onSubmit={handleSubmit}
            onStop={onInterrupt}
            onModeSelect={onModeSelect}
            onModelSelect={onModelSelect}
            onProviderSelect={onProviderSelect}
            reasoningEffort={reasoningEffort}
            dshPreset={dshPreset}
            ompApprovalMode={ompApprovalMode}
            onReasoningChange={onReasoningChange}
            claudeUltracode={claudeUltracode}
            onClaudeUltracodeChange={onClaudeUltracodeChange}
            codexFastMode={codexFastMode}
            onCodexFastModeChange={onCodexFastModeChange}
            onDshPresetChange={onDshPresetChange}
            onOmpApprovalModeChange={onOmpApprovalModeChange}
            onToggleThinking={currentProvider === 'claude' ? sessionThinking?.onChange ?? (() => {}) : onToggleThinking}
            streamingEnabled={streamingEnabledSetting}
            onStreamingEnabledChange={onStreamingEnabledChange}
            sendShortcut={sendShortcut}
            selectedAgent={selectedAgent}
            onAgentSelect={onAgentSelect}
            activeFile={contextInfo?.file}
            selectedLines={contextInfo?.startLine !== undefined && contextInfo?.endLine !== undefined
              ? (contextInfo.startLine === contextInfo.endLine
                  ? `L${contextInfo.startLine}`
                  : `L${contextInfo.startLine}-${contextInfo.endLine}`)
              : undefined}
            onClearContext={() => setContextInfo(null)}
            onOpenAgentSettings={() => {
              setSettingsInitialTab('agents');
              setCurrentView('settings');
            }}
            onOpenCliSettings={openCliSettings}
            onOpenPromptSettings={() => {
              setSettingsInitialTab('prompts');
              setCurrentView('settings');
            }}
            onOpenModelSettings={() => {
              setAddModelDialogOpen(true);
            }}
            hasMessages={messages.length > 0}
            onRewind={onRewind}
            statusPanelExpanded={statusPanelExpanded}
            onToggleStatusPanel={() => {
              userCollapsedRef.current = !userCollapsedRef.current;
              forceStatusUpdate((c) => c + 1);
            }}
            addToast={addToast}
            messageQueue={messageQueue}
            queueNotice={queueRecovery && (
              <QueueRecoveryNotice key={`${currentProvider}:${currentSessionId}`} recovery={queueRecovery} queue={messageQueue} />
            )}
            onRemoveFromQueue={onRemoveFromQueue}
            onSendFromQueue={onSendFromQueue}
            onEditFromQueue={onEditFromQueue}
            onReorderQueue={onReorderQueue}
            onRequeue={onRequeue}
            onSteer={onSteer}
            canSteer={canSteer}
            autoOpenFileEnabled={autoOpenFileEnabled}
            onAutoOpenFileEnabledChange={onAutoOpenFileEnabledChange}
            longContextEnabled={longContextEnabled}
            onLongContextChange={onLongContextChange}
          />
        </SessionSupplierContext.Provider>
      </div>
      </div>
    </>
  );
};
