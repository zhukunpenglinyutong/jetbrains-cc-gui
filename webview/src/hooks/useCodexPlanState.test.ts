import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCodexPlanState } from './useCodexPlanState';
import { setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { sendBridgeEvent } from '../utils/bridge';

vi.mock('../utils/bridge', () => ({ sendBridgeEvent: vi.fn(() => true) }));
const originalToast = window.addToast;

afterEach(() => {
  setCodexModelSwitchPending(false);
  vi.clearAllMocks();
  window.addToast = originalToast;
});

describe('useCodexPlanState', () => {
  it('blocks execution synchronously without starting a turn while switching models', () => {
    const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'active' }));
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'active', payload: {
        item: { id: 'plan', threadId: 'active', text: 'fixture', authoritative: true },
      },
    } })));
    act(() => {
      setCodexModelSwitchPending(true);
      expect(result.current.executePlan()).toBe(false);
    });
    expect(result.current.executionPending).toBe(false);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    act(() => setCodexModelSwitchPending(false));
    act(() => { expect(result.current.executePlan()).toBe(true); });
    expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
  });
  it('keeps the current execution pending when an older chat result arrives', () => {
    const addToast = vi.fn();
    window.addToast = addToast;
    const { result, rerender } = renderHook(props => useCodexPlanState(props), {
      initialProps: { provider: 'codex', threadId: 'first-root' },
    });
    const propose = (threadId: string) => act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', {
      detail: { kind: 'planUpdated', threadId, payload: { item: { id: `plan-${threadId}`, threadId,
        text: 'Implement fixture', authoritative: true }, authoritative: true } },
    })));
    const submitted = () => JSON.parse(vi.mocked(sendBridgeEvent).mock.calls.at(-1)![1]!) as { requestId: string };
    propose('first-root');
    act(() => { expect(result.current.executePlan()).toBe(true); });
    const first = submitted();
    rerender({ provider: 'codex', threadId: 'second-root' });
    propose('second-root');
    act(() => { expect(result.current.executePlan()).toBe(true); });
    const second = submitted();
    act(() => window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail: {
      requestType: 'execute_codex_plan', threadId: 'first-root', requestId: first.requestId, error: 'Earlier native failure',
    } })));
    expect(result.current.executionPending).toBe(true);
    expect(addToast).not.toHaveBeenCalled();
    act(() => window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail: {
      requestType: 'execute_codex_plan', threadId: 'second-root', requestId: second.requestId, error: 'Native fixture rejection',
    } })));
    expect(result.current.executionPending).toBe(false);
    expect(addToast).toHaveBeenCalledExactlyOnceWith('Native fixture rejection', 'error');
    expect(first.requestId).not.toBe(second.requestId);
  });
  it.each([
    { kind: 'runtimeReset' },
    { kind: 'runtimeStateChanged', payload: { state: 'failed' } },
    { kind: 'operationDone', threadId: 'thread-1', turnId: 'turn-1', payload: { outcome: 'interrupted' } },
  ])('forgets plans that their native runtime has invalidated: $kind', detail => {
    const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'thread-1' }));
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'thread-1', turnId: 'turn-1', payload: {
        item: { id: 'plan', threadId: 'thread-1', turnId: 'turn-1', text: 'plan', authoritative: true }, authoritative: true },
    } })));
    expect(result.current.plan?.id).toBe('plan');
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail })));
    expect(result.current.plan).toBeNull();
    expect(result.current.executePlan()).toBe(false);
  });

  it('retains the first plan while its native thread id binds, and drops it on a new turn', () => {
    const { result, rerender } = renderHook(props => useCodexPlanState(props), {
      initialProps: { provider: 'codex', threadId: null as string | null },
    });
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'first-root', payload: { item: {
        id: 'first-plan', threadId: 'first-root', turnId: 'planning', text: 'first plan', authoritative: true,
      }, authoritative: true },
    } })));
    rerender({ provider: 'codex', threadId: 'first-root' });
    expect(result.current.plan?.id).toBe('first-plan');
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'turnStarted', threadId: 'first-root', turnId: 'next-turn',
    } })));
    expect(result.current.plan).toBeNull();
  });

  it('replaces a streamed plan with the authoritative item and executes once', () => {
    const { result } = renderHook(() => useCodexPlanState({
      provider: 'codex',
      threadId: 'thread-1',
      cwd: '/tmp/project',
    }));
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', {
        detail: {
          kind: 'planUpdated',
          threadId: 'thread-1',
          payload: { item: { id: 'plan-1', threadId: 'thread-1', text: 'draft' }, authoritative: false },
        },
      }));
      window.dispatchEvent(new CustomEvent('codex-runtime-event', {
        detail: {
          kind: 'planUpdated',
          threadId: 'thread-1',
          payload: {
            item: { id: 'plan-1', threadId: 'thread-1', text: 'authoritative', authoritative: true },
            authoritative: true,
          },
        },
      }));
    });
    expect(result.current.plan?.text).toBe('authoritative');
    expect(result.current.plan?.authoritative).toBe(true);
    act(() => {
      expect(result.current.executePlan()).toBe(true);
      expect(result.current.executePlan()).toBe(false);
    });
    expect(result.current.executionPending).toBe(true);
    act(() => {
      const payload = JSON.parse(vi.mocked(sendBridgeEvent).mock.calls.at(-1)![1]!);
      window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail: JSON.stringify({
        requestType: 'execute_codex_plan', requestId: payload.requestId,
      }) }));
    });
    expect(result.current.executionPending).toBe(false);
  });

  it('ignores plan events from a different thread or provider', () => {
    const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'thread-1' }));
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', {
        detail: { kind: 'planUpdated', threadId: 'thread-2', payload: { item: { id: 'p', text: 'wrong' }, authoritative: true } },
      }));
    });
    expect(result.current.plan).toBeNull();
  });

  it('keeps a completed plan when another native root resets', () => {
    const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'thread-1' }));
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'thread-1', turnId: 'turn-1', payload: {
        item: { id: 'plan', threadId: 'thread-1', turnId: 'turn-1', text: 'ready', authoritative: true }, authoritative: true },
    } })));
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
        kind: 'operationDone', threadId: 'thread-1', turnId: 'turn-1', payload: { outcome: 'completed' },
      } }));
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
        kind: 'runtimeReset', rootThreadId: 'thread-2',
      } }));
    });
    expect(result.current.plan?.text).toBe('ready');
    act(() => { expect(result.current.executePlan()).toBe(true); });
  });

  it('includes the active permissionMode when executing a plan', () => {
    const { result } = renderHook(() => useCodexPlanState({
      provider: 'codex',
      threadId: 'thread-1',
      cwd: '/tmp/project',
      permissionMode: 'default',
    }));
    act(() => window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'thread-1', turnId: 'turn-1', payload: {
        item: { id: 'plan-1', threadId: 'thread-1', turnId: 'turn-1', text: 'Create a.txt', authoritative: true },
        authoritative: true,
      },
    } })));
    act(() => { expect(result.current.executePlan()).toBe(true); });
    const payload = JSON.parse(vi.mocked(sendBridgeEvent).mock.calls.at(-1)![1]!);
    expect(payload).toMatchObject({
      threadId: 'thread-1',
      planItemId: 'plan-1',
      planText: 'Create a.txt',
      permissionMode: 'default',
    });
  });
});

