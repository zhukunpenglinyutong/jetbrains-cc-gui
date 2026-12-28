import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeOptions } from './modelStatePersistence.fixture';
import { useModelStatePersistence } from './useModelStatePersistence';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../utils/bridge', () => ({ sendBridgeEvent: send }));
const storageKey = 'model-selection-state';

beforeEach(() => {
  vi.useFakeTimers();
  send.mockClear();
  localStorage.clear();
  window.sendToJava = vi.fn();
  window.__CCGUI_PAGE_CONTEXT_READY__ = true;
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  Reflect.deleteProperty(window, 'sendToJava');
  delete window.__CCGUI_PAGE_CONTEXT_READY__;
  delete window.__CCGUI_RECOVERY_RELOAD__;
  delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
  delete window.__INITIAL_TAB_PROVIDER__;
  delete window.__INITIAL_TAB_MODEL__;
  delete window.__INITIAL_DSH_PRESETS__;
});

describe('provider bootstrap', () => {
  it.each([
    ['codex', 'codexModel', 'vendor/model'],
    ['grok', 'grokModel', 'grok-profile'],
    ['kimi', 'kimiModel', 'kimi-k3'],
    ['minimax', 'miniMaxModel', 'mini-model'],
    ['zcode', 'zcodeModel', 'GLM-5.3'],
    ['opencode', 'openCodeModel', 'org/route'],
    ['pi', 'piModel', 'user-profile'],
    ['omp', 'ompModel', 'slow'],
    ['dsh', 'dshModel', 'local-profile'],
    ['gemini', 'geminiModel', 'agy-model'],
  ])('uses the trimmed %s tab model without overwriting unrelated selections', (provider, key, model) => {
    window.__INITIAL_TAB_PROVIDER__ = ' ' + provider + ' ';
    window.__INITIAL_TAB_MODEL__ = ' ' + model + ' ';
    localStorage.setItem(storageKey, JSON.stringify({
      provider: 'claude', [key]: 'wrong', claudeModel: 'claude-opus-5', codexFastMode: 'fast',
    }));
    const options = makeOptions();
    renderHook(() => useModelStatePersistence(options));
    expect(options.setCurrentProvider).toHaveBeenCalledExactlyOnceWith(provider);
    expect(options.setSelectedClaudeModel).toHaveBeenCalledExactlyOnceWith('claude-opus-5');
    expect(options.setPermissionMode).toHaveBeenCalledExactlyOnceWith(provider === 'omp' ? 'slow' : 'default');
    act(() => vi.advanceTimersByTime(200));
    expect(send.mock.calls).toEqual([
      ['set_provider', provider],
      ['set_model', model],
      ['set_codex_fast_mode', 'fast'],
      ['codex_update_settings', JSON.stringify({
        settings: {
          collaborationMode: 'default', approvalPreset: 'request',
          sandboxSelection: 'workspace-write', sandboxSource: 'default',
        },
      })],
      ...(provider === 'dsh' ? [['set_dsh_preset', '']] : []),
    ]);
  });

  it('keeps a dynamic DSH preset and the original spelling of a nonblank saved model', () => {
    window.__INITIAL_DSH_PRESETS__ = ['my-preset'];
    localStorage.setItem(storageKey, JSON.stringify({
      provider: 'dsh', dshPreset: 'my-preset', dshModel: ' my-model ', dshPermissionMode: 'autoEdit',
    }));
    const options = makeOptions();
    renderHook(() => useModelStatePersistence(options));
    act(() => vi.advanceTimersByTime(200));
    expect(options.setDshPreset).toHaveBeenCalledExactlyOnceWith('my-preset');
    expect(options.setPermissionMode).toHaveBeenCalledExactlyOnceWith('acceptEdits');
    expect(send).toHaveBeenNthCalledWith(2, 'set_model', ' my-model ');
    expect(send).toHaveBeenLastCalledWith('set_dsh_preset', 'my-preset');
  });

  it.each(['{', 'null'])('does not synchronize a broken snapshot (%s)', raw => {
    localStorage.setItem(storageKey, raw);
    window.__CCGUI_PAGE_CONTEXT_READY__ = false;
    renderHook(() => useModelStatePersistence(makeOptions()));
    act(() => vi.advanceTimersByTime(400));
    expect(send).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBe(raw);
  });
});

describe('deferred synchronization', () => {
  it('uses the latest Claude choice across repeated bridge retries', () => {
    Reflect.deleteProperty(window, 'sendToJava');
    const { rerender } = renderHook(useModelStatePersistence, { initialProps: makeOptions() });
    act(() => vi.advanceTimersByTime(200));
    rerender(makeOptions({ selectedClaudeModel: 'claude-opus-5', longContextEnabled: true }));
    act(() => vi.advanceTimersByTime(100));
    rerender(makeOptions({ selectedClaudeModel: 'claude-opus-5', longContextEnabled: false }));
    window.sendToJava = vi.fn();
    act(() => vi.advanceTimersByTime(99));
    expect(send).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(send.mock.calls.filter(([name]) => name === 'set_model')).toEqual([['set_model', 'claude-opus-5']]);
    expect(send.mock.calls.map(([name]) => name)).not.toContain('set_mode');
  });

  it.each([[3100, true], [3200, false]])('limits startup to thirty attempts at %i ms', (elapsed, succeeds) => {
    Reflect.deleteProperty(window, 'sendToJava');
    renderHook(() => useModelStatePersistence(makeOptions()));
    act(() => vi.advanceTimersByTime(elapsed - 1));
    window.sendToJava = vi.fn();
    act(() => vi.advanceTimersByTime(1000));
    expect(send.mock.calls.filter(([name]) => name === 'set_provider')).toHaveLength(succeeds ? 1 : 0);
  });

  it('cancels both retries when a page is disposed', () => {
    Reflect.deleteProperty(window, 'sendToJava');
    window.__CCGUI_PAGE_CONTEXT_READY__ = false;
    const { unmount } = renderHook(() => useModelStatePersistence(makeOptions()));
    act(() => vi.advanceTimersByTime(200));
    unmount();
    window.sendToJava = vi.fn();
    window.__CCGUI_PAGE_CONTEXT_READY__ = true;
    act(() => vi.advanceTimersByTime(5000));
    expect(send).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('checks recovery on the retry and only persists the most recent applied state', () => {
    Reflect.deleteProperty(window, 'sendToJava');
    window.__CCGUI_PAGE_CONTEXT_READY__ = false;
    const { rerender } = renderHook(useModelStatePersistence, { initialProps: makeOptions() });
    act(() => vi.advanceTimersByTime(200));
    window.__CCGUI_PAGE_CONTEXT_READY__ = true;
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.sendToJava = vi.fn();
    rerender(makeOptions({ currentProvider: 'codex' }));
    rerender(makeOptions({ currentProvider: 'kimi', selectedKimiModel: 'last-choice' }));
    act(() => vi.advanceTimersByTime(200));
    expect(send).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
    act(() => vi.advanceTimersByTime(100));
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toMatchObject({ provider: 'kimi', kimiModel: 'last-choice' });
  });
});
