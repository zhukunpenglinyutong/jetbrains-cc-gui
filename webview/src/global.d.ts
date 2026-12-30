/// <reference path="./global.settings.d.ts" />
/// <reference path="./global.assistants.d.ts" />
/// <reference path="./global.streaming.d.ts" />
/// <reference path="./global.dependencies.d.ts" />
/// <reference path="./global.startup.d.ts" />

/**
 * Global window interface extensions for IDEA plugin communication
 */
interface Window {
  setMarkdownReviewConfig?: (raw: string) => void;
  /**
   * Send message to Java backend
   */
  sendToJava?: (message: string) => void;

  /** Legacy windowed-JCEF repaint requested after its IntelliJ content tab is activated. */
  onTabActivated?: (remote?: boolean | string) => void;
  __CCGUI_DRAFT_CACHE_KEY__?: string;
  __CCGUI_RECOVERY_DRAFT_TOKEN__?: string;
  __ccguiPrepareRecoveryDraft?: (token: string, reload?: boolean) => Promise<void>;
  /** Java's open chat windows; deletes persisted drafts of closed windows in the same scope. */
  pruneClosedDrafts?: (json: string) => void;

  /** Strict two-frame OSR damage pulse, owned by a Java frame-fence attempt token. */
  __ccguiSurfaceDamagePhaseA?: (token: string) => boolean;
  __ccguiSurfaceDamagePhaseB?: (token: string) => boolean;
  __ccguiSurfaceDamageReplace?: (previousToken: string, nextToken: string) => boolean;
  __ccguiSurfaceDamageFinish?: (token: string) => boolean;
  __ccguiSurfaceDamageCancel?: (token: string, predecessorToken?: string) => boolean;

  /**
   * Get clipboard file path from Java
   */
  getClipboardFilePath?: () => Promise<string>;

  /**
   * Insert structured absolute file references from Java or another IDE
   * integration. The array form preserves spaces inside each path.
   */
  insertFileReferencesAtCursor?: (filePathInput: string | string[]) => void;

  /**
   * Legacy file-path callback retained for older integrations.
   */
  handleFilePathFromJava?: (filePathInput: string | string[]) => void;

  /**
   * Update messages from backend
   */
  updateMessages?: (json: string, sequence?: string | number) => void;
  /** Replace a long conversation's tail without resending its unchanged prefix. */
  updateMessageTail?: (
    json: string,
    baseIndex: string | number,
    sequence?: string | number,
  ) => void;
  /** The first row replaces an assistant block suffix. Remaining rows extend the transcript. */
  updateClaudeBlocks?: (
    json: string, baseIndex: string | number, sequence: string | number,
    baseSequence: string | number, assistantIndex: string | number,
    retainedBlocks: string | number, retainedChars: string | number,
  ) => void;
  /** Slowest synchronous snapshot dispatch since the previous heartbeat. */
  __snapshotTiming?: { snapshotSequence: number; snapshotMs: number };

  /**
   * Patch a single message UUID without re-sending the full message list.
   */
  patchMessageUuid?: (content: string, uuid: string, clientMessageId?: string) => void;

  /**
   * Update status message
   */
  updateStatus?: (text: string) => void;

  /**
   * Show loading indicator. A stream-owned reset carries the ID from onStreamStart.
   */
  showLoading?: (value: string | boolean, streamId?: string) => void;

  /**
   * Show thinking status
   */
  showThinkingStatus?: (value: string | boolean) => void;

  /**
   * Show conversation summary/compaction notice
   */
  showSummary?: (summary: string) => void;

  /**
   * Set history data
   */
  setHistoryData?: (data: any) => void;

  /**
   * Export session data callback
   */
  onExportSessionData?: (json: string) => void;

  /**
   * Clear all messages. The optional barrier sequence (the backend coalescer's
   * post-reset updateSequence) advances __minAcceptedUpdateSequence so stale
   * in-flight updateMessages from the previous session are rejected.
   */
  clearMessages?: (barrierSequence?: string | number, transitionToken?: string) => void;

  /**
   * Add error message
   */
  onSendPreflightResult?: (clientMessageId: string, result: 'accepted' | 'cancelled') => void;
  addErrorMessage?: (message: string, rejectedClientMessageId?: string) => void;

  /**
   * Context usage dialog callback - receives JSON string with context usage data to show in a dialog.
   */
  showContextUsageDialog?: (json: string) => void;

  /**
   * Context usage error callback - shows error toast.
   */
  onContextUsageError?: (message: string, requestId?: string) => void;
  /** Answer (or error) for a /btw side question, correlated by requestId. */
  onSideQuestionResult?: (json: string) => void;

