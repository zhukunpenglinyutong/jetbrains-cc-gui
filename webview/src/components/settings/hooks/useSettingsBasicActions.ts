export type { UiFontConfig, CodeFontConfig } from '../../../types/uiFontConfig';
import type { UiFontConfig, CodeFontConfig } from '../../../types/uiFontConfig';
import type { CommitAiConfig, CommitAiProvider } from '../../../types/aiFeatureConfig';
import type { PromptEnhancerConfig, PromptEnhancerProvider } from '../../../types/promptEnhancer';
import { useEnvironmentSettings } from './useEnvironmentSettings';
import { useBehaviorSettings } from './useBehaviorSettings';
import { useNotificationsSettings } from './useNotificationsSettings';
import { useDisplaySettings } from './useDisplaySettings';
import { useAiSettings } from './useAiSettings';

export type CodexSandboxModeOption = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface UseSettingsBasicActionsProps {
  streamingEnabledProp?: boolean;
  onStreamingEnabledChangeProp?: (enabled: boolean) => void;
  sendShortcutProp?: 'enter' | 'cmdEnter';
  onSendShortcutChangeProp?: (shortcut: 'enter' | 'cmdEnter') => void;
  autoOpenFileEnabledProp?: boolean;
  onAutoOpenFileEnabledChangeProp?: (enabled: boolean) => void;
  permissionDialogTimeoutSecondsProp?: number;
  onPermissionDialogTimeoutChangeProp?: (seconds: number) => void;
  /** Active Codex permission mode (e.g. 'default' for Suggest Mode). */
  codexPermissionModeProp?: string;
  /**
   * Live Codex access scope owned by the chat state. The chat sends this value
   * with every turn, so it is the only truthful source for the panel — the
   * Java-side legacy `codexSandboxMode` record is never consulted at runtime.
   */
  codexSandboxSelectionProp?: CodexSandboxModeOption;
  /** Provenance of the current scope: 'user' | 'native' | 'migrated' | 'default'. */
  codexSandboxSourceProp?: string;
  /** Sandbox the app-server last confirmed; null means "not confirmed yet". */
  codexSandboxEffectiveProp?: CodexSandboxModeOption | null;
  /** Writes the choice back into the chat state so the next turn keeps it. */
  onCodexSandboxSelectionChangeProp?: (mode: CodexSandboxModeOption) => void;
  /** Current chat CLI — prompt enhancer auto mode follows this when available. */
  currentProvider?: string;
}

export interface UseSettingsBasicActionsReturn {
  // =========================================================================
  // Public read-only state (safe to read in components)
  // =========================================================================
  nodePath: string;
  nodeVersion: string | null;
  minNodeVersion: number;
  savingNodePath: boolean;
  claudeCliPath: string;
  claudeConfigDir: string;
  savingClaudeConfigDir: boolean;
  savingClaudeCliPath: boolean;
  workingDirectory: string;
  savingWorkingDirectory: boolean;
  editorFontConfig:
    | {
        fontFamily: string;
        fontSize: number;
        lineSpacing: number;
      }
    | undefined;
  uiFontConfig: UiFontConfig | undefined;
  codeFontConfig: CodeFontConfig | undefined;
  /** Streaming enabled state (prefers prop over local state) */
  streamingEnabled: boolean;
  localStreamingEnabled: boolean;
  codexSandboxMode: CodexSandboxModeOption;
  codexSandboxSource: string;
  /** The scope the next turn will send (same source of truth as the radio). */
  codexSandboxDesired: CodexSandboxModeOption;
  /** Last confirmed sandbox, or null when the runtime has not reported one. */
  codexSandboxEffective: CodexSandboxModeOption | null;
  /** Whether Suggest Mode currently enforces read-only manual file review. */
  codexSuggestModeEnforced: boolean;
  codexSandboxConflict: boolean;
  /** Send shortcut state (prefers prop over local state) */
  sendShortcut: 'enter' | 'cmdEnter';
  localSendShortcut: 'enter' | 'cmdEnter';
  /** Auto open file state (prefers prop over local state) */
  autoOpenFileEnabled: boolean;
  localAutoOpenFileEnabled: boolean;
  /** Application-level startup history loading preference. */
  loadHistoryOnStartup: boolean;
  historyLoadTimeoutSeconds: number;
  commitPrompt: string;
  savingCommitPrompt: boolean;
  projectCommitPrompt: string;
  savingProjectCommitPrompt: boolean;
  soundNotificationEnabled: boolean;
  soundOnlyWhenUnfocused: boolean;
  selectedSound: string;
  customSoundPath: string;
  diffExpandedByDefault: boolean;
  bashGroupCollapsedByDefault: boolean;
  handleBashGroupCollapsedByDefaultChange: (collapsed: boolean) => void;
  editGroupCollapsedByDefault: boolean;
  handleEditGroupCollapsedByDefaultChange: (collapsed: boolean) => void;
  toolActivityExpandedByDefault: boolean;
  handleToolActivityExpandedByDefaultChange: (expanded: boolean) => void;
  historyCompletionEnabled: boolean;
  /** Whether to skip the "create new session with existing messages" confirm dialog. */
  skipNewSessionConfirm: boolean;
  commitGenerationEnabled: boolean;
  aiTitleGenerationEnabled: boolean;
  sessionGitRepositoryMatchingEnabled: boolean;
  statusBarWidgetEnabled: boolean;
  taskCompletionNotificationEnabled: boolean;
  askUserQuestionNotificationEnabled: boolean;
  detailedOutputEnabled: boolean;
  systemNotificationOnlyWhenUnfocused: boolean;
  askUserQuestionSoundNotificationEnabled: boolean;
  commitAiConfig: CommitAiConfig;
  promptEnhancerConfig: PromptEnhancerConfig;

