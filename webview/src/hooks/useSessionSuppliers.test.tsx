import { queueCodexModelRestore } from '../utils/codexModelSwitch';
import { act, cleanup, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isCodexModelSwitchPending, setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { useSessionSuppliers } from './useSessionSuppliers';
import { getClaudeModelMappingPending, readClaudeModelMapping, readGlobalClaudeModelMapping,
  setSessionClaudeModelMapping, writeClaudeModelMapping } from '../utils/claudeModelMapping';
import { getSessionClaudeModelCatalog } from '../utils/sessionClaudeModelCatalog';
import { useReasoningEffortGuard } from '../components/ChatInputBox/reasoningUtils';

const bridge = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  currentSessionId: 'history-a' as string | null,
  get currentSessionIdRef() { return { get current() { return session.currentSessionId; } }; },
}));
vi.mock('../utils/bridge', () => ({ sendBridgeEvent: bridge }));
vi.mock('../contexts/SessionContext', () => ({ useSession: () => session }));
const { addToast, translate } = vi.hoisted(() => ({
  addToast: vi.fn(),
  translate: (key: string, fallback?: string) => fallback ?? key,
}));
vi.mock('../contexts/UIStateContext', () => ({ useUIState: () => ({ currentView: 'chat', addToast }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

const suppliers = [
  { id: 'a', name: 'Supplier A', available: true },
  { id: 'b', name: 'Supplier B', available: true },
];

function reply(data: Record<string, unknown> = {}) {
  const call = bridge.mock.calls.at(-1);
  const request = JSON.parse(call?.[1] as string) as { provider: string; requestId: string };
  act(() => window.onSessionSuppliers?.(JSON.stringify({ ...request, suppliers, supplierId: 'a', activeSupplierId: 'a',
    sessionId: session.currentSessionId, bindingToken: 'binding-a', ...data })));
}

beforeEach(() => {
  bridge.mockReset();
  session.currentSessionId = 'history-a';
  window.sendToJava = vi.fn();
});
afterEach(() => {
  cleanup();
  setCodexModelSwitchPending(false);
  vi.useRealTimers();
  delete window.sendToJava;
  delete window.onModelConfirmed;
  localStorage.clear();
});

it('restores the model and its supplier together before enabling sends', async () => {
  window.onModelConfirmed = vi.fn();
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  act(() => queueCodexModelRestore('flash', 'b'));
  reply({ supplierId: 'a' });
  // The initial read predates the restore and must not authorize a write.
  expect(bridge.mock.lastCall?.[0]).toBe('get_session_suppliers');
  reply({ supplierId: 'a' });
  expect(bridge.mock.lastCall?.[0]).toBe('set_session_supplier');
  expect(JSON.parse(bridge.mock.lastCall?.[1] as string)).toMatchObject({ modelId: 'flash', supplierId: 'b' });
  expect(isCodexModelSwitchPending()).toBe(true);
  reply({ modelId: 'flash', supplierId: 'b' });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(result.current.supplierId).toBe('b');
});

describe('session supplier selection', () => {
  it('sends the model with its supplier and waits for the matching confirmation', async () => {
    window.onModelConfirmed = vi.fn();
    const { result } = renderHook(() => useSessionSuppliers('codex', false));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    act(() => { void result.current.selectSupplier('b', 'deepseek-v4.1-flash'); });
    const [type, payload] = bridge.mock.lastCall ?? [];
    expect(type).toBe('set_session_supplier');
    expect(JSON.parse(payload as string)).toMatchObject({
      supplierId: 'b', modelId: 'deepseek-v4.1-flash', sessionId: 'history-a', bindingToken: 'binding-a',
    });
    reply({ requestId: 'older', modelId: 'older-model' });
    expect(window.onModelConfirmed).not.toHaveBeenCalled();
    reply({ supplierId: 'b', modelId: 'deepseek-v4.1-flash' });
    expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('deepseek-v4.1-flash', 'codex');
    expect(result.current.supplierId).toBe('b');
  });

  it('rejects a bound model reply from a different conversation and refreshes the active one', async () => {
    window.onModelConfirmed = vi.fn();
    const { result } = renderHook(() => useSessionSuppliers('codex', false));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    act(() => { void result.current.selectSupplier('b', 'flash'); });
    reply({ supplierId: 'b', modelId: 'flash', sessionId: 'history-b' });
    expect(window.onModelConfirmed).not.toHaveBeenCalled();
    expect(isCodexModelSwitchPending()).toBe(true);
    expect(bridge.mock.lastCall![0]).toBe('get_session_suppliers');
    reply({ supplierId: 'a', modelId: 'original' });
    expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('original', 'codex');
    expect(isCodexModelSwitchPending()).toBe(false);
  });

  it('recovers both fields after a lost bound choice reply and fences late callbacks', async () => {
    vi.useFakeTimers();
    window.onModelConfirmed = vi.fn();
    const { result } = renderHook(() => useSessionSuppliers('codex', false));
    act(() => vi.advanceTimersByTime(0));
    reply();
    let outcome!: Promise<boolean>;
    act(() => { outcome = result.current.selectSupplier('b', 'flash'); });
    const old = JSON.parse(bridge.mock.lastCall![1]);
    expect(isCodexModelSwitchPending()).toBe(true);
    act(() => vi.advanceTimersByTime(10000));
    expect(await outcome).toBe(false);
    expect(bridge.mock.lastCall![0]).toBe('get_session_suppliers');
    expect(JSON.parse(bridge.mock.lastCall![1]).syncModel).toBe(true);
    act(() => window.onSessionSuppliers?.(JSON.stringify(old)));
    expect(window.onModelConfirmed).not.toHaveBeenCalled();
    reply({ error: 'offline' });
    expect(isCodexModelSwitchPending()).toBe(true);
    act(() => result.current.refresh());
    reply({ supplierId: 'b', modelId: 'flash' });
    expect(result.current.supplierId).toBe('b');
    expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('flash', 'codex');
    expect(isCodexModelSwitchPending()).toBe(false);
  });

  it('hides the previous binding on the first commit of a Codex history switch', async () => {
    const committedBindings: Array<string | undefined> = [];
    const view = renderHook(() => {
      const state = useSessionSuppliers('codex', false);
      useLayoutEffect(() => { committedBindings.push(state.bindingToken); });
    });
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    expect(committedBindings.at(-1)).toBe('binding-a');

    committedBindings.length = 0;
    session.currentSessionId = 'history-b';
    view.rerender();
    expect(committedBindings[0]).toBeUndefined();
  });

  it('selects only for this conversation and shows deferred application during a turn', async () => {
    const { result } = renderHook(() => useSessionSuppliers('claude', true));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    act(() => { void result.current.selectSupplier('b'); });
    const [type, payload] = bridge.mock.calls.at(-1) ?? [];
    expect(type).toBe('set_session_supplier');
    expect(JSON.parse(payload as string)).toMatchObject({ provider: 'claude', supplierId: 'b', sessionId: 'history-a', bindingToken: 'binding-a' });
    reply({ supplierId: 'b', activeSupplierId: 'a', busy: true });
    expect(result.current.deferred).toBe(true);
    expect(bridge.mock.calls.some(([event]) => event === 'switch_provider')).toBe(false);
  });

  it('preserves an unavailable historical binding without auto-selecting another supplier', async () => {
    const { result } = renderHook(() => useSessionSuppliers('codex', false));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply({ supplierId: 'deleted', activeSupplierId: 'deleted' });
    expect(result.current.supplierId).toBe('deleted');
    expect(result.current.missing).toBe(true);
    expect(bridge.mock.calls.every(([event]) => event === 'get_session_suppliers')).toBe(true);
  });

  it('publishes safe Codex binding metadata for the native catalog consumer', async () => {
    const received = vi.fn();
    window.addEventListener('session-supplier-snapshot', received);
    try {
      renderHook(() => useSessionSuppliers('codex', false));
      await waitFor(() => expect(bridge).toHaveBeenCalled());
      reply({ supplierId: 'b', busy: true });
      const detail = (received.mock.calls.at(-1)?.[0] as CustomEvent<unknown>).detail;
      expect(detail).toEqual({ provider: 'codex', supplierId: 'b', activeSupplierId: 'a', bindingToken: 'binding-a', busy: true });
    } finally {
      window.removeEventListener('session-supplier-snapshot', received);
    }
  });

  it('ignores old history responses and keeps model labels local to the webview', async () => {
    const view = renderHook(({ busy }) => useSessionSuppliers('claude', busy), { initialProps: { busy: false } });
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    const oldRequest = JSON.parse(bridge.mock.calls.at(-1)?.[1] as string) as { provider: string; requestId: string };
    session.currentSessionId = 'history-b';
    view.rerender({ busy: false });
    await waitFor(() => expect(JSON.parse(bridge.mock.calls.at(-1)?.[1] as string).requestId).not.toBe(oldRequest.requestId));
    reply({ supplierId: 'b', modelMappingEnv: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'b-model' } });
    act(() => window.onSessionSuppliers?.(JSON.stringify({ ...oldRequest, suppliers, supplierId: 'a' })));
    expect(view.result.current.supplierId).toBe('b');
    writeClaudeModelMapping({ sonnet: 'global-model' });
    expect(readClaudeModelMapping()).toEqual({ sonnet: 'b-model' });
    expect(readGlobalClaudeModelMapping()).toEqual({ sonnet: 'global-model' });
    view.unmount();
    expect(readClaudeModelMapping()).toEqual({ sonnet: 'global-model' });
  });

  it('allows retry after a failed bridge request', async () => {
    bridge.mockReturnValue(false);
    const { result } = renderHook(({ busy }) => useSessionSuppliers('claude', busy), { initialProps: { busy: false } });
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.pending).toBe(false);
    bridge.mockReturnValue(undefined);
    act(() => result.current.refresh());
    reply();
    expect(result.current.error).toBe(false);
  });

  it('reloads a new unsaved conversation even when both session ids are null', async () => {
    session.currentSessionId = null;
    const { result } = renderHook(({ busy }) => useSessionSuppliers('claude', busy), { initialProps: { busy: false } });
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply({ supplierId: 'b', modelMappingEnv: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'b-model' } });
    act(() => { void result.current.selectSupplier('a'); });
    const previous = JSON.parse(bridge.mock.calls.at(-1)?.[1] as string) as { provider: string; requestId: string };
    fireEvent(window, new Event('session-supplier-binding-changed'));
    expect(bridge.mock.calls.at(-1)?.[0]).toBe('get_session_suppliers');
    expect(getSessionClaudeModelCatalog()).toBeNull();
    act(() => window.onSessionSuppliers?.(JSON.stringify({ ...previous, suppliers, supplierId: 'b' })));
    expect(result.current.supplierId).toBeUndefined();
    reply({ bindingToken: 'new-binding', supplierId: 'a' });
    act(() => { void result.current.selectSupplier('b'); });
    expect(JSON.parse(bridge.mock.calls.at(-1)?.[1] as string)).toMatchObject({
      supplierId: 'b', sessionId: null, bindingToken: 'new-binding',
    });
  });

  it('keeps a pending selection authoritative across focus and busy refreshes', async () => {
    const view = renderHook(({ busy }) => useSessionSuppliers('claude', busy), { initialProps: { busy: false } });
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    act(() => { void view.result.current.selectSupplier('b'); });
    const selection = bridge.mock.calls.at(-1);
    fireEvent(window, new Event('focus'));
    view.rerender({ busy: true });
    expect(bridge.mock.calls.at(-1)).toEqual(selection);
    reply({ supplierId: 'b', activeSupplierId: 'a', busy: true });
    expect(view.result.current.supplierId).toBe('b');
  });

  it('routes the thinking toggle through the selected conversation supplier and preserves the binding fence', async () => {
    const { result } = renderHook(() => useSessionSuppliers('claude', false));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply({ supplierId: 'b', thinkingEnabled: false });
    const settings = result.current.thinkingSettings!;
    expect(settings.enabled).toBe(false);
    act(() => settings.onChange(true));
    expect(bridge.mock.calls.at(-1)?.[0]).toBe('set_session_supplier');
    expect(JSON.parse(bridge.mock.calls.at(-1)?.[1] as string)).toMatchObject({
      supplierId: 'b', thinkingEnabled: true, sessionId: 'history-a', bindingToken: 'binding-a',
    });
    expect(bridge.mock.calls.some(([event]) => event === 'update_provider' || event === 'set_thinking_enabled')).toBe(false);
  });

  it('publishes the selected supplier picker without retaining the previous conversation catalog', async () => {
    const view = renderHook(({ busy }) => useSessionSuppliers('claude', busy), { initialProps: { busy: false } });
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply({ supplierId: 'b', modelCatalog: { models: [{ id: 'b-route', label: 'B Route', supports1MContext: true }],
      defaultModel: 'b-route', replaceBuiltInOptions: true } });
    expect(getSessionClaudeModelCatalog()?.defaultModel).toBe('b-route');
    session.currentSessionId = 'history-b';
    view.rerender({ busy: false });
    expect(getSessionClaudeModelCatalog()).toBeNull();
    await waitFor(() => expect(bridge.mock.calls.at(-1)?.[0]).toBe('get_session_suppliers'));
    reply();
    expect(getSessionClaudeModelCatalog()?.models).toEqual([]);
  });

  it('settles a timed out choice as failed and ignores its late acknowledgement before retrying', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSessionSuppliers('codex', false));
    act(() => vi.advanceTimersByTime(0));
    reply();
    let outcome!: Promise<boolean>;
    act(() => { outcome = result.current.selectSupplier('b'); });
    const previous = JSON.parse(bridge.mock.calls.at(-1)?.[1] as string) as Record<string, unknown>;
    act(() => vi.advanceTimersByTime(10000));
    expect(await outcome).toBe(false);
    expect(result.current.pending).toBe(false);
    expect(result.current.error).toBe(true);
    act(() => window.onSessionSuppliers?.(JSON.stringify({ ...previous, supplierId: 'b' })));
    expect(result.current.supplierId).toBe('a');
    act(() => result.current.refresh());
    reply({ supplierId: 'b' });
    expect(result.current.supplierId).toBe('b');
    expect(result.current.error).toBe(false);
  });

  it('ignores late and duplicate Claude replies so only the retry can release the queue', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSessionSuppliers('claude', false));
    act(() => vi.advanceTimersByTime(0));
    const original = JSON.parse(bridge.mock.calls.at(-1)?.[1] as string) as { requestId: string };
    act(() => vi.advanceTimersByTime(10000));
    expect(result.current.error).toBe(true);
    expect(getClaudeModelMappingPending()).toBe(true);

    act(() => result.current.refresh());
    reply({ requestId: original.requestId, modelMappingEnv: { ANTHROPIC_MODEL: 'late' } });
    expect(getClaudeModelMappingPending()).toBe(true);
    reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'confirmed' } });
    expect(getClaudeModelMappingPending()).toBe(false);
    expect(result.current.error).toBe(false);
    reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'duplicate' } });
    expect(readClaudeModelMapping().main).toBe('confirmed');
  });

  it('keeps the saved effort until a confirmed reply for the current binding', async () => {
    act(() => setSessionClaudeModelMapping(null));
    const onChange = vi.fn();
    const view = renderHook(() => {
      const suppliers = useSessionSuppliers('claude', false);
      const guard = useReasoningEffortGuard('max', onChange, 'claude-sonnet-5', 'claude');
      return { suppliers, guard };
    });
    expect(getClaudeModelMappingPending()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(view.result.current.guard.currentLevel?.id).toBe('max');
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    expect(onChange).not.toHaveBeenCalled();

    const failed = JSON.parse(bridge.mock.calls.at(-1)?.[1] as string) as { requestId: string };
    act(() => window.onSessionSuppliers?.(JSON.stringify({ ...failed, error: 'supplier unavailable' })));
    expect(getClaudeModelMappingPending()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    act(() => view.result.current.suppliers.refresh());
    reply({ modelMappingEnv: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'auto/glm',
      CLAUDE_CODE_MODEL_CAPABILITIES: 'auto/glm=effort' } });
    expect(getClaudeModelMappingPending()).toBe(false);
    expect(onChange).toHaveBeenCalledWith('high');

    onChange.mockClear();
    fireEvent(window, new Event('session-supplier-binding-changed'));
    expect(getClaudeModelMappingPending()).toBe(true);
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply({ modelMappingEnv: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'auto/glm',
      CLAUDE_CODE_MODEL_CAPABILITIES: 'auto/glm=effort,xhigh_effort,max_effort' } });
    expect(getClaudeModelMappingPending()).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not use the previous conversation on the first render of a history switch', () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const view = renderHook(({ model }) => {
      useSessionSuppliers('claude', false);
      return useReasoningEffortGuard('max', onChange, model, 'claude');
    }, { initialProps: { model: 'ccs-claude-a--old' } });
    act(() => vi.advanceTimersByTime(0));
    reply({ modelMappingEnv: { CLAUDE_CODE_MODEL_CAPABILITIES: 'ccs-claude-a--glm=effort' } });
    session.currentSessionId = 'history-b';
    view.rerender({ model: 'ccs-claude-a--glm' });
    expect(onChange).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(0));
    reply({ bindingToken: 'binding-b', modelMappingEnv: { CLAUDE_CODE_MODEL_CAPABILITIES: 'ccs-claude-a--glm=effort,max_effort' } });
    expect(view.result.current.currentLevel?.id).toBe('max');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rejects a mismatched conversation and does not settle a selection under a different binding', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSessionSuppliers('claude', false));
    act(() => vi.advanceTimersByTime(0));
    reply({ sessionId: 'another', modelMappingEnv: { ANTHROPIC_MODEL: 'wrong' } });
    expect(getClaudeModelMappingPending()).toBe(true);
    expect(readClaudeModelMapping()).toEqual({});
    expect(result.current.error).toBe(true);
    act(() => result.current.refresh());
    reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'right' } });
    act(() => {
      void result.current.selectSupplier('b');
      expect(getClaudeModelMappingPending()).toBe(true);
    });
    reply({ bindingToken: 'wrong', modelMappingEnv: { ANTHROPIC_MODEL: 'wrong' } });
    expect(getClaudeModelMappingPending()).toBe(true);
    expect(readClaudeModelMapping().main).toBe('right');
    expect(result.current.error).toBe(true);
  });

  it('settles a pending choice as failed when its chat unmounts', async () => {
    const view = renderHook(() => useSessionSuppliers('codex', false));
    await waitFor(() => expect(bridge).toHaveBeenCalled());
    reply();
    let outcome!: Promise<boolean>;
    act(() => { outcome = view.result.current.selectSupplier('b'); });
    view.unmount();
    expect(await outcome).toBe(false);
    expect(window.onSessionSuppliers).toBeUndefined();
  });
});

