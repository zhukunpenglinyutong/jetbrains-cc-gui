import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as providers from '../../../utils/runtimeProviderCapabilities';
import * as scheduler from './scheduleBatchedBridgeRequests';
import { createDeps } from './settingsWindowCallbacks.fixture';
import { useSettingsWindowCallbacks } from './useSettingsWindowCallbacks';

vi.mock('react-i18next', () => {
  // Keep the translator stable so a rerender exercises the live dependency ref.
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const environment = [
  'showError', 'showSwitchSuccess', 'updateNodePath', 'updateClaudeCliPath', 'updateClaudeConfigDir',
  'working-directory-updated',
  'showSuccess', 'showSuccessI18n', 'onEditorFontConfigReceived', 'onUiFontConfigReceived',
  'onCodeFontConfigReceived', 'onIdeThemeReceived', 'updateStreamingEnabled',
  'updateLoadHistoryOnStartup', 'updateHistoryLoadTimeout', 'updateCodexSandboxMode', 'updateSendShortcut',
] as const;
const flags = [
  'updateCommitGenerationEnabled', 'updateAiTitleGenerationEnabled', 'updateSessionGitRepositoryMatchingEnabled',
  'updateStatusBarWidgetEnabled', 'updateTaskCompletionNotificationEnabled', 'updateAskUserQuestionNotificationEnabled',
  'updateSystemNotificationOnlyWhenUnfocused', 'updateAskUserQuestionSoundNotificationEnabled',
] as const;
const library = [
  'updateAgents', 'updateHooks', 'hookSourceResult', 'hookMutationResult', 'hookToggleResult',
  'agentOperationResult', 'agentImportPreviewResult', 'agentImportResult',
  'updatePrompts', 'promptOperationResult', 'promptImportPreviewResult', 'promptImportResult',
] as const;
const subscriptions = [
  'subscribeProviderList', 'subscribeActiveProvider', 'subscribeCodexProviderList', 'subscribeActiveCodexProvider',
] as const;

const installOrder = [
  ...environment,
  'updateCommitPrompt', 'updatePromptEnhancerConfig', 'updateCommitAiConfig', 'updateProjectCommitPrompt',
  ...flags, 'updateSoundNotificationConfig', ...library, 'updateCurrentCodexConfig',
] as const;
const callbacks = installOrder.filter(name => name !== 'working-directory-updated');
const restorePrevious = new Set<typeof callbacks[number]>([
  'onIdeThemeReceived', 'updateStreamingEnabled', 'updateLoadHistoryOnStartup', 'updateHistoryLoadTimeout',
  'updateSendShortcut', 'updateAgents', 'updatePrompts',
]);

const bootstrap = [
  'get_node_path:', 'get_claude_cli_path:', 'get_claude_config_dir:', 'get_working_directory:', 'get_streaming_enabled:',
  'get_load_history_on_startup:', 'get_history_load_timeout:', 'get_codex_sandbox_mode:',
  'get_permission_dialog_timeout:', 'get_editor_font_config:',
  'get_ui_font_config:', 'get_code_font_config:', 'get_sound_notification_config:',
  'get_commit_generation_enabled:', 'get_ai_title_generation_enabled:',
  'get_session_git_repository_matching_enabled:', 'get_status_bar_widget_enabled:',
  'get_task_completion_notification_enabled:', 'get_ask_user_question_notification_enabled:',
  'get_system_notification_only_when_unfocused:', 'get_ask_user_question_sound_notification_enabled:',
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestIdleCallback', undefined);
  vi.stubGlobal('sendToJava', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function observeWindow(events: string[]) {
  const previous = new Map(callbacks.map(name => [name, vi.fn()]));
  for (const [name, original] of previous) {
    vi.stubGlobal(name, original);
    let current: unknown = original;
    Object.defineProperty(window, name, {
      configurable: true,
      get: () => current,
      set(value) {
        events.push(name);
        current = value;
      },
    });
  }

  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation((name, listener, options) => {
    if (name === 'working-directory-updated') events.push(name);
    add(name, listener, options);
  });
  vi.spyOn(window, 'removeEventListener').mockImplementation((name, listener, options) => {
    if (name === 'working-directory-updated') events.push(name);
    remove(name, listener, options);
  });
  return previous;
}

function observeSubscriptionsAndBootstrap(events: string[]) {
  for (const name of subscriptions) {
    const subscribe = providers[name];
    vi.spyOn(providers, name).mockImplementation(listener => {
      events.push(name);
      const unsubscribe = subscribe(listener);
      return () => {
        events.push(name);
        unsubscribe();
      };
    });
  }
  const schedule = scheduler.scheduleBatchedBridgeRequests;
  vi.spyOn(scheduler, 'scheduleBatchedBridgeRequests').mockImplementation(options => {
    events.push('bootstrap');
    const handle = schedule(options);
    return {
      cancel() {
        events.push('cancel');
        handle.cancel();
      },
    };
  });
}

it('installs 42 callbacks and four subscriptions and releases them in order on each open and close', () => {
  const events: string[] = [];
  const previous = observeWindow(events);
  observeSubscriptionsAndBootstrap(events);
  expect(previous.size).toBe(42);

  for (let cycle = 0; cycle < 2; cycle++) {
    const deps = createDeps();
    deps.cleanupAgentsTimeout = () => events.push('agents');
    deps.cleanupPromptsTimeout = () => events.push('prompts');
    const hook = renderHook(useSettingsWindowCallbacks, { initialProps: deps });
    expect(events.splice(0)).toEqual([
      'subscribeProviderList', 'subscribeActiveProvider',
      ...installOrder.slice(0, -1),
      'subscribeCodexProviderList', 'subscribeActiveCodexProvider', 'updateCurrentCodexConfig', 'bootstrap',
    ]);
    for (const [name, original] of previous) {
      expect(window[name], name).toBeTypeOf('function');
      expect(window[name], name).not.toBe(original);
    }

    window.onIdeThemeReceived?.('{"isDark":true}');
    window.updateAgents?.('[]');
    window.updatePrompts?.('[]');
    expect(previous.get('onIdeThemeReceived')).toHaveBeenCalledExactlyOnceWith('{"isDark":true}');
    expect(previous.get('updateAgents')).toHaveBeenCalledExactlyOnceWith('[]');
    expect(previous.get('updatePrompts')).toHaveBeenCalledExactlyOnceWith('[]');
    hook.unmount();

    expect(events.splice(0)).toEqual([
      'cancel', 'agents', 'prompts', ...subscriptions, ...environment,
      'updateCommitPrompt', 'updateCommitAiConfig', 'updatePromptEnhancerConfig', 'updateProjectCommitPrompt',
      'updateSoundNotificationConfig', ...flags, ...library, 'updateCurrentCodexConfig',
    ]);
    for (const [name, original] of previous) {
      expect(window[name], name).toBe(restorePrevious.has(name) ? original : undefined);
      original.mockClear();
    }
    vi.runAllTimers();
    expect(window.sendToJava).toHaveBeenCalledTimes(5 * (cycle + 1));
  }
});

it('keeps stable handlers, routes events to the latest dependencies and detaches on close', () => {
  const initial = createDeps();
  const latest = { ...createDeps(), updatePrompts: vi.fn(), cleanupPromptsTimeout: vi.fn() };
  const hook = renderHook(useSettingsWindowCallbacks, { initialProps: initial });
  const installed = callbacks.map(name => window[name]);
  hook.rerender(latest);
  callbacks.forEach((name, index) => expect(window[name], name).toBe(installed[index]));

  function publish() {
    window.updateProviders?.('[{"id":"a"}]');
    window.updateActiveProvider?.('{"id":"a"}');
    window.updateCodexProviders?.('[{"id":"b"}]');
    window.updateActiveCodexProvider?.('{"id":"b"}');
    window.dispatchEvent(new CustomEvent('working-directory-updated', { detail: '/project' }));
  }

  publish();
  window.updateNodePath?.('{"path":"/node"}');
  window.updateSoundNotificationConfig?.('{"enabled":true}');
  window.updateCurrentCodexConfig?.('{"model":"example"}');
  window.updateAgents?.('[]');
  window.updatePrompts?.('[]');
  hook.unmount();
  publish();

  expect(latest.updateProviders).toHaveBeenCalledExactlyOnceWith([{ id: 'a' }]);
  expect(latest.updateActiveProvider).toHaveBeenCalledExactlyOnceWith({ id: 'a' });
  expect(latest.updateCodexProviders).toHaveBeenCalledExactlyOnceWith([{ id: 'b' }]);
  expect(latest.updateActiveCodexProvider).toHaveBeenCalledExactlyOnceWith({ id: 'b' });
  expect(latest.setWorkingDirectory).toHaveBeenCalledExactlyOnceWith('/project');
  expect(latest.setNodePath).toHaveBeenCalledExactlyOnceWith('/node');
  expect(latest.setSoundNotificationEnabled).toHaveBeenCalledExactlyOnceWith(true);
  expect(latest.updateCurrentCodexConfig).toHaveBeenCalledExactlyOnceWith({ model: 'example' });
  expect(latest.updateAgents).toHaveBeenCalledExactlyOnceWith([]);
  expect(latest.updatePrompts).toHaveBeenCalledExactlyOnceWith([]);
  expect(latest.cleanupAgentsTimeout).toHaveBeenCalledTimes(1);
  expect(latest.cleanupPromptsTimeout).toHaveBeenCalledTimes(1);
  for (const handler of Object.values(initial)) expect(handler).not.toHaveBeenCalled();
  expect(window.sendToJava).toHaveBeenCalledTimes(5);
});

it.each(['at mount', 'on rerender'])('honors parent ownership acquired %s, including replacements', when => {
  const streaming = vi.fn();
  const shortcut = vi.fn();
  vi.stubGlobal('updateStreamingEnabled', streaming);
  vi.stubGlobal('updateSendShortcut', shortcut);
  const parentProps = { onStreamingEnabledChangeProp: vi.fn(), onSendShortcutChangeProp: vi.fn() };
  const deps = createDeps();
  if (when === 'at mount') Object.assign(deps, parentProps);
  const hook = renderHook(useSettingsWindowCallbacks, { initialProps: deps });
  if (when === 'at mount') {
    expect(window.updateStreamingEnabled).toBe(streaming);
    expect(window.updateSendShortcut).toBe(shortcut);
  } else {
    window.updateStreamingEnabled?.('{"streamingEnabled":false}');
    window.updateSendShortcut?.('{"sendShortcut":"cmdEnter"}');
    expect(deps.setLocalStreamingEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(deps.setLocalSendShortcut).toHaveBeenCalledExactlyOnceWith('cmdEnter');
    hook.rerender({ ...deps, ...parentProps });
  }

  const nextStreaming = vi.fn();
  const nextShortcut = vi.fn();
  window.updateStreamingEnabled = nextStreaming;
  window.updateSendShortcut = nextShortcut;
  hook.unmount();
  expect(window.updateStreamingEnabled).toBe(nextStreaming);
  expect(window.updateSendShortcut).toBe(nextShortcut);
});

it('sends exactly the original bootstrap batches and cancels pending work on early close', () => {
  const send = vi.fn();
  window.sendToJava = send;
  const early = renderHook(useSettingsWindowCallbacks, { initialProps: createDeps() });
  vi.advanceTimersByTime(16);
  early.unmount();
  vi.runAllTimers();
  expect(send.mock.calls).toEqual(bootstrap.slice(0, 10).map(message => [message]));

  send.mockClear();
  const reopened = renderHook(useSettingsWindowCallbacks, { initialProps: createDeps() });
  for (const count of [5, 10, 15, 20, 21]) {
    vi.advanceTimersByTime(15);
    expect(send.mock.calls).toEqual(bootstrap.slice(0, count).map(message => [message]));
    vi.advanceTimersByTime(1);
  }
  vi.runAllTimers();
  expect(send.mock.calls).toEqual(bootstrap.map(message => [message]));
  reopened.unmount();
});
