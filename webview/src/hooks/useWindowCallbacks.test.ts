import { createElement, useState } from 'react';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { useWindowCallbacks } from './useWindowCallbacks.js';
import type { UseWindowCallbacksOptions } from './useWindowCallbacks.js';
import { useStreamingMessages } from './useStreamingMessages.js';
import type { ClaudeContentOrResultBlock, ClaudeMessage, CodexHistoryPageInfo } from '../types/index.js';
import { finishSessionTransition, prepareSessionTransition } from '../utils/sessionTransitionState';
import { clearPendingStreamStart, markPendingStreamStart } from '../utils/streamLifecycle';
import { forceWebviewRepaint } from '../utils/forceWebviewRepaint.js';
import { CODEX_SUBAGENT_STATUS_SETTLED_EVENT, trackCodexStatusRequest, trackCodexSubagentTasks } from '../utils/codexStatusRequestTracker';
import type { SubagentHistoryResponse } from '../types/subagent';
import { getBackgroundSnapshot, resetBackgroundTasks } from '../utils/backgroundTasks';

// Mock the repaint util so we can assert the session-transition path triggers it
// without touching the real DOM (there is no #app element under jsdom).
vi.mock('../utils/forceWebviewRepaint.js', () => ({
  forceWebviewRepaint: vi.fn((_reason?: string, onRepaint?: () => void) => onRepaint?.()),
}));

/**
 * Integration tests for useWindowCallbacks — verifies the real window callback
 * chain (historyLoadComplete, addErrorMessage, updateMessages guard, clearMessages,
 * setSessionId) rather than simulating state bits.
 */