it('coalesces manual refreshes while a corrective supplier read is in flight', async () => {
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledTimes(1));
  reply({ sessionId: 'another' });
  expect(bridge).toHaveBeenCalledTimes(2);
  act(() => result.current.refresh());
  reply({ supplierId: 'b' });
  expect(result.current.supplierId).toBe('b');
  expect(result.current.pending).toBe(false);
  expect(bridge).toHaveBeenCalledTimes(2);
});

it('rejects another session before publishing and bounds corrective reloads', async () => {
  const publish = vi.fn();
  window.addEventListener('session-supplier-snapshot', publish);
  try {
    renderHook(() => useSessionSuppliers('claude', false));
    await waitFor(() => expect(bridge).toHaveBeenCalledTimes(1));
    reply({ sessionId: 'other' });
    reply({ sessionId: 'other' });
    expect(publish).not.toHaveBeenCalled();
    expect(bridge).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener('session-supplier-snapshot', publish);
  }
});

it('does not publish a same-task reply after the synchronous session switch', async () => {
  const listener = vi.fn();
  window.addEventListener('session-supplier-snapshot', listener);
  try {
    const { rerender } = renderHook(() => useSessionSuppliers('codex', false));
    await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
    session.currentSessionId = 'history-b';
    reply({ sessionId: 'history-a' });
    expect(listener).not.toHaveBeenCalled();
    rerender();
    await waitFor(() => expect(bridge).toHaveBeenCalledTimes(2));
    reply();
    expect(listener).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener('session-supplier-snapshot', listener);
  }
});

