import { act, cleanup, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import type { HistoryData } from '../types';
import {
  commitPendingSessionTransition,
  finishSessionTransition,
  getSessionTransitionPending,
  getSessionTransitionToken,
  isRetiredSessionTransitionToken,
  isSessionTransitionAcknowledged,
  isSessionTransitionRetryable,
} from '../utils/sessionTransitionState';
import { useSessionManagement } from './useSessionManagement';

const send = vi.fn((_payload: string) => true);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('sendToJava', send);
  window.__pendingSessionTransitionToast = undefined;
});

afterEach(() => {
  cleanup();
  finishSessionTransition();
  window.__sessionTransitioning = false;
  window.__sessionTransitionToken = null;
  window.__pendingSessionTransitionToast = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  send.mockReset();
});

function setup(provider: string, history?: HistoryData) {
  const callbacks = {
    currentSessionIdRef: { current: 'active' },
    setMessages: vi.fn(),
    setCurrentSessionId: vi.fn(),
    setCurrentView: vi.fn(),
    setCustomSessionTitle: vi.fn(),
    setUsagePercentage: vi.fn(),
    setUsageUsedTokens: vi.fn(),
    setUsageMaxTokens: vi.fn(),
    setStatus: vi.fn(),
    setLoading: vi.fn(),
    setIsThinking: vi.fn(),
    setStreamingActive: vi.fn(),
    clearToasts: vi.fn(),
    addToast: vi.fn(),
    clearQueuedMessages: vi.fn(),
    applyHistoryModel: vi.fn(),
    t: ((key: string) => key) as TFunction,
  };
  const hook = renderHook((currentProvider: string) => {
    const [historyData, setHistoryData] = useState<HistoryData | null>(history ?? null);
    const [regenerating, setRegeneratingTitleSessionIds] = useState(new Set<string>());
    const actions = useSessionManagement({
      ...callbacks, currentProvider, currentSessionId: 'active', messages: [], loading: false,
      historyData, setHistoryData, setRegeneratingTitleSessionIds,
    });
    return { ...actions, historyData, regenerating };
  }, { initialProps: provider });
  return { ...hook, ...callbacks };
}

function requests(type: string) {
  return send.mock.calls
    .map(([line]) => line)
    .filter(line => line.startsWith(type + ':'))
    .map(line => JSON.parse(line.slice(type.length + 1)));
}

function deleteResult(requestId: string, deletedSessionIds: string[], success = true) {
  const reply = { requestId, deletedSessionIds, success, errorCode: success ? undefined : 'SESSION_RUNNING' };
  act(() => window.onHistoryDeleteResult?.(JSON.stringify(reply)));
}

it('reloads the active session from the latest history metadata without acquiring a transition', () => {
  const history = { success: true, sessions: [{ sessionId: 'active', provider: 'codex', title: 'A', model: ' m ' }] };
  const { result, applyHistoryModel, clearQueuedMessages } = setup('claude', history);
  act(() => result.current.loadHistorySession('active'));
  expect(requests('load_session')).toEqual([{ sessionId: 'active', provider: 'codex', model: 'm' }]);
  expect(applyHistoryModel).toHaveBeenCalledWith('codex', 'm', null);
  expect(clearQueuedMessages).not.toHaveBeenCalled();
  expect(getSessionTransitionPending()).toBe(false);
});

it('keeps the outgoing queue and model when a history dispatch fails before cleanup', () => {
  const { result, currentSessionIdRef, setMessages, clearQueuedMessages, applyHistoryModel, addToast } = setup('claude');
  send.mockReturnValueOnce(false);
  act(() => result.current.loadHistorySession('target', 'codex', 'next'));
  expect(getSessionTransitionPending()).toBe(false);
  expect(currentSessionIdRef.current).toBe('active');
  expect(setMessages).not.toHaveBeenCalled();
  expect(clearQueuedMessages).not.toHaveBeenCalled();
  expect(applyHistoryModel).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(15_000); });
  expect(addToast.mock.calls).toEqual([['chat.bridgeUnavailable', 'error']]);
});

it('retires an earlier IDE start while awaiting the local acknowledgement', () => {
  const { result, clearQueuedMessages, setCurrentSessionId, applyHistoryModel } = setup('claude');
  act(() => result.current.loadHistorySession('target', 'codex', 'local'));
  const token = getSessionTransitionToken()!;
  act(() => window.sessionTransitionStarted?.('older', '', 'backend:older'));
  expect(isRetiredSessionTransitionToken('backend:older')).toBe(true);
  expect(isSessionTransitionAcknowledged()).toBe(false);
  act(() => window.sessionTransitionStarted?.('target', '', token));
  act(() => window.sessionTransitionStarted?.('older', '', 'backend:older'));
  expect(getSessionTransitionToken()).toBe(token);
  act(() => window.sessionTransitionStarted?.('newer', '', 'backend:newer'));
  expect(commitPendingSessionTransition(token)).toBe(false);
  expect(clearQueuedMessages).not.toHaveBeenCalled();
  act(() => { expect(commitPendingSessionTransition('backend:newer')).toBe(true); });
  expect(setCurrentSessionId.mock.calls).toEqual([['newer']]);
  expect(applyHistoryModel).not.toHaveBeenCalled();
  expect(clearQueuedMessages).toHaveBeenCalledTimes(1);
});