describe('useWindowCallbacks integration', () => {
  const t = ((key: string) => key) as any;

  /** Build the full options object with vi.fn() stubs for every field. */
  const createOptions = (overrides?: Partial<UseWindowCallbacksOptions>): UseWindowCallbacksOptions => ({
    t,
    addToast: vi.fn(),
    clearToasts: vi.fn(),

    // State setters
    setMessages: vi.fn(),
    setStatus: vi.fn(),
    setLoading: vi.fn(),
    setLoadingStartTime: vi.fn(),
    setIsThinking: vi.fn(),
    setExpandedThinking: vi.fn(),
    setStreamingActive: vi.fn(),
    setHistoryData: vi.fn(),
    setCurrentSessionId: vi.fn(),
    setCustomSessionTitle: vi.fn(),
    setRestoredSessionTitle: vi.fn(),
    setUsagePercentage: vi.fn(),
    setUsageUsedTokens: vi.fn(),
    setUsageMaxTokens: vi.fn(),
    setSubagentHistories: vi.fn(),
    setPermissionMode: vi.fn(),
    setCurrentProvider: vi.fn(),
    setClaudePermissionMode: vi.fn(),
    setCodexPermissionMode: vi.fn(),
    setSelectedClaudeModel: vi.fn(),
    setSelectedCodexModel: vi.fn(),
    setSelectedGeminiModel: vi.fn(),
    setLongContextEnabled: vi.fn(),
    setReasoningEffort: vi.fn(),
    setClaudeUltracode: vi.fn(),
    setCodexFastMode: vi.fn(),
    setProviderConfigVersion: vi.fn(),
    setActiveProviderConfig: vi.fn(),
    setClaudeSettingsAlwaysThinkingEnabled: vi.fn(),
    setStreamingEnabledSetting: vi.fn(),
    setSendShortcut: vi.fn(),
    setAutoOpenFileEnabled: vi.fn(),
    setPermissionDialogTimeoutSeconds: vi.fn(),
    setStartupHistoryLoadState: vi.fn(),
    setSdkStatus: vi.fn(),
    setSdkStatusLoaded: vi.fn(),
    setSdkStatusError: vi.fn(),
    setIsRewinding: vi.fn(),
    setRewindDialogOpen: vi.fn(),
    setCurrentRewindRequest: vi.fn(),
    setContextInfo: vi.fn(),
    setSelectedAgent: vi.fn(),

    // Refs
    currentProviderRef: { current: 'claude' },
    messagesContainerRef: { current: null },
    isUserAtBottomRef: { current: true },
    userPausedRef: { current: false },
    suppressNextStatusToastRef: { current: false },
    streamingContentRef: { current: '' },
    streamingThinkingRef: { current: '' },
    isStreamingRef: { current: false },
    autoExpandedThinkingKeysRef: { current: new Set<string>() },
    streamingMessageIndexRef: { current: -1 },
    streamingTurnIdRef: { current: -1 },
    turnIdCounterRef: { current: 0 },
    lastContentUpdateRef: { current: 0 },
    contentUpdateTimeoutRef: { current: null } as { current: number | null },
    lastThinkingUpdateRef: { current: 0 },
    thinkingUpdateTimeoutRef: { current: null } as { current: number | null },

    // Functions
    findLastAssistantIndex: (msgs: ClaudeMessage[]) =>
      msgs.reduce((acc, m, i) => (m.type === 'assistant' ? i : acc), -1),
    extractRawBlocks: () => [],
    getOrCreateStreamingAssistantIndex: () => 0,
    patchAssistantForStreaming: (msg: ClaudeMessage) => msg,
    syncActiveProviderModelMapping: vi.fn(),
    openPermissionDialog: vi.fn(),
    openAskUserQuestionDialog: vi.fn(),
    openPlanApprovalDialog: vi.fn(),
    forceClosePermissionDialog: vi.fn(),
    forceCloseAskUserQuestionDialog: vi.fn(),
    forceClosePlanApprovalDialog: vi.fn(),
    openContextUsageDialog: vi.fn(),
    updateContextUsageData: vi.fn(),
    closeContextUsageDialog: vi.fn(),

    // B-011
    customSessionTitleRef: { current: null },
    currentSessionIdRef: { current: null },
    historyDataRef: { current: null },
    updateHistoryTitle: vi.fn(),
    applyHistoryTitleLocal: vi.fn(),
    setRegeneratingTitleSessionIds: vi.fn(),
    settleTitleRegeneration: vi.fn(),

    ...overrides,
  });

  beforeEach(() => {
    resetBackgroundTasks();
    window.__sessionTransitioning = false;
    window.__sessionTransitionToken = null;
    window.__deferredTransitionUpdateMessages = null;
    window.__minAcceptedUpdateSequence = 0;
    window.__prependedHistoryMessageCount = 0;
    window.__messageBaseIndex = 0;
    window.__pendingSessionTransitionToast = undefined;
    window.__deniedToolIds = new Set();
    window.sendToJava = vi.fn();
    window.updateDependencyStatus = undefined;
    delete (window as unknown as Record<string, unknown>)._appUpdateDependencyStatus;
    // The drain test inspects this slot; if a prior test (or earlier suite run)
    // leaked a value onto window we'd see a false-positive drain. Wipe it here
    // so each test starts from a clean pending state.
    delete (window as unknown as Record<string, unknown>).__pendingPermissionDialogTimeout;
    delete (window as unknown as Record<string, unknown>).__pendingDependencyStatus;
    delete window.__pendingBackendTabState;
    delete window.__pendingUsageUpdate;
    delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
    delete window.__lastAcceptedMessageCount;
    delete window.__pendingHistoryRefreshMessageCount;
    delete window.__pendingHistoryLoadComplete;
    delete window.__pendingStartupHistoryLoadState;
    delete window.__historySurfaceRefreshEpoch;
    vi.mocked(forceWebviewRepaint).mockClear();
    window.__dependencyStatusState = 'pending';
  });

  /** Stub timer globals to execute synchronously for streaming tests. */
  const stubSynchronousTimers = () => {
    vi.stubGlobal('setTimeout', (callback: () => void) => {
      callback();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    });
    vi.stubGlobal('clearTimeout', vi.fn());
  };

  it('applies Java recovery state without echoing provider or model bridge commands', () => {
    const currentProviderRef = { current: 'codex' };
    const opts = createOptions({ currentProviderRef });
    renderHook(() => useWindowCallbacks(opts));
    const bridgeCallsBeforeRestore = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls.length;

    act(() => {
      window.applyBackendTabState?.(JSON.stringify({
        provider: 'claude',
        model: 'claude-fable-5-1[1m]',
        permissionMode: 'default',
        reasoningEffort: 'high',
        claudeUltracode: true,
        codexFastMode: 'normal',
      }));
    });

    expect(currentProviderRef.current).toBe('claude');
    expect(opts.setCurrentProvider).toHaveBeenCalledWith('claude');
    expect(opts.setSelectedClaudeModel).toHaveBeenCalledWith('claude-fable-5-1');
    expect(opts.setLongContextEnabled).toHaveBeenCalledWith(true);
    expect(opts.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(opts.setClaudeUltracode).toHaveBeenCalledWith(true);
    expect(opts.setCodexFastMode).toHaveBeenCalledWith('normal');
    expect(window.__CCGUI_RECOVERY_STATE_APPLIED__).toBe(true);
    expect((window.sendToJava as ReturnType<typeof vi.fn>).mock.calls.length).toBe(bridgeCallsBeforeRestore);
  });

  it('accepts the newest startup history generation and drops stale updates', () => {
    let current: import('../types/startupHistory').StartupHistoryLoadState | null = null;
    const setStartupHistoryLoadState = vi.fn((update) => {
      current = typeof update === 'function' ? update(current) : update;
    });
    const opts = createOptions({
      currentSessionIdRef: { current: 'session-1' },
      setStartupHistoryLoadState: setStartupHistoryLoadState as never,
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateStartupHistoryLoadState?.(JSON.stringify({
        status: 'loading', sessionId: 'session-1', requestId: 'new',
        generation: 2, messageCount: 0, retryable: false,
      }));
      window.updateStartupHistoryLoadState?.(JSON.stringify({
        status: 'failed', sessionId: 'session-1', requestId: 'old',
        generation: 1, messageCount: 0, retryable: true,
      }));
    });

    expect(current).toEqual(expect.objectContaining({
      requestId: 'new',
      status: 'loading',
    }));
  });

  it('ignores startup history state from another session', () => {
    const opts = createOptions({ currentSessionIdRef: { current: 'session-current' } });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateStartupHistoryLoadState?.(JSON.stringify({
        status: 'loaded', sessionId: 'session-old', requestId: 'old',
        generation: 4, messageCount: 10, retryable: false,
      }));
    });

    expect(opts.setStartupHistoryLoadState).not.toHaveBeenCalled();
  });

  it('drains Java recovery state buffered before React callback registration', () => {
    window.__pendingBackendTabState = JSON.stringify({
      provider: 'codex',
      model: 'gpt-5.6-sol',
      permissionMode: 'default',
      codexFastMode: 'fast',
      reasoningEffort: 'ultra',
      claudeUltracode: false,
    });
    const opts = createOptions();

    renderHook(() => useWindowCallbacks(opts));

    expect(opts.setCurrentProvider).toHaveBeenCalledWith('codex');
    expect(opts.setSelectedCodexModel).toHaveBeenCalledWith('gpt-5.6-sol');
    expect(opts.setCodexFastMode).toHaveBeenCalledWith('fast');
    expect(opts.setReasoningEffort).toHaveBeenCalledWith('ultra');
    expect(opts.setClaudeUltracode).toHaveBeenCalledWith(false);
    expect(window.__pendingBackendTabState).toBeUndefined();
  });

  it('merges disjoint Codex status batches in either order and rejects an older poll of the same child', () => {
    const { result } = renderHook(() => {
      const [histories, setSubagentHistories] = useState<Record<string, SubagentHistoryResponse>>({});
      useWindowCallbacks(createOptions({ currentProviderRef: { current: 'codex' },
        currentSessionIdRef: { current: 'many-agents' }, setSubagentHistories }));
      return histories;
    });
    trackCodexSubagentTasks('many-agents', [{ id: 'child-a' }, { id: 'child-b' }]);
    trackCodexStatusRequest('many-agents:1', ['child-a']);
    trackCodexStatusRequest('many-agents:2', ['child-b']);
    const respond = (requestId: string, toolUseId: string, status: string) => {
      act(() => window.onSubagentStatusesLoaded?.(JSON.stringify({ sessionId: 'many-agents', provider: 'codex',
        requestId, statuses: [{ toolUseId, status }] })));
    };
    respond('many-agents:2', 'child-b', 'completed');
    respond('many-agents:1', 'child-a', 'completed');
    expect(result.current['child-a']?.status).toBe('completed');
    expect(result.current['child-b']?.status).toBe('completed');
    trackCodexStatusRequest('many-agents:3', ['child-a']);
    respond('many-agents:1', 'child-a', 'running');
    expect(result.current['child-a']?.status).toBe('completed');
  });

  it('acknowledges a failed native status batch even without any status snapshots', () => {
    renderHook(() => useWindowCallbacks(createOptions()));
    const settled = vi.fn();
    window.addEventListener(CODEX_SUBAGENT_STATUS_SETTLED_EVENT, settled);
    try {
      const payload = { sessionId: 'codex-session', provider: 'codex', requestId: 'request-1', error: 'Status read already running' };
      act(() => window.onSubagentStatusesLoaded?.(JSON.stringify(payload)));
      expect(settled).toHaveBeenCalledOnce();
      expect((settled.mock.calls[0][0] as CustomEvent).detail).toEqual(payload);
    } finally {
      window.removeEventListener(CODEX_SUBAGENT_STATUS_SETTLED_EVENT, settled);
    }
  });

  it('keeps native workflows after foreground completion and clears them on a real session switch', () => {
    const sessionRef = { current: 'workflow-session' as string | null };
    renderHook(() => useWindowCallbacks(createOptions({ currentSessionIdRef: sessionRef })));
    const notify = (session_id: string) => window.onTaskEvent?.(JSON.stringify({ type: 'system',
      subtype: 'background_tasks_changed', session_id,
      tasks: [{ task_id: 'workflow', task_type: 'local_workflow', description: 'Review sources' }] }));
    act(() => notify('workflow-session'));
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(1);
    act(() => { window.onStreamEnd?.(); window.setSessionId?.('workflow-session'); });
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(1);
    act(() => window.setSessionId?.('different-session'));
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(0);
    act(() => notify('workflow-session'));
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(0);
    act(() => notify('different-session'));
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(1);
    act(() => window.clearMessages?.());
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(0);
  });

  it('accepts a final empty Claude task snapshot while another provider is selected', () => {
    const providerRef = { current: 'claude' };
    renderHook(() => useWindowCallbacks(createOptions({ currentProviderRef: providerRef,
      currentSessionIdRef: { current: 'workflow-session' } })));
    const event = (tasks: unknown[]) => JSON.stringify({ type: 'system', subtype: 'background_tasks_changed',
      session_id: 'workflow-session', tasks });
    act(() => window.onTaskEvent?.(event([{ task_id: 'legacy-tool', task_type: 'legacy_task', description: 'Dev server' }])));
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(1);
    providerRef.current = 'codex';
    act(() => window.onTaskEvent?.(event([])));
    providerRef.current = 'claude';
    expect(getBackgroundSnapshot('claude').tasks).toHaveLength(0);
  });

  it('drains the latest usage update buffered before React callback registration', () => {
    window.__pendingUsageUpdate = JSON.stringify({
      percentage: 19,
      usedTokens: 49300,
      maxTokens: 258400,
    });
    const opts = createOptions();

    renderHook(() => useWindowCallbacks(opts));

    expect(opts.setUsagePercentage).toHaveBeenCalledWith(19);
    expect(opts.setUsageUsedTokens).toHaveBeenCalledWith(49300);
    expect(opts.setUsageMaxTokens).toHaveBeenCalledWith(258400);
    expect(window.__pendingUsageUpdate).toBeUndefined();
  });

  it('settles dependency status errors without reporting an SDK installation state', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateDependencyStatus?.(JSON.stringify({
        success: false,
        error: 'status unavailable',
      }));
    });

    expect(opts.setSdkStatus).not.toHaveBeenCalled();
    expect(opts.setSdkStatusLoaded).toHaveBeenCalledWith(false);
    expect(opts.setSdkStatusError).toHaveBeenCalledWith('status unavailable');
    expect(window.__dependencyStatusState).toBe('error');
  });

  it('clears a dependency status error after a valid response', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    const status = {
      'codex-sdk': { status: 'installed' },
    };

    act(() => {
      window.updateDependencyStatus?.(JSON.stringify(status));
    });

    expect(opts.setSdkStatus).toHaveBeenCalledWith(status);
    expect(opts.setSdkStatusLoaded).toHaveBeenCalledWith(true);
    expect(opts.setSdkStatusError).toHaveBeenCalledWith(null);
    expect(window.__dependencyStatusState).toBe('ready');
  });

  it('settles malformed dependency status payloads as errors', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateDependencyStatus?.('{invalid');
    });

    expect(opts.setSdkStatusLoaded).toHaveBeenCalledWith(false);
    expect(opts.setSdkStatusError).toHaveBeenCalledWith(expect.any(String));
    expect(window.__dependencyStatusState).toBe('error');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete window.__codexHistoryPageInfo;
  });

  /**
   * Builds opts whose setMessages mock actually runs the updater against a shared
   * messages buffer, so the production reducer logic is exercised end to end.
   * Shared by the "marks unresolved tool_use as interrupted" and Issue #1315 suites.
   */
  const createOptsWithMessages = (messages: ClaudeMessage[]) => {
    const buffer = { current: messages };
    const setMessages = vi.fn((value: ClaudeMessage[] | ((prev: ClaudeMessage[]) => ClaudeMessage[])) => {
      buffer.current = typeof value === 'function'
        ? (value as (prev: ClaudeMessage[]) => ClaudeMessage[])(buffer.current)
        : value;
    });
    const opts = createOptions({ setMessages: setMessages as never });
    return { opts, buffer };
  };

  describe('shorter snapshots after a local follow-up', () => {
    const scenarios = [1, 2, 3].flatMap(parts =>
      [false, true].flatMap(includesReply =>
        ['继续', 'different'].map(prompt => ({ parts, includesReply, prompt }))));

    it.each(scenarios)('preserves the send and its position ($parts parts, reply=$includesReply, "$prompt")',
      ({ parts, includesReply, prompt }) => {
        const { opts, buffer } = createOptsWithMessages([]);
        renderHook(() => useWindowCallbacks(opts));
        const start = { type: 'user', content: 'start' };
        const first = { type: 'user', content: '继续', raw: { uuid: 'first' } };
        const reply = { type: 'assistant', content: 'B' };
        const chunks = Array.from({ length: parts }, (_, i) => ({ type: 'assistant', content: `A${i}` }));
        act(() => {
          window.updateMessages!(JSON.stringify([start, ...chunks, first, reply]), 1);
          window.addUserMessage!(prompt);
        });
        const local = buffer.current.at(-1);
        const merged = { type: 'assistant', content: chunks.map(c => c.content).join('') };
        const history = [start, merged, first];
        const snapshot = includesReply ? [...history, reply] : history;
        for (const sequence of [2, 3]) {
          act(() => window.updateMessages!(JSON.stringify(snapshot), sequence));
          expect(buffer.current.map(m => m.content)).toEqual(['start', merged.content, '继续', 'B', prompt]);
          expect(buffer.current.at(-1)).toBe(local);
        }
        const confirmed = { type: 'user', content: prompt, raw: { uuid: 'second' } };
        act(() => window.updateMessages!(JSON.stringify([...history, reply, confirmed]), 4));
        expect(buffer.current.filter(m => m.type === 'user')).toEqual([start, first, confirmed]);
      });
  });

  // ===== historyLoadComplete releases transition guard =====

  it('historyLoadComplete releases __sessionTransitioning guard', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    // Simulate: beginSessionTransition sets guard
    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = 'transition-1';

    // Simulate: Java calls historyLoadComplete on success
    act(() => {
      window.historyLoadComplete!();
    });

    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();
  });

  it('older Codex page rendering does not release the session transition guard', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = 'newer-transition';

    act(() => {
      window.codexHistoryPageRenderComplete!();
    });

    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBe('newer-transition');
  });

  it('historyLoadComplete shows pending session transition toast', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__pendingSessionTransitionToast = {
      message: 'history.sessionDeleted',
      type: 'success',
    };

    act(() => {
      window.historyLoadComplete!();
    });

    expect(opts.addToast).toHaveBeenCalledWith('history.sessionDeleted', 'success');
    expect(window.__pendingSessionTransitionToast).toBeUndefined();
  });

  // ===== historyLoadComplete triggers full message re-render =====

  it('historyLoadComplete creates new object references for all messages', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    const originalMessages: ClaudeMessage[] = [
      { type: 'user', content: 'question', timestamp: '2024-01-01T00:00:00Z' },
      { type: 'assistant', content: 'answer', timestamp: '2024-01-01T00:01:00Z' },
    ];

    act(() => {
      window.historyLoadComplete!();
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (prev: ClaudeMessage[]) => ClaudeMessage[];
    const result = updater(originalMessages);

    // Verify full shallow copy: array is new, each message object is new
    expect(result).not.toBe(originalMessages);
    expect(result.length).toBe(originalMessages.length);
    for (let i = 0; i < result.length; i++) {
      expect(result[i]).not.toBe(originalMessages[i]);
      expect(result[i].content).toBe(originalMessages[i].content);
      expect(result[i].type).toBe(originalMessages[i].type);
    }
  });

  it('historyLoadComplete returns unchanged array when messages are empty', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.historyLoadComplete!();
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (prev: ClaudeMessage[]) => ClaudeMessage[];
    const emptyArray: ClaudeMessage[] = [];
    const result = updater(emptyArray);

    // Returns the same empty array reference (no unnecessary copy)
    expect(result).toBe(emptyArray);
    expect(result.length).toBe(0);
  });

  // ===== setSessionId releases transition guard =====

  it('setSessionId releases __sessionTransitioning guard', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = 'transition-2';

    act(() => {
      window.setSessionId!('new-session-123');
    });

    expect(window.__sessionTransitioning).toBe(false);
    expect(window.__sessionTransitionToken).toBeNull();
    expect(opts.setCurrentSessionId).toHaveBeenCalledWith('new-session-123');
  });

  // ===== AI title path uses applyHistoryTitleLocal (no backend round-trip) =====

  it('updateSessionTitle routes AI titles through applyHistoryTitleLocal, not updateHistoryTitle', () => {
    const opts = createOptions({
      currentSessionIdRef: { current: 'sess-123' },
    });
    renderHook(() => useWindowCallbacks(opts));

    const longAiTitle = 'A very long AI-generated session title that exceeds fifty characters easily';

    act(() => {
      window.updateSessionTitle!('sess-123', longAiTitle);
    });

    expect(opts.applyHistoryTitleLocal).toHaveBeenCalledWith('sess-123', longAiTitle);
    expect(opts.updateHistoryTitle).not.toHaveBeenCalled();
    // Automatic titles never enter customSessionTitle; that slot is reserved
    // for manual edits and the persisted custom title.
    expect(opts.setRestoredSessionTitle).toHaveBeenCalledWith({ sessionId: 'sess-123', title: longAiTitle });
    expect(opts.setCustomSessionTitle).not.toHaveBeenCalled();
  });

  it('updateSessionTitle skips when sessionId does not match currentSessionIdRef (stale event)', () => {
    const opts = createOptions({
      currentSessionIdRef: { current: 'sess-current' },
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateSessionTitle!('sess-stale', 'Stale AI title');
    });

    expect(opts.applyHistoryTitleLocal).not.toHaveBeenCalled();
    expect(opts.updateHistoryTitle).not.toHaveBeenCalled();
    expect(opts.setCustomSessionTitle).not.toHaveBeenCalled();
  });

  it('updateSessionTitle skips empty / whitespace-only titles', () => {
    const opts = createOptions({
      currentSessionIdRef: { current: 'sess-123' },
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateSessionTitle!('sess-123', '   ');
    });

    expect(opts.applyHistoryTitleLocal).not.toHaveBeenCalled();
    expect(opts.updateHistoryTitle).not.toHaveBeenCalled();
  });

  // ===== Codex thread transition: route long titles to local-only =====

  it('setSessionId with title > 50 chars uses applyHistoryTitleLocal to avoid backend 50-char limit', () => {
    const longTitle = 'A very long AI-generated session title that exceeds fifty characters easily';
    const opts = createOptions({
      customSessionTitleRef: { current: longTitle },
      currentSessionIdRef: { current: 'sess-old' },
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.setSessionId!('sess-new');
    });

    expect(opts.applyHistoryTitleLocal).toHaveBeenCalledWith('sess-new', longTitle);
    expect(opts.updateHistoryTitle).not.toHaveBeenCalled();
  });

  it('setSessionId with title <= 50 chars uses updateHistoryTitle for backend persistence', () => {
    const shortTitle = 'Short user-set title';
    const opts = createOptions({
      customSessionTitleRef: { current: shortTitle },
      currentSessionIdRef: { current: 'sess-old' },
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.setSessionId!('sess-new');
    });

    expect(opts.updateHistoryTitle).toHaveBeenCalledWith('sess-new', shortTitle);
    expect(opts.applyHistoryTitleLocal).not.toHaveBeenCalled();
  });

  // ===== updateMessages is deferred during transition =====

  it('updateMessages is stashed while __sessionTransitioning is true (not applied yet)', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;

    const historyMessages: ClaudeMessage[] = [
      { type: 'assistant', content: 'history content', timestamp: new Date().toISOString() },
    ];

    act(() => {
      window.updateMessages!(JSON.stringify(historyMessages));
    });

    // Not applied while the guard is active
    expect(opts.setMessages).not.toHaveBeenCalled();
    expect(window.__deferredTransitionUpdateMessages?.json).toContain('history content');
  });

  it('historyLoadComplete flushes stashed updateMessages after releasing the guard', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;
    const historyMessages: ClaudeMessage[] = [
      { type: 'user', content: '从历史恢复', timestamp: new Date().toISOString() },
      { type: 'assistant', content: 'ok', timestamp: new Date().toISOString() },
    ];

    act(() => {
      window.updateMessages!(JSON.stringify(historyMessages), 5);
    });
    expect(opts.setMessages).not.toHaveBeenCalled();

    act(() => {
      window.historyLoadComplete!();
    });

    expect(window.__sessionTransitioning).toBe(false);
    expect(opts.setMessages).toHaveBeenCalled();
    expect(window.__deferredTransitionUpdateMessages == null
      || window.__deferredTransitionUpdateMessages === null).toBe(true);

    // historyLoadComplete also re-scans messages (refreshLoadedHistoryMessages), so
    // the last setMessages call may be a no-op on []. Assert some updater installs
    // the restored transcript when given an empty previous list.
    const applied = (opts.setMessages as ReturnType<typeof vi.fn>).mock.calls.some(([arg]) => {
      if (typeof arg !== 'function') return false;
      const next = (arg as (prev: ClaudeMessage[]) => ClaudeMessage[])([]);
      return Array.isArray(next)
        && next.length === 2
        && next[0]?.content === '从历史恢复'
        && next[1]?.content === 'ok';
    });
    expect(applied).toBe(true);
  });

  it('clearMessages does not wipe a post-barrier stashed history snapshot', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;
    // Simulate clearMessages barrier first (normal order), then history arrives with higher sequence.
    act(() => {
      window.clearMessages!('10');
    });
    const historyMessages: ClaudeMessage[] = [
      { type: 'user', content: 'post-clear history', timestamp: new Date().toISOString() },
    ];
    act(() => {
      window.updateMessages!(JSON.stringify(historyMessages), 11);
    });
    expect(window.__deferredTransitionUpdateMessages?.json).toContain('post-clear history');

    // Reordered clear with lower/same barrier must not drop the post-barrier stash
    act(() => {
      window.clearMessages!('10');
    });
    expect(window.__deferredTransitionUpdateMessages?.json).toContain('post-clear history');

    act(() => {
      window.historyLoadComplete!();
    });
    const applied = (opts.setMessages as ReturnType<typeof vi.fn>).mock.calls.some(([arg]) => {
      if (typeof arg !== 'function') return false;
      const next = (arg as (prev: ClaudeMessage[]) => ClaudeMessage[])([]);
      return Array.isArray(next) && next.some((m) => m.content === 'post-clear history');
    });
    expect(applied).toBe(true);
  });

  it('updateMessages works normally after guard is released', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    // Guard is NOT set
    expect(window.__sessionTransitioning).toBe(false);

    const freshMessages: ClaudeMessage[] = [
      { type: 'user', content: 'hello', timestamp: new Date().toISOString() },
    ];

    act(() => {
      window.updateMessages!(JSON.stringify(freshMessages));
    });

    // setMessages SHOULD be called
    expect(opts.setMessages).toHaveBeenCalled();
  });

  it('reports one DOM commit when restored history arrives after completion', () => {
    const opts = createOptions();
    vi.useFakeTimers();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateMessages!(JSON.stringify([]), 1);
      window.historyLoadComplete!('1');
    });

    expect(window.__pendingHistoryRefreshMessageCount).toBe(1);

    act(() => {
      window.updateMessages!(JSON.stringify([
        { type: 'user', content: 'restored history' },
      ]), 2);
    });

    expect(window.__pendingHistoryRefreshMessageCount).toBeUndefined();
    act(() => vi.runAllTimers());
    expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');

    act(() => {
      window.updateMessages!(JSON.stringify([
        { type: 'user', content: 'normal follow-up' },
      ]), 3);
    });

    const historyRefreshCalls = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls
      .filter(([payload]) => payload === 'history_dom_committed:1');
    expect(historyRefreshCalls).toHaveLength(1);
    vi.useRealTimers();
  });

  it('drains an early history completion only after the restored message DOM commits', async () => {
    const restoredMessages: ClaudeMessage[] = [
      { type: 'assistant', content: 'restored before callback registration' },
    ];
    window.__pendingUpdateMessages = {
      json: JSON.stringify(restoredMessages),
      sequence: 1,
    };
    window.__pendingHistoryLoadComplete = { expectedMessageCount: 1 };
    let domTextWhenAcknowledged = '';
    window.sendToJava = vi.fn((payload: string) => {
      if (payload === 'history_dom_committed:1') {
        domTextWhenAcknowledged = document.querySelector('[data-testid="history-dom"]')?.textContent ?? '';
      }
    });

    const HistoryHarness = () => {
      const [messages, setMessages] = useState<ClaudeMessage[]>([]);
      useWindowCallbacks(createOptions({ setMessages }));
      return createElement(
        'div',
        { 'data-testid': 'history-dom' },
        messages.map(message => message.content).join('|'),
      );
    };

    render(createElement(HistoryHarness));

    await waitFor(() => {
      expect(domTextWhenAcknowledged).toContain('restored before callback registration');
    });
    expect(window.__pendingHistoryLoadComplete).toBeUndefined();
    expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');
  });

  it('preserves an explicit zero count buffered before callback registration', async () => {
    window.__pendingHistoryLoadComplete = { expectedMessageCount: 0 };
    renderHook(() => useWindowCallbacks(createOptions()));

    await waitFor(() => {
      expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');
    });
    expect(window.__pendingHistoryLoadComplete).toBeUndefined();
    expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');
  });

  it('reports a DOM commit when the restored-history snapshot arrived first', () => {
    const opts = createOptions();
    vi.useFakeTimers();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateMessages!(JSON.stringify([
        { type: 'assistant', content: 'already restored' },
      ]), 1);
    });
    act(() => {
      window.historyLoadComplete!(1);
    });

    expect(window.__pendingHistoryRefreshMessageCount).toBeUndefined();
    act(() => vi.runAllTimers());
    expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');
    vi.useRealTimers();
  });

  it('keeps the restored-history refresh pending when a stale snapshot is rejected', () => {
    const opts = createOptions();
    vi.useFakeTimers();
    window.__minAcceptedUpdateSequence = 5;
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.historyLoadComplete!(1);
      window.updateMessages!(JSON.stringify([
        { type: 'assistant', content: 'stale history' },
      ]), 4);
    });

    expect(window.__pendingHistoryRefreshMessageCount).toBe(1);

    act(() => {
      window.updateMessages!(JSON.stringify([
        { type: 'assistant', content: 'current history' },
      ]), 5);
    });

    expect(window.__pendingHistoryRefreshMessageCount).toBeUndefined();
    act(() => vi.runAllTimers());
    expect(window.sendToJava).toHaveBeenCalledWith('history_dom_committed:1');
    vi.useRealTimers();
  });

  it('cancels a deferred restored-history refresh when the session is cleared', () => {
    const opts = createOptions();
    vi.useFakeTimers();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.historyLoadComplete!(1);
      window.clearMessages!();
      window.updateMessages!(JSON.stringify([
        { type: 'assistant', content: 'new session' },
      ]), 1);
    });

    act(() => vi.runAllTimers());
    expect(window.__pendingHistoryRefreshMessageCount).toBeUndefined();
    expect(window.sendToJava).not.toHaveBeenCalledWith('history_dom_committed:1');
    expect(forceWebviewRepaint).toHaveBeenCalledWith('session-transition');
    vi.useRealTimers();
  });

  it.each(['claude', 'codex'] as const)('only reports %s paging errors for the active provider and session', provider => {
    const opts = createOptions();
    opts.currentSessionIdRef.current = 'shared';
    opts.currentProviderRef.current = provider;
    renderHook(() => useWindowCallbacks(opts));
    const report = provider === 'codex' ? window.codexHistoryPageError! : window.claudeHistoryPageError!;
    const failed = vi.fn();
    const event = `${provider}-history-page-error`;
    window.addEventListener(event, failed);
    const parseError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      report('{invalid');
      expect(parseError).toHaveBeenCalledOnce();
      report(JSON.stringify({ sessionId: 'other', message: 'wrong session' }));
      opts.currentProviderRef.current = provider === 'codex' ? 'claude' : 'codex';
      report(JSON.stringify({ sessionId: 'shared', message: 'wrong provider' }));
      opts.currentProviderRef.current = provider;
      report(JSON.stringify({ sessionId: 'shared', message: 'retry' }));
      expect(failed).toHaveBeenCalledTimes(1);
      expect(opts.addToast).toHaveBeenCalledExactlyOnceWith('retry', 'error');
    } finally {
      parseError.mockRestore();
      window.removeEventListener(event, failed);
    }
  });

  it.each(['complete', 'timeout'])('discards an in-flight Codex page after switching provider with the same id (%s)', outcome => {
    vi.useFakeTimers();
    try {
      const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'current' }]);
      opts.currentSessionIdRef.current = 'shared';
      opts.currentProviderRef.current = 'codex';
      renderHook(() => useWindowCallbacks(opts));
      const previous = window.__codexHistoryPageInfo;
      const page = JSON.stringify({ pageId: 'stale', sessionId: 'shared', mode: 'replace', loadedMessageCount: 1 });
      window.beginCodexHistoryPage!(page);
      window.appendCodexHistoryPageBatch!('stale', JSON.stringify([{ type: 'user', content: 'old' }]));
      opts.currentProviderRef.current = 'claude';
      if (outcome === 'complete') window.completeCodexHistoryPage!(page);
      vi.advanceTimersByTime(30_000);
      expect(buffer.current.map(message => message.content)).toEqual(['current']);
      expect(window.__codexHistoryPageInfo).toBe(previous);
      expect(opts.addToast).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['codex', 'claude'])('prepends Codex batches in order and guards the scroll adjustment when viewing %s', provider => {
    vi.useFakeTimers();
    const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'newer' }]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    const container = document.createElement('div');
    container.scrollTop = 12;
    opts.messagesContainerRef.current = container;
    renderHook(() => useWindowCallbacks(opts));
    window.__codexHistoryPageInfo = {
      pageId: 'page-current', sessionId: 'session-1', mode: 'replace',
      fromTurn: 40, toTurn: 70, totalTurns: 70, hasMore: true, loadedMessageCount: 1,
    };

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-1', sessionId: 'session-1', mode: 'prepend',
      }));
      window.appendCodexHistoryPageBatch!('page-1', JSON.stringify([
        { type: 'user', content: 'older-1' },
      ]));
      window.appendCodexHistoryPageBatch!('page-1', JSON.stringify([
        { type: 'assistant', content: 'older-2' },
      ]));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-1', sessionId: 'session-1', mode: 'prepend',
        fromTurn: 10, toTurn: 40, totalTurns: 70, hasMore: true, loadedMessageCount: 2,
      }));
    });

    expect(buffer.current.map(message => message.content)).toEqual(['older-1', 'older-2', 'newer']);
    expect(window.__codexHistoryPageInfo?.fromTurn).toBe(10);
    // A provider switch can reuse the same container before the next paint.
    Object.defineProperty(container, 'scrollHeight', { value: 100 });
    opts.currentProviderRef.current = provider;
    act(() => vi.advanceTimersToNextFrame());
    expect(container.scrollTop).toBe(provider === 'codex' ? 112 : 12);
  });

  it('resets the prepended history offset when a page replaces the transcript', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'older-user' },
      { type: 'assistant', content: 'current-answer' },
    ]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    window.__prependedHistoryMessageCount = 1;
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-replace', sessionId: 'session-1', mode: 'replace',
      }));
      window.appendCodexHistoryPageBatch!('page-replace', JSON.stringify([
        { type: 'user', content: 'replacement' },
      ]));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-replace', sessionId: 'session-1', mode: 'replace',
        fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: 1,
      }));
    });

    expect(buffer.current.map(message => message.content)).toEqual(['replacement']);
    expect(window.__prependedHistoryMessageCount).toBe(0);
  });

  it.each(['missing batch', 'duplicate batch', 'unfinished transfer'])(
    'keeps the visible conversation and cursor on an incomplete Codex page (%s)', problem => {
      const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'current' }]);
      opts.currentSessionIdRef.current = 'session-1';
      opts.currentProviderRef.current = 'codex';
      renderHook(() => useWindowCallbacks(opts));
      const current: CodexHistoryPageInfo = {
        pageId: 'current', sessionId: 'session-1', mode: 'replace', source: 'native',
        fromTurn: 0, toTurn: 0, totalTurns: 0, hasMore: true, cursor: 'older', loadedMessageCount: 1,
      };
      window.__codexHistoryPageInfo = current;
      const page = { ...current, pageId: 'incomplete', hasMore: false, cursor: null };
      const batch = JSON.stringify([{ type: 'user', content: 'partial' }]);
      act(() => {
        window.beginCodexHistoryPage!(JSON.stringify(page));
        if (problem !== 'missing batch') window.appendCodexHistoryPageBatch!(page.pageId, batch);
        if (problem === 'duplicate batch') window.appendCodexHistoryPageBatch!(page.pageId, batch);
        if (problem === 'unfinished transfer') window.appendCodexHistoryPageChunk!(page.pageId, '[', 'part', false);
        window.completeCodexHistoryPage!(JSON.stringify(page));
        window.completeCodexHistoryPage!(JSON.stringify(page));
      });
      expect(buffer.current.map(message => message.content)).toEqual(['current']);
      expect(window.__codexHistoryPageInfo).toBe(current);
      expect(opts.addToast).toHaveBeenCalledTimes(1);
    });

  it('retires partial pages on clear and commits a retry exactly once even for a reused session ID', () => {
    vi.useFakeTimers();
    const { opts, buffer } = createOptsWithMessages([]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    const page = { pageId: 'old', sessionId: 'session-1', mode: 'replace', loadedMessageCount: 2 };
    const retry = { ...page, pageId: 'retry', cursor: { before: 2 }, hasMore: true };
    const rows = ['first', 'next'].map(uuid => ({ type: 'user', raw: { uuid }, content: 'same' }));
    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify(page));
      window.appendCodexHistoryPageChunk!('old', '[', 't', false);
      window.clearMessages!();
      window.appendCodexHistoryPageChunk!('old', ']', 't', true);
      window.completeCodexHistoryPage!(JSON.stringify(page));
      window.beginCodexHistoryPage!(JSON.stringify(retry));
      window.appendCodexHistoryPageBatch!('retry', JSON.stringify(rows));
      window.completeCodexHistoryPage!(JSON.stringify(retry));
    });
    const committed = buffer.current;
    expect(committed).toEqual(rows);
    expect(window.__codexHistoryPageInfo?.cursor).toEqual(retry.cursor);
    act(() => {
      window.completeCodexHistoryPage!(JSON.stringify(retry));
      vi.advanceTimersByTime(30_001);
    });
    expect(buffer.current).toBe(committed);
    expect(opts.addToast).not.toHaveBeenCalled();
  });

  it('keeps received chunks across a repeated Codex page start and cancels its timeout on success', () => {
    vi.useFakeTimers();
    const { opts, buffer } = createOptsWithMessages([]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    window.__messageBaseIndex = 15;
    const page = JSON.stringify({ pageId: 'p', sessionId: 'session-1', mode: 'replace', loadedMessageCount: 1 });
    act(() => {
      window.beginCodexHistoryPage!(page);
      window.appendCodexHistoryPageChunk!('p', '[{"type":"user",', 'transfer', false);
      window.beginCodexHistoryPage!(page);
      window.appendCodexHistoryPageChunk!('p', '"content":"restored"}]', 'transfer', true);
      window.completeCodexHistoryPage!(page);
      vi.advanceTimersByTime(30_001);
    });
    expect(buffer.current.map(message => message.content)).toEqual(['restored']);
    expect(window.__messageBaseIndex).toBe(0);
    expect(opts.addToast).not.toHaveBeenCalled();
  });

  it.each(['stream', 'snapshot', 'submission'])('does not replace a newer %s with a late Codex page', newer => {
    const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'live' }]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    const page = JSON.stringify({ pageId: 'p', sessionId: 'session-1', mode: 'replace', cursorReset: true, loadedMessageCount: 1 });
    const settleLoader = vi.fn();
    window.addEventListener('codex-history-page-error', settleLoader);
    act(() => {
      window.beginCodexHistoryPage!(page);
      window.appendCodexHistoryPageBatch!('p', JSON.stringify([{ type: 'user', content: 'earlier' }]));
      if (newer === 'snapshot') window.updateMessages!(JSON.stringify([{ type: 'user', content: 'sent' }]), 20);
      else if (newer === 'submission') {
        buffer.current = [...buffer.current, { type: 'user', content: 'sent', isOptimistic: true }];
        window.__pendingStreamClientMessageId = 'outgoing';
      } else window.onStreamStart!();
    });
    const live = buffer.current;
    try {
      act(() => window.completeCodexHistoryPage!(page));
      expect(buffer.current).toBe(live);
      expect(settleLoader).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('codex-history-page-error', settleLoader);
      delete window.__pendingStreamClientMessageId;
      if (newer === 'stream') act(() => window.onStreamEnd!());
    }
  });

  it('keeps the streaming assistant index aligned when history is prepended', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'current-user' },
      { type: 'assistant', content: 'streaming-answer', isStreaming: true },
    ]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    opts.isStreamingRef.current = true;
    opts.streamingMessageIndexRef.current = 1;
    renderHook(() => useWindowCallbacks(opts));
    window.__codexHistoryPageInfo = {
      pageId: 'page-current', sessionId: 'session-1', mode: 'replace',
      fromTurn: 40, toTurn: 70, totalTurns: 70, hasMore: true, loadedMessageCount: 2,
    };

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
      }));
      window.appendCodexHistoryPageBatch!('page-older', JSON.stringify([
        { type: 'user', content: 'older-user' },
        { type: 'assistant', content: 'older-answer' },
      ]));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
        fromTurn: 10, toTurn: 40, totalTurns: 70, hasMore: true, loadedMessageCount: 2,
      }));
    });

    expect(buffer.current.map(message => message.content)).toEqual([
      'older-user', 'older-answer', 'current-user', 'streaming-answer',
    ]);
    expect(opts.streamingMessageIndexRef.current).toBe(3);
  });

  it('drops a late Codex history page from a previously selected session', () => {
    const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'current' }]);
    opts.currentSessionIdRef.current = 'session-current';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-old', sessionId: 'session-old', mode: 'prepend',
      }));
      window.appendCodexHistoryPageBatch!('page-old', JSON.stringify([
        { type: 'user', content: 'stale' },
      ]));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-old', sessionId: 'session-old', mode: 'prepend',
        fromTurn: 0, toTurn: 30, totalTurns: 60, hasMore: false, loadedMessageCount: 1,
      }));
    });

    expect(buffer.current.map(message => message.content)).toEqual(['current']);
  });

  it('rejects a non-contiguous Codex history page and allows the UI to retry', () => {
    const { opts, buffer } = createOptsWithMessages([{ type: 'user', content: 'current' }]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    window.__codexHistoryPageInfo = {
      pageId: 'page-current', sessionId: 'session-1', mode: 'replace',
      fromTurn: 40, toTurn: 70, totalTurns: 70, hasMore: true, loadedMessageCount: 1,
    };

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-gap', sessionId: 'session-1', mode: 'prepend',
      }));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-gap', sessionId: 'session-1', mode: 'prepend',
        fromTurn: 0, toTurn: 30, totalTurns: 70, hasMore: false, loadedMessageCount: 0,
      }));
    });

    expect(buffer.current.map(message => message.content)).toEqual(['current']);
    expect(opts.addToast).toHaveBeenCalledWith(
      'Codex history changed while loading. Please retry.',
      'error',
    );
  });

  it('patches only the transported tail when the full prefix is present', () => {
    const initial = Array.from({ length: 400 }, (_, index): ClaudeMessage => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      content: `old-${index}`,
    }));
    const { opts, buffer } = createOptsWithMessages(initial);
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'new-398' },
      { type: 'assistant', content: 'new-399' },
    ]), 398, 7));

    expect(buffer.current).toHaveLength(400);
    expect(buffer.current[397]?.content).toBe('old-397');
    expect(buffer.current[398]?.content).toBe('new-398');
    expect(buffer.current[399]?.content).toBe('new-399');
    expect(window.__messageBaseIndex).toBe(0);
    expect(window.__minAcceptedUpdateSequence).toBe(7);
  });

  it('keeps prepended history aligned when patching the backend tail', () => {
    const initial = Array.from({ length: 400 }, (_, index): ClaudeMessage => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      content: `current-${index}`,
    }));
    const older = Array.from({ length: 100 }, (_, index): ClaudeMessage => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      content: `older-${index}`,
    }));
    const { opts, buffer } = createOptsWithMessages(initial);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    window.__codexHistoryPageInfo = {
      pageId: 'page-current', sessionId: 'session-1', mode: 'replace',
      fromTurn: 40, toTurn: 70, totalTurns: 70, hasMore: true, loadedMessageCount: 400,
    };

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
      }));
      window.appendCodexHistoryPageBatch!('page-older', JSON.stringify(older));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
        fromTurn: 10, toTurn: 40, totalTurns: 70, hasMore: true, loadedMessageCount: 100,
      }));
      window.updateMessageTail!(JSON.stringify([
        { type: 'user', content: 'updated-398' },
        { type: 'assistant', content: 'updated-399' },
      ]), 398, 7);
    });

    expect(buffer.current).toHaveLength(500);
    expect(buffer.current[99]?.content).toBe('older-99');
    expect(buffer.current[100]?.content).toBe('current-0');
    expect(buffer.current[497]?.content).toBe('current-397');
    expect(buffer.current[498]?.content).toBe('updated-398');
    expect(buffer.current[499]?.content).toBe('updated-399');
    expect(window.__prependedHistoryMessageCount).toBe(100);
    expect(window.__messageBaseIndex).toBe(0);
  });

  it('preserves prepended history and its cursor across a full backend snapshot', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'current-user' },
      { type: 'assistant', content: 'current-answer' },
    ]);
    opts.currentSessionIdRef.current = 'session-1';
    opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(opts));
    window.__codexHistoryPageInfo = {
      pageId: 'page-current', sessionId: 'session-1', mode: 'replace',
      fromTurn: 40, toTurn: 70, totalTurns: 70, hasMore: true, loadedMessageCount: 2,
    };

    act(() => {
      window.beginCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
      }));
      window.appendCodexHistoryPageBatch!('page-older', JSON.stringify([
        { type: 'user', content: 'older-user' },
        { type: 'assistant', content: 'older-answer' },
      ]));
      window.completeCodexHistoryPage!(JSON.stringify({
        pageId: 'page-older', sessionId: 'session-1', mode: 'prepend',
        fromTurn: 10, toTurn: 40, totalTurns: 70, hasMore: true, loadedMessageCount: 2,
      }));
      window.updateMessages!(JSON.stringify([
        { type: 'user', content: 'current-user' },
        { type: 'assistant', content: 'updated-answer' },
        { type: 'user', content: 'new-user' },
      ]), 8);
    });

    expect(buffer.current.map(message => message.content)).toEqual([
      'older-user', 'older-answer', 'current-user', 'updated-answer', 'new-user',
    ]);
    expect(window.__prependedHistoryMessageCount).toBe(2);
    expect(window.__codexHistoryPageInfo?.fromTurn).toBe(10);
  });

  it('keeps Gemini context occupancy out of turn usage when the next prompt arrives', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'say hi' },
      {
        type: 'assistant',
        content: 'Hi',
        durationMs: 1000,
        raw: {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Hi' }],
            usage: { input_tokens: 190000, model_context_window: 1048576 },
          },
        } as ClaudeMessage['raw'],
      },
    ]);
    opts.currentProviderRef.current = 'gemini';
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'next' },
    ]), 2, 1));

    expect(buffer.current[1]?.durationMs).toBe(1000);
    expect((buffer.current[1]?.raw as Record<string, unknown>)?.turnUsage).toBeUndefined();
  });

  it('reconstructs settled turn metadata after a tail update', () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      {
        type: 'user',
        content: 'question',
        raw: { type: 'user', timestamp: '2026-07-23T10:00:00.000Z' },
      },
      {
        type: 'assistant',
        content: 'answer',
        raw: {
          type: 'assistant',
          timestamp: '2026-07-23T10:00:05.000Z',
          message: {
            id: 'msg-1',
            usage: { input_tokens: 12, output_tokens: 3 },
            content: [{ type: 'text', text: 'answer' }],
          },
        },
      },
    ]), 0, 1));

    expect(buffer.current[1]?.durationMs).toBe(5_000);
    expect((buffer.current[1]?.raw as Record<string, unknown>)?.turnUsage).toEqual({
      input_tokens: 12,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 3,
    });
  });

  it('keeps a recreated tail window aligned across growth and compaction', () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-220' },
      { type: 'assistant', content: 'message-221' },
    ]), 220, 7));
    expect(buffer.current.map((message) => message.content)).toEqual(['message-220', 'message-221']);
    expect(window.__messageBaseIndex).toBe(220);

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-221' },
      { type: 'assistant', content: 'message-222' },
    ]), 221, 8));
    expect(buffer.current.map((message) => message.content)).toEqual(['message-221', 'message-222']);
    expect(window.__messageBaseIndex).toBe(221);

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'compacted-170' },
      { type: 'assistant', content: 'compacted-171' },
    ]), 170, 9));
    expect(buffer.current.map((message) => message.content)).toEqual(['compacted-170', 'compacted-171']);
    expect(window.__messageBaseIndex).toBe(170);
  });

  it('ignores stale or invalid long-conversation tail updates', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'current' },
      { type: 'assistant', content: 'answer' },
    ]);
    window.__minAcceptedUpdateSequence = 8;
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'assistant', content: 'stale' },
    ]), 1, 7));
    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'assistant', content: 'invalid-base' },
    ]), '1oops', 9));

    expect(buffer.current.map((message) => message.content)).toEqual(['current', 'answer']);
    expect(window.__minAcceptedUpdateSequence).toBe(8);
  });

  it('ignores a tail this page cannot place instead of erasing the transcript', () => {
    const { opts, buffer } = createOptsWithMessages([
      { type: 'user', content: 'known-user' },
      { type: 'assistant', content: 'known-answer' },
    ]);
    renderHook(() => useWindowCallbacks(opts));
    window.__messageBaseIndex = 0;

    // Base 220 with a two-message list at base 0: messages 2..219 are missing, so
    // splicing would drop the known tail and replacing would erase the transcript.
    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'assistant', content: 'tail-only' },
    ]), 220, 7));

    expect(buffer.current.map((message) => message.content)).toEqual([
      'known-user',
      'known-answer',
    ]);
    expect(window.__messageBaseIndex).toBe(0);
  });

  it('continues an existing tail window across a growing tail', () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-220' },
      { type: 'assistant', content: 'message-221' },
    ]), 220, 7));
    expect(window.__messageBaseIndex).toBe(220);

    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-221' },
      { type: 'assistant', content: 'message-222' },
    ]), 221, 8));

    expect(buffer.current.map((message) => message.content)).toEqual([
      'message-221',
      'message-222',
    ]);
    expect(window.__messageBaseIndex).toBe(221);
  });

  it('resets the tail base when a full snapshot arrives', () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'assistant', content: 'tail-only' },
    ]), 220, 7));

    act(() => window.updateMessages!(JSON.stringify([
      { type: 'user', content: 'full-user' },
      { type: 'assistant', content: 'full-answer' },
    ]), 8));

    expect(buffer.current.map((message) => message.content)).toEqual(['full-user', 'full-answer']);
    expect(window.__messageBaseIndex).toBe(0);
  });

  it('applies a range update over the full prefix and keeps the unchanged suffix', () => {
    const initial = Array.from({ length: 8 }, (_, index): ClaudeMessage => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      content: `old-${index}`,
    }));
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessages!(JSON.stringify(initial), 100));

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'new-1' },
      { type: 'user', content: 'appended-8' },
      { type: 'assistant', content: 'appended-9' },
    ]), 1, 1, 6, 101));

    expect(buffer.current.map(message => message.content)).toEqual([
      'old-0', 'new-1', 'old-2', 'old-3', 'old-4', 'old-5', 'old-6', 'old-7',
      'appended-8', 'appended-9',
    ]);
    expect(window.__minAcceptedUpdateSequence).toBe(101);
    expect(window.__messageBaseIndex).toBe(0);
  });

  it('requests one replay when a range arrives without a baseline', async () => {
    const initial: ClaudeMessage[] = [
      { type: 'user', content: 'old-0' },
      { type: 'assistant', content: 'old-1' },
      { type: 'user', content: 'old-2' },
      { type: 'assistant', content: 'old-3' },
    ];
    const { opts, buffer } = createOptsWithMessages(initial);
    renderHook(() => useWindowCallbacks(opts));

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'new-1' },
    ]), 1, 1, 2, 101));
    await Promise.resolve();

    expect(buffer.current).toBe(initial);
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(
      ([payload]) => payload === 'request_transcript_replay:',
    )).toHaveLength(1);
    expect(window.__minAcceptedUpdateSequence).toBe(0);
  });

  it('requests a replay when the range baseline has moved on', async () => {
    const initial: ClaudeMessage[] = [
      { type: 'user', content: 'q' },
      { type: 'assistant', content: 'a1' },
      { type: 'user', content: 't1' },
      { type: 'user', content: 't2' },
      { type: 'user', content: 't3' },
    ];
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessages!(JSON.stringify(initial), 100));
    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'a1-v2' },
    ]), 1, 1, 3, 101));
    expect(buffer.current.map(message => message.content)).toEqual(['q', 'a1-v2', 't1', 't2', 't3']);

    // Update 102 (which changed the answer and appended t4) never reached the page.
    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'a1-v4' },
    ]), 1, 1, 4, 103));
    await Promise.resolve();

    expect(buffer.current.map(message => message.content)).toEqual(['q', 'a1-v2', 't1', 't2', 't3']);
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(
      ([payload]) => payload === 'request_transcript_replay:',
    )).toHaveLength(1);
    expect(window.__minAcceptedUpdateSequence).toBe(101);

    const restored: ClaudeMessage[] = [
      { type: 'user', content: 'q' },
      { type: 'assistant', content: 'a1-v5' },
      { type: 'user', content: 't1' },
      { type: 'user', content: 't2' },
      { type: 'user', content: 't3' },
      { type: 'user', content: 't4' },
    ];
    act(() => window.updateMessages!(JSON.stringify(restored), 104));
    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'a1-v6' },
    ]), 1, 1, 4, 105));
    expect(buffer.current.map(message => message.content)).toEqual(['q', 'a1-v6', 't1', 't2', 't3', 't4']);
    expect(window.__minAcceptedUpdateSequence).toBe(105);
  });

  it('translates range indexes relative to a recreated tail window', () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-220' },
      { type: 'assistant', content: 'message-221' },
      { type: 'user', content: 'message-222' },
    ]), 220, 100));
    expect(window.__messageBaseIndex).toBe(220);

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'message-221-new' },
    ]), 221, 1, 1, 101));

    expect(buffer.current.map(message => message.content)).toEqual(['message-221-new', 'message-222']);
    expect(window.__messageBaseIndex).toBe(221);
    expect(window.__minAcceptedUpdateSequence).toBe(101);
  });

  it('does not commit the window offset when a range splice fails', async () => {
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessageTail!(JSON.stringify([
      { type: 'user', content: 'message-220' },
      { type: 'assistant', content: 'message-221' },
      { type: 'user', content: 'message-222' },
    ]), 220, 100));

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'message-221-new' },
    ]), 221, 1, 2, 101));
    await Promise.resolve();

    expect(buffer.current.map(message => message.content)).toEqual([
      'message-220', 'message-221', 'message-222',
    ]);
    expect(window.__messageBaseIndex).toBe(220);
    expect(window.__minAcceptedUpdateSequence).toBe(100);
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(
      ([payload]) => payload === 'request_transcript_replay:',
    )).toHaveLength(1);
  });

  it('removes a local steer bubble when the incoming range persists it by steerId', () => {
    const initial: ClaudeMessage[] = [
      { type: 'user', content: 'question' },
      { type: 'assistant', content: 'working' },
      { type: 'user', content: 'tool-1' },
      { type: 'user', content: 'tool-2' },
    ];
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessages!(JSON.stringify(initial), 100));
    const bubble: ClaudeMessage = {
      type: 'user',
      content: 'Use B',
      isOptimistic: true,
      steered: true,
      steerId: 'steer-1',
      steerPending: true,
      raw: { steerId: 'steer-1', steered: true } as any,
    };
    buffer.current = [...buffer.current.slice(0, 3), bubble, ...buffer.current.slice(3)];

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'working-more' },
      { type: 'user', content: 'Use B', raw: { steerId: 'steer-1', steered: true } },
    ]), 1, 1, 2, 101));

    expect(buffer.current.map(message => message.content)).toEqual([
      'question', 'working-more', 'tool-1', 'tool-2', 'Use B',
    ]);
    expect(window.__minAcceptedUpdateSequence).toBe(101);
  });

  it('keeps a distinct steer bubble whose text matches the persisted one', () => {
    const initial: ClaudeMessage[] = [
      { type: 'user', content: 'question' },
      { type: 'assistant', content: 'working' },
      { type: 'user', content: 'tool-1' },
      { type: 'user', content: 'tool-2' },
    ];
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessages!(JSON.stringify(initial), 100));
    const bubble = (steerId: string): ClaudeMessage => ({
      type: 'user',
      content: 'Use B',
      isOptimistic: true,
      steered: true,
      steerId,
      steerPending: true,
      raw: { steerId, steered: true } as any,
    });
    // One bubble sits between suffix rows, the other trails them.
    buffer.current = [
      ...buffer.current.slice(0, 3), bubble('steer-1'),
      ...buffer.current.slice(3), bubble('steer-2'),
    ];

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'working-more' },
      { type: 'user', content: 'Use B', raw: { steerId: 'steer-1', steered: true } },
    ]), 1, 1, 2, 101));

    const useB = buffer.current.filter(message => message.content === 'Use B');
    expect(useB).toHaveLength(2);
    expect(useB.some(message => message.steerId === 'steer-2')).toBe(true);
    expect(useB.some(message => (message.raw as Record<string, unknown>)?.steerId === 'steer-1')).toBe(true);
  });

  it('ignores a range whose replacement count exceeds the payload', () => {
    const initial: ClaudeMessage[] = [
      { type: 'user', content: 'question' },
      { type: 'assistant', content: 'answer' },
      { type: 'user', content: 'next prompt' },
      { type: 'assistant', content: 'next answer' },
    ];
    const { opts, buffer } = createOptsWithMessages([]);
    renderHook(() => useWindowCallbacks(opts));
    act(() => window.updateMessages!(JSON.stringify(initial), 100));

    act(() => window.updateMessageRange!(JSON.stringify([
      { type: 'assistant', content: 'malformed replacement' },
    ]), 1, 2, 1, 101));

    expect(buffer.current.map(message => message.content)).toEqual([
      'question', 'answer', 'next prompt', 'next answer',
    ]);
    expect(window.__minAcceptedUpdateSequence).toBe(100);
    expect(window.sendToJava).not.toHaveBeenCalledWith('request_transcript_replay:');
  });

  it('requests a replay when Codex stripped a duplicate row Java still counts', async () => {
    const state = createOptsWithMessages([]);
    state.opts.currentProviderRef.current = 'codex';
    renderHook(() => useWindowCallbacks(state.opts));
    const toolRow = (id: string): ClaudeMessage => ({
      type: 'assistant',
      content: '',
      raw: { message: { content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } },
    });
    const snapshot: ClaudeMessage[] = [
      { type: 'user', content: 'question' },
      toolRow('tool-1'),
      toolRow('tool-1'),
    ];
    act(() => window.updateMessages!(JSON.stringify(snapshot), 100));
    expect(state.buffer.current.map(message => message.content)).toEqual(['question', '']);

    act(() => window.updateMessageRange!(JSON.stringify([
      toolRow('tool-1'),
    ]), 1, 1, 1, 101));
    await Promise.resolve();

    expect(vi.mocked(window.sendToJava!).mock.calls.filter(
      ([payload]) => payload === 'request_transcript_replay:',
    )).toHaveLength(1);
    expect(state.buffer.current.map(message => message.content)).toEqual(['question', '']);
  });

  it('patchMessageUuid updates the latest unresolved user message using raw text fallback', () => {
    const opts = createOptions({
      extractRawBlocks: (raw) => {
        if (!raw || typeof raw !== 'object') return [];
        const content = (raw as any).message?.content;
        return Array.isArray(content) ? content : [];
      },
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.patchMessageUuid?.('Generated attachment summary', 'uuid-123');
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (messages: ClaudeMessage[]) => ClaudeMessage[];
    const previous: ClaudeMessage[] = [
      {
        type: 'user',
        content: 'older',
        timestamp: new Date().toISOString(),
        raw: {},
      },
      {
        type: 'user',
        content: '',
        timestamp: new Date().toISOString(),
        raw: {
          message: {
            content: [
              { type: 'attachment', fileName: 'trace.log' },
              { type: 'text', text: 'Generated attachment summary' },
            ],
          },
        } as any,
      },
    ];

    const next = updater(previous);

    expect((next[0].raw as any)?.uuid).toBeUndefined();
    expect((next[1].raw as any)?.uuid).toBe('uuid-123');
  });

  it('patchMessageUuid is ignored while __sessionTransitioning is true', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;

    act(() => {
      window.patchMessageUuid?.('hello', 'uuid-guarded');
    });

    expect(opts.setMessages).not.toHaveBeenCalled();
  });

  it('updateStatus does not release an active transition token', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    window.__sessionTransitioning = true;
    window.__sessionTransitionToken = 'transition-status';

    act(() => {
      window.updateStatus!('warming runtime');
    });

    expect(window.__sessionTransitioning).toBe(true);
    expect(window.__sessionTransitionToken).toBe('transition-status');
    expect(opts.setStatus).toHaveBeenCalledWith('warming runtime');
  });

  // ===== addErrorMessage only shows toast (no status) =====

  it('updatePermissionDialogTimeout sets timeout from JSON', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    act(() => {
      window.updatePermissionDialogTimeout!(JSON.stringify({ permissionDialogTimeoutSeconds: 120 }));
    });
    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenCalledWith(120);
  });

  it('updatePermissionDialogTimeout ignores invalid JSON', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    act(() => {
      window.updatePermissionDialogTimeout!('not-json');
    });
    expect(opts.setPermissionDialogTimeoutSeconds).not.toHaveBeenCalled();
  });

  it('updatePermissionDialogTimeout clamps values from JSON', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updatePermissionDialogTimeout!(JSON.stringify({ permissionDialogTimeoutSeconds: 1 }));
    });
    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenLastCalledWith(30);

    act(() => {
      window.updatePermissionDialogTimeout!(JSON.stringify({ permissionDialogTimeoutSeconds: 99999 }));
    });
    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenLastCalledWith(3600);
  });

  it('updatePermissionDialogTimeout falls back to 300 when field is missing or invalid', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updatePermissionDialogTimeout!(JSON.stringify({ otherField: 123 }));
    });
    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenLastCalledWith(300);

    act(() => {
      window.updatePermissionDialogTimeout!(JSON.stringify({ permissionDialogTimeoutSeconds: 'bad' }));
    });
    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenLastCalledWith(300);
  });

  // ===== Bootstrap drain for permission dialog timeout =====
  //
  // main.tsx may receive `updatePermissionDialogTimeout` from Java before React has
  // mounted and registered the real callback. To avoid losing that payload it stashes
  // the raw JSON onto `window.__pendingPermissionDialogTimeout`. After registration,
  // `drainPendingSettings()` must replay it into the now-installed callback exactly
  // once and clear the slot so a later re-mount doesn't replay stale data.

  it('drains __pendingPermissionDialogTimeout into the setter on registration', () => {
    const w = window as unknown as Record<string, unknown>;
    w.__pendingPermissionDialogTimeout = JSON.stringify({ permissionDialogTimeoutSeconds: 900 });

    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenCalledWith(900);
    // Pending slot is consumed exactly once — leaving it around would let a remount
    // re-fire the same value and clobber any later edits the user made in between.
    expect(w.__pendingPermissionDialogTimeout).toBeUndefined();
  });

  it('drained payload goes through the same clamp/validation as live updates', () => {
    const w = window as unknown as Record<string, unknown>;
    w.__pendingPermissionDialogTimeout = JSON.stringify({ permissionDialogTimeoutSeconds: 99999 });

    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    expect(opts.setPermissionDialogTimeoutSeconds).toHaveBeenCalledWith(3600);
    expect(w.__pendingPermissionDialogTimeout).toBeUndefined();
  });

  it('does not call setPermissionDialogTimeoutSeconds when no pending payload exists', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    expect(opts.setPermissionDialogTimeoutSeconds).not.toHaveBeenCalled();
  });

  it('addErrorMessage shows toast but does not set status', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.addErrorMessage!('Something went wrong');
    });

    expect(opts.addToast).toHaveBeenCalledWith('Something went wrong', 'error');
    expect(opts.setStatus).not.toHaveBeenCalled();
  });

  // ===== clearMessages resets all transient UI state =====

  it('clearMessages resets streaming refs, loading, thinking, and status', () => {
    const isStreamingRef = { current: true };
    const streamingContentRef = { current: 'partial content' };
    const streamingMessageIndexRef = { current: 3 };
    const opts = createOptions({
      isStreamingRef,
      streamingContentRef,
      streamingMessageIndexRef,
    });
    renderHook(() => useWindowCallbacks(opts));
    window.__prependedHistoryMessageCount = 12;

    act(() => {
      window.clearMessages!();
    });

    expect(opts.setMessages).toHaveBeenCalledWith([]);
    expect(opts.clearToasts).toHaveBeenCalled();
    expect(opts.setStatus).toHaveBeenCalledWith('');
    expect(opts.setLoading).toHaveBeenCalledWith(false);
    expect(opts.setIsThinking).toHaveBeenCalledWith(false);
    expect(opts.setStreamingActive).toHaveBeenCalledWith(false);
    expect(isStreamingRef.current).toBe(false);
    expect(streamingContentRef.current).toBe('');
    expect(streamingMessageIndexRef.current).toBe(-1);
    expect(window.__prependedHistoryMessageCount).toBe(0);
  });

  // ===== clearMessages forces a webview repaint to clear JCEF ghosting =====

  it('clearMessages triggers forceWebviewRepaint to clear leftover ghosting', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    vi.mocked(forceWebviewRepaint).mockClear();

    act(() => {
      window.clearMessages!();
    });

    expect(forceWebviewRepaint).toHaveBeenCalled();
  });

  // ===== clearMessages resets turn tracking refs =====

  it('clearMessages resets streamingTurnIdRef but preserves turnIdCounterRef', () => {
    const streamingTurnIdRef = { current: 5 };
    const turnIdCounterRef = { current: 10 };
    const opts = createOptions({
      streamingTurnIdRef,
      turnIdCounterRef,
    });
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.clearMessages!();
    });

    // Turn ID should be reset to -1 (no active streaming turn)
    expect(streamingTurnIdRef.current).toBe(-1);
    // Counter stays monotonically increasing (NOT reset) so React keys stay unique across sessions
    expect(turnIdCounterRef.current).toBe(10);
  });

  // ===== Full failure scenario: load history fails, guard is released, new messages work =====

  it('full flow: history load failure releases guard so new messages can arrive', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    // Step 1: Frontend begins session transition
    window.__sessionTransitioning = true;

    // Step 2: During transition, stale messages are blocked
    act(() => {
      window.updateMessages!(JSON.stringify([{ type: 'assistant', content: 'stale' }]));
    });
    expect(opts.setMessages).not.toHaveBeenCalled();

    // Step 3: Java calls historyLoadComplete (failure path also calls this before addErrorMessage)
    act(() => {
      window.historyLoadComplete!();
    });
    expect(window.__sessionTransitioning).toBe(false);

    // Step 4: Java calls addErrorMessage
    act(() => {
      window.addErrorMessage!('Failed to load session: network error');
    });
    expect(opts.addToast).toHaveBeenCalledWith('Failed to load session: network error', 'error');

    // Step 5: After guard release, new messages work
    act(() => {
      window.updateMessages!(
        JSON.stringify([{ type: 'user', content: 'new message' }])
      );
    });
    expect(opts.setMessages).toHaveBeenCalled();
  });

  it('ignores stale updateMessages snapshots that arrive after stream end', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.onStreamStart?.();
    });

    act(() => {
      window.onStreamEnd?.('10');
    });

    opts.isStreamingRef.current = false;
    (opts.setMessages as any).mockClear();

    act(() => {
      window.updateMessages!(
        JSON.stringify([{ type: 'assistant', content: 'stale backlog', timestamp: new Date().toISOString() }]),
        '9',
      );
    });

    expect(opts.setMessages).not.toHaveBeenCalled();

    act(() => {
      window.updateMessages!(
        JSON.stringify([{ type: 'assistant', content: 'final snapshot', timestamp: new Date().toISOString() }]),
        '10',
      );
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
  });

  it('accepts streaming updateMessages when assistant raw blocks gain spawn_agent tool_use', () => {
    stubSynchronousTimers();

    const patchAssistantForStreaming = vi.fn((msg: ClaudeMessage) => ({
      ...msg,
      isStreaming: true,
    }));
    const extractRawBlocks = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return [];
      const rawObj = raw as { content?: unknown; message?: { content?: unknown } };
      const blocks = rawObj.content ?? rawObj.message?.content;
      return Array.isArray(blocks) ? blocks : [];
    };

    const opts = createOptions({
      currentProviderRef: { current: 'codex' },
      isStreamingRef: { current: true },
      streamingTurnIdRef: { current: 7 },
      patchAssistantForStreaming,
      extractRawBlocks,
    });
    renderHook(() => useWindowCallbacks(opts));

    const previousMessages: ClaudeMessage[] = [
      {
        type: 'assistant',
        content: 'Working',
        timestamp: '2026-04-02T10:00:00.000Z',
        __turnId: 7,
        isStreaming: true,
        raw: {
          message: {
            content: [{ type: 'text', text: 'Working' }],
          },
        } as any,
      },
    ];

    act(() => {
      window.updateMessages!(JSON.stringify([
        {
          type: 'assistant',
          content: 'Working',
          timestamp: '2026-04-02T10:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'tool_use', id: 'spawn-1', name: 'spawn_agent', input: { agent_type: 'Explore', message: 'Inspect renderer' } },
                { type: 'text', text: 'Working' },
              ],
            },
          },
        },
      ]));
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (messages: ClaudeMessage[]) => ClaudeMessage[];
    const nextMessages = updater(previousMessages);

    expect(nextMessages).not.toBe(previousMessages);
    expect(patchAssistantForStreaming).toHaveBeenCalled();
    expect((nextMessages[0].raw as any).message.content[0]).toMatchObject({
      type: 'tool_use',
      name: 'spawn_agent',
      id: 'spawn-1',
    });
    expect(nextMessages[0].__turnId).toBe(7);
  });

  it('reuses replayed in-progress assistant when stream restarts after webview reload', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.onStreamStart?.('replay');
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (messages: ClaudeMessage[]) => ClaudeMessage[];
    const replayedMessages: ClaudeMessage[] = [
      { type: 'user', content: 'question', timestamp: '2026-04-27T00:00:00.000Z' },
      { type: 'assistant', content: 'partial answer', timestamp: '2026-04-27T00:00:01.000Z' },
    ];

    const nextMessages = updater(replayedMessages);

    expect(nextMessages).toHaveLength(2);
    expect(nextMessages[1]).toMatchObject({
      type: 'assistant',
      content: 'partial answer',
      isStreaming: true,
      __turnId: 1,
    });
  });

  it('starts a fresh assistant message for a new turn instead of reusing the previous completed assistant', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.onStreamStart?.();
    });

    expect(opts.setMessages).toHaveBeenCalledTimes(1);
    const updater = (opts.setMessages as any).mock.calls[0][0] as (messages: ClaudeMessage[]) => ClaudeMessage[];
    const previousMessages: ClaudeMessage[] = [
      { type: 'user', content: 'previous question', timestamp: '2026-04-27T00:00:00.000Z' },
      {
        type: 'assistant',
        content: 'previous answer',
        timestamp: '2026-04-27T00:00:01.000Z',
        durationMs: 1200,
      },
    ];

    const nextMessages = updater(previousMessages);

    expect(nextMessages).toHaveLength(3);
    expect(nextMessages[1]).toMatchObject({
      type: 'assistant',
      content: 'previous answer',
    });
    expect(nextMessages[1]?.isStreaming).not.toBe(true);
    expect(nextMessages[2]).toMatchObject({
      type: 'assistant',
      content: '',
      isStreaming: true,
      __turnId: 1,
    });
  });

  it('onSubagentHistoryLoaded skips updates only when history payload is truly unchanged', () => {
    const opts = createOptions({ currentSessionIdRef: { current: 'session-1' } });
    renderHook(() => useWindowCallbacks(opts));

    const firstPayload = {
      success: true,
      toolUseId: 'task-1',
      sessionId: 'session-1',
      messages: [{ type: 'assistant', content: [{ type: 'text', text: 'draft result' }] }],
    };

    act(() => {
      window.onSubagentHistoryLoaded?.(JSON.stringify(firstPayload));
    });

    expect(opts.setSubagentHistories).toHaveBeenCalledTimes(1);
    const firstUpdater = (opts.setSubagentHistories as any).mock.calls[0][0] as (prev: Record<string, unknown>) => Record<string, unknown>;
    const initialState = firstUpdater({});

    act(() => {
      window.onSubagentHistoryLoaded?.(JSON.stringify(firstPayload));
    });

    const secondUpdater = (opts.setSubagentHistories as any).mock.calls[1][0] as (prev: Record<string, unknown>) => Record<string, unknown>;
    expect(secondUpdater(initialState)).toBe(initialState);

    act(() => {
      window.onSubagentHistoryLoaded?.(JSON.stringify({
        ...firstPayload,
        messages: [{ type: 'assistant', content: [{ type: 'text', text: 'final result' }] }],
      }));
    });

    const thirdUpdater = (opts.setSubagentHistories as any).mock.calls[2][0] as (prev: Record<string, any>) => Record<string, any>;
    const updatedState = thirdUpdater(initialState);
    expect(updatedState).not.toBe(initialState);
    expect(updatedState['task-1'].messages[0].content[0].text).toBe('final result');
  });

  it('reassembles oversized subagent history before updating state', () => {
    const opts = createOptions();
    renderHook(() => useWindowCallbacks(opts));
    const payload = JSON.stringify({
      success: true,
      toolUseId: 'task-1',
      messages: [{ type: 'assistant', content: 'large result' }],
    });
    const midpoint = Math.floor(payload.length / 2);

    act(() => {
      window.onSubagentHistoryChunk?.('transfer-1', payload.slice(0, midpoint), false);
    });
    expect(opts.setSubagentHistories).not.toHaveBeenCalled();

    act(() => {
      window.onSubagentHistoryChunk?.('transfer-1', payload.slice(midpoint), true);
    });

    expect(opts.setSubagentHistories).toHaveBeenCalledTimes(1);
    const updater = (opts.setSubagentHistories as any).mock.calls[0][0] as (prev: Record<string, unknown>) => Record<string, any>;
    expect(updater({})['task-1'].messages[0].content).toBe('large result');
  });

  // ===== onStreamEnd idempotency (dual-path delivery) =====

  describe('onStreamEnd idempotency', () => {
    const completed = () => vi.mocked(window.sendToJava!).mock.calls.filter(
      ([event]) => event === 'tab_status_changed:{"status":"completed"}',
    );

    it('finishes A during switch preparation and ignores its late end while B streams', () => {
      const { opts, buffer } = createOptsWithMessages([]);
      renderHook(() => useWindowCallbacks(opts));
      act(() => {
        window.setSessionId!('A');
        window.onStreamStart!();
        window.onContentDelta!('first');
      });
      try {
        window.__sessionTransitioning = true;
        prepareSessionTransition('B', () => {});
        act(() => window.onStreamEnd!(10));
        expect(buffer.current).toMatchObject([{ content: 'first', __turnId: 1, isStreaming: false }]);
        expect(completed()).toHaveLength(1);
      } finally {
        finishSessionTransition();
        window.__sessionTransitioning = false;
      }

      act(() => {
        window.clearMessages!();
        window.setSessionId!('B');
        window.onStreamStart!();
        window.onContentDelta!('second');
      });
      vi.mocked(opts.setLoading).mockClear();
      act(() => window.onStreamEnd!('10'));
      expect(opts.isStreamingRef.current).toBe(true);
      expect(opts.setLoading).not.toHaveBeenCalled();
      expect(completed()).toHaveLength(1);
      act(() => {
        window.onStreamEnd!(11);
        window.onStreamEnd!(11);
      });
      expect(buffer.current).toMatchObject([{ content: 'second', __turnId: 2, isStreaming: false }]);
      expect(opts.setLoading).toHaveBeenCalledExactlyOnceWith(false);
      expect(completed()).toHaveLength(2);
    });

    it.each([['codex', 1], ['claude', 0]] as const)(
      'keeps a new submission pending during a late %s end without an active stream',
      (provider, notifications) => {
        const opts = createOptions({ currentProviderRef: { current: provider } });
        renderHook(() => useWindowCallbacks(opts));
        markPendingStreamStart('new-send');
        try {
          act(() => window.onStreamEnd!(10));
          expect(window.__pendingStreamClientMessageId).toBe('new-send');
          expect(opts.setLoading).not.toHaveBeenCalled();
          expect(completed()).toHaveLength(notifications);
        } finally {
          clearPendingStreamStart();
        }
      },
    );

    it('second onStreamEnd for same turn is ignored', () => {
      const opts = createOptions();
      // Simulate streaming state
      opts.streamingTurnIdRef.current = 5;
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 0;
      opts.turnIdCounterRef.current = 5;

      renderHook(() => useWindowCallbacks(opts));

      // Simulate onStreamStart to set up streaming state
      act(() => {
        window.onStreamStart!();
      });

      const turnId = opts.streamingTurnIdRef.current;

      // First onStreamEnd — should process
      act(() => {
        window.onStreamEnd!('10');
      });
      expect(window.__streamEndProcessedTurnId).toBe(turnId);

      // Record call count after first onStreamEnd
      const callsAfterFirstEnd = (opts.setStreamingActive as any).mock.calls.length;

      // Second onStreamEnd with same turn — should be no-op
      act(() => {
        window.onStreamEnd!('10');
      });

      // setStreamingActive should not have been called again (idempotency)
      expect((opts.setStreamingActive as any).mock.calls.length).toBe(callsAfterFirstEnd);
    });

    it('onStreamStart clears __streamEndProcessedTurnId for next turn', () => {
      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      // Simulate a completed turn
      window.__streamEndProcessedTurnId = 3;

      // New turn starts
      act(() => {
        window.onStreamStart!();
      });

      expect(window.__streamEndProcessedTurnId).toBeUndefined();
    });
  });

  // ===== Interrupted tool_use cleanup on stream end =====
  describe('onStreamEnd marks unresolved tool_use as interrupted', () => {
    it('adds tool_use IDs without matching tool_result to __deniedToolIds', () => {
      // Setup: last assistant has 3 tool_use blocks, but the following user
      // message only carries the first one's tool_result. This mirrors the
      // <turn_aborted> scenario where Codex interrupted mid-batch.
      const assistantWithThreeTools: ClaudeMessage = {
        type: 'assistant',
        content: 'running batch',
        raw: {
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'bash', input: { command: 'echo a' } },
            { type: 'tool_use', id: 'tool-2', name: 'bash', input: { command: 'echo b' } },
            { type: 'tool_use', id: 'tool-3', name: 'bash', input: { command: 'echo c' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const userWithOneResult: ClaudeMessage = {
        type: 'user',
        content: '',
        raw: {
          content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const { opts } = createOptsWithMessages([assistantWithThreeTools, userWithOneResult]);
      renderHook(() => useWindowCallbacks(opts));

      act(() => { window.onStreamStart!(); });
      act(() => { window.onStreamEnd!('5'); });

      expect(window.__deniedToolIds?.has('tool-1')).toBe(false);
      expect(window.__deniedToolIds?.has('tool-2')).toBe(true);
      expect(window.__deniedToolIds?.has('tool-3')).toBe(true);
    });

    it('does not pollute __deniedToolIds when every tool_use has a tool_result', () => {
      const assistant: ClaudeMessage = {
        type: 'assistant',
        content: '',
        raw: {
          content: [
            { type: 'tool_use', id: 'tool-x', name: 'bash', input: { command: 'ls' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const user: ClaudeMessage = {
        type: 'user',
        content: '',
        raw: {
          content: [{ type: 'tool_result', tool_use_id: 'tool-x', content: 'done' }],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const { opts } = createOptsWithMessages([assistant, user]);
      renderHook(() => useWindowCallbacks(opts));

      act(() => { window.onStreamStart!(); });
      act(() => { window.onStreamEnd!('5'); });

      expect(window.__deniedToolIds?.has('tool-x')).toBe(false);
    });

    it('REGRESSION: parallel tool_use with SEPARATE tool_result user messages are not falsely denied', () => {
      // Backend (ClaudeMessageHandler.handleToolResult) creates ONE user message
      // per tool_result — so 3 parallel tool_use produce 3 consecutive user
      // messages, each carrying a single tool_result. collectUnresolvedToolUseIds
      // 'lastTurn' only inspects messages[i+1]; if it does not look beyond the
      // first result message it will falsely flag tool-2 / tool-3 as interrupted.
      const assistant: ClaudeMessage = {
        type: 'assistant',
        content: 'running parallel batch',
        raw: {
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'bash', input: { command: 'echo a' } },
            { type: 'tool_use', id: 'tool-2', name: 'bash', input: { command: 'echo b' } },
            { type: 'tool_use', id: 'tool-3', name: 'bash', input: { command: 'echo c' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const resultFor = (id: string): ClaudeMessage => ({
        type: 'user',
        content: '',
        raw: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } as never,
        timestamp: new Date().toISOString(),
      });
      const { opts } = createOptsWithMessages([assistant, resultFor('tool-1'), resultFor('tool-2'), resultFor('tool-3')]);
      renderHook(() => useWindowCallbacks(opts));

      act(() => { window.onStreamStart!(); });
      act(() => { window.onStreamEnd!('5'); });

      expect(window.__deniedToolIds?.has('tool-1')).toBe(false);
      expect(window.__deniedToolIds?.has('tool-2')).toBe(false);
      expect(window.__deniedToolIds?.has('tool-3')).toBe(false);
    });

    it('historyLoadComplete scans ALL turns and marks orphan tool_use as denied', () => {
      // Simulates loading a Codex history with two aborted batches across
      // separate turns. The "lastTurn" heuristic used by onStreamEnd would
      // miss the first batch — historyLoadComplete must use scope='all'.
      const turnA: ClaudeMessage = {
        type: 'assistant',
        content: 'batch A',
        raw: {
          content: [
            { type: 'tool_use', id: 'A-1', name: 'bash', input: { command: 'a1' } },
            { type: 'tool_use', id: 'A-2', name: 'bash', input: { command: 'a2' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const turnAResults: ClaudeMessage = {
        type: 'user',
        content: '',
        raw: { content: [{ type: 'tool_result', tool_use_id: 'A-1', content: 'ok' }] } as never,
        timestamp: new Date().toISOString(),
      };
      const turnB: ClaudeMessage = {
        type: 'assistant',
        content: 'batch B',
        raw: {
          content: [
            { type: 'tool_use', id: 'B-1', name: 'bash', input: { command: 'b1' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      // No tool_result for B-1 either.

      const buffer = { current: [turnA, turnAResults, turnB] as ClaudeMessage[] };
      const setMessages = vi.fn((value: ClaudeMessage[] | ((prev: ClaudeMessage[]) => ClaudeMessage[])) => {
        buffer.current = typeof value === 'function'
          ? (value as (prev: ClaudeMessage[]) => ClaudeMessage[])(buffer.current)
          : value;
      });
      const opts = createOptions({ setMessages: setMessages as never });
      renderHook(() => useWindowCallbacks(opts));

      act(() => { window.historyLoadComplete!(); });

      // A-1 is resolved (has tool_result), A-2 and B-1 are orphans from two turns
      expect(window.__deniedToolIds?.has('A-1')).toBe(false);
      expect(window.__deniedToolIds?.has('A-2')).toBe(true);
      expect(window.__deniedToolIds?.has('B-1')).toBe(true);
    });

    it('onStreamEnd only scans the LAST turn, leaving earlier-turn orphans alone', () => {
      // Design contract (NOT a bug): during a LIVE stream only the active turn can
      // have stragglers — every earlier turn already received its tool_results
      // before the next turn began. onStreamEnd therefore uses scope='lastTurn'
      // as a hot-path optimization (see streamingCallbacks.ts). This test pins
      // that behavior so a future "just switch it to 'all'" change is caught:
      // 'all' would re-scan the whole conversation on every normal turn end.
      // Multi-turn orphan cleanup is the job of historyLoadComplete (scope='all').
      const turnA: ClaudeMessage = {
        type: 'assistant',
        content: 'batch A',
        raw: {
          content: [
            { type: 'tool_use', id: 'old-A', name: 'bash', input: { command: 'a' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      // No tool_result for old-A — but it belongs to an earlier turn.
      const turnB: ClaudeMessage = {
        type: 'assistant',
        content: 'batch B',
        raw: {
          content: [
            { type: 'tool_use', id: 'last-B', name: 'bash', input: { command: 'b' } },
          ],
        } as never,
        timestamp: new Date().toISOString(),
      };
      const { opts } = createOptsWithMessages([turnA, turnB]);
      renderHook(() => useWindowCallbacks(opts));

      act(() => { window.onStreamStart!(); });
      act(() => { window.onStreamEnd!('5'); });

      // last-B (most recent turn) is flagged; old-A (earlier turn) is intentionally NOT.
      expect(window.__deniedToolIds?.has('last-B')).toBe(true);
      expect(window.__deniedToolIds?.has('old-A')).toBe(false);
    });

    // NOTE: The legacy `onPermissionDenied still marks unresolved tool_use`
    // test was removed. It asserted that onPermissionDenied works in isolation,
    // but the backend (ClaudeChatWindow.interruptDueToPermissionDenial) ALWAYS
    // calls onStreamEnd immediately after onPermissionDenied in the same EDT
    // block, so the isolated scenario never happens in production. The real
    // sequence is now covered by the integration test in the
    // "onPermissionDenied → onStreamEnd integration" describe block below.

    it('stale backend snapshot during streaming must not redirect streamingMessageIndexRef to prior-turn assistant', () => {
      stubSynchronousTimers();

      const assistant1: ClaudeMessage = {
        type: 'assistant',
        content: 'Using tool',
        timestamp: '2026-01-01T00:00:01Z',
        __turnId: 1,
        isStreaming: false,
        raw: {
          message: {
            content: [
              { type: 'tool_use', id: 't1', name: 'bash', input: { command: 'ls' } },
              { type: 'text', text: 'Using tool' },
            ],
          },
        } as never,
      };
      const userToolResult: ClaudeMessage = {
        type: 'user', content: '', timestamp: '2026-01-01T00:00:02Z',
        raw: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } as never,
      };

      const initialMessages: ClaudeMessage[] = [
        { type: 'user', content: 'question', timestamp: '2026-01-01T00:00:00Z' },
        assistant1,
        userToolResult,
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      // Simulate that turn 1 already completed
      opts.turnIdCounterRef.current = 1;

      renderHook(() => useWindowCallbacks(opts));

      // --- Turn 2: onStreamStart creates new assistant at the end ---
      act(() => { window.onStreamStart!(); });

      // Verify the updater appended the new assistant with __turnId=2
      expect(buffer.current.length).toBe(4);
      expect(buffer.current[3]).toMatchObject({
        type: 'assistant',
        isStreaming: true,
        __turnId: 2,
      });

      const correctStreamingIdx = opts.streamingMessageIndexRef.current;
      expect(correctStreamingIdx).toBe(3);

      // --- Stale backend snapshot arrives (still only has assistant1) ---
      const staleSnapshot = [
        { type: 'user', content: 'question', timestamp: '2026-01-01T00:00:00Z' },
        {
          type: 'assistant',
          content: 'Using tool',
          timestamp: '2026-01-01T00:00:01Z',
          __turnId: 1,
          raw: {
            message: {
              content: [
                { type: 'tool_use', id: 't1', name: 'bash', input: { command: 'ls' } },
                { type: 'text', text: 'Using tool' },
              ],
            },
          },
        },
        { type: 'user', content: '', timestamp: '2026-01-01T00:00:02Z',
          raw: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      ];

      act(() => {
        window.updateMessages!(JSON.stringify(staleSnapshot));
      });

      // streamingMessageIndexRef must NOT be redirected to index 1 (assistant1)
      expect(opts.streamingMessageIndexRef.current).toBe(correctStreamingIdx);
    });

    it('guard branch: stale snapshot with equal length bypasses preserveLatestMessagesOnShrink and still preserves index', () => {
      stubSynchronousTimers();

      const assistant1: ClaudeMessage = {
        type: 'assistant',
        content: 'First reply',
        timestamp: '2026-01-01T00:00:01Z',
        __turnId: 1,
        isStreaming: false,
        raw: {
          message: {
            content: [{ type: 'text', text: 'First reply' }],
          },
        } as never,
      };

      const initialMessages: ClaudeMessage[] = [
        { type: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00Z' },
        assistant1,
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.turnIdCounterRef.current = 1;

      renderHook(() => useWindowCallbacks(opts));

      // --- Turn 2: onStreamStart creates new assistant at the end ---
      act(() => { window.onStreamStart!(); });

      expect(buffer.current.length).toBe(3);
      expect(buffer.current[2]).toMatchObject({
        type: 'assistant',
        isStreaming: true,
        __turnId: 2,
      });

      const correctStreamingIdx = opts.streamingMessageIndexRef.current;
      expect(correctStreamingIdx).toBe(2);

      // --- Stale backend snapshot with SAME length as prev (3 messages) ---
      // preserveLatestMessagesOnShrink sees patched.length(3) >= prev.length(3)
      // and returns early, so findLastAssistantIndex finds assistant1 (__turnId=1).
      // The guard must block the stale redirect.
      const staleSnapshot = [
        { type: 'user', content: 'hello', timestamp: '2026-01-01T00:00:00Z' },
        {
          type: 'assistant',
          content: 'First reply',
          timestamp: '2026-01-01T00:00:01Z',
          __turnId: 1,
          raw: { message: { content: [{ type: 'text', text: 'First reply' }] } },
        },
        // Extra user message makes the snapshot length (3) >= prev length (3),
        // preventing preserveLatestMessagesOnShrink from re-appending the streaming assistant.
        { type: 'user', content: 'extra', timestamp: '2026-01-01T00:00:02Z' },
      ];

      act(() => {
        window.updateMessages!(JSON.stringify(staleSnapshot));
      });

      // streamingMessageIndexRef must NOT be redirected to index 1 (assistant1)
      expect(opts.streamingMessageIndexRef.current).not.toBe(1);
      // It must point to the correct streaming assistant (__turnId=2)
      const finalIdx = opts.streamingMessageIndexRef.current;
      expect(buffer.current[finalIdx]).toMatchObject({
        type: 'assistant',
        __turnId: 2,
      });
    });

    it('skips text-only snapshots but accepts equal-length tool and thinking edits', () => {
      vi.useFakeTimers();
      const snapshot = (text: string, command: string, thinking: string): ClaudeMessage[] => [{
        type: 'assistant', content: text, raw: { content: [
          { type: 'text', text },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command } },
          { type: 'thinking', thinking },
        ] },
      }];
      const initial = snapshot('a', 'ls', 'one');
      const { opts, buffer } = createOptsWithMessages(initial);
      opts.extractRawBlocks = raw => {
        const blocks = typeof raw === 'object' ? raw?.content : undefined;
        return Array.isArray(blocks) ? blocks as Record<string, unknown>[] : [];
      };
      opts.isStreamingRef.current = true;
      renderHook(() => useWindowCallbacks(opts));
      const deliver = (messages: ClaudeMessage[]) => act(() => {
        window.updateMessages!(JSON.stringify(messages));
        vi.advanceTimersByTime(16);
      });

      deliver(snapshot('ab', 'ls', 'one'));
      expect(buffer.current).toBe(initial);
      const toolEdit = snapshot('ab', 'cd', 'one');
      deliver(toolEdit);
      expect(buffer.current[0].raw).toEqual(toolEdit[0].raw);
      const thinkingEdit = snapshot('ab', 'cd', 'two');
      deliver(thinkingEdit);
      expect(buffer.current[0].raw).toEqual(thinkingEdit[0].raw);
    });

    it('defers delta rendering until a pending structural snapshot is processed', () => {
      vi.useFakeTimers();
      // Delta renderers schedule via setTimeout (like the updateMessages batch
      // timer); spy it to count new schedulings while keeping fake-timer behaviour.
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onStreamStart!();
        window.updateMessages!(JSON.stringify([
          {
            type: 'assistant',
            content: 'snapshot',
            raw: {
              message: {
                content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }],
              },
            },
          },
        ]), 1);
        window.onContentDelta!('delta-after-snapshot');
      });

      expect(opts.streamingContentRef.current).toBe('delta-after-snapshot');
      // Only the snapshot's own 16ms batching timer is pending — delta rendering
      // scheduled nothing while the structural snapshot is unprocessed.
      const schedulingsAfterDefer = setTimeoutSpy.mock.calls.length;

      act(() => {
        vi.advanceTimersByTime(16);
      });

      // Snapshot processed; the deferred flush scheduled content + thinking renders.
      expect(setTimeoutSpy.mock.calls.length).toBe(schedulingsAfterDefer + 2);
    });

    it('onBlockReset keeps streaming refs cumulative across turns (single assistant message)', () => {
      stubSynchronousTimers();

      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      // Start streaming
      act(() => { window.onStreamStart!(); });
      expect(opts.isStreamingRef.current).toBe(true);

      // Simulate first turn's thinking + content deltas
      act(() => { window.onThinkingDelta!('Turn1Thinking'); });
      act(() => { window.onContentDelta!('Turn1Content'); });

      // Block reset signal arrives (a new assistant turn within the same
      // stream). The Java layer keeps ONE assistant message for the whole
      // turn and appends each turn's text/thinking as additional raw blocks,
      // so the frontend must keep accumulating to preserve the prefix earlier
      // turns contributed. Clearing here would break prefix reconciliation.
      act(() => { window.onBlockReset!(); });

      // Refs are intentionally retained, NOT cleared.
      expect(opts.streamingThinkingRef.current).toBe('Turn1Thinking');
      expect(opts.streamingContentRef.current).toBe('Turn1Content');
      expect(opts.isStreamingRef.current).toBe(true);

      // Second turn's deltas append to the cumulative buffer.
      act(() => { window.onThinkingDelta!('Turn2Thinking'); });
      expect(opts.streamingThinkingRef.current).toBe('Turn1ThinkingTurn2Thinking');

      act(() => { window.onContentDelta!('Turn2Content'); });
      expect(opts.streamingContentRef.current).toBe('Turn1ContentTurn2Content');

      // Cross-turn separation is enforced downstream by the sync functions'
      // trailing-block guard (see useStreamingMessages.test.ts: "does not
      // overwrite a finalized thinking block when the new turn's own block has
      // not arrived yet"), NOT by clearing the buffers here.
    });

    it('onBlockReset is ignored when stream is not active', () => {
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
      vi.stubGlobal('cancelAnimationFrame', vi.fn());

      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      // Stream is NOT active
      expect(opts.isStreamingRef.current).toBe(false);

      // Pre-populate refs (simulating stale state)
      opts.streamingThinkingRef.current = 'StaleThinking';
      opts.streamingContentRef.current = 'StaleContent';

      // Block reset arrives when stream is not active
      act(() => { window.onBlockReset!(); });

      // Refs should NOT be cleared (stale signal ignored)
      expect(opts.streamingThinkingRef.current).toBe('StaleThinking');
      expect(opts.streamingContentRef.current).toBe('StaleContent');
    });
  });

  describe('queued snapshot consumption at stream end', () => {
    it.each([
      [null, 3, false], ['', 3, false], ['{', 3, true], ['null', 3, true],
      ['{}', 3, false], ['"text"', 3, false], ['[]', 8, false],
    ] as const)('retains live content and gates the sequence for %j', (json, sequence, warns) => {
      const { opts, buffer } = createOptsWithMessages([]);
      renderHook(() => useWindowCallbacks(opts));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        act(() => {
          window.onStreamStart!();
          window.onContentDelta!('live');
          window.__pendingUpdateJson = json;
          window.__pendingUpdateSequence = 8;
          window.onStreamEnd!(3);
        });
        expect(buffer.current).toMatchObject([{ content: 'live', isStreaming: false }]);
        expect(window.__minAcceptedUpdateSequence).toBe(sequence);
        expect(window.__pendingUpdateJson).toBeNull();
        expect(warn.mock.calls.some(([message]) => String(message).includes('__pendingUpdateJson'))).toBe(warns);
      } finally {
        warn.mockRestore();
      }
    });

    const result = (id: string) => ({
      type: 'user', content: '[tool_result]', raw: { content: [{ type: 'tool_result', tool_use_id: id, content: id }] },
    });

    it.each(['object', 'string'])('recovers the last assistant with %s raw and ordered, unique results', shape => {
      const { opts, buffer } = createOptsWithMessages([]);
      renderHook(() => useWindowCallbacks(opts));
      const raw = { message: { content: [
        { type: 'text', text: 'final' },
        ...['a', 'b', 'open'].map(id => ({ type: 'tool_use', name: 'Read', id, input: {} })),
      ] } };
      act(() => {
        window.onStreamStart!();
        window.updateMessages!(JSON.stringify([
          { type: 'assistant', content: 'older' },
          { type: 'assistant', content: 'final', raw: shape === 'string' ? JSON.stringify(raw) : raw },
          result('b'), result('b'), result('a'),
        ]), '8');
        window.onStreamEnd!();
      });
      expect(buffer.current).toMatchObject([
        { content: 'final', raw, isStreaming: false, __turnId: 1 }, result('b'), result('a'),
      ]);
      expect(window.__deniedToolIds).toEqual(new Set(['open']));
      expect(window.__minAcceptedUpdateSequence).toBe(8);
      expect(window.__pendingUpdateTimer).toBeNull();
    });

    it.each([
      ['claude', false, true], ['claude', true, false], ['gemini', false, false],
    ] as const)('checks %s compaction before cancelling the batch (ordinary user=%s)', (provider, user, flush) => {
      const { opts } = createOptsWithMessages([]);
      opts.currentProviderRef.current = provider;
      renderHook(() => useWindowCallbacks(opts));
      act(() => window.onStreamStart!());
      const callbacks = window as Required<Pick<Window, '__flushPendingUpdateMessages' | '__cancelPendingUpdateMessages'>>;
      const flushSpy = vi.spyOn(callbacks, '__flushPendingUpdateMessages');
      const cancelSpy = vi.spyOn(callbacks, '__cancelPendingUpdateMessages');
      try {
        act(() => {
          window.updateMessages!(JSON.stringify([
            { type: 'user', content: 'summary', raw: { isCompactSummary: true } },
            result('done'),
            ...(user ? [{ type: 'user', content: 'next' }] : []),
          ]), '8');
          window.onStreamEnd!();
        });
        expect(flushSpy).toHaveBeenCalledTimes(flush ? 1 : 0);
        expect(cancelSpy).toHaveBeenCalledOnce();
        if (flush) expect(flushSpy).toHaveBeenCalledBefore(cancelSpy);
      } finally {
        flushSpy.mockRestore();
        cancelSpy.mockRestore();
      }
    });
  });

  const renderStreamingCallbacks = (provider = 'claude') => renderHook(() => {
    const [messages, setMessages] = useState<ClaudeMessage[]>([]);
    useWindowCallbacks(createOptions({ setMessages, currentProviderRef: { current: provider }, ...useStreamingMessages() }));
    return messages;
  });

  it('commits the full prefix when stream end follows a requested replay in the same batch', async () => {
    const { result } = renderStreamingCallbacks();
    const question = { type: 'user', content: 'question', raw: { clientMessageId: 'cm' } };
    const reply = { type: 'assistant', content: 'done' };
    const earlier = [{ type: 'user', content: 'earlier' }, { type: 'assistant', content: 'ok' }];
    act(() => window.updateMessages?.(JSON.stringify([question]), 1));
    act(() => window.onStreamStart?.());
    act(() => window.updateMessageTail?.(JSON.stringify([reply]), 3, 2));
    await Promise.resolve();
    expect(window.sendToJava).toHaveBeenCalledWith('request_transcript_replay:');
    act(() => {
      window.updateMessages?.(JSON.stringify([...earlier, question, reply]), 3);
      window.onStreamEnd?.('3');
    });
    expect(result.current.map(row => row.content)).toEqual(['earlier', 'ok', 'question', 'done']);
    act(() => window.updateMessageTail?.(JSON.stringify([reply, { type: 'user', content: 'next' }]), 3, 4));
    expect(result.current).toHaveLength(5);
  });

  describe.each(['rendered', 'pending'])('stream end with a %s snapshot', stage => {
    const question = { type: 'user', content: 'question' };
    const tool = (id: string) => ({ type: 'tool_use', id, name: 'bash', input: {} });
    const text = (value: string) => ({ type: 'text', text: value });

    function startTurn(provider = 'gemini') {
      vi.useFakeTimers();
      const { result } = renderStreamingCallbacks(provider);
      act(() => window.updateMessages!(JSON.stringify([question]), 1));
      act(() => window.onStreamStart!());
      return result;
    }

    // A timer may commit the last snapshot before stop, or stop may consume it in the same batch.
    function finishTurn(snapshot: string) {
      if (stage === 'rendered') {
        act(() => {
          window.updateMessages!(snapshot, 3);
          vi.advanceTimersByTime(120);
        });
      }
      act(() => {
        if (stage === 'pending') window.updateMessages!(snapshot, 3);
        window.onStreamEnd!('3');
        vi.advanceTimersByTime(200);
      });
    }

    function snapshotOf(content: string, blocks: unknown[], metadata: Record<string, unknown> = {}) {
      return JSON.stringify([question, {
        type: 'assistant', content, raw: { type: 'assistant', message: { content: blocks }, ...metadata },
      }]);
    }

    it.each([
      { turnUsage: { input_tokens: 73, output_tokens: 16 } },
      { turnCostUsd: 0.012 },
    ])('keeps turn metadata arriving without a text change (%j)', metadata => {
      const messages = startTurn();
      const blocks = [text('answer')];
      act(() => {
        window.onContentDelta!('answer');
        window.updateMessages!(snapshotOf('answer', blocks), 2);
        vi.advanceTimersByTime(120);
      });
      finishTurn(snapshotOf('answer', blocks, metadata));
      expect(messages.current[1].raw).toMatchObject(metadata);
    });

    it('splits streamed thinking around a late tool without repeating the second thought', () => {
      const messages = startTurn();
      const thought = (value: string) => ({ type: 'thinking', thinking: value, text: value });
      act(() => {
        window.onThinkingDelta!('first');
        window.updateMessages!(snapshotOf('', [thought('first')]), 2);
        vi.advanceTimersByTime(120);
      });
      act(() => {
        window.onThinkingDelta!('second');
        vi.advanceTimersByTime(100);
      });
      const blocks = [thought('first'), tool('t'), thought('second'), text('done')];
      finishTurn(snapshotOf('done', blocks));
      expect(messages.current[1]).toMatchObject({ content: 'done', raw: { message: { content: blocks } } });
    });

    it.each([
      { opening: 'A', tail: 'A more', suffix: '!', delay: 80 },
      { opening: 'A', tail: 'A more', suffix: ' longer', delay: 0 },
    ])('keeps the newer suffix "$suffix" after an inserted tool', ({ opening, tail, suffix, delay }) => {
      const messages = startTurn();
      act(() => {
        window.onContentDelta!(tail);
        window.updateMessages!(snapshotOf(tail, [tool('t'), text(tail)]), 2);
        vi.advanceTimersByTime(120);
      });
      act(() => {
        window.onContentDelta!(suffix);
        vi.advanceTimersByTime(delay);
      });
      const start = [tool('t'), text(opening), tool('u')];
      finishTurn(snapshotOf(opening + tail, [...start, text(tail)]));
      expect(messages.current[1]).toMatchObject({
        content: opening + tail + suffix,
        raw: { message: { content: [...start, text(tail + suffix)] } },
      });
    });

    it('keeps a buffered suffix after an earlier segment is inserted before two streamed blocks', () => {
      const messages = startTurn();
      const initial = [tool('t'), text('first'), tool('u'), text('tail')];
      act(() => {
        window.onContentDelta!('firsttail');
        window.updateMessages!(snapshotOf('firsttail', initial), 2);
        vi.advanceTimersByTime(120);
      });
      act(() => window.onContentDelta!(' longer'));
      const prefix = [tool('t'), text('X'), tool('v'), text('first'), tool('u')];
      finishTurn(snapshotOf('Xfirsttail', [...prefix, text('tail')]));
      expect(messages.current[1]).toMatchObject({
        content: 'Xfirsttail longer', raw: { message: { content: [...prefix, text('tail longer')] } },
      });
    });

    it('keeps a repeated opening and closing segment with a newer local suffix', () => {
      const messages = startTurn();
      act(() => {
        window.onContentDelta!('AA!');
        vi.advanceTimersByTime(100);
      });
      finishTurn(snapshotOf('AA', [text('A'), tool('t'), text('A')]));
      expect(messages.current[1]).toMatchObject({
        content: 'AA!', raw: { message: { content: [text('A'), tool('t'), text('A!')] } },
      });
    });

    it.each(['', 'after', 'after!'])('preserves the late tool boundary with backend suffix "%s"', suffix => {
      const messages = startTurn();
      const opening = text('before');
      act(() => {
        window.onContentDelta!('before');
        window.updateMessages!(JSON.stringify([
          question, { type: 'assistant', content: 'before', raw: { message: { content: [opening] } } },
        ]), 2);
        vi.advanceTimersByTime(120);
      });
      act(() => {
        window.onContentDelta!('after!');
        vi.advanceTimersByTime(60);
      });
      expect(messages.current[1].raw).toMatchObject({ message: { content: [text('beforeafter!')] } });

      const blocks = [opening, tool('t')];
      if (suffix) blocks.push(text(suffix));
      const toolResult = { type: 'user', content: '[tool_result]', raw: { message: {
        content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }],
      } } };
      finishTurn(JSON.stringify([
        question, { type: 'assistant', content: 'before' + suffix, raw: { message: { content: blocks } } }, toolResult,
      ]));
      expect(messages.current).toMatchObject([question, {
        content: 'beforeafter!', isStreaming: false,
        raw: { message: { content: [opening, tool('t'), text('after!')] } },
      }, toolResult]);
    });

    it.each([
      { delta: '', prefix: '' },
      { delta: 'A more', prefix: '' },
      { delta: 'First. A more', prefix: 'First. ' },
    ])('keeps a growing tail after an inserted tool (delta="$delta")', ({ delta, prefix }) => {
      const messages = startTurn();
      const start = prefix ? [text(prefix), tool('t')] : [tool('t')];
      const initial = [...start, text('A more')];
      const replay = [...start, text('A'), tool('u'), text('A more!'), tool('v')];
      act(() => {
        if (delta) window.onContentDelta!(delta);
        window.updateMessages!(JSON.stringify([
          question, { type: 'assistant', content: prefix + 'A more', raw: { message: { content: initial } } },
        ]), 2);
        vi.advanceTimersByTime(120);
      });
      expect(messages.current[1].raw).toMatchObject({ message: { content: initial } });
      finishTurn(JSON.stringify([
        question, { type: 'assistant', content: prefix + 'AA more!', raw: { message: { content: replay } } },
      ]));
      expect(messages.current).toMatchObject([question, {
        content: prefix + 'AA more!', isStreaming: false, raw: { message: { content: replay } },
      }]);
    });

    it.each([
      { inserted: 'X', first: 'A', last: 'B' },
      { inserted: 'A', first: 'AB', last: 'C' },
    ])('accepts "$inserted" before streamed segments "$first" and "$last"', ({ inserted, first, last }) => {
      const messages = startTurn();
      const initial = [tool('t'), text(first), tool('u'), text(last)];
      const replay = [tool('t'), text(inserted), tool('v'), text(first), tool('u'), text(last + '!')];
      const answer = inserted + first + last + '!';
      act(() => {
        window.onContentDelta!(first + last);
        window.updateMessages!(JSON.stringify([
          question, { type: 'assistant', content: first + last, raw: { message: { content: initial } } },
        ]), 2);
        vi.advanceTimersByTime(120);
      });
      expect(messages.current[1].raw).toMatchObject({ message: { content: initial } });
      finishTurn(JSON.stringify([
        question, { type: 'assistant', content: answer, raw: { message: { content: replay } } },
      ]));
      expect(messages.current).toMatchObject([question, {
        content: answer, isStreaming: false, raw: { message: { content: replay } },
      }]);
    });

    it.each([false, true])('respects a recorded boundary before a tool (already rendered=%s)', toolVisible => {
      const messages = startTurn('claude');
      const snapshot = (ids: string[]) => JSON.stringify([
        question, { type: 'assistant', content: 'before', raw: { message: { content: [text('before'), ...ids.map(tool)] } } },
      ]);
      act(() => {
        window.onContentDelta!('before!');
        window.onBlockReset!();
        window.updateMessages!(snapshot(toolVisible ? ['t'] : []), 2);
        vi.advanceTimersByTime(120);
      });
      expect(messages.current[1].raw).toMatchObject({
        message: { content: toolVisible ? [text('before!'), tool('t')] : [text('before!')] },
      });
      finishTurn(snapshot(['t', 'u']));
      expect(messages.current).toMatchObject([question, {
        content: 'before!', isStreaming: false,
        raw: { message: { content: [text('before!'), tool('t'), tool('u')] } },
      }]);
    });
  });

  it('adopts an authoritative snapshot that restores text above a tool', () => {
    vi.useFakeTimers();
    const { result } = renderStreamingCallbacks('gemini');
    const question: ClaudeMessage = { type: 'user', content: 'question' };
    const thinking = { type: 'thinking', thinking: 'plan', text: 'plan' };
    const tool = { type: 'tool_use', id: 'call_1', name: 'run_command', input: {} };
    const text = { type: 'text', text: 'answer' };
    act(() => window.updateMessages!(JSON.stringify([question]), 1));
    act(() => window.onStreamStart!());
    for (const [index, content] of [[thinking, tool, text], [thinking, text, tool]].entries()) {
      const answer = { type: 'assistant', content: 'answer', raw: { message: { content } } };
      act(() => {
        window.updateMessages!(JSON.stringify([question, answer]), index + 2);
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([question, answer]);
    }
  });

  describe('Claude automatic compaction mid-turn', () => {
    const question: ClaudeMessage = { type: 'user', content: 'question' };
    const text = (value: string): ClaudeContentOrResultBlock => ({ type: 'text', text: value });
    const tool: ClaudeContentOrResultBlock = { type: 'tool_use', id: 'tool-1', name: 'Bash', input: {} };
    const boundary: ClaudeMessage = { type: 'system', raw: { subtype: 'compact_boundary' } };
    const summary: ClaudeMessage = { type: 'user', content: 'Summary', raw: { isCompactSummary: true } };
    const assistant = (content: string, blocks: ClaudeContentOrResultBlock[] = [text(content)]): ClaudeMessage => ({
      type: 'assistant', content, raw: { message: { content: blocks } },
    });
    const first = assistant('before');
    const toolOnly = assistant('', [tool]);
    const compacted = [question, first, boundary, summary];
    const closed = { type: 'assistant', content: 'before', isStreaming: false };
    const live = { type: 'assistant', content: 'after', isStreaming: true };

    beforeEach(() => { vi.useFakeTimers(); });

    const renderDelta = (delta: string) => act(() => {
      window.onContentDelta!(delta);
      vi.advanceTimersToNextTimer();
    });

    const sendSnapshot = (mode: 'full' | 'tail', rows: ClaudeMessage[], baseIndex: number, sequence?: number) => {
      if (mode === 'full') window.updateMessages!(JSON.stringify(rows), sequence);
      else window.updateMessageTail!(JSON.stringify(rows.slice(baseIndex)), baseIndex, sequence);
    };

    const startStream = (history: ClaudeMessage[] = [question]) => {
      const { result } = renderStreamingCallbacks();
      act(() => window.updateMessages!(JSON.stringify(history), 1));
      act(() => window.onStreamStart!());
      return result;
    };
    const startWithReply = (history: ClaudeMessage[] = [question]) => {
      const result = startStream(history);
      act(() => {
        window.onContentDelta!('before');
        window.updateMessages!(JSON.stringify([...history, first]), 2);
        vi.advanceTimersToNextTimer();
      });
      return result;
    };

    const record = (uuid: string, content: string, timestamp?: number, total?: number): ClaudeMessage => ({
      type: 'assistant', content, raw: {
        uuid, ...(timestamp ? { timestamp } : {}), ...(total ? { turnUsage: { output_tokens: total } } : {}),
        message: { content: [text(content)], id: uuid, usage: { output_tokens: 1 } },
      } as ClaudeMessage['raw'],
    });

    it.each(['full', 'tail'] as const)('keeps a compacted turn when a %s replay ends at an earlier prompt', mode => {
      const old: ClaudeMessage[] = [
        { type: 'user', content: 'earlier', raw: { uuid: 'u-1' } },
        record('a-1', 'old answer'),
      ];
      const history = [...old, { ...question, raw: { uuid: 'u-2' } }];
      const result = startStream(history);
      const prefix = [...history, record('a-2', 'before')];
      act(() => {
        window.onContentDelta!('before');
        window.updateMessages!(JSON.stringify(prefix), 2);
        vi.advanceTimersByTime(50);
      });
      act(() => window.onCompactionBoundary!());
      act(() => {
        window.updateMessages!(JSON.stringify([...prefix, boundary, summary]), 3);
        vi.advanceTimersByTime(50);
      });
      renderDelta('after');
      const expected = ['earlier', 'old answer', 'question', 'before', undefined, 'Summary', 'after'];
      expect(result.current.map(row => row.content)).toEqual(expected);
      act(() => {
        sendSnapshot(mode, old, 1, 4);
        vi.advanceTimersByTime(50);
      });
      expect(result.current.map(row => row.content)).toEqual(expected);
    });

    it.each(['full', 'tail'] as const)('keeps the final delta on a late %s update after stopping before the marker arrives', mode => {
      const result = startWithReply();
      act(() => window.onCompactionBoundary!());
      renderDelta('after');
      act(() => window.onStreamEnd!('3'));
      const expected = ['question', 'before', 'after'];
      expect(result.current.map(row => row.content)).toEqual(expected);
      act(() => {
        sendSnapshot(mode, [question, record('persisted', 'before')], 1, 3);
        vi.advanceTimersByTime(50);
      });
      expect(result.current.map(row => row.content)).toEqual(expected);
    });

    it.each(['full', 'tail'] as const)('preserves the last restored fragment on a partial %s replay', mode => {
      const { result } = renderStreamingCallbacks();
      const prefix = [question, record('first', 'before'), boundary, summary, record('second', 'after')];
      const rows = [...prefix, record('third', 'final')];
      act(() => window.updateMessages!(JSON.stringify(rows), 1));
      act(() => {
        sendSnapshot(mode, prefix, 1, 2);
        vi.advanceTimersByTime(50);
      });
      expect(result.current.map(row => row.content)).toEqual(rows.map(row => row.content));
    });

    it.each(['full', 'prefix', 'tail'] as const)('replays a multi-row segment once on a %s update', mode => {
      const { result } = renderStreamingCallbacks();
      const prefix = [question, record('a', 'A'), record('b', 'B'), boundary, summary];
      const rows = [...prefix, record('final', 'Result.')];
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'Result.' }), '40');
        window.updateMessages!(JSON.stringify(rows), 40);
        vi.advanceTimersByTime(50);
      });
      for (const sequence of [40, 41]) {
        act(() => {
          sendSnapshot(mode === 'tail' ? 'tail' : 'full', mode === 'prefix' ? prefix : rows, 1, sequence);
          if (sequence === 41) window.onStreamEnd!('41');
          else vi.advanceTimersByTime(50);
        });
        expect(result.current).toMatchObject(rows);
      }
    });

    it.each(['full', 'tail'] as const)('keeps a stopped continuation when the first marker arrives by %s', mode => {
      const result = startWithReply();
      act(() => window.onCompactionBoundary!());
      renderDelta('after');
      act(() => window.onStreamEnd!('4'));
      const final = result.current.at(-1)!;
      expect(final).toMatchObject({ content: 'after', isStreaming: false, durationMs: expect.any(Number) });
      for (const sequence of [undefined, 4]) {
        act(() => sendSnapshot(mode, compacted, 2, sequence));
        expect(result.current).toMatchObject([...compacted, { content: 'after' }]);
        expect(result.current.at(-1)?.durationMs).toBe(final.durationMs);
      }
      act(() => sendSnapshot(mode, [...compacted, assistant('after')], 2, 5));
      expect(result.current).toMatchObject([...compacted, { content: 'after' }]);
    });

    it.each(['full', 'tail'] as const)('keeps the answer when a longer %s prefix stops at a tool result', mode => {
      const { result } = renderStreamingCallbacks();
      const output: ClaudeMessage = { type: 'user', content: '[tool_result]', raw: { message: {
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
      } } };
      const suffix = [boundary, summary, toolOnly, output];
      const final = record('final', 'Result.');
      const joined = [question, record('a', 'ABC'), ...suffix];
      const split = [question, record('a', 'A'), record('b', 'B'), record('c', 'C'), ...suffix];
      act(() => window.updateMessages!(JSON.stringify([...joined, final]), 1));
      for (const rows of [split, split, joined]) {
        act(() => sendSnapshot(mode, rows, 1));
        expect(result.current).toMatchObject([...rows, final]);
      }
    });

    it('aligns a regrouped prefix by segment and record before restoring later rows', () => {
      const { result } = renderStreamingCallbacks();
      const split = [question, record('a', 'A'), record('b', 'B'), record('c', 'C'), boundary, summary];
      const joined = [question, record('a', 'ABC'), boundary, summary];
      const final = record('final', 'Result.');
      const later = [{ ...question, content: 'Next' }, record('next', 'Result.')];
      const deliver = (rows: ClaudeMessage[]) => act(() => window.updateMessages!(JSON.stringify(rows)));
      deliver([...split, final]);
      for (let i = 0; i < 2; i++) {
        deliver([...joined, final]);
        expect(result.current).toMatchObject([...joined, final]);
      }
      deliver([...joined, final, ...later]);
      for (let i = 0; i < 2; i++) {
        deliver(split);
        expect(result.current).toMatchObject([...split, final, ...later]);
      }
    });

    it('does not copy a live durationMs across different assistant UUIDs after regrouping', () => {
      const { result } = renderStreamingCallbacks();
      const liveWithDuration: ClaudeMessage = { ...record('d', 'D'), __turnId: 1, durationMs: 500 };
      const split = [question, record('a', 'A'), record('b', 'B'), record('c', 'C'), liveWithDuration, boundary, summary];
      const final = record('final', 'Result.');
      act(() => window.updateMessages!(JSON.stringify([...split, final])));
      // Move final into the slot previously occupied by liveWithDuration (index 4).
      act(() => window.updateMessages!(JSON.stringify([question, record('a', 'ABCD'), boundary, summary, final])));
      expect(result.current[4]).toMatchObject({ content: 'Result.' });
      expect(result.current[4].durationMs).toBeUndefined();
    });

    it.each([undefined, 17])('shows one footer after repeated prefixes with authoritative usage %s', total => {
      const { result } = renderStreamingCallbacks();
      const prefix = [{ ...question, raw: { timestamp: 1000 } }, record('a', 'Before', 2000), boundary, summary];
      const final = record('b', 'After', 4000, total);
      act(() => window.updateMessages!(JSON.stringify(prefix)));
      expect(result.current[1].durationMs).toBe(1000);
      for (const rows of [[...prefix, final], prefix, prefix]) {
        act(() => window.updateMessages!(JSON.stringify(rows)));
        expect(result.current.filter(row => row.durationMs != null)).toMatchObject([{ content: 'After', durationMs: 3000 }]);
        expect(result.current.filter(row => typeof row.raw === 'object' && row.raw?.turnUsage))
          .toMatchObject([{ content: 'After', raw: { turnUsage: { output_tokens: total ?? 2 } } }]);
      }
    });

    it.each(['full', 'tail'] as const)('aligns two pending cuts before patching a %s snapshot', mode => {
      const messages = startStream();
      renderDelta('Initial.');
      act(() => window.onCompactionBoundary!());
      renderDelta('Checked.');
      act(() => window.onCompactionBoundary!());
      renderDelta('Checked. Again.');
      const rows = [question, assistant('Initial.'), boundary, assistant('Checked.'), boundary, assistant('Checked. Again.')];
      act(() => {
        sendSnapshot(mode, rows, 2, 5);
        vi.advanceTimersByTime(50);
      });
      act(() => window.onStreamEnd!('5'));
      expect(messages.current).toMatchObject([question, { content: 'Initial.' }, ...rows.slice(2)]);
    });

    it.each(['full', 'tail'] as const)('retains both continuations when a %s snapshot only reaches the first cut', mode => {
      const messages = startWithReply();
      act(() => window.onCompactionBoundary!());
      renderDelta('middle');
      act(() => window.onCompactionBoundary!());
      renderDelta('after');
      act(() => {
        sendSnapshot(mode, compacted, 2, 3);
        vi.advanceTimersByTime(50);
      });
      act(() => window.onStreamEnd!('3'));
      expect(messages.current).toMatchObject([
        question, closed, boundary, summary, { content: 'middle', isStreaming: false }, { content: 'after', isStreaming: false },
      ]);
    });

    it.each([
      ['full', 2], ['full', 3], ['tail', 2], ['tail', 3],
    ] as const)('keeps the first summary when a delayed %s ends at row %i', (mode, length) => {
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessageTail!(JSON.stringify([boundary, summary]), 2, 3);
      });
      renderDelta('middle');
      act(() => window.onCompactionBoundary!());
      renderDelta('after');
      act(() => {
        sendSnapshot(mode, compacted.slice(0, length), 1, 4);
        vi.advanceTimersByTime(50);
      });
      expect(messages.current).toMatchObject([
        question, closed, boundary, summary, { content: 'middle', isStreaming: false }, live,
      ]);
    });

    it.each(['before', ''])('keeps the replay baseline "%s" separate when stop precedes its numbered snapshot', before => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: before }), '40');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        window.onStreamEnd!('40');
      });
      act(() => window.updateMessages!(JSON.stringify(before ? [question, first] : [question]), 40));
      expect(result.current).toMatchObject([
        question, ...(before ? [closed] : []), { ...assistant('after'), isStreaming: false, durationMs: expect.any(Number) },
      ]);
    });

    it('keeps the live duration on the last closed row when replay arrives after stopping in the gap', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'before' }), '40');
        vi.advanceTimersByTime(100);
        window.onCompactionBoundary!();
        window.onStreamEnd!('40');
      });
      act(() => window.updateMessages!(JSON.stringify([question, first]), 40));
      expect(result.current).toMatchObject([question, { ...closed, durationMs: 100 }]);
    });

    it.each(['before', 'after'])('keeps replay text when snapshot 40 arrives %s the cut', order => {
      const { result } = renderStreamingCallbacks();
      const prefix = [question, assistant('Checked.')];
      const tail = [boundary, summary, assistant('Checked. Again.')];
      const snapshot = () => window.updateMessages!(JSON.stringify(prefix), 40);
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'Checked.' }), '40');
        if (order === 'before') snapshot();
        window.onCompactionBoundary!();
        window.onContentDelta!('Checked. Again.');
        if (order === 'after') snapshot();
        window.updateMessageTail!(JSON.stringify(tail), 2, 41);
        window.onStreamEnd!('41');
      });
      expect(result.current).toMatchObject([...prefix, ...tail]);
    });

    it('keeps a rendered continuation visible when the delayed replay replaces its prefix', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'Checked.' }), '40');
        window.onCompactionBoundary!();
      });
      renderDelta('Checked. Again.');
      expect(result.current).toMatchObject([{ content: 'Checked.' }, { content: 'Checked. Again.' }]);
      act(() => {
        window.updateMessages!(JSON.stringify([question, assistant('Checked.')]), 40);
        vi.advanceTimersByTime(50);
      });
      expect(result.current).toMatchObject([
        question, { content: 'Checked.', isStreaming: false }, { content: 'Checked. Again.', isStreaming: true },
      ]);
      act(() => window.onStreamEnd!('40'));
      expect(result.current.map(row => row.content)).toEqual(['question', 'Checked.', 'Checked. Again.']);
    });

    it.each([false, true])('matches late tool results across all segments of one prompt (resolved=%s)', resolved => {
      const call = (id: string) => assistant('', [{ ...tool, id } as ClaudeContentOrResultBlock]);
      const rows: ClaudeMessage[] = [question, call('old'), question, call('a'), boundary, summary, call('b')];
      if (resolved) rows.push({ type: 'user', raw: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } });
      startStream(rows);
      act(() => window.onStreamEnd!());
      expect(window.__deniedToolIds?.has('old')).toBe(false);
      expect(window.__deniedToolIds?.has('a')).toBe(!resolved);
      expect(window.__deniedToolIds?.has('b')).toBe(true);
    });

    it.each(['full', 'tail'] as const)('keeps identical replies separate across a %s summary snapshot', mode => {
      const messages = startWithReply();
      act(() => window.onCompactionBoundary!());
      act(() => {
        sendSnapshot(mode, compacted, 1, 3);
        if (mode === 'full') vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([question, closed, boundary, summary]);
      act(() => {
        window.onContentDelta!('before');
        vi.advanceTimersToNextTimer();
        window.updateMessageTail!(JSON.stringify([summary]), 3, 4);
      });
      expect(messages.current).toMatchObject([
        question, closed, boundary, summary, { content: 'before', isStreaming: true },
      ]);
    });

    it('matches backend assistant slots after two local steers on an earlier turn', () => {
      const steer = (steerId: string): ClaudeMessage => ({
        type: 'user', content: steerId, steered: true, steerId, timestamp: '2026-01-01T00:00:01Z',
      });
      const prompt = { ...question, timestamp: '2026-01-01T00:00:02Z' };
      const history: ClaudeMessage[] = [{ type: 'user', content: 'earlier' }, assistant('old')];
      const result = startStream([...history, steer('a'), steer('b'), prompt]);
      act(() => {
        window.onContentDelta!('before');
        window.onCompactionBoundary!();
      });
      act(() => {
        window.updateMessages!(JSON.stringify([
          ...history, prompt, first, summary, toolOnly,
        ]), 2);
        vi.advanceTimersToNextTimer();
      });
      renderDelta('after');
      expect(result.current).toMatchObject([...history, steer('a'), steer('b'), prompt, closed, summary, live]);
    });

    it.each(['full', 'tail'] as const)('ignores stale %s snapshots until the new compaction rows arrive', mode => {
      const history = [boundary, summary, assistant('old'), question];
      const result = startWithReply(history);
      act(() => window.onCompactionBoundary!());
      act(() => {
        sendSnapshot(mode, [...history, first], history.length, 3);
        if (mode === 'full') vi.advanceTimersToNextTimer();
      });
      renderDelta('after');
      expect(result.current.slice(history.length)).toMatchObject([closed, live]);
      act(() => window.updateMessageTail!(JSON.stringify([boundary, summary]), history.length + 1, 4));
      renderDelta('!');
      expect(result.current.slice(history.length)).toMatchObject([closed, boundary, summary, { ...live, content: 'after!' }]);
    });

    it.each(['full', 'tail'] as const)('keeps a batched %s tool snapshot free of post-compaction text', mode => {
      const { result } = renderStreamingCallbacks();
      act(() => window.updateMessages!(JSON.stringify([question]), 1));
      act(() => {
        window.onStreamStart!();
        sendSnapshot(mode, [question, toolOnly], 1, 2);
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
      });
      act(() => { vi.advanceTimersToNextTimer(); });
      expect(result.current).toMatchObject([question, { ...toolOnly, isStreaming: false }, live]);
    });

    it('keeps a pending replay in the segment that supplied its baseline', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'before' }), '40');
        window.updateMessages!(JSON.stringify([question, first]), 40);
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([question, closed, live]);
    });

    it.each(['before', 'after'])('keeps an old snapshot received %s the cut out of the final answer', timing => {
      const messages = startWithReply();
      const snapshot = () => window.updateMessages!(JSON.stringify([question, first]), 3);
      act(() => {
        if (timing === 'before') snapshot();
        window.onCompactionBoundary!();
        if (timing === 'after') snapshot();
        window.onContentDelta!('after');
        window.onStreamEnd!();
      });
      expect(messages.current).toMatchObject([
        question, closed, { ...assistant('after'), isStreaming: false },
      ]);
    });

    it('measures a persisted steer only against the reply after a summary-less boundary', () => {
      const prefix = [question, first, boundary];
      const steer = { type: 'user', content: 'continue', raw: { steered: true, steerId: 's' } };
      const bubble = { ...steer, steerId: 's', steered: true, steerBoundary: { text: 'A', blockCount: 1 } };
      const { result } = renderStreamingCallbacks();
      act(() => window.updateMessages!(JSON.stringify([...prefix, assistant('ABC'), bubble]), 1));
      act(() => window.updateMessages!(JSON.stringify([...prefix, assistant('AB'), steer]), 2));
      expect(result.current).toMatchObject([...prefix, assistant('AB'), steer, assistant('C')]);
    });

    it('renders a deferred continuation when a tail flushes a pending boundary snapshot', () => {
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessages!(JSON.stringify([question, first, boundary]), 3);
        window.onContentDelta!('after');
        window.updateMessageTail!(JSON.stringify([summary]), 3, 4);
        vi.advanceTimersByTime(50);
      });
      expect(messages.current).toMatchObject([question, closed, boundary, summary, live]);
    });

    it.each(['full', 'tail'] as const)('keeps the final %s snapshot on its turn when the next stream starts in the same batch', mode => {
      const messages = startWithReply();
      const next = { type: 'user', content: 'next' };
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        const rows = [...compacted, assistant('after!')];
        sendSnapshot(mode, rows, 1, 3);
        window.onStreamEnd!('3');
        window.updateMessages!(JSON.stringify([...rows, next]), 4);
        window.onStreamStart!();
        window.onContentDelta!('new answer');
      });
      act(() => { vi.advanceTimersByTime(50); });
      expect(messages.current).toMatchObject([
        question, first, boundary, summary, { content: 'after!', durationMs: expect.any(Number) }, next,
        { content: 'new answer', isStreaming: true },
      ]);
    });

    it.each(['pending', 'rendered'])('retains a text-only final suffix with a %s snapshot and synchronous updater', stage => {
      const { opts, buffer } = createOptsWithMessages([question]);
      renderHook(() => useWindowCallbacks({ ...opts, ...useStreamingMessages() }));
      const snapshot = (reply: string) => JSON.stringify([question, first, summary, assistant(reply)]);
      act(() => {
        window.onStreamStart!();
        window.onContentDelta!('before');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        window.updateMessages!(snapshot('after'), 2);
        vi.advanceTimersToNextTimer();
        window.updateMessages!(snapshot('after!'), 3);
        if (stage === 'rendered') vi.advanceTimersByTime(50);
        window.onStreamEnd!('3');
      });
      expect(buffer.current.at(-1)).toMatchObject({ ...assistant('after!'), isStreaming: false });
    });

    it.each([
      { mode: 'tail', final: assistant('after'), expected: 'after' },
      { mode: 'full', final: assistant('after!', [tool, text('after!')]), expected: 'after!' },
    ] as const)('preserves the $mode tool before the final continuation "$expected"', ({ mode, final, expected }) => {
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        sendSnapshot(mode, [...compacted, toolOnly], 2, 3);
        if (mode === 'full') vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([question, closed, boundary, summary, { ...toolOnly, isStreaming: true }]);
      renderDelta('after');
      expect(messages.current.at(-1)).toMatchObject(live);
      act(() => {
        window.updateMessages!(JSON.stringify([...compacted, final]), 4);
        window.onStreamEnd!('4');
      });
      const answer = assistant(expected, [tool, text(expected)]);
      expect(messages.current).toMatchObject([question, closed, boundary, summary, { ...answer, isStreaming: false }]);
    });

    it('does not close an empty placeholder when compaction precedes all output', () => {
      const result = startStream();
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([question, live]);
      act(() => window.updateMessageTail!(JSON.stringify([summary]), 1, 2));
      expect(result.current).toMatchObject([question, summary, live]);
    });

    it('closes a buffered continuation when a second compaction beats its render', () => {
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessageTail!(JSON.stringify([boundary]), 2, 3);
        window.onContentDelta!('middle');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        window.onStreamEnd!();
      });
      expect(messages.current).toMatchObject([
        question, closed, boundary, { content: 'middle', isStreaming: false }, { content: 'after', isStreaming: false },
      ]);
    });

    it('keeps the buffered middle when the previous turn is still the last row', () => {
      const result = startStream([{ type: 'user', content: 'old' }, assistant('old')]);
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('middle');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        window.onStreamEnd!();
      });
      expect(result.current).toMatchObject([
        { type: 'user', content: 'old' }, { content: 'old' },
        { content: 'middle', isStreaming: false }, { content: 'after', isStreaming: false },
      ]);
    });

    it('isolates a deferred transition from the next segment in the same batch', () => {
      const messages = startWithReply();
      act(() => {
        window.onContentDelta!('!');
        vi.advanceTimersToNextTimer();
        window.onCompactionBoundary!();
        window.onContentDelta!('before-next');
        vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([
        question, { content: 'before!', isStreaming: false }, { content: 'before-next', isStreaming: true },
      ]);
    });

    it('keeps a buffered answer when compaction precedes the first assistant', () => {
      const result = startStream();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessageTail!(JSON.stringify([boundary, summary]), 1, 2);
      });
      act(() => {
        window.onContentDelta!('after');
        window.onStreamEnd!();
      });
      expect(result.current).toMatchObject([question, boundary, summary, { content: 'after', isStreaming: false }]);
    });

    it('keeps the turn duration when no assistant follows the summary', () => {
      const started = Date.now();
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessageTail!(JSON.stringify([boundary, summary]), 2, 3);
        vi.advanceTimersByTime(30);
        window.onStreamEnd!('3');
      });
      expect(messages.current).toMatchObject([question, { ...closed, durationMs: Date.now() - started }, boundary, summary]);
    });

    it('does not finalize a buffered continuation on the closed assistant', () => {
      const messages = startWithReply();
      act(() => window.onCompactionBoundary!());
      act(() => {
        window.onContentDelta!('after');
        window.updateMessages!(JSON.stringify(compacted), 3);
        window.onStreamEnd!('3');
      });
      expect(messages.current).toMatchObject([
        question, closed, boundary, summary, { content: 'after', isStreaming: false },
      ]);
    });

    it('retains a tool-only assistant once when the summary arrives before the callback', () => {
      const result = startStream();
      act(() => window.updateMessageTail!(JSON.stringify([toolOnly]), 1, 2));
      act(() => window.updateMessageTail!(JSON.stringify([summary]), 2, 3));
      act(() => window.onCompactionBoundary!());
      act(() => {
        window.onThinkingDelta!('new thought');
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([
        question, { ...toolOnly, isStreaming: false }, summary,
        { isStreaming: true, raw: { message: { content: [{ type: 'thinking', thinking: 'new thought' }] } } },
      ]);
    });

    it('replays the gap after a boundary with a fresh delta buffer', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart!('replay', '{}', '40');
        window.updateMessages!(JSON.stringify([question, first, boundary]), 40);
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([
        question, { content: 'before' }, boundary, { content: 'after', isStreaming: true },
      ]);
    });

    it('closes the reply when a full snapshot precedes the boundary callback', () => {
      const messages = startWithReply();
      act(() => {
        window.updateMessages!(JSON.stringify(compacted), 3);
        vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([question, closed, boundary, summary]);
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([question, closed, boundary, summary, live]);
    });

    it('preserves first-segment deltas when compaction fires before the initial render commits', () => {
      const result = startStream();
      act(() => {
        window.onContentDelta!('before');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(result.current).toMatchObject([question, closed, live]);
    });

    it('does not duplicate a committed first segment when two boundaries arrive in the same batch', () => {
      const messages = startWithReply();
      act(() => {
        window.updateMessages!(JSON.stringify(compacted), 3);
        vi.advanceTimersToNextTimer();
      });
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('middle');
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([
        question, closed, boundary, summary, { content: 'middle', isStreaming: false }, live,
      ]);
    });

    it('does not duplicate a committed middle segment when the second cut snapshot precedes its callback', () => {
      const boundary2: ClaudeMessage = { type: 'system', raw: { subtype: 'compact_boundary', uuid: 'b2' } };
      const summary2: ClaudeMessage = { type: 'user', content: 'Summary 2', raw: { isCompactSummary: true, uuid: 's2' } };
      const middle = assistant('middle');
      const messages = startWithReply();
      act(() => {
        window.onCompactionBoundary!();
        window.updateMessages!(JSON.stringify(compacted), 3);
        vi.advanceTimersToNextTimer();
      });
      renderDelta('middle');
      act(() => {
        window.updateMessages!(JSON.stringify([...compacted, middle, boundary2, summary2]), 4);
        vi.advanceTimersToNextTimer();
      });
      act(() => {
        window.onCompactionBoundary!();
        window.onContentDelta!('after');
        vi.advanceTimersToNextTimer();
      });
      expect(messages.current).toMatchObject([
        question,
        closed,
        boundary,
        summary,
        { content: 'middle', isStreaming: false },
        boundary2,
        summary2,
        live,
      ]);
    });
  });

  it('keeps one native Gemini summary when stream end consumes the pending compact snapshot', () => {
    vi.useFakeTimers();
    const command: ClaudeMessage = { type: 'user', content: '/compact' };
    const { opts, buffer } = createOptsWithMessages([command]);
    opts.currentProviderRef.current = 'gemini';
    renderHook(() => useWindowCallbacks({ ...opts, ...useStreamingMessages() }));
    const summary = {
      type: 'user', content: 'Earlier conversation',
      raw: { isCompactSummary: true, summarizeMetadata: { native: true, status: 'completed' } },
    };
    act(() => {
      window.onStreamStart!();
      window.updateMessages!(JSON.stringify([
        command,
        { type: 'assistant', content: '', raw: { message: { content: [] }, turnUsage: { input_tokens: 73, output_tokens: 16 } } },
        summary,
      ]), 2);
      window.onStreamEnd!('2');
      vi.advanceTimersByTime(200);
    });
    expect(buffer.current).toMatchObject([command, { type: 'assistant', isStreaming: false }, summary]);
  });

  it('keeps Claude compaction rows when the stream ends before the snapshot timer', () => {
    const command: ClaudeMessage = { type: 'user', content: '/compact' };
    const boundary: ClaudeMessage = {
      type: 'system',
      content: '',
      raw: { type: 'system', subtype: 'compact_boundary', uuid: 'compact-boundary', compactMetadata: { preTokens: 80000 } },
    };
    const summary: ClaudeMessage = {
      type: 'user',
      content: 'Summary',
      raw: { uuid: 'compact-summary', isCompactSummary: true },
    };
    const { opts, buffer } = createOptsWithMessages([command]);
    opts.isStreamingRef.current = true;
    opts.streamingTurnIdRef.current = 7;
    renderHook(() => useWindowCallbacks(opts));

    act(() => {
      window.updateMessages!(JSON.stringify([command, boundary, summary]), '10');
      expect(buffer.current).toEqual([command]);
      window.onStreamEnd!('10');
    });

    expect(buffer.current).toEqual([command, boundary, summary]);
  });

  // ===== onStreamEnd preserves completed tool_result on rAF cancel (PR #1211) =====

  describe('onStreamEnd preserves pending tool_result (PR #1211)', () => {
    beforeEach(() => {
      delete (window as unknown as Record<string, unknown>).__pendingUpdateJson;
      window.__streamEndProcessedTurnId = undefined;
    });

    /** Drive onStreamEnd with a backend snapshot, then return its flush updater. */
    const runStreamEndAndGetUpdater = (
      opts: UseWindowCallbacksOptions,
      pendingSnapshot: unknown[],
    ): ((prev: ClaudeMessage[]) => ClaudeMessage[]) => {
      window.__pendingUpdateJson = JSON.stringify(pendingSnapshot);
      act(() => {
        window.onStreamEnd!('10');
      });
      delete (window as unknown as Record<string, unknown>).__pendingUpdateJson;
      return (opts.setMessages as any).mock.calls[0][0];
    };

    it('re-appends a tool_result dropped from the cancelled rAF snapshot', () => {
      const opts = createOptions({
        isStreamingRef: { current: true },
        streamingTurnIdRef: { current: 7 },
        streamingMessageIndexRef: { current: 0 },
      });
      renderHook(() => useWindowCallbacks(opts));

      const updater = runStreamEndAndGetUpdater(opts, [
        { type: 'assistant', content: 'running', raw: { message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash' }] } } },
        { type: 'user', content: '[tool_result]', raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'build ok' }] } },
      ]);

      // Live state lost the tool_result when the rAF was cancelled.
      const prev: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'running',
          timestamp: '2026-05-25T10:00:00.000Z',
          raw: { message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash' }] } } as any,
        },
      ];
      const next = updater(prev);

      expect(next).not.toBe(prev);
      expect(next).toHaveLength(2);
      expect(next[1]).toMatchObject({ type: 'user', content: '[tool_result]' });
      expect((next[1].raw as any).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tool-1' });
    });

    it('re-appends tool_result even when no streaming assistant exists to finalize (idx < 0)', () => {
      // Regression guard: the merge must NOT be gated on the assistant-patch branch.
      const opts = createOptions({
        isStreamingRef: { current: true },
        streamingTurnIdRef: { current: 8 },
        streamingMessageIndexRef: { current: -1 },
      });
      renderHook(() => useWindowCallbacks(opts));

      const updater = runStreamEndAndGetUpdater(opts, [
        { type: 'user', content: '[tool_result]', raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-9', content: 'done' }] } },
      ]);

      const prev: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'done',
          timestamp: '2026-05-25T10:00:00.000Z',
          raw: { message: { content: [{ type: 'tool_use', id: 'tool-9', name: 'Bash' }] } } as any,
        },
      ];
      const next = updater(prev);

      expect(next).not.toBe(prev);               // immutability preserved even on this path
      expect(next).toHaveLength(2);
      expect((next[1].raw as any).content[0].tool_use_id).toBe('tool-9');
    });

    it('does not duplicate a tool_result already present in the live state', () => {
      const opts = createOptions({
        isStreamingRef: { current: true },
        streamingTurnIdRef: { current: 9 },
        streamingMessageIndexRef: { current: 0 },
      });
      renderHook(() => useWindowCallbacks(opts));

      const updater = runStreamEndAndGetUpdater(opts, [
        { type: 'user', content: '[tool_result]', raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } },
      ]);

      const prev: ClaudeMessage[] = [
        { type: 'assistant', content: 'x', timestamp: '2026-05-25T10:00:00.000Z', raw: { message: { content: [{ type: 'tool_use', id: 'tool-1' }] } } as any },
        { type: 'user', content: '[tool_result]', timestamp: '2026-05-25T10:00:01.000Z', raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } as any },
      ];
      const next = updater(prev);

      expect(next.filter((m) => m.content === '[tool_result]')).toHaveLength(1);
    });

    it('stamps the recovered tool_result with an ISO timestamp, not String(Date.now())', () => {
      const opts = createOptions({
        isStreamingRef: { current: true },
        streamingTurnIdRef: { current: 11 },
        streamingMessageIndexRef: { current: 0 },
      });
      renderHook(() => useWindowCallbacks(opts));

      const updater = runStreamEndAndGetUpdater(opts, [
        { type: 'user', content: '[tool_result]', raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } },
      ]);

      const prev: ClaudeMessage[] = [
        { type: 'assistant', content: 'x', timestamp: '2026-05-25T10:00:00.000Z', raw: { message: { content: [{ type: 'tool_use', id: 'tool-1' }] } } as any },
      ];
      const next = updater(prev);

      const recovered = next.find((m) => m.content === '[tool_result]');
      expect(recovered).toBeDefined();
      expect(recovered!.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(Number.isNaN(Date.parse(recovered!.timestamp as string))).toBe(false);
    });
  });

  // ===== Issue #1315 regression test: React 18 batching fix =====
  //
  // These tests exercise the production code path with a REAL setMessages mock that
  // applies the updater (via createOptsWithMessages), so the side effects inside the
  // updater — including the __deniedToolIds mutation that must live INSIDE the updater
  // under React 18 batching — are exercised exactly as they run in production.

  describe('onStreamEnd React 18 batching fix (Issue #1315)', () => {
    it('should not lose assistant message when interrupted tools exist', () => {
      // Initial state: streaming assistant with an unresolved tool_use.
      const initialMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'Running command...',
          isStreaming: true,
          timestamp: '2026-06-14T10:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'Running command...' },
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          } as never,
        },
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 0;
      opts.streamingTurnIdRef.current = 10;
      opts.turnIdCounterRef.current = 10;

      renderHook(() => useWindowCallbacks(opts));

      // Simulate: pending snapshot has final content but no tool_result (interrupted).
      window.__pendingUpdateJson = JSON.stringify([
        {
          type: 'assistant',
          content: 'Running command... [interrupted]',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'Running command... [interrupted]' },
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          },
        },
      ]);

      act(() => {
        window.onStreamEnd!('20');
      });

      // The buffer holds the state React would have committed.
      const result = buffer.current;

      // Verify: assistant message should be finalized, not lost.
      expect(result).toHaveLength(1);
      expect(result[0].content).toContain('interrupted');
      expect(result[0].isStreaming).toBe(false);

      // Verify: interrupted tool should be marked as denied.
      expect(window.__deniedToolIds?.has('tool-1')).toBe(true);

      // Cleanup
      delete window.__pendingUpdateJson;
    });

    it('should handle tool_result recovery and interrupted tool detection together', () => {
      // Initial state: streaming assistant with two tool_use blocks.
      const initialMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'Running commands...',
          isStreaming: true,
          timestamp: '2026-06-14T10:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'Running commands...' },
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
                { type: 'tool_use', id: 'tool-2', name: 'Read', input: { path: 'file.txt' } },
              ],
            },
          } as never,
        },
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 0;
      opts.streamingTurnIdRef.current = 11;
      opts.turnIdCounterRef.current = 11;

      renderHook(() => useWindowCallbacks(opts));

      // Simulate: pending snapshot has final content with one tool_result, one interrupted.
      window.__pendingUpdateJson = JSON.stringify([
        {
          type: 'assistant',
          content: 'Running commands... Done',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'Running commands... Done' },
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
                { type: 'tool_use', id: 'tool-2', name: 'Read', input: { path: 'file.txt' } },
              ],
            },
          },
        },
        {
          type: 'user',
          content: '[tool_result]',
          raw: {
            content: [
              { type: 'tool_result', tool_use_id: 'tool-1', content: 'file1.txt\nfile2.js' },
            ],
          },
        },
      ]);

      act(() => {
        window.onStreamEnd!('30');
      });

      const result = buffer.current;

      // Verify: should have assistant + tool_result.
      expect(result.length).toBeGreaterThanOrEqual(2);
      expect(result[0].isStreaming).toBe(false);

      // Verify: tool_result should be recovered.
      const toolResult = result.find((m: ClaudeMessage) => m.content === '[tool_result]');
      expect(toolResult).toBeDefined();

      // Verify: only tool-2 should be marked as interrupted (tool-1 has a result).
      expect(window.__deniedToolIds?.has('tool-1')).toBe(false);
      expect(window.__deniedToolIds?.has('tool-2')).toBe(true);

      // Cleanup
      delete window.__pendingUpdateJson;
    });

    it('should not mark tools as interrupted when all have results', () => {
      // Initial state already carries the tool_result (the normal-completion path:
      // the SDK delivers results before onStreamEnd).  We do NOT set
      // __pendingUpdateJson here because onStreamStart() clears it.
      const initialMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'Running command...',
          isStreaming: true,
          timestamp: '2026-06-14T10:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          } as never,
        },
        {
          type: 'user',
          content: '[tool_result]',
          timestamp: '2026-06-14T10:00:01.000Z',
          raw: {
            content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
          } as never,
        },
      ];

      const { opts } = createOptsWithMessages(initialMessages);
      opts.streamingTurnIdRef.current = 12;
      opts.turnIdCounterRef.current = 12;

      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onStreamStart!();
        window.onStreamEnd!('40');
      });

      // Verify: no tools should be marked as interrupted.
      expect(window.__deniedToolIds?.has('tool-1')).toBe(false);
    });
  });

  // ===== onPermissionDenied → onStreamEnd integration =====
  //
  // The backend (ClaudeChatWindow.interruptDueToPermissionDenial) ALWAYS calls
  // onStreamEnd immediately after onPermissionDenied in the same EDT block.
  // onPermissionDenied is therefore a no-op in production; the interrupted-tool
  // scan is owned by onStreamEnd's merged updater. These tests simulate the real
  // backend sequence so the scan coverage is preserved.

  describe('onPermissionDenied → onStreamEnd integration', () => {
    it('marks denied tool ids and finalizes assistant when backend calls the real sequence', () => {
      // Initial state: streaming assistant with an unresolved tool_use that will
      // be interrupted by the permission denial.
      const initialMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: 'About to run...',
          isStreaming: true,
          timestamp: '2026-06-14T11:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'About to run...' },
                { type: 'tool_use', id: 'perm-1', name: 'Bash', input: { command: 'rm -rf /' } },
              ],
            },
          } as never,
        },
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 0;
      opts.streamingTurnIdRef.current = 20;
      opts.turnIdCounterRef.current = 20;

      renderHook(() => useWindowCallbacks(opts));

      // The pending snapshot carries the final (interrupted) assistant content.
      window.__pendingUpdateJson = JSON.stringify([
        {
          type: 'assistant',
          content: 'About to run... [denied]',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'About to run... [denied]' },
                { type: 'tool_use', id: 'perm-1', name: 'Bash', input: { command: 'rm -rf /' } },
              ],
            },
          },
        },
      ]);

      // Simulate the real backend sequence: onPermissionDenied THEN onStreamEnd
      // in the same synchronous EDT block (same React batch).
      act(() => {
        window.onPermissionDenied!();
        window.onStreamEnd!('50');
      });

      const result = buffer.current;

      // The denied tool id must be marked (onStreamEnd's scan owns this now).
      expect(window.__deniedToolIds?.has('perm-1')).toBe(true);

      // The assistant message must be finalized (last-writer = onStreamEnd wins
      // the batch and preserves the merged content).
      expect(result).toHaveLength(1);
      expect(result[0].content).toContain('denied');
      expect(result[0].isStreaming).toBe(false);

      delete window.__pendingUpdateJson;
    });

    it('onPermissionDenied alone does NOT mutate __deniedToolIds (no-op contract)', () => {
      // Guards the no-op refactor: without the follow-up onStreamEnd, the scan
      // must not run. (This mirrors a hypothetical future caller that fires
      // onPermissionDenied in isolation; today the backend never does this.)
      const initialMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          isStreaming: true,
          timestamp: '2026-06-14T11:00:00.000Z',
          raw: {
            message: {
              content: [
                { type: 'tool_use', id: 'solo-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          } as never,
        },
      ];

      const { opts } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 0;
      opts.streamingTurnIdRef.current = 21;
      opts.turnIdCounterRef.current = 21;

      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onPermissionDenied!();
      });

      // No scan ran — the id is NOT marked.
      expect(window.__deniedToolIds?.has('solo-1')).toBe(false);
      // And setMessages was not called by onPermissionDenied (no wasted render).
      expect((opts.setMessages as any)).not.toHaveBeenCalled();
    });
  });

  // ===== onStreamEnd index-guard __turnId fallback (residual risk A) =====
  //
  // When an interleaved updateMessages reorders/shrinks the message list so the
  // snapshot index no longer points at the streaming assistant, onStreamEnd must
  // fall back to a __turnId re-scan to avoid silently dropping the final content.

  describe('onStreamEnd index-guard __turnId fallback', () => {
    it('finalizes the assistant found via __turnId when the snapshot index is stale', () => {
      // Initial state: prev[0] is a user message (simulating a reordered list),
      // and the streaming assistant (__turnId=30) sits at index 1.
      const initialMessages: ClaudeMessage[] = [
        { type: 'user', content: 'reordered question', timestamp: '2026-06-14T12:00:00.000Z' },
        {
          type: 'assistant',
          content: 'partial stream',
          isStreaming: true,
          timestamp: '2026-06-14T12:00:01.000Z',
          __turnId: 30,
          raw: {
            message: {
              content: [
                { type: 'text', text: 'partial stream' },
                { type: 'tool_use', id: 'fallback-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          } as never,
        },
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      // Snapshot index points at the user message (index 0) — stale/wrong.
      opts.streamingMessageIndexRef.current = 0;
      opts.streamingTurnIdRef.current = 30;
      opts.turnIdCounterRef.current = 30;

      renderHook(() => useWindowCallbacks(opts));

      // Pending snapshot carries the final assistant content.
      window.__pendingUpdateJson = JSON.stringify([
        {
          type: 'assistant',
          content: 'partial stream [final]',
          raw: {
            message: {
              content: [
                { type: 'text', text: 'partial stream [final]' },
                { type: 'tool_use', id: 'fallback-1', name: 'Bash', input: { command: 'ls' } },
              ],
            },
          },
        },
      ]);

      act(() => {
        window.onStreamEnd!('60');
      });

      const result = buffer.current;

      // The __turnId=30 assistant at index 1 must be finalized — NOT silently dropped.
      const finalized = result.find(
        (m) => m.type === 'assistant' && m.__turnId === 30,
      );
      expect(finalized).toBeDefined();
      expect(finalized!.content).toContain('final');
      expect(finalized!.isStreaming).toBe(false);

      // The interrupted tool is still flagged by the scan.
      expect(window.__deniedToolIds?.has('fallback-1')).toBe(true);

      delete window.__pendingUpdateJson;
    });

    it('does not throw and preserves state when neither index nor __turnId matches', () => {
      // Snapshot index invalid AND no assistant carries the ended __turnId.
      // onStreamEnd must degrade gracefully (same no-op behavior as today).
      const initialMessages: ClaudeMessage[] = [
        { type: 'user', content: 'orphan state', timestamp: '2026-06-14T12:30:00.000Z' },
      ];

      const { opts, buffer } = createOptsWithMessages(initialMessages);
      opts.isStreamingRef.current = true;
      opts.streamingMessageIndexRef.current = 5; // out of range
      opts.streamingTurnIdRef.current = 31;
      opts.turnIdCounterRef.current = 31;

      renderHook(() => useWindowCallbacks(opts));

      // No pending snapshot — nothing to recover.
      window.__pendingUpdateJson = JSON.stringify([]);

      expect(() => {
        act(() => {
          window.onStreamEnd!('70');
        });
      }).not.toThrow();

      // No assistant was finalized/added (nothing matched).
      expect(buffer.current.every((m) => m.type !== 'assistant')).toBe(true);

      delete window.__pendingUpdateJson;
    });
  });

  // W2: Java fires window.onModelConfirmed for EVERY provider
  // (ModelProviderHandler), but only claude/codex had branches — a gemini
  // confirmation fell through silently and the gemini model slot never
  // learned the confirmed slug.
  describe('window.onModelConfirmed — per-provider model slots (W2)', () => {
    it('routes a gemini slug to the gemini slot raw, never through claude normalization', () => {
      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onModelConfirmed?.('claude-sonnet-4-6', 'gemini');
      });

      expect(opts.setSelectedGeminiModel).toHaveBeenCalledTimes(1);
      expect(opts.setSelectedGeminiModel).toHaveBeenCalledWith('claude-sonnet-4-6');
      expect(opts.setSelectedClaudeModel).not.toHaveBeenCalled();
      expect(opts.setSelectedCodexModel).not.toHaveBeenCalled();
    });

    it('still normalizes claude confirmations (retired alias + [1m] strip)', () => {
      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onModelConfirmed?.('claude-opus-4-8[1m]', 'claude');
      });

      expect(opts.setSelectedClaudeModel).toHaveBeenCalledWith('claude-opus-5-5');
      expect(opts.setSelectedGeminiModel).not.toHaveBeenCalled();
    });

    it('leaves the codex path unchanged', () => {
      const opts = createOptions();
      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onModelConfirmed?.('gpt-5.6-sol', 'codex');
      });

      expect(opts.setSelectedCodexModel).toHaveBeenCalledWith('gpt-5.6-sol');
      expect(opts.setSelectedGeminiModel).not.toHaveBeenCalled();
    });

    it('degrades gracefully when the optional gemini setter is absent', () => {
      const opts = createOptions();
      delete (opts as Partial<UseWindowCallbacksOptions>).setSelectedGeminiModel;
      renderHook(() => useWindowCallbacks(opts));

      expect(() => {
        act(() => {
          window.onModelConfirmed?.('gemini-3.7-flash-high', 'gemini');
        });
      }).not.toThrow();
    });
  });

  describe('steer wiring', () => {
    const steerOptions = (overrides: Partial<UseWindowCallbacksOptions> = {}) => createOptions({
      currentProviderRef: { current: 'claude' },
      ...overrides,
    });

    it('requests steer capabilities once per foreground Claude turn', () => {
      const opts = steerOptions();
      renderHook(() => useWindowCallbacks(opts));
      const probeCalls = () => (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls
        .filter(([payload]) => payload === 'steerCapabilitiesRequest:');

      act(() => { window.onStreamStart?.(); });
      expect(probeCalls()).toHaveLength(1);

      // A replay re-establishes a turn after a page reload, so it probes too.
      act(() => { window.onStreamStart?.('replay'); });
      expect(probeCalls()).toHaveLength(2);
    });

    it.each([
      ['5', 'HelloHello'],
      [5, 'HelloHello'],
      [undefined, 'Hello'],
    ] as const)('preserves the replay boundary through the steer probe (prefix=%s)', (prefix, expected) => {
      const { opts, buffer } = createOptsWithMessages([
        { type: 'user', content: 'Repeat the greeting' },
        { type: 'assistant', content: 'Hello', raw: { uuid: 'answer' } },
      ]);
      renderHook(() => useWindowCallbacks(opts));

      act(() => {
        window.onStreamStart!('replay', prefix);
        window.onContentDelta!('Hello');
        window.onStreamEnd!();
      });

      expect(buffer.current).toMatchObject([
        { type: 'user', content: 'Repeat the greeting' },
        { type: 'assistant', content: expected, raw: { uuid: 'answer' }, isStreaming: false },
      ]);
    });

    it('does not probe steer capabilities for providers without steer support', () => {
      renderHook(() => useWindowCallbacks(steerOptions({ currentProviderRef: { current: 'grok' } })));

      act(() => { window.onStreamStart?.(); });

      const probeCalls = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls
        .filter(([payload]) => payload === 'steerCapabilitiesRequest:');
      expect(probeCalls).toHaveLength(0);
    });

    it('applies the capability answer instead of dispatching a window event', () => {
      const applySteerCapabilities = vi.fn();
      renderHook(() => useWindowCallbacks(steerOptions({ applySteerCapabilities })));
      const dispatched = vi.fn();
      window.addEventListener('steer-capabilities', dispatched);

      act(() => { window.onSteerCapabilities?.(JSON.stringify({ sessionId: 's', steer: true })); });

      expect(applySteerCapabilities).toHaveBeenCalledWith({ steer: true });
      expect(dispatched).not.toHaveBeenCalled();
      window.removeEventListener('steer-capabilities', dispatched);
    });

    it('clears a stale target before probing a new Codex stream', () => {
      const steerTurnRef = { current: { threadId: 'old', turnId: 'turn' } };
      const applySteerCapabilities = vi.fn();
      renderHook(() => useWindowCallbacks(steerOptions({ currentProviderRef: { current: 'codex' },
        steerTurnRef, applySteerCapabilities })));
      act(() => window.onStreamStart?.());
      expect(steerTurnRef.current).toMatchObject({ threadId: '', turnId: '', requestId: expect.any(String) });
      expect(applySteerCapabilities).toHaveBeenLastCalledWith({ steer: false });
    });

    it('keeps the optimistic steer button until the probe answers (capability is not gated on a fresh answer)', () => {
      const applySteerCapabilities = vi.fn();
      renderHook(() => useWindowCallbacks(steerOptions({ applySteerCapabilities })));

      // onStreamStart applies steer:true before any reply arrives; the probe
      // answer is what can still turn the button off.
      act(() => { window.onStreamStart?.(); });
      expect(applySteerCapabilities).toHaveBeenCalledWith({ steer: true });
      act(() => { window.onSteerCapabilities?.(JSON.stringify({ sessionId: 's', steer: false })); });
      expect(applySteerCapabilities).toHaveBeenLastCalledWith({ steer: false });
    });

    it('routes receipts into the registered state machine once queue refs are wired', () => {
      const steerCallbacksRef: { current: import('./useWindowCallbacks').SteerCallbacksApi | null } = { current: null };
      const steerQueueRef = { current: null };
      const steerSenderRef = { current: null };
      renderHook(() => useWindowCallbacks(steerOptions({
        steerQueueRef, steerSenderRef, steerCallbacksRef,
      })));

      expect(steerCallbacksRef.current).not.toBeNull();
      expect(typeof steerCallbacksRef.current!.handleSteerFromQueue).toBe('function');
      // The state machine owns `onSteerReceipt`; a malformed receipt must not throw.
      expect(() => {
        act(() => { window.onSteerReceipt?.('not json'); });
      }).not.toThrow();
    });

    it('keeps receipts reachable through the window event when queue refs are absent', () => {
      renderHook(() => useWindowCallbacks(steerOptions()));
      const received = vi.fn();
      window.addEventListener('steer-receipt', received);

      act(() => { window.onSteerReceipt?.(JSON.stringify({ steerId: 's1', status: 'rejected' })); });

      expect(received).toHaveBeenCalledTimes(1);
      window.removeEventListener('steer-receipt', received);
    });

    it('releases steer attempts through the transient reset', () => {
      const steerCallbacksRef: { current: import('./useWindowCallbacks').SteerCallbacksApi | null } = { current: null };
      renderHook(() => useWindowCallbacks(steerOptions({
        steerQueueRef: { current: null },
        steerSenderRef: { current: null },
        steerCallbacksRef,
      })));
      const resetSteerState = vi.spyOn(steerCallbacksRef.current!, 'resetSteerState');

      act(() => { window.__resetTransientUiState?.(); });

      expect(resetSteerState).toHaveBeenCalledTimes(1);
    });
  });

  describe('watchdog replay streaming continuity', () => {
    const emptyBaseline = JSON.stringify({ content: '', thinking: '', boundaries: [] });

    it('keeps Gemini occupancy separate from turn totals when a full replay and stream end share a batch', () => {
      const { result } = renderStreamingCallbacks('gemini');
      const occupancy = { input_tokens: 190000, model_context_window: 1048576 };
      const activeUsage = { input_tokens: 23, output_tokens: 5 };
      act(() => {
        window.onStreamStart!('replay', JSON.stringify({ content: 'Answer' }), '40');
        window.updateMessages!(JSON.stringify([
          { type: 'user', content: 'First' },
          { type: 'assistant', content: 'Hi', raw: { message: { usage: occupancy } } },
          { type: 'user', content: 'Next' },
          { type: 'assistant', content: 'Answer', raw: { message: { usage: activeUsage } } },
        ]), '40');
        window.onStreamEnd!('40');
      });

      // The last turn was still streaming at dispatch, even if React applies the update after stop.
      expect(result.current).toMatchObject([
        { content: 'First' }, { content: 'Hi', raw: { message: { usage: occupancy } } },
        { content: 'Next' }, { content: 'Answer', isStreaming: false, raw: { message: { usage: activeUsage } } },
      ]);
      expect(result.current[1].raw).not.toHaveProperty('turnUsage');
      expect(result.current[3].raw).not.toHaveProperty('turnUsage');
    });

    it('continues the same replayed answer across a Claude steer', () => {
      const { result } = renderStreamingCallbacks();
      const steer = { type: 'user', content: 'Keep going', raw: { steered: true, steerId: 's1' } };
      act(() => {
        window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening' }), '40', '7');
        window.updateMessages?.(JSON.stringify([
          { type: 'user', content: 'Question' }, { type: 'assistant', content: 'Opening' }, steer,
        ]), '40');
        window.onContentDelta?.(' finished');
        window.onStreamEnd?.('-1');
      });
      expect(result.current).toMatchObject([
        { content: 'Question' }, { content: 'Opening finished', isStreaming: false }, steer,
      ]);
    });

    it('appends the first thought after a tool-only replay without changing the summary', () => {
      const { result } = renderStreamingCallbacks();
      const tool = { type: 'tool_use', id: 't', name: 'Read', input: {} };
      const summary = { type: 'assistant', content: 'Summary', raw: { isCompactSummary: true } };
      act(() => {
        window.onStreamStart?.('replay', JSON.stringify({
          boundaries: [{ contentLength: 0, thinkingLength: 0 }],
        }), '40');
        window.updateMessages?.(JSON.stringify([
          { type: 'assistant', content: '', raw: { message: { content: [tool] } } },
          { type: 'user', content: 'Result', raw: { content: [{ type: 'tool_result', tool_use_id: 't' }] } },
          summary,
        ]), '40');
        window.onThinkingDelta?.('After tool');
        window.onStreamEnd?.('-1');
      });
      expect(result.current).toMatchObject([
        { raw: { message: { content: [tool, { type: 'thinking', thinking: 'After tool' }] } } },
        { content: 'Result' }, summary,
      ]);
      expect(result.current.at(-1)).toEqual(summary);
    });

    it('finalizes the stamped replay row when the full snapshot moves the visible answer', () => {
      const { result } = renderStreamingCallbacks();
      const question = { type: 'user', content: 'Question' };
      const answer = { type: 'assistant', content: 'Opening' };
      act(() => window.updateMessages?.(JSON.stringify([question]), '1'));
      act(() => window.onStreamStart?.('', '', '', '7'));
      act(() => window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening' }), '40', '7'));
      act(() => {
        window.patchMessageUuid?.('Question', 'question-id');
        window.onContentDelta?.(' finished');
        window.updateMessages?.(JSON.stringify([
          { type: 'user', content: 'Earlier' }, { type: 'assistant', content: 'Earlier reply' },
          question, answer,
        ]), '40');
        window.onStreamEnd?.('-1');
      });
      expect(result.current.map(row => [row.content, !!row.isStreaming])).toEqual([
        ['Earlier', false], ['Earlier reply', false], ['Question', false], ['Opening finished', false],
      ]);
    });

    it('keeps equal reply prefixes separate when a tail repeats only the current prompt', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const question = { type: 'user', content: 'Second' };
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '40');
          window.updateMessages?.(JSON.stringify([
            { type: 'user', content: 'First' }, { type: 'assistant', content: 'Yes' }, question,
          ]), '40');
          window.onContentDelta?.('Yes');
          vi.advanceTimersByTime(50);
        });
        act(() => window.updateMessageTail?.(JSON.stringify([question]), 2, '41'));
        act(() => {
          window.onContentDelta?.(', again');
          vi.advanceTimersByTime(50);
        });
        expect(result.current.map(row => row.content)).toEqual(['First', 'Yes', 'Second', 'Yes, again']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the last thinking block when stop beats an ordinary stream render', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart?.('', '', '', '7');
        window.onContentDelta?.('Opening');
        window.onBlockReset?.();
        window.onThinkingDelta?.('Reasoning');
        window.onStreamEnd?.();
      });
      expect(result.current).toMatchObject([{
        isStreaming: false,
        raw: { message: { content: [{ type: 'text', text: 'Opening' }, { type: 'thinking', thinking: 'Reasoning' }] } },
      }]);
    });

    it('keeps replay deltas when a structural tail and a fallback end share a batch', () => {
      const { result } = renderStreamingCallbacks();
      const row = { type: 'assistant', content: 'Opening' };
      act(() => {
        window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening' }), '40');
        window.updateMessages?.(JSON.stringify([{ type: 'user', content: 'Question' }, row]), '40');
        window.updateMessageTail?.(JSON.stringify([{
          ...row, raw: { message: { content: [{ type: 'text', text: 'Opening' }, { type: 'tool_use', id: 't' }] } },
        }]), 1, '41');
        window.onBlockReset?.();
        window.onThinkingDelta?.('Reasoning');
        window.onStreamEnd?.('-1');
      });
      expect(result.current).toMatchObject([{ content: 'Question' }, {
        isStreaming: false,
        raw: { message: { content: [
          { type: 'text', text: 'Opening' }, { type: 'tool_use', id: 't' }, { type: 'thinking', thinking: 'Reasoning' },
        ] } },
      }]);
    });

    it('keeps streaming thinking deltas live across a watchdog reload and stale coalesced snapshots', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();

        const previousThinking = 'Earlier thinking before watchdog reload.';
        const priorBlocks: ClaudeContentOrResultBlock[] = [
          { type: 'thinking', thinking: previousThinking },
          { type: 'tool_use', id: 'tu-1', name: 'Read', input: {} },
        ];
        const priorAssistant: ClaudeMessage = {
          type: 'assistant',
          content: '',
          timestamp: '2026-12-07T03:18:08.002Z',
          raw: {
            message: {
              content: priorBlocks,
            },
          },
        };

        // A snapshot captured before the boundary may still be in flight. The
        // accepted snapshot already contains part of the post-boundary deltas.
        act(() => {
          window.onStreamStart?.('replay', JSON.stringify({
            content: '',
            thinking: previousThinking,
            boundaries: [{ contentLength: 0, thinkingLength: previousThinking.length }],
          }), '2');
          window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: 'previous turn' }]), '1');
          window.onBlockReset?.();
          window.onThinkingDelta?.('The');
          window.onThinkingDelta?.(' tool finished.');
          vi.advanceTimersByTime(50);
        });
        expect(result.current).toEqual([]);

        act(() => {
          window.updateMessages?.(JSON.stringify([
            { type: 'user', content: 'review', timestamp: '2026-12-07T03:17:00.000Z' },
            {
              ...priorAssistant,
              raw: { message: { content: [...priorBlocks, { type: 'thinking', thinking: 'The' }] } },
            },
          ]), '2');
          vi.advanceTimersByTime(50);
        });

        const getLastThinking = () => {
          const assistant = result.current.find((m) => m.type === 'assistant');
          const raw = assistant?.raw;
          const blocks = typeof raw === 'object' ? raw?.message?.content : undefined;
          return Array.isArray(blocks) ? blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking) : [];
        };

        expect(getLastThinking()).toEqual([previousThinking, 'The tool finished.']);

        // 3. Delayed 5s coalesced snapshot arrives carrying only the first word "The"
        // captured at segment start; live thinking must still win and continue streaming.
        act(() => {
          window.updateMessageTail?.(JSON.stringify([
            {
              ...priorAssistant,
              raw: {
                message: {
                  content: [
                    ...priorBlocks,
                    { type: 'thinking', thinking: 'The' },
                  ],
                },
              },
            },
          ]), 1, '3');
          vi.advanceTimersByTime(50);
          window.onThinkingDelta?.(' Next step.');
          vi.advanceTimersByTime(50);
        });

        expect(getLastThinking()).toEqual([
          previousThinking,
          'The tool finished. Next step.',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the previous answer intact when reconnect catches a turn before its first assistant', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const previousTurn = [
          { type: 'user', content: 'first question' },
          { type: 'assistant', content: 'first answer' },
        ];
        const secondQuestion = { type: 'user', content: 'second question' };
        act(() => window.updateMessages?.(JSON.stringify(previousTurn), '1'));
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '2');
          window.updateMessages?.(JSON.stringify([...previousTurn, secondQuestion]), '2');
          vi.advanceTimersByTime(50);
        });
        act(() => {
          window.updateMessageTail?.(JSON.stringify([secondQuestion]), 2, '3');
          window.onContentDelta?.('second answer');
          vi.advanceTimersByTime(50);
        });

        expect(result.current.map((message) => message.content)).toEqual([
          'first question', 'first answer', 'second question', 'second answer',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the full transcript when the replay snapshot and stream end arrive in one batch', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const transcript = [
          { type: 'user', content: 'first question' },
          { type: 'assistant', content: 'first answer' },
          { type: 'user', content: 'second question' },
          { type: 'assistant', content: 'second answer' },
        ];
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '1');
          window.updateMessages?.(JSON.stringify(transcript), '2');
          window.onStreamEnd?.('2');
        });

        expect(result.current.map((message) => message.content)).toEqual(transcript.map((message) => message.content));
        expect(result.current.some((message) => message.isStreaming)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps deltas already received when a fallback end flushes the first replay snapshot', () => {
      const { result } = renderStreamingCallbacks();
      const history = [
        { type: 'user', content: 'earlier question' },
        { type: 'assistant', content: 'earlier answer' },
      ];
      const question = { type: 'user', content: 'question' };
      act(() => window.updateMessages?.(JSON.stringify(history), '1'));
      window.__prependedHistoryMessageCount = history.length;
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '2');
        window.updateMessages?.(JSON.stringify([question]), '2');
        window.onThinkingDelta?.('Reasoning');
        window.onBlockReset?.();
        window.onContentDelta?.('Answer');
        window.onStreamEnd?.('-1');
      });

      expect(result.current.map(({ content, isStreaming }) => [content, !!isStreaming])).toEqual([
        ['earlier question', false], ['earlier answer', false],
        ['question', false], ['Answer', false],
      ]);
      expect(result.current.at(-1)?.raw).toMatchObject({
        message: { content: [{ type: 'thinking', thinking: 'Reasoning' }, { type: 'text', text: 'Answer' }] },
      });
    });

    it('keeps the snapshot-only provider transcript when replay competes with stream end', () => {
      const { result } = renderStreamingCallbacks('kimi');
      const transcript = [
        { type: 'user', content: 'first question' },
        { type: 'assistant', content: 'first answer' },
        { type: 'user', content: 'second question' },
        { type: 'assistant', content: 'second answer' },
      ];
      act(() => {
        window.onStreamStart?.('replay', '', '3');
        window.updateMessageTail?.(JSON.stringify([{ type: 'assistant', content: 'stale tail' }]), 2, '2');
        window.updateMessages?.(JSON.stringify(transcript), '3');
        window.onStreamEnd?.('3');
      });
      expect(result.current.map(({ content }) => content)).toEqual(transcript.map(({ content }) => content));
      expect(result.current.some((message) => message.isStreaming)).toBe(false);
    });

    it('renders buffered deltas in their own row while the replay snapshot is delayed', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const previous = [
          { type: 'user', content: 'previous question' },
          { type: 'assistant', content: 'previous answer' },
        ];
        act(() => window.updateMessages?.(JSON.stringify(previous), '39'));
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '40');
          window.onContentDelta?.('recovered answer');
        });
        expect(result.current.map(({ content }) => content)).toEqual(['previous question', 'previous answer']);

        act(() => vi.advanceTimersByTime(5_000));
        act(() => vi.advanceTimersByTime(50));
        expect(result.current.map(({ content }) => content)).toEqual([
          'previous question', 'previous answer', 'recovered answer',
        ]);

        act(() => {
          window.updateMessages?.(JSON.stringify([
            ...previous,
            { type: 'user', content: 'current question' },
          ]), '40');
          vi.advanceTimersByTime(50);
        });
        expect(result.current.map(({ content }) => content)).toEqual([
          'previous question', 'previous answer', 'current question', 'recovered answer',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps buffered reasoning and text when stream end arrives before any replay snapshot', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '40');
        window.onThinkingDelta?.('Reasoning');
        window.onBlockReset?.();
        window.onContentDelta?.('Answer');
        window.onStreamEnd?.('-1');
      });
      expect(result.current.map(({ content, isStreaming }) => [content, isStreaming])).toEqual([['Answer', false]]);
      expect(result.current.at(-1)?.raw).toMatchObject({
        message: { content: [{ type: 'thinking', thinking: 'Reasoning' }, { type: 'text', text: 'Answer' }] },
      });
    });

    it.each([
      { initialStream: undefined, replayStream: undefined, sameTurn: true, delay: 0 },
      { initialStream: '1', replayStream: '1', sameTurn: true, delay: 0 },
      { initialStream: '1', replayStream: '1', sameTurn: true, delay: 5_050 },
      { initialStream: '1', replayStream: '2', sameTurn: false, delay: 0 },
    ])('reconciles a replay without a snapshot ($initialStream to $replayStream, delay $delay)', ({
      initialStream, replayStream, sameTurn, delay,
    }) => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        act(() => window.onStreamStart?.(undefined, undefined, undefined, initialStream));
        act(() => {
          window.onContentDelta?.('Opening');
          vi.advanceTimersByTime(50);
        });
        const opening = result.current[0];
        expect(opening).toMatchObject({ content: 'Opening', isStreaming: true });

        act(() => {
          window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening', boundaries: [] }), '40', replayStream);
          window.onContentDelta?.(' finished');
          if (delay === 0) window.onStreamEnd?.('-1');
        });
        if (delay > 0) {
          act(() => vi.advanceTimersByTime(delay));
          expect(result.current).toMatchObject([{ content: 'Opening finished', isStreaming: true }]);
          act(() => window.onStreamEnd?.('-1'));
        }

        expect(result.current).toMatchObject(sameTurn
          ? [{ content: 'Opening finished', isStreaming: false, timestamp: opening.timestamp, durationMs: delay + 50 }]
          : [{ content: 'Opening', isStreaming: false }, { content: 'Opening finished', isStreaming: false, durationMs: delay }]);
        expect(result.current.at(-1)?.raw).toMatchObject({
          message: { content: [{ type: 'text', text: 'Opening finished' }] },
        });

        if (sameTurn) {
          act(() => {
            window.updateMessages?.(JSON.stringify([{
              type: 'assistant',
              content: 'Opening',
              raw: { message: { content: [{ type: 'text', text: 'Opening' }] } },
            }]), '40');
            vi.advanceTimersByTime(50);
          });
          expect(result.current).toMatchObject([{
            content: 'Opening finished', isStreaming: false, durationMs: delay + 50,
            raw: { message: { content: [{ type: 'text', text: 'Opening finished' }] } },
          }]);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['prompt', 'watchdog', 'legacy snapshot'])('reuses the visible answer after a %s on reconnect', (source) => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const streamId = source === 'legacy snapshot' ? undefined : '7';
        const question = { type: 'user', content: 'Question' };
        act(() => {
          if (source === 'prompt') {
            window.onStreamStart?.('replay', emptyBaseline, '39', streamId);
            window.updateMessages?.(JSON.stringify([question]), '39');
          } else {
            window.onStreamStart?.('', '', '', streamId);
            window.updateMessages?.(JSON.stringify([question, { type: 'assistant', content: 'Opening' }]), '39');
          }
          vi.advanceTimersByTime(50);
        });
        if (source === 'prompt') {
          act(() => {
            window.onContentDelta?.('Opening');
            vi.advanceTimersByTime(50);
          });
        }
        expect(result.current.at(-1)).toMatchObject({ content: 'Opening', isStreaming: true });
        if (source === 'watchdog') act(() => vi.advanceTimersByTime(60_000));
        act(() => {
          window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening' }), '40', streamId);
          window.onContentDelta?.(' finished');
          window.onStreamEnd?.('-1');
        });
        expect(result.current).toMatchObject([question, { content: 'Opening finished', isStreaming: false }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reuses an empty streaming placeholder on a legacy reconnect', () => {
      const { result } = renderStreamingCallbacks();
      act(() => window.onStreamStart?.());
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '40');
        window.onContentDelta?.('Answer');
        window.onStreamEnd?.('-1');
      });
      expect(result.current).toMatchObject([{ content: 'Answer', isStreaming: false }]);
    });

    it('keeps a replayed text boundary when the visible bubble has no raw blocks yet', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        act(() => window.onStreamStart?.('', '', '', '7'));
        act(() => {
          window.onContentDelta?.('Opening');
          vi.advanceTimersByTime(50);
        });
        act(() => {
          window.onStreamStart?.('replay', JSON.stringify({
            content: 'Opening', boundaries: [{ contentLength: 7, thinkingLength: 0 }],
          }), '40', '7');
          window.onContentDelta?.('Answer');
          window.onStreamEnd?.('-1');
        });
        expect(result.current).toMatchObject([{
          content: 'OpeningAnswer', isStreaming: false,
          raw: { message: { content: [{ type: 'text', text: 'Opening' }, { type: 'text', text: 'Answer' }] } },
        }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not append a finished replay to the next prompt before its stream starts', () => {
      const { result } = renderStreamingCallbacks();
      const transcript = [
        { type: 'user', content: 'Question' },
        { type: 'assistant', content: 'Answer' },
        { type: 'user', content: 'Next question' },
      ];
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '40', '7');
        window.onContentDelta?.('Answer');
        window.onStreamEnd?.('-1');
      });
      act(() => window.updateMessages?.(JSON.stringify(transcript), '42'));
      expect(result.current).toMatchObject(transcript);
    });

    it('keeps replaying when a terminal event predates the replay sequence', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '40');
        window.onStreamEnd?.('39');
        window.onContentDelta?.('Current answer');
        window.updateMessages?.(JSON.stringify([{ type: 'user', content: 'Current question' }]), '40');
        window.onStreamEnd?.('41');
      });
      expect(result.current.map(({ content }) => content)).toEqual(['Current question', 'Current answer']);
    });

    it('retains block order when stream end recovers text and reasoning without a snapshot', () => {
      const { result } = renderStreamingCallbacks();
      act(() => {
        window.onStreamStart?.('replay', emptyBaseline, '40');
        window.onContentDelta?.('Opening');
        window.onBlockReset?.();
        window.onThinkingDelta?.('Reasoning');
        window.onBlockReset?.();
        window.onContentDelta?.('Answer');
        window.onStreamEnd?.('-1');
      });
      expect(result.current.at(-1)?.raw).toMatchObject({
        message: { content: [
          { type: 'text', text: 'Opening' },
          { type: 'thinking', thinking: 'Reasoning' },
          { type: 'text', text: 'Answer' },
        ] },
      });
    });

    it('finishes buffered reasoning when fallback end beats the renderer after replay', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        const thinking = 'First thought';
        act(() => {
          window.onStreamStart?.('replay', JSON.stringify({ thinking, boundaries: [] }), '40');
          window.updateMessages?.(JSON.stringify([
            { type: 'user', content: 'Question' },
            { type: 'assistant', content: '', raw: { message: { content: [{ type: 'thinking', thinking }] } } },
          ]), '40');
          vi.advanceTimersByTime(50);
        });
        act(() => {
          window.onThinkingDelta?.(' continued');
          window.onStreamEnd?.('-1');
        });
        expect(result.current.at(-1)).toMatchObject({
          isStreaming: false,
          raw: { message: { content: [{ type: 'thinking', thinking: 'First thought continued' }] } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('creates the assistant when replay showed only the prompt and fallback end beats the first render', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '40');
          window.updateMessages?.(JSON.stringify([{ type: 'user', content: 'Question' }]), '40');
          vi.advanceTimersByTime(50);
        });
        act(() => {
          window.onContentDelta?.('Answer');
          window.onStreamEnd?.('-1');
        });
        expect(result.current.map(({ content, isStreaming }) => [content, !!isStreaming])).toEqual([
          ['Question', false], ['Answer', false],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('renders a buffered delta when a block reset arrives before its render timer', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        act(() => window.onStreamStart?.());
        act(() => {
          window.onContentDelta?.('Text before the tool');
          window.onBlockReset?.();
          vi.advanceTimersByTime(50);
        });
        expect(result.current.at(-1)?.content).toBe('Text before the tool');
      } finally {
        vi.useRealTimers();
      }
    });

    it('retires an older streaming row before showing a temporary replay row', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderStreamingCallbacks();
        act(() => window.onStreamStart?.());
        act(() => {
          window.onContentDelta?.('Previous answer');
          vi.advanceTimersByTime(50);
        });
        act(() => {
          window.onStreamStart?.('replay', emptyBaseline, '40');
          window.onContentDelta?.('Current answer');
          vi.advanceTimersByTime(5_050);
        });
        expect(result.current.map(({ content, isStreaming }) => [content, isStreaming])).toEqual([
          ['Previous answer', false], ['Current answer', true],
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