  // =========================================================================
  // Handler functions (public API for components)
  // =========================================================================
  handleSaveNodePath: () => void;
  handleSaveClaudeCliPath: () => void;
  handleSaveClaudeConfigDir: () => void;
  handleSaveWorkingDirectory: () => void;
  handleUiFontSelectionChange: (selection: string) => void;
  handleSaveUiFontCustomPath: (path: string) => void;
  handleBrowseUiFontFile: () => void;
  handleCodeFontSelectionChange: (selection: string) => void;
  handleSaveCodeFontCustomPath: (path: string) => void;
  handleBrowseCodeFontFile: () => void;
  handleStreamingEnabledChange: (enabled: boolean) => void;
  handleCodexSandboxModeChange: (mode: 'read-only' | 'workspace-write' | 'danger-full-access') => void;
  handleSendShortcutChange: (shortcut: 'enter' | 'cmdEnter') => void;
  handleAutoOpenFileEnabledChange: (enabled: boolean) => void;
  handleLoadHistoryOnStartupChange: (enabled: boolean) => void;
  handleHistoryLoadTimeoutChange: (seconds: number) => void;
  handleSoundNotificationEnabledChange: (enabled: boolean) => void;
  handleSoundOnlyWhenUnfocusedChange: (enabled: boolean) => void;
  handleSelectedSoundChange: (soundId: string) => void;
  handleCustomSoundPathChange: (path: string) => void;
  handleSaveCustomSoundPath: () => void;
  handleTestSound: () => void;
  handleBrowseSound: () => void;
  handleSaveCommitPrompt: () => void;
  handleSaveProjectCommitPrompt: () => void;
  handleCommitGenerationEnabledChange: (enabled: boolean) => void;
  handleAiTitleGenerationEnabledChange: (enabled: boolean) => void;
  handleSessionGitRepositoryMatchingEnabledChange: (enabled: boolean) => void;
  handleStatusBarWidgetEnabledChange: (enabled: boolean) => void;
  handleTaskCompletionNotificationEnabledChange: (enabled: boolean) => void;
  handleAskUserQuestionNotificationEnabledChange: (enabled: boolean) => void;
  handleDetailedOutputEnabledChange: (enabled: boolean) => void;
  handleSystemNotificationOnlyWhenUnfocusedChange: (enabled: boolean) => void;
  handleAskUserQuestionSoundNotificationEnabledChange: (enabled: boolean) => void;
  permissionDialogTimeoutSeconds: number;
  handlePermissionDialogTimeoutChange: (seconds: number) => void;
  handleCommitAiProviderChange: (provider: CommitAiProvider) => void;
  handleCommitAiModelChange: (model: string) => void;
  handleCommitAiResetToDefault: () => void;
  handlePromptEnhancerProviderChange: (provider: PromptEnhancerProvider) => void;
  handlePromptEnhancerModelChange: (model: string) => void;
  handlePromptEnhancerResetToDefault: () => void;