it.each(['claude', 'codex'])('keeps the %s deletion barrier until the matching result and clear', provider => {
  const { result, clearQueuedMessages, rerender } = setup(provider);
  act(() => result.current.deleteHistorySession('active'));
  const [{ requestId }] = requests('delete_session');
  const token = getSessionTransitionToken();
  expect(token).toBeTruthy();
  expect(isSessionTransitionAcknowledged()).toBe(true);
  rerender('grok');
  deleteResult('foreign', ['active']);
  expect(requests('create_new_session')).toEqual([]);
  deleteResult(requestId, ['active']);
  deleteResult(requestId, ['active']);
  expect(requests('create_new_session')).toEqual([{ transitionToken: token }]);
  expect(window.__pendingSessionTransitionToast).toEqual({ message: 'history.sessionDeleted', type: 'success' });
  expect(clearQueuedMessages).not.toHaveBeenCalled();
  act(() => { expect(commitPendingSessionTransition(token!)).toBe(true); });
  expect(clearQueuedMessages).toHaveBeenCalledTimes(1);
});

it.each(['claude', 'codex'])('keeps %s history and releases the hold on bridge refusal', provider => {
  const history = { success: true, sessions: [{ sessionId: 'active', title: 'A' }] };
  const { result, clearQueuedMessages, addToast } = setup(provider, history);
  send.mockReturnValueOnce(false);
  act(() => result.current.deleteHistorySessions(['active', 'active', '', 'b']));
  const [request] = requests('delete_sessions');
  expect(request.sessionIds).toEqual(['active', 'b']);
  expect(result.current.historyData).toBe(history);
  expect(getSessionTransitionPending()).toBe(false);
  deleteResult(request.requestId, ['active']);
  expect(requests('create_new_session')).toEqual([]);
  expect(addToast.mock.calls).toEqual([['history.deleteFailed', 'error']]);
  expect(clearQueuedMessages).not.toHaveBeenCalled();
});

it.each([true, false])('does not transfer a late deletion result to an explicit retry (success %s)', success => {
  const { result, clearQueuedMessages, applyHistoryModel } = setup('claude');
  act(() => result.current.deleteHistorySessions(['active', 'other']));
  const [{ requestId }] = requests('delete_sessions');
  const old = getSessionTransitionToken()!;
  act(() => { vi.advanceTimersByTime(14_999); });
  expect(isSessionTransitionRetryable()).toBe(false);
  act(() => result.current.loadHistorySession('target'));
  expect(requests('load_session')).toEqual([]);
  act(() => { vi.advanceTimersByTime(1); });
  expect(isSessionTransitionRetryable()).toBe(true);
  expect(getSessionTransitionPending()).toBe(true);
  act(() => result.current.loadHistorySession('target', 'codex', 'new'));
  const [{ transitionToken }] = requests('load_session');
  expect(transitionToken).not.toBe(old);
  deleteResult(requestId, success ? ['active'] : [], success);
  expect(getSessionTransitionToken()).toBe(transitionToken);
  expect(requests('create_new_session')).toEqual([]);
  expect(commitPendingSessionTransition(old)).toBe(false);
  expect(clearQueuedMessages).not.toHaveBeenCalled();
  act(() => { expect(commitPendingSessionTransition(transitionToken)).toBe(true); });
  expect(clearQueuedMessages).toHaveBeenCalledTimes(1);
  expect(applyHistoryModel.mock.calls).toEqual([['codex', 'new', null]]);
});

it('uses the live session ref when a partial deletion arrives after the visible session changed', () => {
  const { result, currentSessionIdRef, addToast } = setup('codex');
  act(() => result.current.deleteHistorySessions(['other', 'active']));
  const [{ requestId }] = requests('delete_sessions');
  currentSessionIdRef.current = 'different';
  deleteResult(requestId, ['active'], false);
  expect(requests('create_new_session')).toEqual([]);
  expect(getSessionTransitionPending()).toBe(false);
  expect(addToast.mock.calls).toEqual([['history.sessionInUse', 'warning']]);
});

it.each([false, true])('preserves legacy total accounting for duplicate rows (batch %s)', batch => {
  const history: HistoryData = {
    success: true, source: 'legacy', total: 14,
    sessions: [
      { sessionId: 'item', title: 'First', messageCount: 2 },
      { sessionId: 'item', title: 'Second', messageCount: 3 },
      { sessionId: 'keep', title: 'Keep', messageCount: 9 },
    ],
  };
  const { result } = setup('grok', history);
  act(() => {
    if (batch) result.current.deleteHistorySessions(['item']);
    else result.current.deleteHistorySession('item');
  });
  expect(result.current.historyData?.sessions?.map(row => row.sessionId)).toEqual(['keep']);
  expect(result.current.historyData?.total).toBe(batch ? 9 : 12);
});

it('settles title regeneration independently and cancels outstanding timers on unmount', () => {
  const { result, addToast, unmount } = setup('claude');
  act(() => {
    result.current.regenerateHistoryTitle('first');
    result.current.regenerateHistoryTitle('first');
    result.current.regenerateHistoryTitle('second');
    result.current.settleTitleRegeneration('first');
  });
  expect(requests('regenerate_session_title')).toEqual([{ sessionId: 'first' }, { sessionId: 'second' }]);
  expect([...result.current.regenerating]).toEqual(['second']);
  act(() => { vi.advanceTimersByTime(100_000); });
  expect(result.current.regenerating.size).toBe(0);
  expect(addToast.mock.calls).toEqual([['history.titleRegenerateFailed.generic', 'error']]);
  act(() => {
    result.current.regenerateHistoryTitle('second');
    result.current.loadHistorySession('target');
  });
  unmount();
  expect(getSessionTransitionPending()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(window.sessionTransitionStarted).toBeUndefined();
  expect(window.onHistoryDeleteResult).toBeUndefined();
});