it('coalesces busy and configuration changes into one follow-up read', async () => {
  const { result, rerender } = renderHook((busy: boolean) => useSessionSuppliers('claude', busy), { initialProps: true });
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  rerender(false);
  act(() => {
    window.dispatchEvent(new Event('session-suppliers-refresh'));
    window.dispatchEvent(new Event('session-suppliers-refresh'));
  });
  reply({ busy: true });
  await waitFor(() => expect(bridge).toHaveBeenCalledTimes(2));
  reply({ busy: false, supplierId: 'b' });
  expect(result.current.busy).toBe(false);
  expect(result.current.supplierId).toBe('b');
});

it('rechecks the model mapping once when focus returns during a read', () => {
  vi.useFakeTimers();
  renderHook(() => useSessionSuppliers('claude', false));
  act(() => vi.advanceTimersByTime(0));
  reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'confirmed' } });
  fireEvent(window, new Event('focus'));
  fireEvent(window, new Event('focus'));
  fireEvent(window, new Event('focus'));
  expect(bridge).toHaveBeenCalledTimes(2);
  reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'old' } });
  expect(bridge).toHaveBeenCalledTimes(3);
  expect(readClaudeModelMapping().main).toBe('confirmed');
  expect(getClaudeModelMappingPending()).toBe(true);
  reply({ modelMappingEnv: { ANTHROPIC_MODEL: 'new' } });
  expect(readClaudeModelMapping().main).toBe('new');
  expect(getClaudeModelMappingPending()).toBe(false);
  expect(bridge).toHaveBeenCalledTimes(3);
});

