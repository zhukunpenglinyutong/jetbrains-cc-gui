import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_COMMIT_AI_CONFIG } from '../../../types/aiFeatureConfig';
import { DEFAULT_PROMPT_ENHANCER_CONFIG } from '../../../types/promptEnhancer';
import { setSkipNewSessionConfirm } from '../../../utils/skipNewSessionConfirm';
import { setDetailedOutputEnabled } from '../../../utils/detailedOutputPreference';
import {
  useSettingsBasicActions,
  type UseSettingsBasicActionsProps,
  type UseSettingsBasicActionsReturn,
} from './useSettingsBasicActions';

// Capture both the values and the enumeration order of the flat settings API.
const fn = expect.any(Function);
const defaults = {
  nodePath: '', setNodePath: fn,
  nodeVersion: null, setNodeVersion: fn,
  minNodeVersion: 18, setMinNodeVersion: fn,
  savingNodePath: false, setSavingNodePath: fn,
  claudeCliPath: '', setClaudeCliPath: fn,
  savingClaudeCliPath: false, setSavingClaudeCliPath: fn,
  claudeConfigDir: '', setClaudeConfigDir: fn,
  savingClaudeConfigDir: false, setSavingClaudeConfigDir: fn,
  workingDirectory: '', setWorkingDirectory: fn,
  savingWorkingDirectory: false, setSavingWorkingDirectory: fn,
  editorFontConfig: undefined, setEditorFontConfig: fn,
  uiFontConfig: undefined, setUiFontConfig: fn,
  codeFontConfig: undefined, setCodeFontConfig: fn,
  localStreamingEnabled: false, setLocalStreamingEnabled: fn, streamingEnabled: false,
  codexSandboxMode: 'workspace-write', setCodexSandboxMode: fn,
  codexSandboxSource: 'default', setCodexSandboxSource: fn,
  codexSandboxDesired: 'workspace-write',
  codexSandboxEffective: null,
  codexSuggestModeEnforced: false,
  codexSandboxConflict: false,
  localSendShortcut: 'enter', setLocalSendShortcut: fn, sendShortcut: 'enter',
  localAutoOpenFileEnabled: false, setLocalAutoOpenFileEnabled: fn, autoOpenFileEnabled: false,
  loadHistoryOnStartup: true, setLoadHistoryOnStartup: fn,
  historyLoadTimeoutSeconds: 30, setHistoryLoadTimeoutSeconds: fn,
  commitPrompt: '', setCommitPrompt: fn,
  savingCommitPrompt: false, setSavingCommitPrompt: fn,
  soundNotificationEnabled: false, setSoundNotificationEnabled: fn,
  soundOnlyWhenUnfocused: false, setSoundOnlyWhenUnfocused: fn,
  selectedSound: 'default', setSelectedSound: fn,
  customSoundPath: '', setCustomSoundPath: fn,
  diffExpandedByDefault: false, setDiffExpandedByDefault: fn,
  bashGroupCollapsedByDefault: false, handleBashGroupCollapsedByDefaultChange: fn,
  editGroupCollapsedByDefault: false, handleEditGroupCollapsedByDefaultChange: fn,
  toolActivityExpandedByDefault: false, handleToolActivityExpandedByDefaultChange: fn,
  historyCompletionEnabled: true, setHistoryCompletionEnabled: fn,
  skipNewSessionConfirm: false, setSkipNewSessionConfirm: fn,
  handleSaveNodePath: fn,
  handleSaveClaudeCliPath: fn,
  handleSaveClaudeConfigDir: fn,
  handleSaveWorkingDirectory: fn,
  handleUiFontSelectionChange: fn,
  handleSaveUiFontCustomPath: fn,
  handleBrowseUiFontFile: fn,
  handleCodeFontSelectionChange: fn,
  handleSaveCodeFontCustomPath: fn,
  handleBrowseCodeFontFile: fn,
  handleStreamingEnabledChange: fn,
  handleCodexSandboxModeChange: fn,
  handleSendShortcutChange: fn,
  handleAutoOpenFileEnabledChange: fn,
  handleLoadHistoryOnStartupChange: fn,
  handleHistoryLoadTimeoutChange: fn,
  handleSoundNotificationEnabledChange: fn,
  handleSoundOnlyWhenUnfocusedChange: fn,
  handleSelectedSoundChange: fn,
  handleCustomSoundPathChange: fn,
  handleSaveCustomSoundPath: fn,
  handleTestSound: fn,
  handleBrowseSound: fn,
  handleSaveCommitPrompt: fn,
  projectCommitPrompt: '', setProjectCommitPrompt: fn,
  savingProjectCommitPrompt: false, setSavingProjectCommitPrompt: fn,
  handleSaveProjectCommitPrompt: fn,
  commitGenerationEnabled: true, setCommitGenerationEnabled: fn, handleCommitGenerationEnabledChange: fn,
  aiTitleGenerationEnabled: true, setAiTitleGenerationEnabled: fn, handleAiTitleGenerationEnabledChange: fn,
  sessionGitRepositoryMatchingEnabled: false,
  setSessionGitRepositoryMatchingEnabled: fn,
  handleSessionGitRepositoryMatchingEnabledChange: fn,
  statusBarWidgetEnabled: true, setStatusBarWidgetEnabled: fn, handleStatusBarWidgetEnabledChange: fn,
  taskCompletionNotificationEnabled: false,
  setTaskCompletionNotificationEnabled: fn,
  handleTaskCompletionNotificationEnabledChange: fn,
  askUserQuestionNotificationEnabled: false,
  setAskUserQuestionNotificationEnabled: fn,
  handleAskUserQuestionNotificationEnabledChange: fn,
  detailedOutputEnabled: false, handleDetailedOutputEnabledChange: fn,
  systemNotificationOnlyWhenUnfocused: false,
  setSystemNotificationOnlyWhenUnfocused: fn,
  handleSystemNotificationOnlyWhenUnfocusedChange: fn,
  askUserQuestionSoundNotificationEnabled: false,
  setAskUserQuestionSoundNotificationEnabled: fn,
  handleAskUserQuestionSoundNotificationEnabledChange: fn,
  permissionDialogTimeoutSeconds: 300, handlePermissionDialogTimeoutChange: fn,
  commitAiConfig: DEFAULT_COMMIT_AI_CONFIG, setCommitAiConfig: fn,
  handleCommitAiProviderChange: fn,
  handleCommitAiModelChange: fn,
  handleCommitAiResetToDefault: fn,
  promptEnhancerConfig: DEFAULT_PROMPT_ENHANCER_CONFIG, setPromptEnhancerConfig: fn,
  handlePromptEnhancerProviderChange: fn,
  handlePromptEnhancerModelChange: fn,
  handlePromptEnhancerResetToDefault: fn,
} satisfies UseSettingsBasicActionsReturn;

