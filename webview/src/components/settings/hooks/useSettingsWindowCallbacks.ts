// hooks/useSettingsWindowCallbacks.ts
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderConfig, CodexProviderConfig } from '../../../types/provider';
import type { AgentConfig } from '../../../types/agent';
import type { HookCatalog, HookMutationResult, HookSourcePayload, HookToggleResult } from '../../../types/hooks';
import type { PromptConfig } from '../../../types/prompt';
import type { CommitAiConfig } from '../../../types/aiFeatureConfig';
import type { UiFontConfig, CodeFontConfig } from './useSettingsBasicActions';
import type { PromptEnhancerConfig } from '../../../types/promptEnhancer';
import type { AlertType } from '../../AlertDialog';
import type { ToastMessage } from '../../Toast';
import { scheduleBatchedBridgeRequests } from './scheduleBatchedBridgeRequests';
import { bindProviders, bindCodexProviders } from './settingsProviderCallbacks';
import { bindEnvironment, bindFontsAndTheme, bindInteraction } from './settingsEnvironmentCallbacks';
import { bindAiFeatures, bindInterfaceFlags, bindNotifications } from './settingsFeatureCallbacks';
import { bindAgentsAndHooks, bindPrompts } from './settingsLibraryCallbacks';

const sendToJava = (message: string) => {
  if (window.sendToJava) {
    window.sendToJava(message);
  }
};

/**
 * Settings bootstrap bridge messages, ordered by first-paint priority.
 * Batched on open so CEF/Java is not hit with ~20 messages in one frame.
 */
export const SETTINGS_BOOTSTRAP_BRIDGE_MESSAGES = [
  // Environment + permissions (visible / used early on basic tab)
  'get_node_path:',
  'get_claude_cli_path:',
  'get_claude_config_dir:',
  'get_working_directory:',
  'get_streaming_enabled:',
  'get_load_history_on_startup:',
  'get_history_load_timeout:',
  'get_codex_sandbox_mode:',
  'get_permission_dialog_timeout:',
  // Appearance fonts
  'get_editor_font_config:',
  'get_ui_font_config:',
  'get_code_font_config:',
  // Behavior / feature toggles (basic tab sub-views)
  'get_sound_notification_config:',
  'get_commit_generation_enabled:',
  'get_ai_title_generation_enabled:',
  'get_session_git_repository_matching_enabled:',
  'get_status_bar_widget_enabled:',
  'get_task_completion_notification_enabled:',
  'get_ask_user_question_notification_enabled:',
  'get_system_notification_only_when_unfocused:',
  'get_ask_user_question_sound_notification_enabled:',
  // NOTE: commit prompt / commit AI / prompt-enhancer configs are intentionally
  // NOT bootstrapped here. Their handlers probe CLI availability (spawn processes)
  // on the JCEF UI thread and freeze Settings until complete. Load on tab open.
] as const;

export interface SettingsWindowCallbacksDeps {
  // State setters
  setNodePath: (path: string) => void;
  setNodeVersion: (version: string | null) => void;
  setMinNodeVersion: (version: number) => void;
  setSavingNodePath: (saving: boolean) => void;
  setClaudeCliPath: (path: string) => void;
  setSavingClaudeCliPath: (saving: boolean) => void;
  setClaudeConfigDir: (path: string) => void;
  setSavingClaudeConfigDir: (saving: boolean) => void;
  setWorkingDirectory: (dir: string) => void;
  setSavingWorkingDirectory: (saving: boolean) => void;
  setCommitPrompt: (prompt: string) => void;
  setSavingCommitPrompt: (saving: boolean) => void;
  setCommitAiConfig: (config: CommitAiConfig) => void;
  setPromptEnhancerConfig: (config: PromptEnhancerConfig) => void;
  setProjectCommitPrompt: (prompt: string) => void;
  setSavingProjectCommitPrompt: (saving: boolean) => void;
  setEditorFontConfig: (config: { fontFamily: string; fontSize: number; lineSpacing: number } | undefined) => void;
  setUiFontConfig: (config: UiFontConfig | undefined) => void;
  setCodeFontConfig: (config: CodeFontConfig | undefined) => void;
  setIdeTheme: (theme: 'light' | 'dark' | null) => void;
  setLocalStreamingEnabled: (enabled: boolean) => void;
  setLoadHistoryOnStartup?: (enabled: boolean) => void;
  setHistoryLoadTimeoutSeconds?: (seconds: number) => void;
  setCodexSandboxMode?: (mode: 'read-only' | 'workspace-write' | 'danger-full-access') => void;
  setCodexSandboxSource?: (source: string) => void;
  setLocalSendShortcut: (shortcut: 'enter' | 'cmdEnter') => void;
  setLoading: (loading: boolean) => void;
  setCodexLoading: (loading: boolean) => void;
  setCodexConfigLoading: (loading: boolean) => void;
  // AI feature toggle setters
  setCommitGenerationEnabled?: (enabled: boolean) => void;
  setAiTitleGenerationEnabled?: (enabled: boolean) => void;
  setSessionGitRepositoryMatchingEnabled?: (enabled: boolean) => void;
  setStatusBarWidgetEnabled?: (enabled: boolean) => void;
  setTaskCompletionNotificationEnabled?: (enabled: boolean) => void;
  setAskUserQuestionNotificationEnabled?: (enabled: boolean) => void;
  setSystemNotificationOnlyWhenUnfocused?: (enabled: boolean) => void;
  setAskUserQuestionSoundNotificationEnabled?: (enabled: boolean) => void;
  // Sound notification setters
  setSoundNotificationEnabled?: (enabled: boolean) => void;
  setSoundOnlyWhenUnfocused?: (enabled: boolean) => void;
  setSelectedSound?: (soundId: string) => void;
  setCustomSoundPath?: (path: string) => void;