  onMcpMutationResult?: (json: string) => void;
  onSubagentHistoryChunk?: (transferId: string, chunk: string, isFinal: string | boolean) => void;
  beginCodexHistoryPage?: (json: string) => void;
  appendCodexHistoryPageBatch?: (pageId: string, json: string, batchIndex?: string) => void;
  appendCodexHistoryPageChunk?: (
    pageId: string,
    chunk: string,
    transferId: string,
    isFinal: string | boolean,
    batchIndex?: string,
    chunkIndex?: string,
    chunkCount?: string,
  ) => void;
  completeCodexHistoryPage?: (json: string) => void;
  codexHistoryPageError?: (json: string) => void;
  /** A full-thread reload replaced the paged view: no earlier page is left to fetch. */
  codexHistoryFullyLoaded?: (sessionId: string) => void;
  codexHistoryPageRenderComplete?: () => void;
  __codexHistoryPageInfo?: import('./types').CodexHistoryPageInfo;

  /** Ordered chunks of a prompt index or one independently read historical turn. */
  receiveHistoryDirectory?: (id: string, index: string, count: string, chunk: string) => void;

  // Claude history pagination callbacks
  claudeHistoryPageInfo?: (json: string) => void;
  claudeHistoryPageError?: (json: string) => void;
  /** Cached Claude pagination state so a remounted MessageList can restore it. */
  __claudeHistoryPageInfo?: import('./types').CodexHistoryPageInfo;

  /**
   * History load complete callback - invoked when history messages finish loading.
   * Triggers Markdown re-rendering to fix incorrect rendering on first history load.
   */
  historyLoadComplete?: (expectedMessageCount?: string | number, transitionToken?: string) => void;
  /** A rejected session transition preserves the existing binding and draft/queue. */
  sessionTransitionFailed?: (error: string, transitionToken?: string) => void;
  /** IDE-initiated transitions pause frontend sends before stopping the old session. */
  sessionTransitionStarted?: (nextSessionId: string, nextTitle: string, transitionToken?: string) => void;
  updateStartupHistoryLoadState?: (json: string) => void;
  __pendingStartupHistoryLoadState?: string;
  /** Early history completion buffered before React installs the real callback. */
  __pendingHistoryLoadComplete?: { expectedMessageCount?: string | number; transitionToken?: string };
  /** Number of messages in the latest full backend snapshot accepted by this page. */
  __lastAcceptedMessageCount?: number;
  /** Restored-history snapshot size that still needs a React commit acknowledgment. */
  __pendingHistoryRefreshMessageCount?: number;
  /** Identifies or invalidates a commit-bound repaint when the page changes sessions first. */
  __historySurfaceRefreshEpoch?: number;

  /**
   * Subagent sidechain history callback.
   */
  onSubagentHistoryLoaded?: (json: string) => void;

  /** Batched lightweight Codex subagent lifecycle status callback. */
  onSubagentStatusesLoaded?: (json: string) => void;

  /**
   * task_* SDK system event callback (async subagent lifecycle).
   * Payload: { subtype: 'task_started'|'task_progress'|'task_notification',
   *   task_id, tool_use_id, status?, summary?, usage?, output_file? }.
   * task_notification carries the terminal status and result summary that the
   * StatusPanel uses to mark a background (run_in_background) Agent subagent as completed.
   */
  onTaskEvent?: (eventJson: string) => void;

  /**
   * Inter-turn rows from a background follow-up turn. Payload:
   * { sessionId, message }, built by ClaudeChatWindow (the daemon already
   * carries sessionId, and dropping it here would make every event fail the
   * session guard). An assistant message appends a live bubble; a user row
   * carrying tool_result blocks settles the matching tool card instead of
   * rendering. A later updateMessages snapshot supersedes the appended copy.
   */
  onInterTurnMessage?: (json: string) => void;

  /** Native inter-turn work begins with main-session output and ends on result or runtime disposal. */
  onClaudeFollowUpActivity?: (sessionId: string, active: 'true' | 'false') => void;

  /**
   * Authoritative steer receipt: { steerId, sessionId, status, steerUuid?,
   * rowUuid?, atResult?, reason? }. status is accepted | folded | undelivered |
   * rejected; it is the only signal that settles a steered queue row.
   */
  onSteerReceipt?: (json: string) => void;

  /** Live runtime steer capability: { sessionId, steer }. */
  onSteerCapabilities?: (json: string) => void;

  /** Structured native Codex app-server event envelope. */
  onCodexRuntimeEvent?: (eventJson: string) => void;
  /** Native Codex catalog/history response envelope. */
  onCodexNativeData?: (json: string) => void;
  loadCodexHistoryPage?: (cursor: unknown) => void;
  onCodexWorkspaceDiff?: (json: string) => void;
  onCodexInteractionResponse?: (json: string) => void;
  __pendingCodexWorkspaceDiff?: string;
  __pendingCodexRuntimeEvents?: string[];
  __pendingCodexNativeData?: string[];
  __codexFrontendPageGeneration?: number;

