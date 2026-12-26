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
  /**
   * Replace a middle window of the conversation and append rows after the
   * unchanged suffix, without resending the suffix itself.
   */
  updateMessageRange?: (
    json: string,
    baseIndex: string | number,
    replacementCount: string | number,
    suffixLength: string | number,
    sequence?: string | number,
  ) => void;

  /**
   * Patch a single message UUID without re-sending the full message list.
   */
  patchMessageUuid?: (content: string, uuid: string) => void;

  /**
   * Update status message
   */
  updateStatus?: (text: string) => void;

  /**
   * Show loading indicator
   */
  showLoading?: (value: string | boolean) => void;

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
  addErrorMessage?: (message: string) => void;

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

  /**
   * Update MCP marketplace sources.
   */
  updateMcpMarketplaceSources?: (json: string) => void;

  /**
   * Update MCP marketplace entries.
   */
  updateMcpMarketplaceEntries?: (json: string) => void;

  /**
   * Preview of MCP servers parsed from an external (e.g. GitHub Copilot) configuration.
   */
  updateCopilotImportPreview?: (json: string) => void;

  /**
   * Update MCP servers list
   */
  updateMcpServers?: (json: string) => void;

  /**
   * Update MCP server connection status
   */
  updateMcpServerStatus?: (json: string) => void;

  /**
   * Update MCP server tools list
   */
  updateMcpServerTools?: (json: string) => void;

  /** Update Codex MCP server tools list. */
  updateCodexMcpServerTools?: (json: string) => void;

  /**
   * Update Codex MCP servers list (from ~/.codex/config.toml)
   */
  updateCodexMcpServers?: (json: string) => void;

  /**
   * Update Codex MCP server connection status
   */
  updateCodexMcpServerStatus?: (json: string) => void;

  /**
   * Codex MCP server toggled callback
   */
  codexMcpServerToggled?: (json: string) => void;

  /**
   * Codex MCP server added callback
   */
  codexMcpServerAdded?: (json: string) => void;

  /**
   * Codex MCP server updated callback
   */
  codexMcpServerUpdated?: (json: string) => void;

  /**
   * Codex MCP server deleted callback
   */
  codexMcpServerDeleted?: (json: string) => void;

  /**
   * Update providers list
   */
  updateProviders?: (json: string) => void;

  /**
   * Update active provider
   */
  updateActiveProvider?: (providerId: string) => void;

  updateThinkingEnabled?: (json: string) => void;

  /**
   * Update streaming enabled setting
   */
  updateStreamingEnabled?: (json: string) => void;

  /** Update application-level startup history loading preference. */
  updateLoadHistoryOnStartup?: (json: string) => void;
  updateHistoryLoadTimeout?: (json: string) => void;

  /**
   * Update Codex sandbox mode setting
   */
  updateCodexSandboxMode?: (json: string) => void;

  /**
   * Update send shortcut setting
   */
  updateSendShortcut?: (json: string) => void;

  /**
   * Update auto open file enabled setting
   */
  updateAutoOpenFileEnabled?: (json: string) => void;

  /**
   * Update commit AI prompt configuration
   */
  updateCommitPrompt?: (json: string) => void;

  /**
   * Update project-level commit AI prompt configuration
   */
  updateProjectCommitPrompt?: (json: string) => void;

  /**
   * Update sound notification configuration
   */
  updateSoundNotificationConfig?: (json: string) => void;

  /**
   * Update AI commit generation enabled state
   */
  updateCommitGenerationEnabled?: (json: string) => void;

  /**
   * Update AI session title generation enabled state
   */
  updateAiTitleGenerationEnabled?: (json: string) => void;

  /**
   * Update status bar widget enabled state
   */
  updateSessionGitRepositoryMatchingEnabled?: (json: string) => void;
  updateStatusBarWidgetEnabled?: (json: string) => void;

  /**
   * Update task completion notification enabled state
   */
  updateTaskCompletionNotificationEnabled?: (json: string) => void;

  /**
   * Update AskUserQuestion reminder notification enabled state
   */
  updateAskUserQuestionNotificationEnabled?: (json: string) => void;

  /**
   * Update visual system notification focus gate state
   */
  updateSystemNotificationOnlyWhenUnfocused?: (json: string) => void;

  /**
   * Update AskUserQuestion reminder sound notification enabled state
   */
  updateAskUserQuestionSoundNotificationEnabled?: (json: string) => void;

  /**
   * Update permission dialog timeout setting
   */
  updatePermissionDialogTimeout?: (json: string) => void;

  /**
   * Update the Gemini idle-reap window (minutes) setting
   */
  updateGeminiIdleReapMinutes?: (json: string) => void;

  /**
   * Show error message
   */
  showError?: (message: string) => void;

  /**
   * Show switch success message
   */
  showSwitchSuccess?: (message: string) => void;

  /**
   * Update Node.js path
   */
  updateNodePath?: (path: string) => void;

  /**
   * Update custom Claude CLI path
   */
  updateClaudeCliPath?: (path: string) => void;

  /**
   * Update custom Claude config directory
   */
  updateClaudeConfigDir?: (path: string) => void;

  /**
   * Update working directory configuration
   */
  updateWorkingDirectory?: (json: string) => void;

  /**
   * Update linkify/navigation capabilities used by Markdown rendering.
   */
  updateLinkifyCapabilities?: (json: string) => void;

  /**
   * File path resolved callback - receives the resolved absolute path for a file link tooltip.
   */
  onFilePathResolved?: (json: string) => void;

  /**
   * Show success message
   */
  showSuccess?: (message: string) => void;

  /**
   * Show success message with i18n key
   */
  showSuccessI18n?: (i18nKey: string) => void;

  /**
   * Update skills list
   */
  updateSkills?: (json: string) => void;

  /**
   * Skill import result callback
   */
  skillImportResult?: (json: string) => void;

  /**
   * Skill delete result callback
   */
  skillDeleteResult?: (json: string) => void;

  /**
   * Skill toggle result callback
   */
  skillToggleResult?: (json: string) => void;

  onUsageStatistics?: (id: string, update: import('./components/UsageStatistics/data').Update) => void;
  onUsageExport?: (id: string, success: boolean | null) => void;

  /**
   * Update slash commands list (from SDK)
   */
  updateSlashCommands?: (json: string) => void;

  /**
   * Update dollar commands list (for $ autocomplete)
   */
  updateDollarCommands?: (json: string) => void;

  /**
   * Pending dollar commands payload before callback registration
   */
  __pendingDollarCommands?: string;

  /**
   * Pending slash commands payload before provider initialization
   */
  __pendingSlashCommands?: string;

  /**
   * Pending session ID before App component mounts (for rewind feature)
   */
  __pendingSessionId?: string;

  /**
   * Apply IDEA editor font configuration (called from Java backend)
   * @param config Font configuration object containing fontFamily, fontSize, lineSpacing, fallbackFonts
   */
  applyIdeaFontConfig?: (config: {
    fontFamily: string;
    fontSize: number;
    lineSpacing: number;
    fallbackFonts?: string[];
  }) => void;

  /**
   * Pending font config before applyIdeaFontConfig is registered
   */
  __pendingFontConfig?: {
    fontFamily: string;
    fontSize: number;
    lineSpacing: number;
    fallbackFonts?: string[];
  };

  /**
   * Apply effective plugin UI font configuration (called from Java backend)
   */
  applyUiFontConfig?: (config: import('./types/uiFontConfig').UiFontConfig | string, isStartup?: boolean) => void;

  /**
   * Apply effective plugin code font configuration (called from Java backend)
   */
  applyCodeFontConfig?: (config: import('./types/uiFontConfig').CodeFontConfig | string) => void;

  /**
   * Pending effective UI font config before applyUiFontConfig is registered
   */
  __pendingUiFontConfig?: import('./types/uiFontConfig').UiFontConfig;

  /**
   * Pending effective code font config before applyCodeFontConfig is registered
   */
  __pendingCodeFontConfig?: import('./types/uiFontConfig').CodeFontConfig;

  /**
   * Apply IDEA language configuration (called from Java backend)
   * @param config Language configuration object containing language code and IDEA locale
   */
  applyIdeaLanguageConfig?: (config: {
    language: string;
    source?: string;
    ideaLocale?: string;
  } | string) => void;

  /**
   * Pending language config before applyIdeaLanguageConfig is registered
   */
  __pendingLanguageConfig?: {
    language: string;
    source?: string;
    ideaLocale?: string;
  };

  /**
   * Update enhanced prompt result (for prompt enhancer feature)
   */
  updateEnhancedPrompt?: (result: string) => void;

  /**
   * Update prompt enhancer settings config from backend
   */
  updatePromptEnhancerConfig?: (json: string) => void;

  /**
   * Update commit AI settings config from backend
   */
  updateCommitAiConfig?: (json: string) => void;

  /**
   * Update session title (called when AI generates a title).
   * @param sessionId - The session ID the title belongs to
   * @param title - The generated title text
   */
  updateSessionTitle?: (sessionId: string, title: string) => void;
  /** Regeneration result for the history-list refresh button: {sessionId, success, title?, code?, error?}. */
  onTitleRegenerated?: (json: string) => void;

  /**
   * Restore the user-set title persisted in session-titles.json after a
   * webview restart.
   * @param sessionId - The session ID the title belongs to
   * @param title - The persisted custom title text
   */
  restoreSessionTitle?: (sessionId: string, title: string) => void;

  /**
   * Editor font config received callback - receives IDEA editor font configuration
   */
  onEditorFontConfigReceived?: (json: string) => void;

  /**
   * Effective UI font config received callback
   */
  onUiFontConfigReceived?: (json: string) => void;

  /**
   * Effective code font config received callback
   */
  onCodeFontConfigReceived?: (json: string) => void;

  /**
   * Browser page zoom was put back to 100%; the payload carries the zoom level it had before
   */
  onPageZoomReset?: (json: string) => void;

  /**
   * IDE theme received callback - receives IDE theme configuration
   */
  onIdeThemeReceived?: (json: string) => void;

  /**
   * IDE theme changed callback - invoked when the IDE theme changes
   */
  onIdeThemeChanged?: (json: string) => void;

  /** The IDE sends an empty URL when there is no wallpaper for this panel. */
  onIdeBackgroundChanged?: (enabled: boolean, url: string) => void;

  /**
   * Update agents list
   */
  updateAgents?: (json: string) => void;
  updateHooks?: (json: string) => void;
  hookSourceResult?: (json: string) => void;
  hookMutationResult?: (json: string) => void;
  hookToggleResult?: (json: string) => void;

  /**
   * Agent operation result callback
   */
  agentOperationResult?: (json: string) => void;

  /**
   * Agent import preview result callback
   */
  agentImportPreviewResult?: (json: string) => void;

  /**
   * Agent import result callback
   */
  agentImportResult?: (json: string) => void;

  /**
   * Update prompts list
   */
  updatePrompts?: (json: string) => void;

  /**
   * Update global prompts list
   */
  updateGlobalPrompts?: (json: string) => void;

  /**
   * Update project prompts list
   */
  updateProjectPrompts?: (json: string) => void;

  /**
   * Update project info
   */
  updateProjectInfo?: (json: string) => void;

  /**
   * Prompt operation result callback
   */
  promptOperationResult?: (json: string) => void;

  /**
   * Prompt import preview result callback
   */
  promptImportPreviewResult?: (json: string) => void;

  /**
   * Prompt import result callback
   */
  promptImportResult?: (json: string) => void;

  /**
   * Selected agent received callback - receives the currently selected agent during initialization
   */
  onSelectedAgentReceived?: (json: string) => void;

  /**
   * Selected agent changed callback - invoked after an agent is selected
   */
  onSelectedAgentChanged?: (json: string) => void;

  /**
   * Update Codex providers list
   */
  updateCodexProviders?: (json: string) => void;

  /**
   * Deliver the Codex subscription quota reply to its requesting views.
   */
  updateCodexSubscriptionQuota?: (json: string, requestId?: string) => void;

  /** Reply to the Antigravity quota request identified by requestId. */
  updateGeminiPlanUsage?: (requestId: string, json: string) => void;

  /**
   * Update active Codex provider
   */
  updateActiveCodexProvider?: (json: string) => void;

  /**
   * Update Node process management snapshot.
   * Payload: { snapshotAt, totals: { daemon, channel, orphan, all }, processes: NodeProcessInfo[] }
   */
  updateNodeProcesses?: (json: string) => void;

  /**
   * Result of a kill_node_process / kill_all_orphans / restart_node_daemon call.
   * Payload: { pid?, success?, killed?, restart?, error? }
   */
  nodeProcessKillResult?: (json: string) => void;

  /**
   * Update current Codex config (from ~/.codex/)
   */
  updateCurrentCodexConfig?: (json: string) => void;