const messages: string[] = [];

beforeEach(() => {
  messages.length = 0;
  vi.stubGlobal('sendToJava', (message: string) => messages.push(message));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('exposes all 138 fields in order on both opens and resolves unavailable providers without saving', () => {
  for (let open = 0; open < 2; open++) {
    const renders: UseSettingsBasicActionsReturn[] = [];
    const { result, unmount } = renderHook(() => {
      const actions = useSettingsBasicActions({});
      renders.push(actions);
      return actions;
    });
    expect(Object.keys(result.current)).toHaveLength(138);
    expect(Object.keys(result.current)).toEqual(Object.keys(defaults));
    expect(renders[0]).toStrictEqual(defaults);
    const unavailable = { effectiveProvider: null, resolutionSource: 'unavailable' };
    expect(result.current).toStrictEqual({
      ...defaults,
      commitAiConfig: { ...DEFAULT_COMMIT_AI_CONFIG, ...unavailable },
      promptEnhancerConfig: { ...DEFAULT_PROMPT_ENHANCER_CONFIG, ...unavailable },
    });
    unmount();
  }
  expect(messages).toEqual([]);
});

it('prefers the latest chat props and delegates input changes without duplicate bridge writes', () => {
  const { result, rerender } = renderHook(useSettingsBasicActions, {
    initialProps: {} as UseSettingsBasicActionsProps,
  });
  act(() => {
    result.current.handleStreamingEnabledChange(true);
    result.current.handleSendShortcutChange('cmdEnter');
    result.current.handleAutoOpenFileEnabledChange(true);
  });
  expect(messages).toEqual([
    'set_streaming_enabled:{"streamingEnabled":true}',
    'set_send_shortcut:{"sendShortcut":"cmdEnter"}',
    'set_auto_open_file_enabled:{"autoOpenFileEnabled":true}',
  ]);
  const previous = vi.fn();
  rerender({ onStreamingEnabledChangeProp: previous });
  const chat = {
    streamingEnabledProp: false,
    sendShortcutProp: 'enter',
    autoOpenFileEnabledProp: false,
    permissionDialogTimeoutSecondsProp: 90,
    onStreamingEnabledChangeProp: vi.fn(),
    onSendShortcutChangeProp: vi.fn(),
    onAutoOpenFileEnabledChangeProp: vi.fn(),
    onPermissionDialogTimeoutChangeProp: vi.fn(),
  } satisfies UseSettingsBasicActionsProps;
  rerender(chat);
  messages.length = 0;
  act(() => {
    result.current.handleStreamingEnabledChange(true);
    result.current.handleSendShortcutChange('cmdEnter');
    result.current.handleAutoOpenFileEnabledChange(true);
    result.current.handlePermissionDialogTimeoutChange(1);
  });
  expect(previous).not.toHaveBeenCalled();
  expect(chat.onStreamingEnabledChangeProp.mock.calls).toEqual([[true]]);
  expect(chat.onSendShortcutChangeProp.mock.calls).toEqual([['cmdEnter']]);
  expect(chat.onAutoOpenFileEnabledChangeProp.mock.calls).toEqual([[true]]);
  expect(chat.onPermissionDialogTimeoutChangeProp.mock.calls).toEqual([[30]]);
  expect(messages).toEqual(['set_permission_dialog_timeout:{"permissionDialogTimeoutSeconds":30}']);
  expect(result.current).toMatchObject({
    streamingEnabled: false, localStreamingEnabled: true,
    sendShortcut: 'enter', localSendShortcut: 'cmdEnter',
    autoOpenFileEnabled: false, localAutoOpenFileEnabled: true,
    permissionDialogTimeoutSeconds: 90,
  });
});

it('keeps requested and confirmed sandbox policies separate and sends both commands after chat updates', () => {
  const initialProps: UseSettingsBasicActionsProps = {
    codexPermissionModeProp: 'default',
    codexSandboxSelectionProp: 'danger-full-access',
    codexSandboxSourceProp: 'native',
    codexSandboxEffectiveProp: 'workspace-write',
    onCodexSandboxSelectionChangeProp: mode => messages.push('chat:' + mode),
  };
  const { result, rerender } = renderHook(useSettingsBasicActions, { initialProps });
  act(() => result.current.handleCodexSandboxModeChange('read-only'));
  expect(messages).toEqual([
    'chat:read-only',
    'set_codex_sandbox_mode:{"sandboxMode":"read-only"}',
    'set_codex_sandbox_selection:{"selection":"read-only","source":"user"}',
  ]);
  expect(result.current).toMatchObject({
    codexSandboxMode: 'danger-full-access', codexSandboxSource: 'native',
    codexSandboxDesired: 'read-only', codexSandboxEffective: 'workspace-write',
    codexSuggestModeEnforced: true, codexSandboxConflict: false,
  });
  rerender({ codexSandboxEffectiveProp: 'workspace-write' });
  expect(result.current).toMatchObject({
    codexSandboxMode: 'read-only', codexSandboxSource: 'user',
    codexSandboxDesired: 'read-only', codexSandboxEffective: null,
    codexSuggestModeEnforced: false,
  });
});

it('saves the latest paths trimmed and keeps global and project commit prompts verbatim', () => {
  const { result } = renderHook(() => useSettingsBasicActions({}));
  const initial = result.current;
  act(() => {
    initial.setNodePath(' /node ');
    initial.setClaudeCliPath(' /bin/claude ');
    initial.setClaudeConfigDir(' /home/config ');
    initial.setWorkingDirectory(' /project dir ');
    initial.setCommitPrompt(' global ');
    initial.setProjectCommitPrompt(' project ');
  });
  expect(result.current.handleSaveNodePath).not.toBe(initial.handleSaveNodePath);
  expect(result.current.handleTestSound).toBe(initial.handleTestSound);
  expect(messages).toEqual([]);
  act(() => {
    result.current.handleSaveNodePath();
    result.current.handleSaveClaudeCliPath();
    result.current.handleSaveClaudeConfigDir();
    result.current.handleSaveWorkingDirectory();
    result.current.handleSaveCommitPrompt();
    result.current.handleSaveProjectCommitPrompt();
  });
  expect(messages).toEqual([
    'set_node_path:{"path":"/node"}',
    'set_claude_cli_path:{"path":"/bin/claude"}',
    'set_claude_config_dir:{"path":"/home/config"}',
    'set_working_directory:{"customWorkingDir":"/project dir"}',
    'set_commit_prompt:{"prompt":" global "}',
    'set_project_commit_prompt:{"prompt":" project "}',
  ]);
  expect(result.current).toMatchObject({
    savingNodePath: true, savingClaudeCliPath: true, savingClaudeConfigDir: true,
    savingWorkingDirectory: true, savingCommitPrompt: true, savingProjectCommitPrompt: true,
  });
});

it('targets Codex and Claude independently when no AI feature provider is available', () => {
  const { result } = renderHook(() => useSettingsBasicActions({ currentProvider: 'grok' }));
  act(() => {
    result.current.handleCommitAiModelChange('commit-model');
    result.current.handlePromptEnhancerModelChange('enhancer-model');
  });
  const commitModels = { ...DEFAULT_COMMIT_AI_CONFIG.models, codex: 'commit-model' };
  const enhancerModels = { ...DEFAULT_PROMPT_ENHANCER_CONFIG.models, claude: 'enhancer-model' };
  expect(result.current.commitAiConfig.models).toEqual(commitModels);
  expect(result.current.promptEnhancerConfig.models).toEqual(enhancerModels);
  expect(messages).toEqual([
    'set_commit_ai_config:' + JSON.stringify({ provider: null, models: commitModels }),
    'set_prompt_enhancer_config:' + JSON.stringify({ provider: null, models: enhancerModels }),
  ]);
});

it('leaves manual providers alone on chat changes and resets each feature to the latest chat provider', () => {
  const { result, rerender } = renderHook(useSettingsBasicActions, {
    initialProps: { currentProvider: 'codex' },
  });
  const availability = { ...DEFAULT_COMMIT_AI_CONFIG.availability, codex: true, claude: true };
  act(() => {
    result.current.setCommitAiConfig({ ...DEFAULT_COMMIT_AI_CONFIG, availability });
    result.current.setPromptEnhancerConfig({ ...DEFAULT_PROMPT_ENHANCER_CONFIG, availability });
  });
  act(() => {
    result.current.handleCommitAiProviderChange('codex');
    result.current.handlePromptEnhancerProviderChange('grok');
  });
  rerender({ currentProvider: 'claude' });
  expect(result.current.commitAiConfig).toMatchObject({
    provider: 'codex', effectiveProvider: 'codex', resolutionSource: 'manual',
  });
  expect(result.current.promptEnhancerConfig).toMatchObject({
    provider: 'grok', effectiveProvider: null, resolutionSource: 'unavailable',
  });
  act(() => {
    result.current.handleCommitAiResetToDefault();
    result.current.handlePromptEnhancerResetToDefault();
  });
  const auto = { provider: null, effectiveProvider: 'claude', resolutionSource: 'auto' };
  expect(result.current.commitAiConfig).toMatchObject(auto);
  expect(result.current.promptEnhancerConfig).toMatchObject(auto);
  const models = DEFAULT_COMMIT_AI_CONFIG.models;
  expect(messages).toEqual([
    'set_commit_ai_config:' + JSON.stringify({ provider: 'codex', models }),
    'set_prompt_enhancer_config:' + JSON.stringify({ provider: 'grok', models }),
    'set_commit_ai_config:' + JSON.stringify({ provider: null, models }),
    'set_prompt_enhancer_config:' + JSON.stringify({ provider: null, models }),
  ]);
});

it('keeps sound previews current and separates notification preferences', () => {
  const { result } = renderHook(() => useSettingsBasicActions({}));
  act(() => {
    result.current.handleSoundNotificationEnabledChange(true);
    result.current.handleSoundOnlyWhenUnfocusedChange(true);
    result.current.handleSelectedSoundChange('custom');
    result.current.handleCustomSoundPathChange('/notify.wav');
  });
  act(() => {
    result.current.handleSaveCustomSoundPath();
    result.current.handleTestSound();
    result.current.handleBrowseSound();
    result.current.handleTaskCompletionNotificationEnabledChange(true);
    result.current.handleAskUserQuestionNotificationEnabledChange(true);
    result.current.handleSystemNotificationOnlyWhenUnfocusedChange(true);
    result.current.handleAskUserQuestionSoundNotificationEnabledChange(true);
  });
  expect(messages).toEqual([
    'set_sound_notification_enabled:{"enabled":true}',
    'set_sound_only_when_unfocused:{"onlyWhenUnfocused":true}',
    'set_selected_sound:{"soundId":"custom"}',
    'set_custom_sound_path:{"path":"/notify.wav"}',
    'test_sound:{"soundId":"custom","path":"/notify.wav"}',
    'browse_sound_file:',
    'set_task_completion_notification_enabled:{"taskCompletionNotificationEnabled":true}',
    'set_ask_user_question_notification_enabled:{"askUserQuestionNotificationEnabled":true}',
    'set_system_notification_only_when_unfocused:{"systemNotificationOnlyWhenUnfocused":true}',
    'set_ask_user_question_sound_notification_enabled:{"askUserQuestionSoundNotificationEnabled":true}',
  ]);
});

it('syncs display preferences across two opens without bridge traffic', () => {
  localStorage.setItem('historyCompletionEnabled', 'false');
  const first = renderHook(() => useSettingsBasicActions({}));
  act(() => {
    setSkipNewSessionConfirm(true);
    first.result.current.handleDetailedOutputEnabledChange(true);
    first.result.current.setDiffExpandedByDefault(true);
  });
  expect(first.result.current.skipNewSessionConfirm).toBe(true);
  first.unmount();
  const second = renderHook(() => useSettingsBasicActions({}));
  expect(second.result.current).toMatchObject({
    historyCompletionEnabled: false, skipNewSessionConfirm: true,
    detailedOutputEnabled: true, diffExpandedByDefault: true,
  });
  act(() => {
    setSkipNewSessionConfirm(false);
    setDetailedOutputEnabled(false);
    second.result.current.setDiffExpandedByDefault(false);
  });
  expect(second.result.current.skipNewSessionConfirm).toBe(false);
  expect(second.result.current.detailedOutputEnabled).toBe(false);
  expect(localStorage.getItem('diffExpandedByDefault')).toBeNull();
  second.unmount();
  expect(messages).toEqual([]);
});
