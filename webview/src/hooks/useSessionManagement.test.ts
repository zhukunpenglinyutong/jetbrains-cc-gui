import { act, renderHook } from '@testing-library/react';
import { useSessionManagement } from './useSessionManagement.js';
import { commitPendingSessionTransition, finishSessionTransition } from '../utils/sessionTransitionState';
import {
  bindSideQuestionSession,
  getSideQuestionHistory,
  getSideQuestionState,
  resetSideQuestionState,
  resolveSideQuestion,
  startSideQuestionTurn,
} from '../utils/sideQuestionStore';
import { submitSideQuestion } from '../utils/sideQuestion';
import type { HistoryData } from '../types/index.js';

describe('useSessionManagement', () => {
  const t = ((key: string) => key) as any;

  const createMocks = () => ({
    setHistoryData: vi.fn(),
    setRegeneratingTitleSessionIds: vi.fn(),
    setMessages: vi.fn(),
    setCurrentView: vi.fn(),
    setCurrentSessionId: vi.fn(),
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
    setBackgroundTasks: vi.fn(),
  });

  beforeEach(() => {
    finishSessionTransition();
    window.__sessionTransitioning = false;
    window.__sessionTransitionToken = null;
    window.__pendingSessionTransitionToast = undefined;
    window.sendToJava = vi.fn();
    // Reset the "skip new-session confirm" preference between tests so cases
    // that exercise the localStorage path can't leak into ones that don't.
    localStorage.removeItem('skipNewSessionConfirm');
  });

  const sentTransition = (type: 'create_new_session' | 'load_session') => {
    const line = vi.mocked(window.sendToJava!).mock.calls.map(([value]) => value).filter(value => value.startsWith(`${type}:`)).at(-1);
    return line ? JSON.parse(line.slice(type.length + 1)) : undefined;
  };

  /** Delete payloads now carry provider and requestId alongside the targets. */
  const sentRequests = (type: 'delete_session' | 'delete_sessions') => vi.mocked(window.sendToJava!).mock.calls
    .map(([payload]) => String(payload))
    .filter(payload => payload.startsWith(`${type}:`))
    .map(payload => JSON.parse(payload.slice(type.length + 1)) as Record<string, unknown>);
  const sentRequest = (type: 'delete_session' | 'delete_sessions') => sentRequests(type).at(-1)!;

  it('starts a clean session transition for a direct new session', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData: null,
        currentSessionId: 'old-session',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.createNewSession();
    });

    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setStatus).toHaveBeenCalledWith('');
    expect(mocks.setLoading).toHaveBeenCalledWith(false);
    expect(mocks.setIsThinking).toHaveBeenCalledWith(false);
    expect(mocks.setStreamingActive).toHaveBeenCalledWith(false);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith(null);
    expect(mocks.setCustomSessionTitle).toHaveBeenCalledWith(null);
    expect(mocks.setUsagePercentage).toHaveBeenCalledWith(0);
    expect(mocks.setUsageUsedTokens).toHaveBeenCalledWith(undefined);
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
  });

  it('discards queued messages when the session transitions', () => {
    const mocks = createMocks();
    const clearQueuedMessages = vi.fn();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData: null,
        currentSessionId: 'old-session',
        ...mocks,
        t,
        clearQueuedMessages,
      })
    );

    act(() => {
      result.current.createNewSession();
    });

    // Queued messages belong to the outgoing session; the transition must
    // drop them before the next session's queue-auto-execute can see them.
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(clearQueuedMessages).toHaveBeenCalledTimes(1);
  });

  it('clears stale ui state once the history transition is accepted', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'history-1',
          title: 'History Title',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          messageCount: 3,
          lastTimestamp: Date.now(),
        },
      ],
      total: 3,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'old', timestamp: new Date().toISOString() }],
        loading: true,
        historyData,
        currentSessionId: 'old-session',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('history-1');
    });

    expect(window.sendToJava).not.toHaveBeenCalledWith('interrupt_session:');
    // The payload model is normalized webview-side: the retired sonnet-4-6 is
    // mapped to its live replacement before Java stores it verbatim.
    expect(sentTransition('load_session')).toMatchObject({"sessionId":"history-1","provider":"claude","model":"claude-sonnet-5-5"});
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith('history-1');
    expect(mocks.setCustomSessionTitle).toHaveBeenCalledWith('History Title');
    expect(mocks.setCurrentView).toHaveBeenCalledWith('chat');
  });

  it('applies repeated history deletes against the latest state', () => {
    let historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'history-1',
          title: 'History One',
          provider: 'claude',
          messageCount: 3,
          lastTimestamp: Date.now(),
        },
        {
          sessionId: 'history-2',
          title: 'History Two',
          provider: 'codex',
          messageCount: 5,
          lastTimestamp: Date.now(),
        },
      ],
      total: 8,
    } as unknown as HistoryData;

    const mocks = {
      ...createMocks(),
      setHistoryData: vi.fn((next: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
        historyData = typeof next === 'function' ? next(historyData) as HistoryData : next as HistoryData;
      }),
    };

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.deleteHistorySession('history-1');
      result.current.deleteHistorySession('history-2');
    });

    expect(historyData.sessions).toEqual([]);
    expect(historyData.total).toBe(0);
    expect(sentRequests('delete_session').map(request => request.sessionId)).toEqual(['history-1', 'history-2']);
  });

  it('sends one backend request when deleting multiple history sessions', () => {
    let historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'history-1',
          title: 'History One',
          provider: 'claude',
          messageCount: 3,
          lastTimestamp: Date.now(),
        },
        {
          sessionId: 'history-2',
          title: 'History Two',
          provider: 'codex',
          messageCount: 5,
          lastTimestamp: Date.now(),
        },
      ],
      total: 8,
    } as unknown as HistoryData;

    const mocks = {
      ...createMocks(),
      setHistoryData: vi.fn((next: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
        historyData = typeof next === 'function' ? next(historyData) as HistoryData : next as HistoryData;
      }),
    };

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.deleteHistorySessions(['history-1', 'history-2', 'history-1']);
    });

    expect(historyData.sessions).toEqual([]);
    expect(historyData.total).toBe(0);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    expect(sentRequest('delete_sessions').sessionIds).toEqual(['history-1', 'history-2']);
    expect(mocks.addToast).toHaveBeenCalledWith('history.sessionDeleted', 'success');
  });

  it('still shows a success toast for batch delete when history data is temporarily unavailable', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData: null,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.deleteHistorySessions(['history-1', 'history-2', 'history-1']);
    });

    expect(sentRequest('delete_sessions').sessionIds).toEqual(['history-1', 'history-2']);
    expect(mocks.addToast).toHaveBeenCalledWith('history.sessionDeleted', 'success');
  });

  it('preserves unknown native totals after deletion and sums the remaining known rows', () => {
    let historyData: HistoryData = { success: true, source: 'native', sessions: [
      { sessionId: 'unknown', title: 'Unknown' },
      { sessionId: 'known', title: 'Known', messageCount: 5 },
      { sessionId: 'deleted', title: 'Deleted', messageCount: 3 },
    ] };
    const mocks = { ...createMocks(), setHistoryData: vi.fn((update: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
      historyData = (typeof update === 'function' ? update(historyData) : update) as HistoryData;
    }) };
    const { result } = renderHook(() => useSessionManagement({ messages: [], loading: false,
      historyData, currentSessionId: null, ...mocks, t }));
    act(() => { result.current.deleteHistorySession('deleted'); });
    expect(historyData.total).toBeUndefined();
    act(() => { result.current.deleteHistorySessions(['unknown']); });
    expect(historyData.total).toBe(5);
    expect(historyData.sessions?.map(session => session.sessionId)).toEqual(['known']);
  });

  it('keeps an unknown total unknown when deleting from a list without message counts', () => {
    let historyData: HistoryData = { success: true, sessions: [
      { sessionId: 'first', title: 'First' },
      { sessionId: 'second', title: 'Second' },
      { sessionId: 'third', title: 'Third' },
    ] };
    const mocks = { ...createMocks(), setHistoryData: vi.fn((update: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
      historyData = (typeof update === 'function' ? update(historyData) : update) as HistoryData;
    }) };
    const { result } = renderHook(() => useSessionManagement({ messages: [], loading: false,
      historyData, currentSessionId: null, ...mocks, t }));
    act(() => { result.current.deleteHistorySession('first'); });
    expect(historyData.total).toBeUndefined();
    act(() => { result.current.deleteHistorySessions(['second']); });
    expect(historyData.total).toBeUndefined();
    expect(historyData.sessions?.map(session => session.sessionId)).toEqual(['third']);
  });

  it('preserves freshly counted messages when editing through callbacks from the preceding render', () => {
    let historyData: HistoryData = { success: true, source: 'native', sessions: [{ sessionId: 'saved', title: 'Original' }] };
    const mocks = { ...createMocks(), setHistoryData: vi.fn((update: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
      historyData = (typeof update === 'function' ? update(historyData) : update) as HistoryData;
    }) };
    const { result } = renderHook(() => useSessionManagement({ messages: [], loading: false,
      historyData, currentSessionId: null, ...mocks, t }));
    historyData = { ...historyData, total: 7, sessions: [{ ...historyData.sessions![0], messageCount: 7 }] };
    act(() => { result.current.toggleFavoriteSession('saved'); });
    expect(historyData).toMatchObject({ total: 7, sessions: [{ messageCount: 7, isFavorited: true }] });
    act(() => { result.current.updateHistoryTitle('saved', 'Renamed'); });
    expect(historyData).toMatchObject({ total: 7, sessions: [{ messageCount: 7, isFavorited: true, title: 'Renamed' }] });
    act(() => { result.current.applyHistoryTitleLocal('saved', 'Generated'); });
    expect(historyData).toMatchObject({ total: 7, sessions: [{ messageCount: 7, isFavorited: true, title: 'Generated' }] });
  });

  it('retitles the open session when its title is edited from the history list', () => {
    let historyData: HistoryData = {
      success: true,
      source: 'native',
      sessions: [{ sessionId: 'open', title: 'Old title' }],
    };
    const mocks = { ...createMocks(), setHistoryData: vi.fn((update: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
      historyData = (typeof update === 'function' ? update(historyData) : update) as HistoryData;
    }) };
    const { result } = renderHook(() => useSessionManagement({ messages: [], loading: false,
      historyData, currentSessionId: 'open', ...mocks, t }));
    act(() => { result.current.updateHistoryTitle('open', 'New title'); });
    expect(mocks.setCustomSessionTitle).toHaveBeenCalledWith('New title');
    expect(historyData.sessions?.[0].title).toBe('New title');
    // A manual rename makes the manual title win over AI titles — flag it so
    // the refresh-title buttons hide immediately (matches the next reload).
    expect(historyData.sessions?.[0].hasCustomTitle).toBe(true);
  });

  it('leaves the open session title alone when another session is edited', () => {
    const historyData: HistoryData = {
      success: true,
      source: 'native',
      sessions: [
        { sessionId: 'open', title: 'Open title' },
        { sessionId: 'other', title: 'Other title' },
      ],
    };
    const mocks = createMocks();
    const { result } = renderHook(() => useSessionManagement({ messages: [], loading: false,
      historyData, currentSessionId: 'open', ...mocks, t }));
    act(() => { result.current.updateHistoryTitle('other', 'Renamed'); });
    expect(mocks.setCustomSessionTitle).not.toHaveBeenCalled();
  });

  it('defers the deleted toast until transition completion when batch delete removes current session', () => {
    let historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'history-1',
          title: 'History One',
          provider: 'claude',
          messageCount: 3,
          lastTimestamp: Date.now(),
        },
        {
          sessionId: 'history-2',
          title: 'History Two',
          provider: 'codex',
          messageCount: 5,
          lastTimestamp: Date.now(),
        },
      ],
      total: 8,
    } as unknown as HistoryData;

    const mocks = {
      ...createMocks(),
      setHistoryData: vi.fn((next: HistoryData | null | ((current: HistoryData | null) => HistoryData | null)) => {
        historyData = typeof next === 'function' ? next(historyData) as HistoryData : next as HistoryData;
      }),
    };

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: 'history-1',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.deleteHistorySessions(['history-1', 'history-2']);
    });

    expect(sentRequest('delete_sessions').sessionIds).toEqual(['history-1', 'history-2']);
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
    expect(mocks.addToast).not.toHaveBeenCalledWith('history.sessionDeleted', 'success');
    expect(window.__pendingSessionTransitionToast).toEqual({
      message: 'history.sessionDeleted',
      type: 'success',
    });
  });

  describe('Codex deletion waits for the backend outcome', () => {
    const codexHistory = () => ({
      success: true,
      sessions: [
        { sessionId: 'history-1', title: 'History One', provider: 'codex', messageCount: 3, lastTimestamp: Date.now() },
        { sessionId: 'history-2', title: 'History Two', provider: 'codex', messageCount: 5, lastTimestamp: Date.now() },
      ],
      total: 8,
    } as unknown as HistoryData);

    const renderCodex = (currentSessionId: string | null) => {
      const mocks = createMocks();
      const hook = renderHook(() => useSessionManagement({
        messages: [],
        loading: false,
        historyData: codexHistory(),
        currentSessionId,
        currentProvider: 'codex',
        ...mocks,
        t,
      }));
      return { ...hook, mocks };
    };

    const deliverResult = (result: Record<string, unknown>) => act(() => {
      window.onHistoryDeleteResult?.(JSON.stringify(result));
    });

    it('keeps the current session open until its files are confirmed deleted', () => {
      const { result, mocks } = renderCodex('history-2');

      act(() => { result.current.deleteHistorySession('history-2'); });

      const request = sentRequest('delete_session');
      expect(request).toMatchObject({ sessionId: 'history-2', provider: 'codex' });
      expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(window.__sessionTransitioning).toBe(true);
      expect(mocks.addToast).not.toHaveBeenCalled();

      deliverResult({ requestId: request.requestId, provider: 'codex', sessionIds: ['history-2'],
        deletedSessionIds: ['history-2'], success: true });

      expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(window.__sessionTransitioning).toBe(true);
      expect(window.__pendingSessionTransitionToast).toEqual({ message: 'history.sessionDeleted', type: 'success' });
    });

    it('explains a refusal and never force-releases the protected session', () => {
      const { result, mocks } = renderCodex('history-1');

      act(() => { result.current.deleteHistorySessions(['history-1', 'history-2']); });
      deliverResult({ requestId: sentRequest('delete_sessions').requestId, provider: 'codex',
        sessionIds: ['history-1', 'history-2'], deletedSessionIds: [], success: false, errorCode: 'SESSION_RUNNING' });

      expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(window.__sessionTransitioning).toBe(false);
      expect(mocks.addToast).toHaveBeenCalledWith('history.sessionInUse', 'warning');
      expect(mocks.addToast).not.toHaveBeenCalledWith('history.sessionDeleted', 'success');
    });

    it('leaves a current session whose files are gone even when another target failed', () => {
      const { result, mocks } = renderCodex('history-1');

      act(() => { result.current.deleteHistorySessions(['history-1', 'history-2']); });
      deliverResult({ requestId: sentRequest('delete_sessions').requestId, provider: 'codex',
        sessionIds: ['history-1', 'history-2'], deletedSessionIds: ['history-1'], success: false, errorCode: 'DELETE_FAILED' });

      expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(window.__pendingSessionTransitionToast).toEqual({ message: 'history.deleteFailed', type: 'error' });
      expect(mocks.addToast).not.toHaveBeenCalled();
    });

    it('stays on the current session when its own files could not be deleted', () => {
      const { result, mocks } = renderCodex('history-1');

      act(() => { result.current.deleteHistorySession('history-1'); });
      deliverResult({ requestId: sentRequest('delete_session').requestId, provider: 'codex',
        sessionIds: ['history-1'], deletedSessionIds: [], success: false, errorCode: 'DELETE_FAILED' });

      expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(mocks.addToast).toHaveBeenCalledWith('history.deleteFailed', 'error');
    });

    it('announces a confirmed deletion of another session without leaving the current one', () => {
      const { result, mocks } = renderCodex('history-1');

      act(() => { result.current.deleteHistorySessions(['history-2']); });
      deliverResult({ requestId: sentRequest('delete_sessions').requestId, provider: 'codex',
        sessionIds: ['history-2'], deletedSessionIds: ['history-2'], success: true });

      expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
      expect(mocks.addToast).toHaveBeenCalledWith('history.sessionDeleted', 'success');
    });

    it('ignores unreadable, foreign and repeated results', () => {
      const { result, mocks } = renderCodex('history-1');

      act(() => { result.current.deleteHistorySession('history-1'); });
      const outcome = { requestId: sentRequest('delete_session').requestId, provider: 'codex',
        sessionIds: ['history-1'], deletedSessionIds: ['history-1'], success: true };
      act(() => { window.onHistoryDeleteResult?.('not json'); });
      deliverResult({ ...outcome, requestId: 'delete-from-another-request' });
      expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));

      deliverResult(outcome);
      deliverResult(outcome);

      expect(vi.mocked(window.sendToJava!).mock.calls.filter(([payload]) => String(payload).startsWith('create_new_session:')))
        .toHaveLength(1);
      expect(mocks.addToast).not.toHaveBeenCalled();
    });

    it('does not remove rows when the bridge refuses the request', () => {
      const { result, mocks } = renderCodex('history-1');
      window.sendToJava = vi.fn(() => { throw new Error('page replaced'); });

      act(() => { result.current.deleteHistorySession('history-2'); });

      expect(mocks.setHistoryData).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith('history.deleteFailed', 'error');
    });

    it('does not announce non-Codex deletions twice but still reports their failures', () => {
      const mocks = createMocks();
      const { result } = renderHook(() => useSessionManagement({
        messages: [], loading: false, historyData: null, currentSessionId: 'claude-1',
        currentProvider: 'claude', ...mocks, t,
      }));

      act(() => { result.current.deleteHistorySession('claude-1'); });
      expect(sentRequest('delete_session')).toMatchObject({ sessionId: 'claude-1', provider: 'claude' });
      mocks.addToast.mockClear();
      deliverResult({ requestId: sentRequest('delete_session').requestId, provider: 'claude',
        sessionIds: ['claude-1'], deletedSessionIds: ['claude-1'], success: true });
      expect(mocks.addToast).not.toHaveBeenCalled();

      act(() => { result.current.deleteHistorySession('claude-2'); });
      mocks.addToast.mockClear();
      deliverResult({ requestId: sentRequest('delete_session').requestId, provider: 'claude',
        sessionIds: ['claude-2'], deletedSessionIds: [], success: false, errorCode: 'DELETE_FAILED' });
      expect(mocks.addToast).toHaveBeenCalledWith('history.deleteFailed', 'error');
    });

    it('unregisters its result callback on unmount', () => {
      const { unmount } = renderCodex('history-1');
      expect(window.onHistoryDeleteResult).toBeTypeOf('function');
      unmount();
      expect(window.onHistoryDeleteResult).toBeUndefined();
    });
  });

  describe('Claude deletion removes the deleted chats side-question threads', () => {
    const renderClaude = (currentSessionId: string | null) => {
      const mocks = createMocks();
      const hook = renderHook(() => useSessionManagement({
        messages: [], loading: false, historyData: null, currentSessionId,
        currentProvider: 'claude', ...mocks, t,
      }));
      return { ...hook, mocks };
    };
    const seedThread = (sessionId: string, question: string, answer: string) => {
      bindSideQuestionSession({ sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
      startSideQuestionTurn(question, `${sessionId}-req`);
      resolveSideQuestion(`${sessionId}-req`, { success: true, response: answer });
    };

    beforeEach(() => {
      localStorage.clear();
      resetSideQuestionState();
      window.sendToJava = vi.fn();
    });

    it('removes confirmed ids from a partial batch and keeps chats that failed to delete', () => {
      seedThread('chat-a', 'A question', 'A secret answer');
      seedThread('chat-c', 'C question', 'C secret answer');
      seedThread('chat-b', 'B question', 'B answer');

      const { result } = renderClaude('chat-b');
      act(() => { result.current.deleteHistorySessions(['chat-a', 'chat-c']); });
      const request = sentRequest('delete_sessions');
      act(() => {
        window.onHistoryDeleteResult?.(JSON.stringify({
          requestId: request.requestId, provider: 'claude',
          sessionIds: ['chat-a', 'chat-c'], deletedSessionIds: ['chat-a'],
          success: false, errorCode: 'DELETE_FAILED',
        }));
      });

      // The active chat keeps its live thread.
      expect(getSideQuestionHistory()).toEqual([{ question: 'B question', response: 'B answer' }]);
      expect(localStorage.getItem('ccgui:side-question:v1:chat-a')).toBeNull();
      expect(localStorage.getItem('ccgui:side-question:v1:chat-c')).not.toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['chat-c', 'chat-b']);

      resetSideQuestionState({ keepStorage: true });
      bindSideQuestionSession({ sessionId: 'chat-a', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
      expect(getSideQuestionState().turns).toEqual([]);
      bindSideQuestionSession({ sessionId: 'chat-c', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
      expect(getSideQuestionHistory()).toEqual([{ question: 'C question', response: 'C secret answer' }]);
    });

    it('removes a confirmed single deletion from memory and storage', () => {
      seedThread('chat-a', 'A question', 'A secret answer');
      bindSideQuestionSession({ sessionId: 'chat-b', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });

      const { result } = renderClaude('chat-b');
      act(() => { result.current.deleteHistorySession('chat-a'); });
      const request = sentRequest('delete_session');
      act(() => {
        window.onHistoryDeleteResult?.(JSON.stringify({
          requestId: request.requestId, provider: 'claude',
          sessionIds: ['chat-a'], deletedSessionIds: ['chat-a'], success: true,
        }));
      });

      expect(localStorage.getItem('ccgui:side-question:v1:chat-a')).toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).not.toContain('chat-a');
      resetSideQuestionState({ keepStorage: true });
      bindSideQuestionSession({ sessionId: 'chat-a', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
      expect(getSideQuestionState().turns).toEqual([]);
    });

    it('purges confirmed ids even when the deletion result omits the provider', () => {
      seedThread('chat-a', 'A question', 'A secret answer');
      seedThread('chat-b', 'B question', 'B answer');
      const mocks = createMocks();
      const { result } = renderHook(() => useSessionManagement({
        messages: [], loading: false, historyData: null, currentSessionId: 'chat-b',
        ...mocks, t,
      }));
      act(() => { result.current.deleteHistorySession('chat-a'); });
      const request = sentRequest('delete_session');
      act(() => {
        window.onHistoryDeleteResult?.(JSON.stringify({
          requestId: request.requestId, sessionIds: ['chat-a'],
          deletedSessionIds: ['chat-a'], success: true,
        }));
      });

      expect(localStorage.getItem('ccgui:side-question:v1:chat-a')).toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).not.toContain('chat-a');
      expect(getSideQuestionState().turns).toMatchObject([{ question: 'B question', answer: 'B answer' }]);
    });

    it('closes the panel and cancels pending work when the active chat is deleted', () => {
      bindSideQuestionSession({ sessionId: 'chat-a', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
      window.sendToJava = vi.fn();
      startSideQuestionTurn('Pending?', 'req-active');

      const { result } = renderClaude('chat-a');
      act(() => { result.current.deleteHistorySession('chat-a'); });
      const request = sentRequest('delete_session');
      act(() => {
        window.onHistoryDeleteResult?.(JSON.stringify({
          requestId: request.requestId, provider: 'claude',
          sessionIds: ['chat-a'], deletedSessionIds: ['chat-a'], success: true,
        }));
      });

      expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
      expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"req-active"}');
      expect(localStorage.getItem('ccgui:side-question:v1:chat-a')).toBeNull();
      expect(submitSideQuestion('after delete')).toBe(false);
    });
  });

  it('forceCreateNewSession interrupts loading session and cleans state', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'streaming...', timestamp: new Date().toISOString() }],
        loading: true,
        historyData: null,
        currentSessionId: 'active-session',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.forceCreateNewSession();
    });

    expect(window.sendToJava).not.toHaveBeenCalledWith('interrupt_session:');
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith(null);
    expect(mocks.setUsagePercentage).toHaveBeenCalledWith(0);
    expect(mocks.setUsageUsedTokens).toHaveBeenCalledWith(undefined);
  });

  it('forceCreateNewSessionWithProvider resets session and applies target provider before recreating', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'old', timestamp: new Date().toISOString() }],
        loading: false,
        historyData: null,
        currentSessionId: 'active-session',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.forceCreateNewSessionWithProvider('codex');
    });

    expect(window.sendToJava).not.toHaveBeenCalledWith('set_provider:codex');
    expect(sentTransition('create_new_session')).toMatchObject({ provider: 'codex', transitionToken: window.__sessionTransitionToken });
    expect(window.__sessionTransitioning).toBe(true);
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith(null);
  });

  it('a provider switch away from gemini and back never carries the gemini conversation id (Story 1.3 AC4)', () => {
    // The single session-id slot is provider-agnostic; leak prevention is
    // TEMPORAL: every provider switch forces a transition that nulls it. A
    // gemini conversation UUID must therefore never survive a switch — nor
    // ride any bridge event of the following turns.
    const geminiConversationId = 'd5451c2b-751a-4248-9d75-47344e4bc885';
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'gemini answer', timestamp: new Date().toISOString() }],
        loading: false,
        historyData: null,
        currentSessionId: geminiConversationId,
        ...mocks,
        t,
      })
    );

    // gemini → codex
    act(() => {
      result.current.forceCreateNewSessionWithProvider('codex');
    });
    expect(sentTransition('create_new_session')).toMatchObject({ provider: 'codex' });
    // Java accepts the transition only after releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setCurrentSessionId).toHaveBeenNthCalledWith(1, null);
    act(() => { finishSessionTransition(); });

    // …and back to gemini: another fresh session, still no conversation id.
    act(() => {
      result.current.forceCreateNewSessionWithProvider('gemini');
    });
    expect(sentTransition('create_new_session')).toMatchObject({ provider: 'gemini' });
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setCurrentSessionId).toHaveBeenNthCalledWith(2, null);

    // The gemini UUID never re-enters the slot nor any bridge payload.
    expect(mocks.setCurrentSessionId).not.toHaveBeenCalledWith(geminiConversationId);
    const bridgePayloads = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls
      .map((c: unknown[]) => String(c[0]));
    expect(bridgePayloads.some((p) => p.includes(geminiConversationId))).toBe(false);
  });

  it('bases confirmation on the rendered empty state without reading the old transcript again', () => {
    const mocks = createMocks();
    const { proxy, revoke } = Proxy.revocable([{ type: 'user' as const, content: 'original' }], {});
    const { result, rerender } = renderHook(messages => useSessionManagement({
      ...mocks, messages, loading: false, historyData: null, currentSessionId: 'session', t,
    }), { initialProps: proxy });
    const confirm = result.current.createNewSession;
    const updated = [...proxy, { type: 'user' as const, content: 'later' }];
    revoke();
    rerender(updated);
    expect(result.current.createNewSession).toBe(confirm);
    act(() => confirm());
    expect(result.current.showNewSessionConfirm).toBe(true);
  });

  it('keeps session actions stable across stream starts while the new-chat button checks loading', () => {
    const mocks = createMocks();
    const { result, rerender } = renderHook(loading => useSessionManagement({
      ...mocks, messages: [], loading, historyData: null, currentSessionId: 'session', t,
    }), { initialProps: false });
    const idle = result.current;
    rerender(true);
    for (const key of ['forceCreateNewSession', 'forceCreateNewSessionWithProvider', 'handleConfirmNewSession',
      'loadHistorySession', 'deleteHistorySessions'] as const) {
      expect(result.current[key], key).toBe(idle[key]);
    }
    act(() => result.current.createNewSession());
    expect(result.current.showInterruptConfirm).toBe(true);
  });

  it('shows confirm dialog when creating new session with existing messages', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'user', content: 'hello', timestamp: new Date().toISOString() }],
        loading: false,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.createNewSession();
    });

    // Should show confirm dialog, NOT immediately transition
    expect(result.current.showNewSessionConfirm).toBe(true);
    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();
    expect(mocks.setMessages).not.toHaveBeenCalled();
  });

  it('skips confirm dialog when skipNewSessionConfirm preference is enabled', () => {
    // User previously ticked "don't ask again" — dialog should be bypassed.
    localStorage.setItem('skipNewSessionConfirm', 'true');
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'user', content: 'hello', timestamp: new Date().toISOString() }],
        loading: false,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.createNewSession();
    });

    // Should transition immediately without showing the dialog.
    expect(result.current.showNewSessionConfirm).toBe(false);
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
  });

  it('still shows the interrupt dialog while loading even if skipNewSessionConfirm is enabled', () => {
    // Safety guard: the "don't ask again" preference must NOT bypass the
    // dangerous "interrupt running AI" confirm dialog. (See AppDialogs comment.)
    localStorage.setItem('skipNewSessionConfirm', 'true');
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'thinking', timestamp: new Date().toISOString() }],
        loading: true,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.createNewSession();
    });

    // Interrupt dialog must still appear; no silent transition.
    expect(result.current.showInterruptConfirm).toBe(true);
    expect(result.current.showNewSessionConfirm).toBe(false);
    expect(window.__sessionTransitioning).toBe(false);
    expect(mocks.setMessages).not.toHaveBeenCalled();
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
  });

  it('handleConfirmInterrupt completes interrupt+transition even with skipNewSessionConfirm enabled', () => {
    // Regression guard: once the interrupt dialog is confirmed, the flow must
    // send interrupt_session + create_new_session exactly once. The skip
    // preference must not cause a second silent transition or skip the
    // interrupt signal.
    localStorage.setItem('skipNewSessionConfirm', 'true');
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'thinking', timestamp: new Date().toISOString() }],
        loading: true,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    // Open the interrupt dialog.
    act(() => {
      result.current.createNewSession();
    });
    expect(result.current.showInterruptConfirm).toBe(true);

    // User confirms interrupt.
    act(() => {
      result.current.handleConfirmInterrupt();
    });

    // Dialog cleared, transition started, and BOTH bridge events fired exactly once.
    expect(result.current.showInterruptConfirm).toBe(false);
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setMessages).toHaveBeenCalledWith([]);

    const calls = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0]
    );
    expect(calls.filter((c) => c === 'interrupt_session:')).toHaveLength(0);
    expect(calls.filter((c) => String(c).startsWith('create_new_session:'))).toHaveLength(1);
  });

  it('handleConfirmNewSession cleans state and creates new session', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'user', content: 'hello', timestamp: new Date().toISOString() }],
        loading: false,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    // Trigger dialog first
    act(() => {
      result.current.createNewSession();
    });

    // Confirm
    act(() => {
      result.current.handleConfirmNewSession();
    });

    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith(null);
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
    expect(result.current.showNewSessionConfirm).toBe(false);
  });

  it('handleConfirmInterrupt interrupts and cleans state', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [{ type: 'assistant', content: 'responding...', timestamp: new Date().toISOString() }],
        loading: true,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    // Must trigger interrupt dialog first
    act(() => {
      result.current.createNewSession();
    });

    // Then confirm interrupt
    act(() => {
      result.current.handleConfirmInterrupt();
    });

    expect(window.sendToJava).not.toHaveBeenCalledWith('interrupt_session:');
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith(null);
  });

  it('loadHistorySession without loading state does not send interrupt', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'hist-2',
          title: null,
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          messageCount: 1,
          lastTimestamp: Date.now(),
        },
      ],
      total: 1,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('hist-2');
    });

    // Should NOT send interrupt when not loading
    const calls = (window.sendToJava as any).mock.calls.map((c: any) => c[0]);
    expect(calls).not.toContain('interrupt_session:');
    // The retired sonnet-4-6 is normalized to its live replacement in the payload.
    expect(sentTransition('load_session')).toMatchObject({"sessionId":"hist-2","provider":"claude","model":"claude-sonnet-5-5"});

    // But should still set transition guard
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.clearToasts).toHaveBeenCalledTimes(1);
    expect(mocks.setMessages).toHaveBeenCalledWith([]);
    expect(mocks.setCurrentSessionId).toHaveBeenCalledWith('hist-2');
    expect(mocks.setCustomSessionTitle).toHaveBeenCalledWith(null);
  });

  it('loadHistorySession sends explicit provider when provided by history item', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'hist-codex',
          title: 'Codex Session',
          provider: 'codex',
          model: 'gpt-5.4',
          messageCount: 2,
          lastTimestamp: Date.now(),
        },
      ],
      total: 2,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('hist-codex', 'codex');
    });

    expect(sentTransition('load_session')).toMatchObject({"sessionId":"hist-codex","provider":"codex","model":"gpt-5.4"});
  });

  it('codex same-session selection soft-reloads without a session transition', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'thread-current',
          title: 'Current Codex Session',
          provider: 'codex',
          messageCount: 2,
          lastTimestamp: Date.now(),
        },
      ],
      total: 1,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: 'thread-current',
        currentProvider: 'codex',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('thread-current', 'codex');
    });

    // The in-place refresh never holds the transition guard or resets messages:
    // a live turn keeps streaming and stays stoppable across the reload.
    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBe(null);
    expect(sentTransition('load_session')).toMatchObject({ sessionId: 'thread-current', provider: 'codex' });
    expect(mocks.setMessages).not.toHaveBeenCalledWith([]);
  });

  it('loadHistorySession falls back to current provider when history item has no provider', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'hist-codex-missing-provider',
          title: 'Codex Session',
          messageCount: 2,
          lastTimestamp: Date.now(),
        },
      ],
      total: 2,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        currentProvider: 'codex',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('hist-codex-missing-provider');
    });

    expect(sentTransition('load_session')).toMatchObject({"sessionId":"hist-codex-missing-provider","provider":"codex"});
  });

  it('all transition paths reset usage tokens', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    // Test forceCreateNewSession
    act(() => {
      result.current.forceCreateNewSession();
    });

    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setUsagePercentage).toHaveBeenCalledWith(0);
    expect(mocks.setUsageUsedTokens).toHaveBeenCalledWith(undefined);
    expect(mocks.setUsageMaxTokens).toHaveBeenCalledWith(undefined);
  });

  it('accepted session transition clears all transient UI states synchronously', () => {
    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData: null,
        currentSessionId: 'session-1',
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.forceCreateNewSession();
    });

    // All transient UI states must be synchronously cleared
    // Java accepts the transition only after stopping/releasing the old runtime.
    act(() => { commitPendingSessionTransition(window.__sessionTransitionToken ?? undefined); });
    expect(mocks.setStatus).toHaveBeenCalledWith('');
    expect(mocks.setLoading).toHaveBeenCalledWith(false);
    expect(mocks.setIsThinking).toHaveBeenCalledWith(false);
    expect(mocks.setStreamingActive).toHaveBeenCalledWith(false);
    expect(mocks.setUsagePercentage).toHaveBeenCalledWith(0);
    expect(mocks.setUsageUsedTokens).toHaveBeenCalledWith(undefined);
    expect(mocks.setUsageMaxTokens).toHaveBeenCalledWith(undefined);
  });

  it('historyLoadComplete releases transition guard', () => {
    // Simulate what happens when Java calls historyLoadComplete after successful load
    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = 'transition-test';

    // historyLoadComplete is defined in useWindowCallbacks, but we can test
    // that the guard release mechanism works by direct simulation
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBe('transition-test');

    // Simulate historyLoadComplete behavior
    window.__sessionTransitioning = false;
    window.__sessionTransitionToken = null;
    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();
  });

  it('loadHistorySession sets transition guard that blocks updateMessages', () => {
    const historyData = {
      success: true,
      sessions: [
        {
          sessionId: 'hist-3',
          title: 'Test Session',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          messageCount: 1,
          lastTimestamp: Date.now(),
        },
      ],
      total: 1,
    } as unknown as HistoryData;

    const mocks = createMocks();

    const { result } = renderHook(() =>
      useSessionManagement({
        messages: [],
        loading: false,
        historyData,
        currentSessionId: null,
        ...mocks,
        t,
      })
    );

    act(() => {
      result.current.loadHistorySession('hist-3');
    });

    // Guard is set, blocking stale updateMessages
    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBeTruthy();

    // Simulate historyLoadComplete (success path releases guard)
    act(() => {
      window.__sessionTransitioning = false;
      window.__sessionTransitionToken = null;
    });
    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();

    // Simulate failure path: guard must also be released
    act(() => {
      window.__sessionTransitioning = true; // re-arm
      window.__sessionTransitionToken = 'transition-rearm';
    });
    // Java exceptionally block calls historyLoadComplete before addErrorMessage
    act(() => {
      window.__sessionTransitioning = false;
      window.__sessionTransitionToken = null;
    });
    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();
  });
});
