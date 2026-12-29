/** AI features, session titles, agent and prompt libraries, and provider tools. */
interface Window {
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
}