it('retires a reviewed plan synchronously when the supplier changes', () => {
  const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'active' }));
  const select = (supplierId: string) => window.dispatchEvent(new CustomEvent('session-supplier-snapshot', {
    detail: { provider: 'codex', supplierId },
  }));
  act(() => {
    select('a');
    window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail: {
      kind: 'planUpdated', threadId: 'active', payload: {
        item: { id: 'plan', threadId: 'active', text: 'fixture', authoritative: true },
      },
    } }));
  });
  act(() => {
    select('b');
    expect(result.current.executePlan()).toBe(false);
  });
  expect(result.current.plan).toBeNull();
  expect(sendBridgeEvent).not.toHaveBeenCalled();
});

it('rejects a late plan from the running supplier after selecting another supplier', () => {
  const { result } = renderHook(() => useCodexPlanState({ provider: 'codex', threadId: 'root' }));
  const snapshot = (supplierId: string, activeSupplierId: string) =>
    window.dispatchEvent(new CustomEvent('session-supplier-snapshot', {
      detail: { provider: 'codex', supplierId, activeSupplierId },
    }));
  const emit = (kind: string, turnId: string) => window.dispatchEvent(new CustomEvent('codex-runtime-event', {
    detail: { kind, threadId: 'root', turnId, payload: {
      item: { id: turnId, text: 'reviewed', authoritative: true },
    } },
  }));
  act(() => {
    snapshot('a', 'a');
    emit('turnStarted', 'first');
    snapshot('b', 'a');
    emit('planUpdated', 'first');
    snapshot('b', 'b');
    emit('planUpdated', 'first');
    snapshot('a', 'a');
    emit('planUpdated', 'first');
    snapshot('b', 'b');
  });
  expect(result.current.plan).toBeNull();
  expect(result.current.executePlan()).toBe(false);
  act(() => {
    emit('turnStarted', 'second');
    emit('planUpdated', 'second');
    emit('planUpdated', 'first');
  });
  act(() => { expect(result.current.executePlan()).toBe(true); });
  expect(sendBridgeEvent).toHaveBeenCalledOnce();
  expect(JSON.parse(vi.mocked(sendBridgeEvent).mock.lastCall![1]!)).toMatchObject({
    supplierId: 'b', planItemId: 'second',
  });
});