it('keeps one configuration refresh when the corrective reply also belongs to another session', () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useSessionSuppliers('claude', false));
  act(() => vi.advanceTimersByTime(0));
  reply({ sessionId: 'other' });
  expect(bridge).toHaveBeenCalledTimes(2);
  fireEvent(window, new Event('session-suppliers-refresh'));
  fireEvent(window, new Event('session-suppliers-refresh'));
  reply({ sessionId: 'other' });
  expect(bridge).toHaveBeenCalledTimes(3);
  expect(bridge.mock.calls.every(([type]) => type === 'get_session_suppliers')).toBe(true);
  expect(getClaudeModelMappingPending()).toBe(true);
  reply({ supplierId: 'b' });
  expect(result.current.supplierId).toBe('b');
  expect(result.current.error).toBe(false);
  expect(getClaudeModelMappingPending()).toBe(false);
  expect(bridge).toHaveBeenCalledTimes(3);
});

it('automatically retries a refused startup read and stops after acceptance', () => {
  vi.useFakeTimers();
  bridge.mockReturnValueOnce(false).mockReturnValue(true);
  const { result } = renderHook(() => useSessionSuppliers('claude', false));
  act(() => vi.advanceTimersByTime(300));
  expect(bridge).toHaveBeenCalledTimes(2);
  reply();
  expect(result.current.error).toBe(false);
  act(() => vi.advanceTimersByTime(2000));
  expect(bridge).toHaveBeenCalledTimes(2);
});

