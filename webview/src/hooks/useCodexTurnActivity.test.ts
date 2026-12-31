import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCodexTurnActivity } from './useCodexTurnActivity';

describe('useCodexTurnActivity', () => {
  it('keeps a recovered plan busy through the initial binding until its own terminal', () => {
    const { result, rerender } = renderHook(({ threadId }) => useCodexTurnActivity('codex', threadId), {
      initialProps: { threadId: null as string | null },
    });
    const emit = (requestType: string, requestId: string) => {
      const detail = JSON.stringify({ requestType, threadId: 'root', requestId });
      window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail }));
    };
    act(() => {
      emit('codex_plan_in_progress', 'current');
      rerender({ threadId: 'root' });
    });
    expect(result.current).toBe(true);
    act(() => emit('execute_codex_plan', 'older'));
    expect(result.current).toBe(true);
    act(() => emit('execute_codex_plan', 'current'));
    expect(result.current).toBe(false);
    act(() => emit('codex_plan_in_progress', 'next'));
    rerender({ threadId: 'other' });
    expect(result.current).toBe(false);
    rerender({ threadId: 'root' });
    expect(result.current).toBe(false);
  });

  it('keeps the parent busy through a nonblocking question and a child terminal', () => {
    const { result } = renderHook(() => useCodexTurnActivity('codex', 'root'));
    const emit = (detail: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail }));
    });
    emit({ kind: 'operationQueued', clientOperationId: 'op', rootThreadId: 'root' });
    emit({ kind: 'interactionRequested', payload: { params: { isBlocking: false } } });
    emit({ kind: 'orphanTurnTerminal', rootThreadId: 'root', threadId: 'child' });
    expect(result.current).toBe(true);
    emit({ kind: 'operationDone', clientOperationId: 'op', rootThreadId: 'root' });
    expect(result.current).toBe(false);
  });

  it('forgets the previous root without dropping the first native binding', () => {
    const { result, rerender } = renderHook(({ threadId }) => useCodexTurnActivity('codex', threadId), {
      initialProps: { threadId: null as string | null },
    });
    const emit = (detail: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail }));
    });
    emit({ kind: 'operationQueued', clientOperationId: 'old' });
    rerender({ threadId: 'root' });
    expect(result.current).toBe(true);
    rerender({ threadId: 'other-root' });
    expect(result.current).toBe(false);
    emit({ kind: 'operationQueued', clientOperationId: 'new', rootThreadId: 'other-root' });
    emit({ kind: 'operationDone', clientOperationId: 'old', rootThreadId: 'root' });
    expect(result.current).toBe(true);
    emit({ kind: 'operationDone', clientOperationId: 'new', rootThreadId: 'other-root' });
    expect(result.current).toBe(false);
    rerender({ threadId: null });
    expect(result.current).toBe(false);
  });

  it('releases busy only after the matching operationQueued, turnStarted, and operationDone replay', () => {
    const { result } = renderHook(() => useCodexTurnActivity('codex', 'root'));
    const emit = (detail: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail }));
    });
    emit({ kind: 'operationQueued', clientOperationId: 'op-1', rootThreadId: 'root' });
    expect(result.current).toBe(true);
    emit({ kind: 'turnStarted', clientOperationId: 'op-1', rootThreadId: 'root' });
    expect(result.current).toBe(true);
    emit({ kind: 'operationDone', clientOperationId: 'op-1', rootThreadId: 'root' });
    expect(result.current).toBe(false);
  });

  it('keeps another operation active when only one of two operations completes', () => {
    const { result } = renderHook(() => useCodexTurnActivity('codex', 'root'));
    const emit = (detail: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new CustomEvent('codex-runtime-event', { detail }));
    });
    emit({ kind: 'operationQueued', clientOperationId: 'op-a', rootThreadId: 'root' });
    emit({ kind: 'operationQueued', clientOperationId: 'op-b', rootThreadId: 'root' });
    expect(result.current).toBe(true);
    emit({ kind: 'operationDone', clientOperationId: 'op-a', rootThreadId: 'root' });
    expect(result.current).toBe(true);
    emit({ kind: 'operationDone', clientOperationId: 'op-b', rootThreadId: 'root' });
    expect(result.current).toBe(false);
  });
});
