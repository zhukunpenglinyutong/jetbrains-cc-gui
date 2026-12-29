import { expectCodexModel } from '../../../utils/codexModelSwitch';
/**
 * usageModeCallbacks.test.ts
 *
 * updateActiveProvider forwarding: registerUsageModeCallbacks replaces the
 * bootstrap dispatcher installed by runtimeProviderCapabilities with the App
 * handler. It must forward every push to that dispatcher so
 * subscribeActiveProvider subscribers (RuntimeProviderSelect,
 * useClaudePlanUsage, …) keep receiving events — replacing it silently would
 * cut off the whole subscriber registry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useModelProviderState } from '../../useModelProviderState';
import {
  installRuntimeProviderDispatchers,
  subscribeActiveProvider,
} from '../../../utils/runtimeProviderCapabilities';
import { registerUsageModeCallbacks } from './usageModeCallbacks';
import { cancelSettingsRequests } from '../settingsBootstrap';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';

function createOptions() {
  const calls = {
    setActiveProviderConfig: vi.fn(),
    setProviderConfigVersion: vi.fn(),
    syncActiveProviderModelMapping: vi.fn(),
  };
  const noop = () => {};
  const options = {
    setUsagePercentage: noop,
    setUsageUsedTokens: noop,
    setUsageMaxTokens: noop,
    setPermissionMode: noop,
    setCurrentProvider: noop,
    setClaudePermissionMode: noop,
    setCodexPermissionMode: noop,
    setSelectedClaudeModel: noop,
    setSelectedCodexModel: noop,
    setLongContextEnabled: noop,
    setReasoningEffort: noop,
    setCodexFastMode: noop,
    setClaudeSettingsAlwaysThinkingEnabled: noop,
    setStreamingEnabledSetting: noop,
    setSendShortcut: noop,
    setAutoOpenFileEnabled: noop,
    setPermissionDialogTimeoutSeconds: noop,
    currentProviderRef: { current: 'claude' },
    setProviderConfigVersion: calls.setProviderConfigVersion,
    setActiveProviderConfig: calls.setActiveProviderConfig,
    syncActiveProviderModelMapping: calls.syncActiveProviderModelMapping,
  } as unknown as UseWindowCallbacksOptions;
  return { options, calls };
}

const w = window as unknown as Record<string, unknown>;

afterEach(() => {
  cancelSettingsRequests();
  for (const key of [
    'onUsageUpdate', 'onModeChanged', 'onModeReceived', 'onModelChanged',
    'onModelConfirmed', 'updateActiveProvider', 'updateThinkingEnabled',
    'updateStreamingEnabled', 'updateSendShortcut', 'updateAutoOpenFileEnabled',
    'applyBackendTabState', '__INITIAL_TAB_GEMINI_SANDBOX__', '__CCGUI_RECOVERY_STATE_APPLIED__',
    '__INITIAL_TAB_PROVIDER__', '__CCGUI_RECOVERY_RELOAD__', '__pendingBackendTabState', '__pendingModeReceived',
  ]) {
    delete w[key];
  }
});

describe('early permission mode ownership', () => {
  it.each(['opencode', 'grok', 'kimi', 'minimax', 'pi', 'dsh', 'zcode', 'omp'])(
    'routes a buffered %s recovery and later mode changes to that CLI only',
    provider => {
      const { options } = createOptions();
      window.__CCGUI_RECOVERY_RELOAD__ = true;
      window.__CCGUI_PAGE_CONTEXT_READY__ = true;
      window.__INITIAL_TAB_PROVIDER__ = 'claude';
      window.__pendingModeReceived = 'bypassPermissions';
      window.__pendingBackendTabState = JSON.stringify({ provider, model: 'my-model', permissionMode: 'auto' });
      localStorage.clear();
      try {
        const { result } = renderHook(() => useModelProviderState({ addToast: vi.fn(), t: options.t }));
        act(() => registerUsageModeCallbacks({ ...options, ...result.current }));
        expect(window.__CCGUI_RECOVERY_STATE_APPLIED__).toBe(true);
        expect(result.current.currentProvider).toBe(provider);
        expect(result.current.selectedModel).toBe('my-model');
        expect(result.current.permissionMode).toBe('default');
        act(() => window.onModeReceived?.('bypassPermissions'));
        expect(result.current.permissionMode).toBe('bypassPermissions');
        expect(result.current.claudePermissionMode).toBe('default');
        act(() => result.current.handleProviderSelect('claude'));
        expect(result.current.permissionMode).toBe('default');
        act(() => result.current.handleProviderSelect(provider));
        expect(result.current.permissionMode).toBe('bypassPermissions');
        expect(result.current.selectedModel).toBe('my-model');
      } finally {
        delete window.__CCGUI_PAGE_CONTEXT_READY__;
        localStorage.clear();
      }
    },
  );

  it.each(['claude', 'codex', 'gemini', 'opencode'])(
    'defaults to a safe mode for a malformed %s recovery snapshot',
    provider => {
      const { options } = createOptions();
      const setPermissionMode = vi.fn();
      window.__CCGUI_RECOVERY_RELOAD__ = true;
      registerUsageModeCallbacks({ ...options, setPermissionMode });
      window.applyBackendTabState?.(JSON.stringify({ provider, permissionMode: 'unknown' }));
      expect(setPermissionMode.mock.calls.at(-1)?.[0]('bypassPermissions')).toBe('default');
    },
  );

  it.each(['codex', 'gemini'])('keeps a recovered Claude mode out of the original %s tab', (provider) => {
    const { options } = createOptions();
    const setClaudePermissionMode = vi.fn();
    const setCodexPermissionMode = vi.fn();
    const setGeminiPermissionMode = vi.fn();
    window.__INITIAL_TAB_PROVIDER__ = provider;
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__pendingBackendTabState = JSON.stringify({ provider: 'claude', permissionMode: 'bypassPermissions' });
    window.__pendingModeReceived = 'bypassPermissions';

    registerUsageModeCallbacks({ ...options, setClaudePermissionMode, setCodexPermissionMode, setGeminiPermissionMode });

    expect(setClaudePermissionMode.mock.calls.at(-1)?.[0]('default')).toBe('bypassPermissions');
    expect(setCodexPermissionMode).not.toHaveBeenCalled();
    expect(setGeminiPermissionMode).not.toHaveBeenCalled();
    expect(window.__pendingModeReceived).toBeUndefined();
  });

  it('ignores a permission read delivered after switching to another CLI', () => {
    const { options } = createOptions();
    const setPermissionMode = vi.fn();
    registerUsageModeCallbacks({ ...options, setPermissionMode });
    window.applyBackendTabState?.(JSON.stringify({ provider: 'codex', permissionMode: 'default' }));
    setPermissionMode.mockClear();
    window.onModeReceived?.('bypassPermissions', 'claude');
    expect(setPermissionMode).not.toHaveBeenCalled();
    window.onModeReceived?.('plan', 'codex');
    expect(setPermissionMode.mock.calls.at(-1)?.[0]('default')).toBe('plan');
  });

  it('waits for the backend provider when recovery is still pending', () => {
    const { options } = createOptions();
    const setPermissionMode = vi.fn();
    window.__INITIAL_TAB_PROVIDER__ = 'codex';
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__pendingModeReceived = 'bypassPermissions';
    registerUsageModeCallbacks({ ...options, setPermissionMode });
    window.onModeReceived?.('bypassPermissions');
    expect(setPermissionMode).not.toHaveBeenCalled();

    window.applyBackendTabState?.(JSON.stringify({ provider: 'gemini', permissionMode: 'default' }));
    expect(setPermissionMode.mock.calls.at(-1)?.[0]('bypassPermissions')).toBe('default');
    window.onModeReceived?.('plan');
    expect(setPermissionMode.mock.calls.at(-1)?.[0]('default')).toBe('plan');
  });

  it('uses the original tab provider only for the buffered mode on a normal startup', () => {
    const { options } = createOptions();
    const setClaudePermissionMode = vi.fn();
    const setCodexPermissionMode = vi.fn();
    // WebviewInitializer marks ordinary loads as already settled.
    window.__CCGUI_RECOVERY_RELOAD__ = false;
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
    window.__INITIAL_TAB_PROVIDER__ = 'codex';
    window.__pendingModeReceived = 'default';
    registerUsageModeCallbacks({ ...options, setClaudePermissionMode, setCodexPermissionMode });
    expect(setCodexPermissionMode.mock.calls[0][0]('bypassPermissions')).toBe('default');
    expect(setClaudePermissionMode).not.toHaveBeenCalled();
    window.onModeReceived?.('plan');
    expect(setClaudePermissionMode.mock.calls[0][0]('default')).toBe('plan');
  });

  it('prefers the provider-specific recovery state over a conflicting unscoped reply', () => {
    const { options } = createOptions();
    const setPermissionMode = vi.fn();
    window.__INITIAL_TAB_PROVIDER__ = 'claude';
    window.__pendingModeReceived = 'bypassPermissions';
    window.__pendingBackendTabState = JSON.stringify({ provider: 'codex', permissionMode: 'default' });
    registerUsageModeCallbacks({ ...options, setPermissionMode });
    expect(setPermissionMode.mock.calls.at(-1)?.[0]('bypassPermissions')).toBe('default');
  });
});

describe('updateActiveProvider forwarding', () => {
  it('delivers pushes to both the App handler and subscribeActiveProvider subscribers', () => {
    // Bootstrap installs the dispatcher first; App registration then wraps it.
    installRuntimeProviderDispatchers();
    const subscriber = vi.fn();
    const unsubscribe = subscribeActiveProvider(subscriber);

    const { options, calls } = createOptions();
    registerUsageModeCallbacks(options);

    const payload = JSON.stringify({ id: 'deepseek-main', isActive: true });
    (window.updateActiveProvider as (json: string) => void)(payload);

    // The App handler ran…
    expect(calls.syncActiveProviderModelMapping).toHaveBeenCalledTimes(1);
    expect(calls.setActiveProviderConfig).toHaveBeenCalledTimes(1);
    expect(calls.setProviderConfigVersion).toHaveBeenCalledWith(expect.any(Function));
    // …and the bootstrap dispatcher's subscribers received the same push.
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(subscriber).toHaveBeenLastCalledWith(payload);

    unsubscribe();
  });
});

describe('gemini mode from Java', () => {
  it('lands in the gemini slot, never the claude slot', () => {
    const setClaudePermissionMode = vi.fn();
    const setGeminiPermissionMode = vi.fn();
    const { options } = createOptions();
    registerUsageModeCallbacks({
      ...options,
      setClaudePermissionMode,
      setGeminiPermissionMode,
      currentProviderRef: { current: 'gemini' },
    } as unknown as UseWindowCallbacksOptions);

    (window.onModeReceived as (mode: string) => void)('sandbox');

    expect(setGeminiPermissionMode).toHaveBeenCalledTimes(1);
    expect(setClaudePermissionMode).not.toHaveBeenCalled();
  });
});

describe('Gemini sandbox recovery', () => {
  it.each([true, false])('restores the current tab sandbox value %s over stale HTML', (enabled) => {
    const setGeminiSandbox = vi.fn();
    const setReasoningEffort = vi.fn();
    const setClaudeUltracode = vi.fn();
    const setCodexFastMode = vi.fn();
    const { options } = createOptions();
    window.__INITIAL_TAB_GEMINI_SANDBOX__ = !enabled;
    registerUsageModeCallbacks({
      ...options, setGeminiSandbox, setReasoningEffort, setClaudeUltracode, setCodexFastMode,
    });

    window.applyBackendTabState?.(JSON.stringify({
      provider: 'gemini',
      model: 'auto',
      permissionMode: 'plan',
      geminiSandbox: enabled,
      reasoningEffort: 'high',
      claudeUltracode: false,
      codexFastMode: 'normal',
    }));

    expect(setGeminiSandbox).toHaveBeenCalledWith(enabled);
    expect(window.__INITIAL_TAB_GEMINI_SANDBOX__).toBe(enabled);
    expect(window.__CCGUI_RECOVERY_STATE_APPLIED__).toBe(true);
    expect(setReasoningEffort).not.toHaveBeenCalled();
    expect(setClaudeUltracode).not.toHaveBeenCalled();
    expect(setCodexFastMode).not.toHaveBeenCalled();
  });

  it('resets stale sandbox state to false when Gemini recovery omits geminiSandbox', () => {
    const setGeminiSandbox = vi.fn();
    const { options } = createOptions();
    window.__INITIAL_TAB_GEMINI_SANDBOX__ = true;
    registerUsageModeCallbacks({ ...options, setGeminiSandbox });

    window.applyBackendTabState?.(JSON.stringify({
      provider: 'gemini',
      model: 'auto',
      permissionMode: 'default',
    }));

    expect(setGeminiSandbox).toHaveBeenCalledWith(false);
    expect(window.__INITIAL_TAB_GEMINI_SANDBOX__).toBe(false);
    expect(window.__CCGUI_RECOVERY_STATE_APPLIED__).toBe(true);
  });

  it('does not mutate geminiSandbox when recovery payload has an invalid provider', () => {
    const setGeminiSandbox = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { options } = createOptions();
      window.__INITIAL_TAB_GEMINI_SANDBOX__ = false;
      registerUsageModeCallbacks({ ...options, setGeminiSandbox });

      window.applyBackendTabState?.(JSON.stringify({
        provider: 'unknown-provider',
        geminiSandbox: true,
      }));

      expect(setGeminiSandbox).not.toHaveBeenCalled();
      expect(window.__INITIAL_TAB_GEMINI_SANDBOX__).toBe(false);
      expect(window.__CCGUI_RECOVERY_STATE_APPLIED__).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

it('ignores an older ordinary model confirmation after a bound confirmation', () => {
  const { options } = createOptions();
  const setSelectedCodexModel = vi.fn();
  registerUsageModeCallbacks({ ...options, setSelectedCodexModel });
  expectCodexModel('flash');
  window.onModelConfirmed?.('flash', 'codex');
  window.onModelConfirmed?.('stale', 'codex');
  expect(setSelectedCodexModel).toHaveBeenCalledExactlyOnceWith('flash');
  expectCodexModel('next');
  window.onModelConfirmed?.('next', 'codex');
  expect(setSelectedCodexModel).toHaveBeenLastCalledWith('next');
});
