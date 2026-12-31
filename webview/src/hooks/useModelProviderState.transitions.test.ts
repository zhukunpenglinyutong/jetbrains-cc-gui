import { useLayoutEffect } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendBridgeEvent } from '../utils/bridge';
import { useModelProviderState } from './useModelProviderState';

vi.mock('../utils/bridge', () => ({ sendBridgeEvent: vi.fn() }));

const options = { addToast: vi.fn(), t: ((key: string) => key) as TFunction };
const send = vi.mocked(sendBridgeEvent);
const plan = {
  collaborationMode: { mode: 'plan' },
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandboxPolicy: { type: 'workspaceWrite' },
};

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.__CCGUI_RECOVERY_RELOAD__;
  delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
});

function pendingPlan() {
  const view = renderHook(() => useModelProviderState(options));
  act(() => view.result.current.handleProviderSelect('codex'));
  send.mockClear();
  act(() => view.result.current.handleModeSelect('plan'));
  expect(send.mock.calls.map(call => call[0])).toEqual(['codex_update_settings', 'set_mode']);
  const { requestId, settings } = JSON.parse(send.mock.calls[0][1]!);
  expect(view.result.current.codexSettingsPending).toBe(true);
  return {
    ...view,
    failure: { requestType: 'codex_update_settings', requestId, requestedSettings: settings, error: 'Rejected' },
  };
}

function settingsEvent(threadId: string, payload: unknown) {
  window.dispatchEvent(new CustomEvent('codex-runtime-event', {
    detail: { kind: 'thread/settings/updated', threadId, rootThreadId: 'root', payload },
  }));
}

function respond(detail: unknown) {
  window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail }));
}

describe('Codex settings ownership', () => {
  it('invalidates before the provider switch can return a synchronous failure', () => {
    const { result, failure } = pendingPlan();
    send.mockImplementation((event) => {
      if (event === 'set_provider') respond(failure);
      return true;
    });
    act(() => result.current.handleProviderSelect('claude'));
    expect(options.addToast).not.toHaveBeenCalled();
    expect(result.current.codexSettingsPending).toBe(false);
    expect(result.current.currentProviderRef.current).toBe('claude');
  });

  it.each(['workspace-write', { type: 'workspaceWrite' }])(
    'waits for the root thread to confirm the requested policy (%j)',
    sandboxPolicy => {
      const { result, failure } = pendingPlan();
      act(() => settingsEvent('child', plan));
      expect(result.current.codexEffectiveSettings).toBeNull();
      expect(result.current.codexSettingsPending).toBe(true);
      act(() => settingsEvent('root', { ...plan, sandboxPolicy: 'readOnly' }));
      expect(result.current.codexEffectiveSandbox).toBe('read-only');
      expect(result.current.codexSettingsPending).toBe(true);
      act(() => settingsEvent('root', { ...plan, sandboxPolicy }));
      expect(result.current.codexEffectiveSandbox).toBe('workspace-write');
      expect(result.current.codexSettingsPending).toBe(false);
      act(() => respond(failure));
      expect(options.addToast).not.toHaveBeenCalled();
    },
  );

  it('requires a matching requested field and rejects any contradictory field', () => {
    const { result, failure } = pendingPlan();
    for (const requestedSettings of [null, [], {}, { ignored: 1 }, { approvalPreset: 'request', permissionMode: 'auto' }]) {
      act(() => respond({ ...failure, requestedSettings }));
      expect(result.current.codexSettingsPending).toBe(true);
    }
    expect(options.addToast).not.toHaveBeenCalled();
    act(() => respond(JSON.stringify({ ...failure, requestedSettings: { permissionMode: 'plan' } })));
    expect(result.current.codexSettingsPending).toBe(false);
    expect(options.addToast).toHaveBeenCalledWith('Rejected', 'error');
  });

  it('removes the pending error listener on unmount', () => {
    const { unmount, failure } = pendingPlan();
    unmount();
    respond(failure);
    expect(options.addToast).not.toHaveBeenCalled();
  });
});

describe('first render after tab recovery', () => {
  it.each([
    ['default', 'default', 'workspace-write', 'request'],
    ['default', 'user', 'workspace-write', 'request'],
    ['acceptEdits', 'user', 'workspace-write', 'request'],
    ['acceptEdits', 'native', 'danger-full-access', 'request'],
    ['auto', 'native', 'workspace-write', 'auto'],
    ['plan', 'migrated', 'danger-full-access', 'full-access'],
  ] as const)('exposes the recovered %s scope from %s before other layout effects', (mode, source, scope, approval) => {
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'codex', codexPermissionMode: 'bypassPermissions',
      codexApprovalPreset: 'full-access', codexSandboxSelection: 'danger-full-access', codexSandboxSource: source,
    }));
    const released: unknown[] = [];
    const { result } = renderHook(() => {
      const state = useModelProviderState(options);
      useLayoutEffect(() => {
        if (state.tabRecoveryApplied) {
          released.push([window.__CCGUI_RECOVERY_STATE_APPLIED__, state.codexSandboxSelection, state.codexApprovalPreset]);
        }
      });
      return state;
    });
    send.mockClear();
    act(() => {
      result.current.handleProviderSelect('gemini');
      result.current.handleModeSelect('auto');
      result.current.handleCodexSandboxSelectionChange('read-only');
      result.current.handleModelSelect('another-model');
      result.current.handleGeminiSandboxChange(true);
      result.current.handleLongContextChange(false);
    });
    expect(result.current.currentProvider).toBe('codex');
    expect(send).not.toHaveBeenCalled();
    act(() => {
      result.current.setCodexPermissionMode(mode);
      result.current.setTabRecoveryApplied(true);
    });
    expect(released[0]).toEqual([true, scope, approval]);
  });
});

describe('provider-specific selections', () => {
  it('restores a dynamic OMP role without sending an unsupported mode', () => {
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'claude', ompPermissionMode: 'designer', ompModel: 'designer',
    }));
    const { result } = renderHook(() => useModelProviderState(options));
    send.mockClear();
    act(() => result.current.handleProviderSelect('omp'));
    expect(send.mock.calls).toEqual([['set_provider', 'omp'], ['set_model', 'designer']]);
    expect(result.current.selectedModel).toBe('designer');
  });

  it('sets the Gemini sandbox after the restored mode and model, never on the return to Claude', () => {
    const { result } = renderHook(() => useModelProviderState(options));
    act(() => result.current.handleProviderSelect('gemini'));
    act(() => result.current.handleModelSelect('chosen'));
    act(() => result.current.handleModeSelect('auto'));
    act(() => result.current.handleGeminiSandboxChange(true));
    send.mockClear();
    act(() => result.current.handleProviderSelect('claude'));
    expect(send.mock.calls.map(call => call[0])).toEqual(['set_provider', 'set_mode', 'set_model']);
    send.mockClear();
    act(() => result.current.handleProviderSelect('gemini'));
    expect(send.mock.calls).toEqual([
      ['set_provider', 'gemini'], ['set_mode', 'auto'], ['set_model', 'chosen'], ['set_gemini_sandbox', 'true'],
    ]);
  });
});
