/** MCP, providers, settings, skills, usage, fonts and localization. */
interface Window {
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
  updateMcpServers?: (json: string, sourceToken?: string) => void;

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
  updateCodexMcpServers?: (json: string, sourceToken?: string) => void;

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

  onSelectionFloatingToolbarChanged?: (enabled: boolean) => void;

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
}