  // =========================================================================
  // @internal — State setters used only by useSettingsWindowCallbacks.
  // Components should not call these directly; use handlers above instead.
  // =========================================================================
  /** @internal */ setNodePath: (path: string) => void;
  /** @internal */ setNodeVersion: (version: string | null) => void;
  /** @internal */ setMinNodeVersion: (version: number) => void;
  /** @internal */ setSavingNodePath: (saving: boolean) => void;
  /** @internal */ setClaudeCliPath: (path: string) => void;
  /** @internal */ setClaudeConfigDir: (path: string) => void;
  /** @internal */ setSavingClaudeConfigDir: (saving: boolean) => void;
  /** @internal */ setSavingClaudeCliPath: (saving: boolean) => void;
  /** @internal */ setWorkingDirectory: (dir: string) => void;
  /** @internal */ setSavingWorkingDirectory: (saving: boolean) => void;
  /** @internal */ setEditorFontConfig: (
    config:
      | {
          fontFamily: string;
          fontSize: number;
          lineSpacing: number;
      }
      | undefined
  ) => void;
  /** @internal */ setUiFontConfig: (config: UiFontConfig | undefined) => void;
  /** @internal */ setCodeFontConfig: (config: CodeFontConfig | undefined) => void;
  /** @internal */ setLocalStreamingEnabled: (enabled: boolean) => void;
  /** @internal */ setCodexSandboxMode: (mode: 'read-only' | 'workspace-write' | 'danger-full-access') => void;
  /** @internal */ setCodexSandboxSource: (source: string) => void;
  /** @internal */ setLocalSendShortcut: (shortcut: 'enter' | 'cmdEnter') => void;
  /** @internal */ setLocalAutoOpenFileEnabled: (enabled: boolean) => void;
  /** @internal */ setLoadHistoryOnStartup: (enabled: boolean) => void;
  /** @internal */ setHistoryLoadTimeoutSeconds: (seconds: number) => void;
  /** @internal */ setCommitPrompt: (prompt: string) => void;
  /** @internal */ setSavingCommitPrompt: (saving: boolean) => void;
  /** @internal */ setProjectCommitPrompt: (prompt: string) => void;
  /** @internal */ setSavingProjectCommitPrompt: (saving: boolean) => void;
  /** @internal */ setSoundNotificationEnabled: (enabled: boolean) => void;
  /** @internal */ setSoundOnlyWhenUnfocused: (enabled: boolean) => void;
  /** @internal */ setSelectedSound: (soundId: string) => void;
  /** @internal */ setCustomSoundPath: (path: string) => void;
  /** @internal */ setDiffExpandedByDefault: (expanded: boolean) => void;
  /** @internal */ setHistoryCompletionEnabled: (enabled: boolean) => void;
  /** @internal */ setSkipNewSessionConfirm: (enabled: boolean) => void;
  /** @internal */ setCommitGenerationEnabled: (enabled: boolean) => void;
  /** @internal */ setAiTitleGenerationEnabled: (enabled: boolean) => void;
  /** @internal */ setSessionGitRepositoryMatchingEnabled: (enabled: boolean) => void;
  /** @internal */ setStatusBarWidgetEnabled: (enabled: boolean) => void;
  /** @internal */ setTaskCompletionNotificationEnabled: (enabled: boolean) => void;
  /** @internal */ setAskUserQuestionNotificationEnabled: (enabled: boolean) => void;
  /** @internal */ setSystemNotificationOnlyWhenUnfocused: (enabled: boolean) => void;
  /** @internal */ setAskUserQuestionSoundNotificationEnabled: (enabled: boolean) => void;
  /** @internal */ setCommitAiConfig: (config: CommitAiConfig) => void;
  /** @internal */ setPromptEnhancerConfig: (config: PromptEnhancerConfig) => void;
}

// Keep the flat API in its original enumeration order across settings domains.
export function useSettingsBasicActions(props: UseSettingsBasicActionsProps): UseSettingsBasicActionsReturn {
  const { paths, fonts } = useEnvironmentSettings();
  const behavior = useBehaviorSettings(props);
  const { sound, reminders, delivery } = useNotificationsSettings();
  const display = useDisplaySettings();
  const { prompts, commit, enhancer } = useAiSettings(props.currentProvider);

  return {
    ...paths.state,
    ...fonts.state,
    ...behavior.state,
    ...prompts.global,
    ...sound.state,
    ...display.preferences,
    ...paths.actions,
    ...fonts.actions,
    ...behavior.actions,
    ...sound.actions,
    handleSaveCommitPrompt: prompts.handleSaveCommitPrompt,
    ...prompts.project,
    ...display.features,
    ...reminders,
    ...display.detailedOutput,
    ...delivery,
    ...behavior.permissionDialog,
    ...commit,
    ...enhancer,
  };
}