  /**
   * SDK-to-CLI session conversion result callback.
   * Called by the Java backend after attempting to convert entrypoint from "sdk-cli" to "cli".
   * Payload: { success: boolean, infoCode?: string, errorCode?: string }.
   * infoCode carries extra context on success (e.g. ALREADY_CLI_SESSION);
   * errorCode identifies the failure reason for i18n lookup.
   */
  onConversionResult?: (json: string) => void;

  /**
   * History deletion outcome, sent once per delete request after the backend
   * quiesced (or refused) the targets.
   * Payload: { requestId?: string, provider: string, sessionIds: string[],
   * deletedSessionIds: string[], success: boolean, errorCode?: string }.
   * requestId echoes the delete request; deletedSessionIds lists requested ids whose files are gone.
   * errorCode is SESSION_RUNNING, SELECTED_DATA_CHANGED or DELETE_FAILED.
   */
  onHistoryDeleteResult?: (json: string) => void;

  /**
   * Add user message to chat (used for external Quick Fix feature)
   * Immediately shows the user's message in the chat UI before AI response
   */
  addUserMessage?: (content: string) => void;

  /**
   * Set current session ID (for rewind feature)
   */
  setSessionId?: (sessionId: string, transitionToken?: string) => void;

  /**
   * Add toast notification (called from backend)
   */
  addToast?: (message: string, type: 'success' | 'error' | 'warning' | 'info') => void;

  /**
   * Toast deferred until a session transition finishes, because backend
   * clearMessages resets transient UI state during new-session creation.
   */
  __pendingSessionTransitionToast?: {
    message: string;
    type?: 'success' | 'error' | 'warning' | 'info';
  };

  /**
   * Usage statistics update callback
   */
  onUsageUpdate?: (json: string) => void;

  /** Buffers the latest usage update received before React callbacks mount. */
  __pendingUsageUpdate?: string;

  /** Custom title pushed before React registered restoreSessionTitle. */
  __pendingRestoreSessionTitle?: { sessionId: string; title: string };

  /**
   * Mode changed callback
   */
  onModeChanged?: (mode: string) => void;

  /**
   * Mode received callback - backend pushes the permission mode (called during window initialization)
   */
  onModeReceived?: (mode: string, provider?: string) => void;

  /**
   * Model changed callback
   */
  onModelChanged?: (modelId: string) => void;

  /**
   * Model confirmed callback - called after the backend confirms the model was set successfully
   * @param modelId The confirmed model ID
   * @param provider The current provider
   */
  onModelConfirmed?: (modelId: string, provider: string) => void;

  /**
   * Show permission dialog
   */
  showPermissionDialog?: (json: string) => void;

  /**
   * Show AskUserQuestion dialog
   */
  showAskUserQuestionDialog?: (json: string) => void;
  updateCodexPets?: (json: string) => void;
  updateCodexPetPreview?: (json: string) => void;
  onCodexPetAssetsChanged?: () => void;
  updateCodexPetConfig?: (json: string) => void;
  updatePetdexCatalog?: (json: string) => void;
  updatePetdexPreview?: (json: string) => void;
  onCodexPetOperation?: (json: string) => void;
  updateHatchPetStatus?: (json: string) => void;
  updateHatchPetReference?: (json: string) => void;
  onHatchPetCommandPrepared?: (json: string) => void;

  /**
   * Show PlanApproval dialog
   */
  showPlanApprovalDialog?: (json: string) => void;

  /** Closes question dialogs matching the ID and token; an empty ID closes all. */
  forceCloseAskUserQuestionDialog?: (requestId?: string | null, dialogToken?: string) => void;

  /** Closes permission dialogs matching the ID and token; an empty ID closes all. */
  forceClosePermissionDialog?: (channelId?: string | null, dialogToken?: string) => void;

  /** Closes plan dialogs matching the ID and token; an empty ID closes all. */
  forceClosePlanApprovalDialog?: (requestId?: string | null, dialogToken?: string) => void;

  /**
   * Add selection info (file and line numbers) - auto-tracked, only updates ContextBar
   */
  addSelectionInfo?: (selectionInfo: string) => void;

  /**
   * Add code snippet to input box - manually triggered, inserts a code snippet tag into the input box
   */
  addCodeSnippet?: (selectionInfo: string) => void;

  /**
   * Insert code snippet at cursor position - registered by ChatInputBox
   */
  insertCodeSnippetAtCursor?: (selectionInfo: string) => void;

  /**
   * Insert an inline quote chip. Payload: JSON { text } - registered by ChatInputBox
   */
  addQuotedSnippet?: (payload: string) => void;
  addArtifactReview?: (payload: string) => void;
  showArtifactReviewChat?: () => void;
    setArtifactReviewTarget?: (payload: string) => void;

  /**
   * Focus the chat input box - registered by ChatInputBox
   */
  focusChatInput?: () => void;

  /**
   * Clear selection info
   */
  clearSelectionInfo?: () => void;

  /**
   * File list result callback (for file reference provider)
   */
  onFileListResult?: (json: string) => void;
}