it('keeps the restore goal across unavailable reads, refused writes, and retries', async () => {
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'b');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  for (let retry = 0; retry < 2; retry++) {
    reply({ suppliers: [suppliers[0]], modelId: 'previous' });
    expect(isCodexModelSwitchPending()).toBe(true);
    expect(window.onModelConfirmed).not.toHaveBeenCalled();
    act(() => result.current.refresh());
  }
  reply({ modelId: 'previous' });
  expect(JSON.parse(bridge.mock.lastCall![1])).toMatchObject({ modelId: 'flash', supplierId: 'b', restoreModel: true });
  reply({ error: 'busy' });
  expect(isCodexModelSwitchPending()).toBe(true);
  act(() => result.current.refresh());
  reply({ modelId: 'previous' });
  reply({ supplierId: 'b', modelId: 'flash' });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('flash', 'codex');
});

it('keeps the explicitly overridden session supplier during local restore', async () => {
  queueCodexModelRestore('flash', 'b');
  window.onModelConfirmed = vi.fn();
  renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  reply({ explicitSupplier: true, modelId: 'previous' });
  expect(JSON.parse(bridge.mock.lastCall![1])).toMatchObject({ modelId: 'flash', supplierId: 'a' });
  reply({ supplierId: 'a', modelId: 'flash' });
  expect(isCodexModelSwitchPending()).toBe(false);
});