  // Hook functions
  updateProviders: (providers: ProviderConfig[]) => void;
  updateActiveProvider: (provider: ProviderConfig) => void;
  loadProviders: () => void;
  loadCodexProviders: () => void;
  loadAgents: () => void;
  updateAgents: (agents: AgentConfig[]) => void;
  updateHooks: (catalog: HookCatalog) => void;
  updateHookSource: (payload: HookSourcePayload) => void;
  updateHookMutationResult: (payload: HookMutationResult) => void;
  updateHookToggleResult?: (payload: HookToggleResult) => void;
  handleAgentOperationResult: (result: any) => void;
  handleAgentImportPreviewResult: (previewData: any) => void;
  handleAgentImportResult: (result: any) => void;
  updateCodexProviders: (providers: CodexProviderConfig[]) => void;
  updateActiveCodexProvider: (provider: CodexProviderConfig) => void;
  updateCurrentCodexConfig: (config: any) => void;
  cleanupAgentsTimeout: () => void;

  // Prompt-related handlers (optional - now handled by PromptSection component)
  loadPrompts?: () => void;
  updatePrompts?: (prompts: PromptConfig[]) => void;
  handlePromptOperationResult?: (result: any) => void;
  handlePromptImportPreviewResult?: (previewData: any) => void;
  handlePromptImportResult?: (result: any) => void;
  cleanupPromptsTimeout?: () => void;

  // Callbacks
  showAlert: (type: AlertType, title: string, message: string) => void;
  addToast: (message: string, type?: ToastMessage['type']) => void;

  // Props
  onStreamingEnabledChangeProp?: (enabled: boolean) => void;
  onSendShortcutChangeProp?: (shortcut: 'enter' | 'cmdEnter') => void;
}

/**
 * Registers window callbacks for Java bridge communication in settings view.
 * Handles provider, agent, prompt, config, and theme callbacks.
 */
export function useSettingsWindowCallbacks(deps: SettingsWindowCallbacksDeps) {
  const { t } = useTranslation();

  // Use ref to avoid stale closures - callbacks always read latest deps
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  useEffect(() => {
    const d = () => depsRef.current;

    const releaseProviders = bindProviders(d);
    const releaseEnvironment = bindEnvironment(d, t);
    const releaseFontsAndTheme = bindFontsAndTheme(d);
    const releaseInteraction = bindInteraction(d);
    const releaseAiFeatures = bindAiFeatures(d, t);
    const releaseInterfaceFlags = bindInterfaceFlags(d);
    const releaseNotifications = bindNotifications(d);
    const releaseAgentsAndHooks = bindAgentsAndHooks(d);
    const releasePrompts = bindPrompts(d);
    const releaseCodexProviders = bindCodexProviders(d);

    // Initial data loading for the default (basic) settings surface only.
    // Provider / agent / prompt lists are fetched when their tabs first mount.
    // Bootstrap messages are batched so open-settings does not stampede CEF.
    const bootstrapRequests = scheduleBatchedBridgeRequests({
      messages: SETTINGS_BOOTSTRAP_BRIDGE_MESSAGES,
      batchSize: 5,
      batchDelayMs: 16,
      send: sendToJava,
    });

    return () => {
      bootstrapRequests.cancel();
      d().cleanupAgentsTimeout();
      d().cleanupPromptsTimeout?.();

      releaseProviders();
      releaseCodexProviders();
      releaseEnvironment();
      releaseFontsAndTheme();
      releaseInteraction();
      releaseAiFeatures();
      window.updateSoundNotificationConfig = undefined;
      releaseInterfaceFlags();
      releaseNotifications();
      releaseAgentsAndHooks();
      releasePrompts();
      window.updateCurrentCodexConfig = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);
}