// ============================================================================
  // Streaming Callbacks
  // ============================================================================

  /**
   * Starts streaming. Replay may carry pre-boundary text, thinking and block offsets for delta providers.
   * The optional stream ID lets a replay reuse the reply an ordinary start created on this page.
   */
  onStreamStart?: (
    mode?: string | boolean, replayBaseline?: string | number, replaySequence?: string | number, streamId?: string,
  ) => void;
  __seedStreamingReplay?: (snapshot: import('./types').ClaudeMessage[]) => void;

  /**
   * Content delta callback - called when a content delta is received
   * @param delta The content delta string
   */
  onContentDelta?: (delta: string) => void;

  /**
   * Thinking delta callback - called when a thinking delta is received
   * @param delta The thinking delta string
   */
  onThinkingDelta?: (delta: string) => void;

  /**
   * Block reset callback - fired when a new assistant content block starts
   * within an ongoing stream (e.g., after a tool_use loop iteration). Only
   * render bookkeeping resets here; content buffers stay cumulative so the
   * backend snapshot's per-block routing remains consistent.
   */
  onBlockReset?: () => void;

  /**
   * Compaction boundary callback - fired when a compaction splits the live
   * assistant transcript. Deltas before it close the previous assistant row;
   * deltas after it begin a new row following the compaction rows.
   */
  onCompactionBoundary?: () => void;

  /**
   * Stream end callback - called when streaming ends
   */
  onStreamEnd?: (sequence?: string | number) => void;

  /**
   * Streaming heartbeat callback - lightweight signal from backend during
   * tool execution phases to prevent the stall watchdog from falsely triggering.
   */
  onStreamingHeartbeat?: () => void;

  /**
   * Permission denied callback - called when permission is denied.
   * Marks incomplete tool calls as "interrupted".
   */
  onPermissionDenied?: () => void;

  /**
   * Set of denied tool call IDs.
   * Used by tool blocks to determine which tool calls had their permission denied by the user.
   */
  __deniedToolIds?: Set<string>;

  /**
   * Session transition suppression flag.
   * Set to true during new session creation to prevent stale callbacks from writing old messages via updateMessages.
   */
  __sessionTransitioning?: boolean;

  /**
   * Session transition token (debug/logging only).
   * Regenerated for each logical transition so callbacks can identify the active transition
   * generation in logs. NOT used for guard logic — the boolean __sessionTransitioning flag
   * is the actual guard.
   */
  __sessionTransitionToken?: string | null;

  /**
   * Latest history/session snapshot received while `__sessionTransitioning` was true.
   * Applied when the transition ends (historyLoadComplete / setSessionId) so Grok (and
   * other providers) do not lose the transcript if updateMessages races the guard.
   */
  __deferredTransitionUpdateMessages?: { json: string; sequence: number | null } | null;

  /** Stash an updateMessages payload for post-transition flush. */
  __stashDeferredTransitionUpdateMessages?: (json: string, sequence?: number | null) => void;

  /** Apply and clear `__deferredTransitionUpdateMessages` after the guard is released. */
  __flushDeferredTransitionUpdateMessages?: () => void;

  /** Clear inter-turn grouping when the transcript resets or a foreground turn takes over. */
  __resetActiveInterTurnId?: () => void;

  /**
   * Resets all transient UI state (loading, streaming, toasts, refs) in one shot.
   * Called by beginSessionTransition (useSessionManagement) to synchronously
   * clear both React state AND internal refs before starting a new session.
   */
  __resetTransientUiState?: () => void;

  /**
   * Timestamp of the last streaming activity (content/thinking delta or message update).
   * Used by the stream stall watchdog to detect when the backend→frontend bridge is broken.
   */
  __lastStreamActivityAt?: number;

  /**
   * The __turnId of the most recently ended streaming turn.
   * Used by mergeConsecutiveAssistantMessages to distinguish recently-ended
   * streaming messages from true history messages and prevent incorrect merging.
   * Cleared after 5 seconds or when a new turn starts.
   * @default undefined (no recently ended turn)
   */
  __lastStreamEndedTurnId?: number;

  /**
   * Timestamp when the last streaming turn ended (via onStreamEnd).
   * Used with __lastStreamEndedTurnId to implement a time-based cleanup.
   * @default undefined (no stream end recorded)
   */
   __lastStreamEndedAt?: number;

   /**
    * Turn ID for which onStreamEnd has already been processed.
    * Used as an idempotency guard: when dual-path delivery sends onStreamEnd
    * twice (primary via flush callback + fallback via Alarm), only the first
    * arrival takes effect; the second is a no-op.
    * Cleared in onStreamStart to allow the next turn.
    * @default undefined (no processed turn)
    */
   __streamEndProcessedTurnId?: number;

   /**
   * Timestamp when the current streaming turn started.
   * Used to calculate durationMs on the assistant message when the stream ends.
   */
  __turnStartedAt?: number;

  /**
   * Interval handle for the stream stall watchdog.
   * Stored on window so re-registration of streaming callbacks clears the previous interval.
   */
  __stallWatchdogInterval?: ReturnType<typeof setInterval> | null;

  /**
   * Pending timer handle and JSON for deferred updateMessages processing during
   * streaming. Stored on window so re-registration of message callbacks cancels
   * stale timers.
   */
  __pendingUpdateTimer?: number | null;
  __pendingUpdateJson?: string | null;
  __pendingUpdateSequence?: number | null;
  /** Deltas arrived while a structural snapshot was pending; rendering resumes after it applies. */
  __streamingDeltaRenderDeferred?: boolean;
  /** Re-schedule deferred delta rendering once the pending snapshot has been applied. */
  __flushDeferredStreamingRenders?: () => void;
  __minAcceptedUpdateSequence?: number;
  /** Positive sequence already seen before the current live turn started. */
  __previousTurnSequence?: number;
  /** Number of paged history messages prepended ahead of the backend session snapshot. */
  __prependedHistoryMessageCount?: number;
  /** Backend index represented by the first non-prepended message; zero means its full prefix is present. */
  __messageBaseIndex?: number;
  /** Cancel the pending deferred updateMessages (set by messageCallbacks, called by stream lifecycle guards). */
    __cancelPendingUpdateMessages?: () => void;
    /** Commit the complete transcript before a stream boundary can discard buffered text. */
    __flushPendingUpdateMessages?: () => void;

  /**
   * Rewind result callback - returns the result of a rewind operation
   */
  onRewindResult?: (json: string) => void;

  /**
   * A row undo echoes requestId. A native Diff rejection carries its frozen review origin.
   * Replies without either (pre-requestId bridges) are matched by filePath.
   */
  onUndoFileResult?: (json: string) => void;

  /**
   * A batch undo echoes requestId and reports successfulFiles on partial failure.
   * A legacy reply without requestId settles the pending batch when it reports an outcome.
   */
  onUndoAllFileResult?: (json: string) => void;

  /**
   * Handle remove file from edits list - removes a file from the edits list (called when the user fully reverts changes in the diff view)
   */
  handleRemoveFileFromEdits?: (json: string) => void;

  /**
   * Handle interactive diff result - processes the result of an interactive diff action (Apply/Reject)
   * @param json JSON string containing { filePath, action, error?, sessionId?, provider?, ledgerKeys? }
   *   `sessionId`/`provider`/`ledgerKeys` are the origin of the reviewed operations; their
   *   presence routes the receipt to the per-session review checkpoint instead of this session.
   */
  handleDiffResult?: (json: string) => void;

  // ============================================================================
  // Dependency Management Callbacks
  // ============================================================================

  /**
   * Update dependency status callback
   */
  updateDependencyStatus?: (json: string) => void;

  /**
   * CLI tools install/version detection result (Settings → CLI tab).
   * Payload is a map of tool id → { id, name, binaryName, installed, version?, path?, error? }.
   */
  updateCliStatus?: (json: string) => void;
  onCliUpdateInstall?: (json: string) => void;
  onCliUpdateCheck?: (json: string) => void;

  /**
   * Dependency install progress callback
   */
  dependencyInstallProgress?: (json: string) => void;

  /**
   * Dependency install result callback
   */
  dependencyInstallResult?: (json: string) => void;

  /**
   * Dependency uninstall result callback
   */
  dependencyUninstallResult?: (json: string) => void;

  /**
   * Node environment status callback
   */
  nodeEnvironmentStatus?: (json: string) => void;

  /**
   * Trigger Node environment re-check.
   */
  checkNodeEnvironment?: () => void;

  /**
   * Trigger concurrent Node environment checks for diagnostics.
   */
  runNodeEnvironmentStressTest?: (count?: number) => void;

  /**
   * Dependency update available callback
   */
  dependencyUpdateAvailable?: (json: string) => void;

  /**
   * Dependency versions loaded callback
   */
  dependencyVersionsLoaded?: (json: string) => void;

  /**
   * Pending dependency versions payload before settings initialization
   */
  __pendingDependencyVersions?: string;

  /**
   * Pending dependency updates payload before settings initialization
   */
  __pendingDependencyUpdates?: string;

  /**
   * Pending dependency status payload before React initialization
   */
  __pendingDependencyStatus?: string;
  __dependencyStatusState?: 'pending' | 'ready' | 'error';
  __ccgOnBridgeReady?: () => void;

  /**
   * Pending streaming enabled status before React initialization
   */
  __pendingStreamingEnabled?: string;

  /**
   * Pending send shortcut status before React initialization
   */
  __pendingSendShortcut?: string;

  /**
   * Pending auto open file enabled status before React initialization
   */
  __pendingAutoOpenFileEnabled?: string;

  /**
   * Pending permission dialog timeout before React initialization
   */
  __pendingPermissionDialogTimeout?: string;

  /** Preserves arrival order for dialog events received before React mounts. */
  __pendingDialogEvents?: Array<
    { kind: 'permission' | 'askUserQuestion' | 'planApproval'; type: 'show'; payload: string }
    | { kind: 'permission' | 'askUserQuestion' | 'planApproval'; type: 'close'; targetId: string | null; dialogToken?: string }
  >;

  /**
   * Pending updateMessages payload before React initialization
   */
  __pendingUpdateMessages?: string | { json: string; sequence?: number | null };

  /**
   * Pending status text before React initialization
   */
  __pendingStatusText?: string;

  /**
   * Pending summary text before React initialization
   */
  __pendingSummaryText?: string;

  /**
   * Pending user message before addUserMessage is registered (for Quick Fix feature)
   */
  __pendingUserMessage?: string;

  /**
   * Pending loading state before showLoading is registered (for Quick Fix feature)
   */
  __pendingLoadingState?: boolean;

  /**
   * Pending mode payload before setMode is registered.
   */
  __pendingModeReceived?: string;

  /**
   * Execute context action from IDEA shortcut (copy/cut/send)
   */
  execContextAction?: (action: string) => void;

  /**
   * Clipboard read callback for paste from IDEA shortcut
   */
  onClipboardRead?: (text: string) => void;

  // ============================================================================
  // Theme initialization (Java pre-injects before React boots)
  // ============================================================================

  /**
   * Initial IDE theme injected by Java into the HTML before React boots.
   * Used by useThemeInit to avoid a flash of incorrect theme.
   */
  __INITIAL_IDE_THEME__?: 'light' | 'dark';

  /**
   * Per-tab provider id ("claude" / "codex") injected by Java into the HTML
   * before React boots. Used by useModelStatePersistence to override the
   * global localStorage snapshot ("model-selection-state") when the backend
   * has already restored a provider for this tab. Empty / unset means no
   * backend preference — fall back to localStorage. See issue #1353.
   */
  __INITIAL_TAB_PROVIDER__?: string;

  /**
   * Per-tab model id injected by Java, used the same way as
   * __INITIAL_TAB_PROVIDER__. Empty / unset means no backend preference.
   */
  __INITIAL_TAB_MODEL__?: string;

  /** Explicit per-tab effort; null or unset inherits the last-used preference. */
  __INITIAL_TAB_REASONING_EFFORT__?: string | null;

  /** Native Claude workflow preference for this tab, including explicit off. */
  __INITIAL_TAB_CLAUDE_ULTRACODE__?: boolean;

  /** Independent Gemini sandbox preference for this tab, including explicit off. */
  __INITIAL_TAB_GEMINI_SANDBOX__?: boolean;

  /** User-installed DSH agent preset ids discovered from the DSH home. */
  __INITIAL_DSH_PRESETS__?: string[];

  /** Runtime page generation established by Java before exposing the bridge. */
  __CCG_PAGE_GENERATION__?: number;

  /** Identifies initial load, startup retry, or runtime recovery for this page. */
  __CCGUI_PAGE_LOAD_KIND__?: 'initial_load' | 'startup_retry' | 'runtime_recovery';

  /** True after Java has installed the runtime generation and load context. */
  __CCGUI_PAGE_CONTEXT_READY__?: boolean;

  /** True for a native watchdog reload that reuses the tab's original HTML. */
  __CCGUI_RECOVERY_RELOAD__?: boolean;

  /** True after React applies Java's authoritative recovery provider/model state. */
  __CCGUI_RECOVERY_STATE_APPLIED__?: boolean;

  /** Applies the current Java session configuration without echoing bridge commands. */
  applyBackendTabState?: (json: string) => void;

  /** Buffers backend tab state when Java responds before React callbacks mount. */
  __pendingBackendTabState?: string;

  /** Java's copy of this tab's OMP approval mode, pushed after every page (re)load. */
  onOmpApprovalModeReceived?: (mode: string) => void;

  /** Buffers the OMP approval mode when Java responds before the provider hook mounts. */
  __pendingOmpApprovalMode?: string;

  // ============================================================================
  // Provider settings panel callbacks (registered by ProviderList)
  // ============================================================================

  /**
   * CLI login account info callback. Java pushes the logged-in account email
   * after a successful CLI login to update the settings panel.
   */
  updateCliLoginAccountInfo?: (email: string) => void;

  /**
   * Provider import preview result callback. Java pushes a JSON string or
   * parsed payload describing the providers detected during import preview.
   */
  import_preview_result?: (dataOrStr: string | { providers?: unknown }) => void;

  /**
   * Codex cc-switch import preview result callback. Mirrors import_preview_result
   * but is Codex-scoped so the Codex panel (mounted alongside the Claude panel)
   * owns its own import channel without colliding with the Claude flow.
   */
  codex_import_preview_result?: (dataOrStr: string | { providers?: unknown }) => void;

  /**
   * Codex cc-switch import notification callback (type, title, message),
   * used for success/error/info toasts during Codex import. Codex-scoped to
   * avoid double toasts from the shared backend_notification channel.
   */
  codex_cc_switch_notification?: (...args: unknown[]) => void;

  /**
   * Backend notification callback (variadic for backward compatibility).
   * Modern callers pass (type, title, message); legacy callers pass a single
   * JSON string or object with shape { type, title, message }.
   */
  backend_notification?: (...args: unknown[]) => void;

  /**
   * CLI provider model catalog (Kimi / OpenCode). Java pushes JSON after
   * `get_cli_models:<provider>` via channel-manager `listModels`.
   */
  setCliModels?: (
    dataOrStr:
      | string
      | {
          success?: boolean;
          provider?: string;
          models?: Array<{ id?: string; label?: string; description?: string; supportedReasoningEfforts?: string[] }>;
          /** Dynamic model roles (omp); description = resolved model selector. */
          roles?: Array<{ id?: string; label?: string; description?: string }>;
          error?: string;
          defaultModel?: string;
        }
  ) => void;

  /**
   * DSH host lifecycle status. Java pushes JSON after
   * `get_dsh_status` / `start_dsh_host` / `stop_dsh_host` /
   * `save_dsh_settings:<json>` via channel-manager `dsh status|ensureHost|stopHost`.
   */
  updateDshStatus?: (
    dataOrStr:
      | string
      | {
          success?: boolean;
          provider?: string;
          installed?: boolean;
          version?: string;
          bin?: string;
          origin?: string;
          hostRunning?: boolean;
          ownership?: 'spawned' | 'adopted';
          error?: string;
          describe?: {
            version?: string;
            provider?: string;
            model?: string;
            attachedSessions?: number;
          };
          settings?: {
            bin?: string;
            host?: string;
            port?: number;
            autoStart?: boolean;
          };
        }
  ) => void;
}