it('lets an explicit replacement supersede an unavailable restore', async () => {
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'deleted');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  reply({ modelId: 'old' });
  act(() => { void result.current.selectSupplier('a', 'replacement'); });
  reply({ supplierId: 'a', modelId: 'replacement' });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('replacement', 'codex');
});

it('preserves the backend empty session id for an anonymous first send', async () => {
  session.currentSessionId = null;
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'b');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  reply({ sessionId: '', modelId: 'previous' });
  expect(JSON.parse(bridge.mock.lastCall![1])).toMatchObject({ sessionId: '', modelId: 'flash', supplierId: 'b' });
  reply({ sessionId: '', modelId: 'flash', supplierId: 'b' });
  expect(result.current.supplierId).toBe('b');
  expect(isCodexModelSwitchPending()).toBe(false);
});

it('lets native login replace an unavailable binding without forwarding its model', async () => {
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'deleted');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  const login = { id: '__codex_cli_login__', name: 'Login', available: true };
  reply({ suppliers: [...suppliers, login], modelId: 'old' });
  act(() => { void result.current.selectSupplier(login.id); });
  expect(bridge.mock.lastCall![0]).toBe('set_session_supplier');
  expect(JSON.parse(bridge.mock.lastCall![1])).not.toHaveProperty('modelId');
  expect(JSON.parse(bridge.mock.lastCall![1]).resolveNativeModel).toBe(true);
  reply({ supplierId: login.id, activeSupplierId: login.id, modelId: 'native' });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(window.onModelConfirmed).toHaveBeenCalledWith('native', 'codex');
});

it('resolves a fresh native model on an explicit login instead of accepting a copied Claude model', async () => {
  const login = { id: '__codex_cli_login__', name: 'Login', available: true };
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'b', false, 'provider-switch');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  reply({ explicitSupplier: true, supplierId: login.id, suppliers: [...suppliers, login], modelId: 'claude-sonnet' });
  expect(bridge.mock.lastCall![0]).toBe('set_session_supplier');
  const request = JSON.parse(bridge.mock.lastCall![1]);
  expect(request).toMatchObject({ supplierId: login.id, restoreModel: true, resolveNativeModel: true });
  expect(request).not.toHaveProperty('modelId');
  expect(window.onModelConfirmed).not.toHaveBeenCalled();
  reply({ error: 'Choose a native model' });
  expect(isCodexModelSwitchPending()).toBe(true);
  act(() => result.current.refresh());
  reply({ explicitSupplier: true, supplierId: login.id, suppliers: [...suppliers, login] });
  reply({ supplierId: login.id, modelId: 'gpt-native', suppliers: [...suppliers, login] });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('gpt-native', 'codex');
});

it('holds a rejected catalog fallback until an explicit retry, even across automatic refreshes', async () => {
  window.onModelConfirmed = vi.fn();
  queueCodexModelRestore('flash', 'b', false, 'fallback');
  const { result } = renderHook(() => useSessionSuppliers('codex', false));
  await waitFor(() => expect(bridge).toHaveBeenCalledOnce());
  reply({ modelId: 'gone' });
  expect(bridge.mock.lastCall![0]).toBe('set_session_supplier');
  reply({ error: 'refused' });
  fireEvent(window, new Event('focus'));
  reply({ modelId: 'gone' });
  expect(bridge.mock.calls.filter(([type]) => type === 'set_session_supplier')).toHaveLength(1);
  expect(isCodexModelSwitchPending()).toBe(true);
  expect(window.onModelConfirmed).not.toHaveBeenCalled();
  act(() => { void result.current.selectSupplier('b', 'flash'); });
  reply({ supplierId: 'b', modelId: 'flash' });
  expect(isCodexModelSwitchPending()).toBe(false);
  expect(window.onModelConfirmed).toHaveBeenCalledExactlyOnceWith('flash', 'codex');
});
