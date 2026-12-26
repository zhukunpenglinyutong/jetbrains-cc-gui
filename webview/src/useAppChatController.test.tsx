import { act, cleanup, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useAppChatController } from './useAppChatController';
import { STEER_TTL_MS } from './hooks/windowCallbacks/registerCallbacks/steerCallbacks';
import { useModelProviderState } from './hooks/useModelProviderState';
import { useSubmitHandler } from './components/ChatInputBox/hooks/useSubmitHandler';
import { UIStateProvider, useUIState } from './contexts/UIStateContext';
import { SessionProvider, useSession } from './contexts/SessionContext';
import { MessagesProvider, useMessages } from './contexts/MessagesContext';
import { TaskEventProvider } from './contexts/SubagentContext';
import { DialogProvider } from './contexts/DialogContext';
import { updateCodexReasoningCapabilities } from './utils/codexReasoningCapabilities';
import { setSessionClaudeModelMappingPending } from './utils/claudeModelMapping';
import { getCodexModelRestore, isCodexModelSwitchPending, setCodexModelSwitchPending } from './utils/codexModelSwitch';
import {
  finishSessionTransition, getDraftIdentity, getSessionTransitionPending, getSessionTransitionToken, getTranscriptIdentity,
} from './utils/sessionTransitionState';
import { clearPendingStreamStart } from './utils/streamLifecycle';
import { bindSideQuestionSession, getSideQuestionState, resetSideQuestionState } from './utils/sideQuestionStore';

// Persistence timing is covered by useMessageQueue.recovery.test.ts; these tests isolate session transitions.
vi.mock('./hooks/useQueueRecovery', () => ({ useQueueRecovery: () => ({ enabled: false, ready: false, status: 'unbound', generation: 0, candidates: [], request: vi.fn(), retry: vi.fn() }) }));
const t = ((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key) as TFunction;
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

function Providers({ children }: { children: ReactNode }) {
  return <UIStateProvider><SessionProvider><MessagesProvider><TaskEventProvider><DialogProvider>
    {children}
  </DialogProvider></TaskEventProvider></MessagesProvider></SessionProvider></UIStateProvider>;
}

function useController(provider: 'claude' | 'codex' = 'codex') {
  const model = useModelProviderState({ addToast: vi.fn(), t });
  // The registered window callbacks read the live provider through this ref.
  // Align it with the provider this harness simulates: the hook's own ref
  // follows the model state's default provider, so a Codex-only steer rule
  // would otherwise run against a Claude ref and never be exercised.
  const providerRef = useRef<string>(provider);
  providerRef.current = provider;
  return useAppChatController({
    model: { ...model, currentProvider: provider, currentProviderRef: providerRef,
      selectedModel: provider === 'codex' ? 'native-model' : 'claude-opus-5',
      reasoningEffort: provider === 'codex' ? 'ultra' : 'high',
      currentSdkInstalled: true, sdkStatusLoading: false },
    applyHistoryModel: vi.fn(), setPermissionDialogTimeoutSeconds: vi.fn(),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  act(() => setSessionClaudeModelMappingPending(false));
  localStorage.clear();
  finishSessionTransition();
  clearPendingStreamStart();
  window.__sessionTransitioning = false;
  window.__sessionTransitionToken = undefined;
  window.__minAcceptedUpdateSequence = 0;
  window.__deferredTransitionUpdateMessages = null;
  window.sendToJava = vi.fn();
  resetSideQuestionState();
  updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]);
});

function lastRequest(event: string): Record<string, string> {
  const call = vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line.startsWith(`${event}:`)).at(-1);
  expect(call).toBeDefined();
  return JSON.parse(call![0].slice(event.length + 1));
}

function sentTurns(): string[] {
  return vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line).filter(line => line.startsWith('send_message'));
}

function renderSessionController(provider: 'claude' | 'codex' = 'claude') {
  const hook = renderHook(() => ({ controller: useController(provider), session: useSession(), messages: useMessages(), ui: useUIState() }), { wrapper: Providers });
  act(() => {
    window.setSessionId?.('old-session');
    hook.result.current.messages.setMessages([{ type: 'user', content: 'old conversation' }]);
  });
  return hook;
}

function permutations<T>(events: readonly T[]): T[][] {
  if (events.length === 0) return [[]];
  return events.flatMap((event, index) =>
    permutations(events.filter((_, i) => i !== index)).map(rest => [event, ...rest]));
}

describe('session lifecycle through the registered bridge callbacks', () => {
  const attachment = { id: 'queued-file', fileName: 'notes.png', mediaType: 'image/png', data: 'aGk=' };

  it('keeps a send in the same task as tab recovery from echoing stale permissions', () => {
    window.__CCGUI_PAGE_CONTEXT_READY__ = true;
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'claude', claudePermissionMode: 'bypassPermissions' }));
    try {
      const { result } = renderSessionController();
      act(() => {
        window.applyBackendTabState?.(JSON.stringify({ provider: 'claude', permissionMode: 'default' }));
        result.current.controller.handleSubmit('before commit', [attachment]);
      });
      expect(sentTurns()).toHaveLength(0);
      act(() => result.current.controller.handleSubmit('after commit'));
      expect(lastRequest('send_message').permissionMode).toBe('default');
    } finally {
      delete window.__CCGUI_PAGE_CONTEXT_READY__;
      delete window.__CCGUI_RECOVERY_RELOAD__;
      delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
    }
  });

  it('holds a template attachment on the replacement transcript until its supplier is confirmed', () => {
    const { result } = renderSessionController('codex');
    const token = 'backend:template-fixture';
    act(() => window.sessionTransitionStarted?.('', 'template', token));
    act(() => result.current.controller.handleSubmit('queued attachment', [attachment]));
    const previous = getTranscriptIdentity();
    const supplierId = '__codex_supplier_confirmation_required__';
    try {
      act(() => {
        window.historyLoadComplete?.(0, token);
        window.clearMessages?.(undefined, token, JSON.stringify({ provider: 'codex', model: 'flash', supplierId }));
      });
      expect(getTranscriptIdentity()).not.toBe(previous);
      expect(getSessionTransitionPending()).toBe(false);
      expect(getCodexModelRestore()).toMatchObject({ transcript: getTranscriptIdentity(), modelId: 'flash', supplierId });
      expect(isCodexModelSwitchPending()).toBe(true);
      expect(result.current.controller.messageQueue).toHaveLength(1);
      expect(sentTurns()).toHaveLength(0);
      act(() => setCodexModelSwitchPending(false));
      expect(sentTurns()).toHaveLength(1);
      expect(lastRequest('send_message_with_attachments')).toMatchObject({ attachments: [expect.objectContaining({ fileName: 'notes.png' })] });
    } finally {
      act(() => setCodexModelSwitchPending(false));
    }
  });

  it('keeps the Claude completion title aligned with the header across compact and manual renames', () => {
    const { result } = renderSessionController();
    const event = 'sync_completion_title';
    expect(lastRequest(event)).toEqual({ sessionId: 'old-session', title: result.current.controller.sessionTitle });
    act(() => window.claudeHistoryPageInfo?.(JSON.stringify({
      sessionId: 'old-session', sessionTitle: 'Review local changes',
    })));
    expect(lastRequest(event)).toEqual({ sessionId: 'old-session', title: 'Review local changes' });
    vi.mocked(window.sendToJava!).mockClear();
    act(() => result.current.messages.setMessages([
      { type: 'user', content: '/compact' },
      { type: 'user', content: 'Check the menus' },
      { type: 'assistant', content: 'Done' },
    ]));
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^sync_completion_title:/));
    act(() => window.restoreSessionTitle?.('old-session', 'Manual title'));
    act(() => window.updateSessionTitle?.('old-session', 'Late AI title'));
    expect(lastRequest(event)).toEqual({ sessionId: 'old-session', title: 'Manual title' });
  });

  it('publishes an empty title instead of the localized new-session placeholder', () => {
    renderHook(() => useController('claude'), { wrapper: Providers });
    act(() => window.setSessionId?.('fresh-session'));
    expect(lastRequest('sync_completion_title')).toEqual({ sessionId: 'fresh-session', title: '' });
  });

  it('syncs a compact command as the title when it is the current prompt', () => {
    const { result } = renderSessionController();
    act(() => result.current.messages.setMessages([
      { type: 'user', content: '<task-notification><summary>Task done</summary></task-notification>' },
      { type: 'user', content: '/compact' },
    ]));
    expect(result.current.controller.sessionTitle).toBe('/compact');
    expect(lastRequest('sync_completion_title')).toEqual({ sessionId: 'old-session', title: '/compact' });
  });

  it('keeps the active title when a page from a previous session arrives late', () => {
    const { result } = renderSessionController();
    act(() => window.updateSessionTitle?.('old-session', 'Active title'));
    act(() => window.claudeHistoryPageInfo?.(JSON.stringify({ sessionId: 'previous', sessionTitle: 'Stale title' })));
    expect(result.current.controller.sessionTitle).toBe('Active title');
    expect(lastRequest('sync_completion_title')).toEqual({ sessionId: 'old-session', title: 'Active title' });
  });

  it('does not publish Claude completion titles for Codex', () => {
    renderSessionController('codex');
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^sync_completion_title:/));
  });

  it('holds an incoming title until the matching switch is accepted and discards it on failure', () => {
    const { result } = renderSessionController();
    act(() => window.updateSessionTitle!('old-session', 'Original'));
    const begin = (token: string, title?: string) => act(() => {
      window.sessionTransitionStarted!('next', '', token);
      if (title) window.claudeHistoryPageInfo!(JSON.stringify({ sessionId: 'next', sessionTitle: title }));
    });
    begin('backend:failed', 'Discarded');
    expect(result.current.controller.sessionTitle).toBe('Original');
    act(() => window.sessionTransitionFailed!('', 'backend:failed'));
    expect(result.current.controller.sessionTitle).toBe('Original');
    const token = 'backend:accepted';
    begin(token, 'Check menus');
    act(() => {
      window.claudeHistoryPageInfo!(JSON.stringify({ sessionId: 'next', fromTurn: 1 }));
      window.claudeHistoryPageInfo!(JSON.stringify({ sessionId: 'other', sessionTitle: 'Unrelated' }));
      window.clearMessages!(100, token);
      window.setSessionId!('next', token);
      window.updateMessages!(JSON.stringify([{ type: 'user', content: '/compact' }]), 101);
      window.historyLoadComplete!(1, token);
    });
    expect(result.current.controller.sessionTitle).toBe('Check menus');
    expect(lastRequest('sync_completion_title')).toEqual({ sessionId: 'next', title: 'Check menus' });
  });

  it('interrupts for the selected message and waits for the native Codex turn to finish', () => {
    const { result } = renderSessionController('codex');
    const runtime = (kind: string) => window.dispatchEvent(new CustomEvent('codex-runtime-event', {
      detail: { kind, clientOperationId: 'active', rootThreadId: 'old-session' },
    }));
    act(() => { window.showLoading?.('true'); runtime('turnStarted'); });
    act(() => {
      result.current.controller.handleSubmit('first');
      result.current.controller.handleSubmit('send now', [attachment]);
      result.current.controller.handleSubmit('last');
    });
    const [first, selected, last] = result.current.controller.messageQueue;
    act(() => result.current.controller.handleSendQueuedMessage!(selected.id));
    expect(window.sendToJava).toHaveBeenCalledWith('interrupt_session:');
    expect(sentTurns()).toHaveLength(0);
    act(() => { runtime('operationDone'); });
    expect(sentTurns()).toHaveLength(1);
    expect(lastRequest('send_message_with_attachments')).toMatchObject({
      text: 'send now', attachments: [{ fileName: 'notes.png' }],
    });
    expect(result.current.controller.messageQueue).toEqual([first, last]);
    act(() => result.current.controller.handleSendQueuedMessage!(selected.id));
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line === 'interrupt_session:')).toHaveLength(1);
  });

  it('preserves loading and queue order when the interrupt is refused', () => {
    const { result } = renderSessionController();
    act(() => window.showLoading?.('true'));
    act(() => {
      result.current.controller.handleSubmit('first');
      result.current.controller.handleSubmit('second', [attachment]);
    });
    const queued = result.current.controller.messageQueue;
    window.sendToJava = vi.fn(line => { if (line.startsWith('interrupt_session:')) throw new Error('refused'); });
    act(() => result.current.controller.handleSendQueuedMessage!(queued[1].id));
    expect(result.current.messages.loading).toBe(true);
    expect(result.current.controller.messageQueue).toEqual(queued);
    expect(sentTurns()).toHaveLength(0);
    expect(result.current.ui.toasts.at(-1)?.type).toBe('error');
  });

  it('waits for Claude to finish before dispatching once, even after a double click', () => {
    const { result } = renderSessionController();
    act(() => window.showLoading?.('true'));
    act(() => result.current.controller.handleSubmit('second turn'));
    const [queued] = result.current.controller.messageQueue;
    act(() => result.current.controller.handleSendQueuedMessage!(queued.id));
    act(() => result.current.controller.handleSendQueuedMessage!(queued.id));
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line === 'interrupt_session:')).toHaveLength(1);
    expect(result.current.messages.loading).toBe(true);
    expect(sentTurns()).toHaveLength(0);
    act(() => window.showLoading?.('false'));
    expect(sentTurns()).toHaveLength(1);
    expect(result.current.controller.messageQueue).toEqual([]);
  });

  it('allows an explicit retry of a refused message without interrupting an idle chat', () => {
    const { result } = renderSessionController();
    window.sendToJava = vi.fn(line => { if (line.startsWith('send_message:')) throw new Error('refused'); });
    act(() => result.current.controller.handleSubmit('retry me'));
    const [queued] = result.current.controller.messageQueue;
    act(() => result.current.controller.handleSendQueuedMessage!(queued.id));
    expect(sentTurns()).toHaveLength(2);
    expect(result.current.controller.messageQueue).toEqual([queued]);
    window.sendToJava = vi.fn();
    act(() => result.current.controller.handleSendQueuedMessage!(queued.id));
    expect(window.sendToJava).not.toHaveBeenCalledWith('interrupt_session:');
    expect(lastRequest('send_message')).toMatchObject({ text: 'retry me' });
    expect(result.current.controller.messageQueue).toHaveLength(0);
  });

  it('retains the newest history across all 120 orders of clear, completion and three snapshots', () => {
    const { result } = renderSessionController();
    const orders = permutations(['stale', 'preview', 'latest', 'clear', 'complete'] as const);
    expect(orders).toHaveLength(120);
    for (const [i, order] of orders.entries()) {
      const barrier = 10 * (i + 1);
      const target = `session-${i}`;
      const snapshot = (content: string, sequence: number) =>
        window.updateMessages!(JSON.stringify([{ type: 'user', content }]), String(sequence));
      act(() => result.current.controller.loadHistorySession(target, 'claude'));
      const token = lastRequest('load_session').transitionToken;
      const deliver = {
        stale: () => snapshot('outgoing session', barrier - 1),
        preview: () => snapshot('preview', barrier + 1),
        latest: () => snapshot(target, barrier + 2),
        clear: () => window.clearMessages!(barrier, token),
        complete: () => window.historyLoadComplete!(1, token),
      };
      act(() => { for (const event of order) deliver[event](); });
      const trace = order.join(' → ');
      expect(getSessionTransitionPending(), trace).toBe(false);
      expect(result.current.session.currentSessionId, trace).toBe(target);
      expect(result.current.messages.messages.map(m => m.content), trace).toEqual([target]);
      expect(window.__minAcceptedUpdateSequence, trace).toBe(barrier + 2);
    }
  });

  it('ignores a delayed unscoped clear older than the rendered transcript', () => {
    const { result } = renderSessionController();
    act(() => window.updateMessages!(JSON.stringify([{ type: 'user', content: 'already restored' }]), 12));
    act(() => window.clearMessages!('10'));
    expect(result.current.messages.messages.map(m => m.content)).toEqual(['already restored']);
    act(() => window.clearMessages!(13));
    expect(result.current.messages.messages).toEqual([]);
  });

  it('keeps the old conversation and attached queue after failed cleanup, then resumes one send', () => {
    const { result } = renderSessionController();
    act(() => { window.showLoading?.('true'); window.onStreamStart?.(); });
    act(() => result.current.controller.handleSubmit('queued after this turn', [attachment]));
    const queued = result.current.controller.messageQueue[0];
    act(() => result.current.controller.handleSubmit('/new'));
    const token = lastRequest('create_new_session').transitionToken;
    act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
    expect(result.current.messages.streamingActive).toBe(false);
    expect(result.current.messages.loading).toBe(false);
    expect(result.current.controller.messageQueue).toEqual([queued]);
    expect(sentTurns()).toHaveLength(0);
    act(() => window.sessionTransitionFailed?.('Cleanup failed', token));
    expect(result.current.session.currentSessionId).toBe('old-session');
    expect(result.current.messages.messages[0].content).toBe('old conversation');
    expect(result.current.controller.messageQueue).toHaveLength(0);
    expect(sentTurns()).toHaveLength(1);
    expect(JSON.parse(sentTurns()[0].split(/:(.*)/s)[1])).toMatchObject({ text: 'queued after this turn', attachments: [{ fileName: 'notes.png' }] });
    expect(result.current.ui.toasts.some(toast => toast.message === 'Cleanup failed')).toBe(true);
  });

  it('drops the outgoing queue on acceptance but sends a message typed during the switch to the new session', () => {
    const { result } = renderSessionController();
    act(() => { window.showLoading?.('true'); window.onStreamStart?.(); });
    act(() => result.current.controller.handleSubmit('typed for the old session'));
    act(() => result.current.controller.handleSendQueuedMessage!(result.current.controller.messageQueue[0].id));
    expect(sentTurns()).toHaveLength(0);
    act(() => result.current.controller.handleSubmit('/new'));
    const token = lastRequest('create_new_session').transitionToken;
    act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
    act(() => result.current.controller.handleSubmit('typed after clicking new'));
    expect(result.current.controller.messageQueue).toHaveLength(2);
    act(() => { window.clearMessages?.(undefined, token); window.historyLoadComplete?.(0, token); });
    expect(getSessionTransitionPending()).toBe(false);
    expect(sentTurns()).toHaveLength(1);
    expect(JSON.parse(sentTurns()[0].split(/:(.*)/s)[1])).toMatchObject({ text: 'typed after clicking new' });
  });

  it.each(['codex', 'claude'] as const)('keeps the %s submission identity while waiting for stream start', provider => {
    const { result } = renderSessionController(provider);
    act(() => result.current.controller.handleSubmit('awaiting stream start'));
    expect(window.__pendingStreamClientMessageId).toBe(lastRequest('send_message').clientMessageId);
  });

  it.each(['accept', 'refuse'] as const)('keeps pending stream ownership until cleanup decides to %s the switch', outcome => {
    const { result } = renderSessionController('codex');
    act(() => result.current.controller.handleSubmit('awaiting stream start'));
    const clientId = lastRequest('send_message').clientMessageId;
    expect(clientId).toBeTruthy();
    act(() => window.showLoading!('false'));
    act(() => result.current.controller.loadHistorySession('next', 'codex'));
    const token = lastRequest('load_session').transitionToken;
    expect(window.__pendingStreamClientMessageId).toBe(clientId);
    act(() => {
      if (outcome === 'accept') {
        window.clearMessages!(undefined, token);
        window.historyLoadComplete!(0, token);
      } else {
        window.sessionTransitionFailed!('refused', token);
      }
      vi.advanceTimersByTime(8_001);
    });
    expect(window.__pendingStreamClientMessageId).toBe(outcome === 'accept' ? undefined : clientId);
    const resync = vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line.startsWith('sync_loading_state:'));
    expect(resync).toHaveLength(outcome === 'accept' ? 0 : 1);
  });

  it('keeps queued attachments with their own switch when an opening request times out', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.loadHistorySession('first', 'claude'));
    const first = lastRequest('load_session').transitionToken;
    act(() => result.current.controller.handleSubmit('same prompt', [attachment]));
    act(() => vi.advanceTimersByTime(15_001));
    act(() => result.current.controller.loadHistorySession('second', 'claude'));
    const second = lastRequest('load_session').transitionToken;
    act(() => result.current.controller.handleSubmit('same prompt', [{ ...attachment, fileName: 'second.png' }]));
    act(() => {
      window.clearMessages!(undefined, first);
      window.historyLoadComplete!(0, first);
    });
    expect(sentTurns()).toHaveLength(0);
    act(() => {
      window.clearMessages!(undefined, second);
      window.historyLoadComplete!(0, second);
    });
    expect(result.current.session.currentSessionId).toBe('second');
    expect(sentTurns()).toHaveLength(1);
    expect(lastRequest('send_message_with_attachments')).toMatchObject({ attachments: [{ fileName: 'second.png' }] });
    expect(result.current.controller.messageQueue).toEqual([]);
  });


  it('a message typed during a refused switch is dropped by a later switch', () => {
    const { result } = renderSessionController();
    act(() => { window.showLoading?.('true'); window.onStreamStart?.(); });
    act(() => result.current.controller.loadHistorySession('session-x', 'claude'));
    const tokenX = lastRequest('load_session').transitionToken;
    act(() => result.current.controller.handleSubmit('typed while opening X'));
    act(() => window.sessionTransitionFailed?.('refused', tokenX));
    expect(result.current.controller.messageQueue).toHaveLength(1);
    act(() => result.current.controller.loadHistorySession('session-y', 'claude'));
    const tokenY = lastRequest('load_session').transitionToken;
    act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
    act(() => { window.clearMessages?.(undefined, tokenY); window.historyLoadComplete?.(0, tokenY); });
    expect(sentTurns()).toHaveLength(0);
  });
  it('keeps a timed-out transaction pending and accepts its late clear after an early completion', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.handleSubmit('/new'));
    const token = lastRequest('create_new_session').transitionToken;
    act(() => vi.advanceTimersByTime(15_001));
    expect(getSessionTransitionPending()).toBe(true);
    expect(result.current.messages.messages[0].content).toBe('old conversation');
    act(() => window.historyLoadComplete?.(0, token));
    expect(getSessionTransitionPending()).toBe(true);
    act(() => window.clearMessages?.(undefined, token));
    expect(getSessionTransitionPending()).toBe(false);
    expect(result.current.session.currentSessionId).toBeNull();
    expect(result.current.messages.messages).toEqual([]);
  });

  it('rejects retired callbacks before and after a replacement, and only clear accepts the target identity', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.handleSubmit('/new'));
    const tokenA = lastRequest('create_new_session').transitionToken;
    act(() => vi.advanceTimersByTime(15_001));
    act(() => result.current.controller.loadHistorySession('session-b', 'claude'));
    const tokenB = lastRequest('load_session').transitionToken;
    expect(tokenB).not.toBe(tokenA);
    act(() => {
      window.sessionTransitionStarted?.('', 'A', tokenA);
      window.clearMessages?.(undefined, tokenA);
      window.setSessionId?.('session-a', tokenA);
      window.historyLoadComplete?.(0, tokenA);
      window.sessionTransitionFailed?.('old error', tokenA);
      window.setSessionId?.('session-b', tokenB);
      window.historyLoadComplete?.(0, tokenB);
    });
    expect(result.current.session.currentSessionId).toBe('old-session');
    expect(result.current.messages.messages[0].content).toBe('old conversation');
    expect(getSessionTransitionPending()).toBe(true);
    act(() => window.clearMessages?.(undefined, tokenB));
    expect(result.current.session.currentSessionId).toBe('session-b');
    expect(getSessionTransitionPending()).toBe(false);
    act(() => result.current.messages.setMessages([{ type: 'user', content: 'B stays' }]));
    act(() => {
      window.clearMessages?.(undefined, tokenA);
      window.clearMessages?.(undefined, tokenB);
      window.setSessionId?.('session-a', tokenA);
      window.sessionTransitionStarted?.('', 'A', tokenA);
    });
    expect(result.current.session.currentSessionId).toBe('session-b');
    expect(result.current.messages.messages[0].content).toBe('B stays');
    expect(result.current.ui.toasts.some(toast => toast.message === 'old error')).toBe(false);
  });

  it('orders unseen IDE starts around local acknowledgement and adopts a genuinely newer Template', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.handleSubmit('/new'));
    const localToken = lastRequest('create_new_session').transitionToken;
    act(() => window.sessionTransitionStarted?.('late-a', 'old IDE action', 'backend:unseen-a'));
    expect(getSessionTransitionToken()).toBe(localToken);
    act(() => window.sessionTransitionStarted?.('', '', localToken));
    act(() => window.sessionTransitionStarted?.('', 'Template', 'backend:new-template'));
    expect(getSessionTransitionToken()).toBe('backend:new-template');
    act(() => {
      window.clearMessages?.(undefined, localToken);
      window.sessionTransitionStarted?.('late-a', 'old IDE action', 'backend:unseen-a');
      window.clearMessages?.(undefined, 'backend:new-template');
      window.historyLoadComplete?.(0, 'backend:new-template');
    });
    expect(result.current.session.customSessionTitle).toBe('Template');
    expect(getSessionTransitionPending()).toBe(false);
    act(() => window.sessionTransitionStarted?.('', 'Template', 'backend:new-template'));
    expect(getSessionTransitionPending()).toBe(false);
  });

  it('reselects the old session after timeout as a scoped replacement instead of an unscoped soft reload', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.handleSubmit('/new'));
    const tokenA = lastRequest('create_new_session').transitionToken;
    act(() => result.current.controller.loadHistorySession('old-session', 'claude'));
    expect(vi.mocked(window.sendToJava!).mock.calls.some(([line]) => line.startsWith('load_session:'))).toBe(false);
    act(() => vi.advanceTimersByTime(15_001));
    act(() => result.current.controller.loadHistorySession('old-session', 'claude'));
    expect(lastRequest('load_session')).toMatchObject({ sessionId: 'old-session', provider: 'claude' });
    expect(lastRequest('load_session').transitionToken).not.toBe(tokenA);
    expect(lastRequest('load_session').transitionToken).toBeTruthy();
  });

  it('explains a refused session request while another switch is still starting', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.handleSubmit('/new'));
    act(() => result.current.controller.loadHistorySession('another-session'));
    expect(vi.mocked(window.sendToJava!).mock.calls.some(([line]) => line.startsWith('load_session:'))).toBe(false);
    expect(result.current.ui.toasts.some(toast => toast.message.includes('already in progress'))).toBe(true);
  });

  it('lets a new session supersede a current-session deletion that never reports, keeping the queue paused', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.deleteHistorySession('old-session'));
    const heldToken = getSessionTransitionToken();
    act(() => result.current.controller.handleSubmit('typed while deleting'));
    act(() => result.current.controller.handleSubmit('/new'));
    expect(vi.mocked(window.sendToJava!).mock.calls.some(([line]) => line.startsWith('create_new_session:'))).toBe(false);
    act(() => vi.advanceTimersByTime(15_001));
    expect(sentTurns()).toHaveLength(0);
    act(() => result.current.controller.handleSubmit('/new'));
    expect(lastRequest('create_new_session').transitionToken).not.toBe(heldToken);
    expect(result.current.controller.messageQueue).toHaveLength(1);
  });

  it.each([true, false])('holds current-Claude deletion through its real outcome (success=%s)', success => {
    const { result } = renderSessionController();
    act(() => window.showLoading?.('true'));
    act(() => result.current.controller.handleSubmit('draft during deletion', [attachment]));
    act(() => result.current.controller.deleteHistorySession('old-session'));
    const deletion = lastRequest('delete_session');
    const heldToken = getSessionTransitionToken();
    act(() => { window.showLoading?.('false'); vi.advanceTimersByTime(30_001); });
    expect(getSessionTransitionPending()).toBe(true);
    expect(result.current.controller.messageQueue).toHaveLength(1);
    expect(sentTurns()).toHaveLength(0);
    act(() => window.onHistoryDeleteResult?.(JSON.stringify({ requestId: deletion.requestId, success,
      deletedSessionIds: success ? ['old-session'] : [], errorCode: success ? undefined : 'DELETE_FAILED' })));
    if (success) {
      const token = lastRequest('create_new_session').transitionToken;
      expect(token).toBe(heldToken);
      expect(result.current.controller.messageQueue).toHaveLength(1);
      expect(sentTurns()).toHaveLength(0);
      act(() => { window.clearMessages?.(undefined, token); window.historyLoadComplete?.(0, token); });
      expect(result.current.controller.messageQueue).toHaveLength(0);
      expect(sentTurns()).toHaveLength(0);
      expect(result.current.session.currentSessionId).toBeNull();
    } else {
      expect(getSessionTransitionPending()).toBe(false);
      expect(result.current.session.currentSessionId).toBe('old-session');
      expect(sentTurns()).toHaveLength(1);
    }
  });

  it('retains a first SDK identity received during cleanup when the transition fails', () => {
    const { result } = renderSessionController();
    act(() => window.setSessionId?.(''));
    act(() => result.current.controller.handleSubmit('/new'));
    const token = lastRequest('create_new_session').transitionToken;
    act(() => window.setSessionId?.('real-first-sdk-session'));
    expect(getSessionTransitionPending()).toBe(true);
    act(() => window.sessionTransitionFailed?.('Cleanup failed', token));
    expect(result.current.session.currentSessionId).toBe('real-first-sdk-session');
  });

  it('leaves the current session intact when the active CLI is selected again', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.wrappedHandleProviderSelect('claude'));
    expect(getSessionTransitionPending()).toBe(false);
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
  });

  it('preserves the draft through failed and accepted CLI changes and applies settings only on acceptance', () => {
    const { result } = renderSessionController();
    const draft = getDraftIdentity();
    const transcript = getTranscriptIdentity();
    const clear = vi.fn();
    result.current.controller.chatInputRef.current = {
      clear, getValue: () => 'draft to preserve', setValue: vi.fn(), focus: vi.fn(), hasContent: () => true,
      getFileTags: () => [], getAttachments: () => [], setAttachments: () => true,
      canApplyAttachments: () => true, hasPendingImagePastes: () => false,
    };
    vi.mocked(window.sendToJava!).mockClear();
    act(() => result.current.controller.wrappedHandleProviderSelect('codex'));
    const failed = lastRequest('create_new_session');
    expect(failed.provider).toBe('codex');
    expect(clear).not.toHaveBeenCalled();
    const changes = () => vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line)
      .filter(line => /^(set_provider|set_model|set_mode):/.test(line));
    expect(changes()).toEqual([]);
    act(() => window.sessionTransitionFailed?.('Could not retire old runtime', failed.transitionToken));
    expect(result.current.session.currentSessionId).toBe('old-session');
    expect(getDraftIdentity()).toBe(draft);
    expect(clear).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
    act(() => result.current.controller.wrappedHandleProviderSelect('codex'));
    const accepted = lastRequest('create_new_session');
    act(() => window.clearMessages?.(undefined, failed.transitionToken));
    expect(changes()).toEqual([]);
    act(() => window.clearMessages?.(undefined, accepted.transitionToken));
    expect(clear).not.toHaveBeenCalled();
    expect(result.current.messages.messages).toEqual([]);
    expect(changes()).toContain('set_provider:codex');
    expect(changes().some(line => line.startsWith('set_model:'))).toBe(true);
    expect(changes().some(line => line.startsWith('set_mode:'))).toBe(true);
    expect(result.current.session.currentSessionId).toBeNull();
    act(() => window.historyLoadComplete?.(0, accepted.transitionToken));
    expect(getTranscriptIdentity()).not.toBe(transcript);
    expect(getDraftIdentity()).toBe(draft);
    expect(clear).not.toHaveBeenCalled();
    expect(sentTurns()).toEqual([]);
  });

  it('keeps draft attachments for the first SDK identity and retires them on direct session replacement', () => {
    renderHook(() => useController('claude'), { wrapper: Providers });
    const initial = getDraftIdentity();
    act(() => window.setSessionId?.('first-session'));
    expect(getDraftIdentity()).toBe(initial);
    act(() => window.setSessionId?.('other-session'));
    const next = getDraftIdentity();
    expect(next).not.toBe(initial);
    act(() => window.setSessionId?.('other-session'));
    expect(getDraftIdentity()).toBe(next);
    act(() => window.clearMessages?.());
    expect(getDraftIdentity()).not.toBe(next);
  });

  it.each([true, false])('keeps a Codex turn and its queued message across a soft reload (streaming=%s)', streaming => {
    const { result } = renderSessionController('codex');
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'operationQueued', rootThreadId: 'old-session', clientOperationId: 'running-op' }));
      if (streaming) {
        window.showLoading?.('true');
        window.onStreamStart?.();
      }
    });
    act(() => result.current.controller.handleSubmit('send after the native turn', [attachment]));
    const queued = result.current.controller.messageQueue[0];

    act(() => result.current.controller.loadHistorySession('old-session', 'codex'));
    expect(lastRequest('load_session')).not.toHaveProperty('transitionToken');
    expect(getSessionTransitionPending()).toBe(false);
    act(() => window.historyLoadComplete?.(1));
    expect(result.current.messages.messages[0].content).toBe('old conversation');
    expect(result.current.controller.codexTurnActive).toBe(true);
    expect(result.current.controller.messageQueue).toEqual([queued]);
    expect(vi.mocked(window.sendToJava!).mock.calls.some(([line]) => line.startsWith('interrupt_session'))).toBe(false);

    act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
    expect(sentTurns()).toHaveLength(0);
    act(() => window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'operationDone', rootThreadId: 'old-session', clientOperationId: 'running-op' })));
    expect(result.current.controller.codexTurnActive).toBe(false);
    expect(result.current.controller.messageQueue).toHaveLength(0);
    expect(sentTurns()).toHaveLength(1);
    expect(JSON.parse(sentTurns()[0].split(/:(.*)/s)[1])).toMatchObject({ text: 'send after the native turn', attachments: [{ fileName: 'notes.png' }] });
  });

  it('accepts an IDE-initiated Codex restore before provider state reaches the WebView', () => {
    const { result } = renderSessionController('claude');
    const token = 'backend:codex-restore';
    const page = JSON.stringify({ sessionId: 'restored', pageId: 'initial', transitionToken: token,
      mode: 'replace', fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: 1 });
    act(() => {
      window.sessionTransitionStarted?.('restored', '', token);
      window.clearMessages?.(undefined, token);
      window.setSessionId?.('restored', token);
      window.beginCodexHistoryPage?.(page);
      window.appendCodexHistoryPageBatch?.('initial', JSON.stringify([{ type: 'user', content: 'restored history' }]));
      window.completeCodexHistoryPage?.(page);
      window.historyLoadComplete?.('', token);
    });
    expect(result.current.messages.messages.map(message => message.content)).toEqual(['restored history']);
    expect(getSessionTransitionPending()).toBe(false);
  });

  it('rejects stale Codex pages when a retry targets the same session', () => {
    const { result } = renderSessionController('codex');
    // A different target keeps both loads on the full-transition path (a
    // same-session selection now soft-reloads in place without page tokens),
    // so the retry below produces a second transition token to vet pages with.
    act(() => result.current.controller.loadHistorySession('other-session', 'codex'));
    const tokenA = lastRequest('load_session').transitionToken;
    act(() => window.clearMessages?.(undefined, tokenA));
    const page = (pageId: string, transitionToken: string) => ({ pageId, transitionToken,
      sessionId: 'other-session', mode: 'replace', fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: 1 });
    act(() => {
      window.beginCodexHistoryPage?.(JSON.stringify(page('page-a', tokenA)));
      window.appendCodexHistoryPageBatch?.('page-a', JSON.stringify([{ type: 'user', content: 'stale page A' }]));
      vi.advanceTimersByTime(15_001);
    });
    act(() => result.current.controller.loadHistorySession('other-session', 'codex'));
    const tokenB = lastRequest('load_session').transitionToken;
    act(() => {
      window.completeCodexHistoryPage?.(JSON.stringify(page('page-a', tokenA)));
      window.beginCodexHistoryPage?.(JSON.stringify(page('late-page-a', tokenA)));
      window.appendCodexHistoryPageBatch?.('late-page-a', JSON.stringify([{ type: 'user', content: 'stale late A' }]));
      window.completeCodexHistoryPage?.(JSON.stringify(page('late-page-a', tokenA)));
    });
    expect(result.current.messages.messages).toEqual([]);
    act(() => {
      window.clearMessages?.(undefined, tokenB);
      window.beginCodexHistoryPage?.(JSON.stringify(page('page-b', tokenB)));
      window.appendCodexHistoryPageBatch?.('page-b', JSON.stringify([{ type: 'user', content: 'current page B' }]));
      window.completeCodexHistoryPage?.(JSON.stringify(page('page-b', tokenB)));
      window.historyLoadComplete?.('', tokenB);
    });
    expect(result.current.messages.messages.map(message => message.content)).toEqual(['current page B']);
  });

  it('accepts a canonical Codex thread identity and page only after its filename-alias restore is accepted', () => {
    const { result } = renderSessionController('codex');
    act(() => result.current.controller.loadHistorySession('rollout-filename-alias', 'codex'));
    const token = lastRequest('load_session').transitionToken;
    act(() => window.setSessionId?.('canonical-thread-id', token));
    expect(result.current.session.currentSessionId).toBe('old-session');
    const page = { pageId: 'canonical-page', transitionToken: token, sessionId: 'canonical-thread-id',
      mode: 'replace', fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: 1 };
    act(() => {
      window.clearMessages?.(undefined, token);
      window.setSessionId?.('canonical-thread-id', token);
      window.beginCodexHistoryPage?.(JSON.stringify(page));
      window.appendCodexHistoryPageBatch?.('canonical-page', JSON.stringify([{ type: 'user', content: 'restored canonical history' }]));
      window.completeCodexHistoryPage?.(JSON.stringify(page));
      window.historyLoadComplete?.('', token);
    });
    expect(result.current.session.currentSessionId).toBe('canonical-thread-id');
    expect(result.current.messages.messages.map(message => message.content)).toEqual(['restored canonical history']);
    expect(getSessionTransitionPending()).toBe(false);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it('keeps each refused send paused when another refused message is removed', () => {
  const { result } = renderHook(() => useController(), { wrapper: Providers });
  window.sendToJava = vi.fn(line => { if (line.startsWith('send_message:')) throw new Error('handoff refused'); });
  act(() => result.current.handleSubmit('first'));
  act(() => result.current.handleSubmit('second'));
  expect(result.current.messageQueue.map(item => item.content)).toEqual(['first', 'second']);
  act(() => result.current.dequeueMessage(result.current.messageQueue[0].id));
  expect(sentTurns()).toHaveLength(2);
  expect(result.current.messageQueue.map(item => item.content)).toEqual(['second']);
});

it('never auto-sends a refused message after a newer send overtook it', () => {
  const { result } = renderHook(() => useController('claude'), { wrapper: Providers });
  window.sendToJava = vi.fn(line => { if (line.startsWith('send_message')) throw new Error('handoff refused'); });
  act(() => result.current.handleSubmit('first try'));
  expect(result.current.messageQueue.map(item => item.content)).toEqual(['first try']);

  window.sendToJava = vi.fn();
  act(() => result.current.handleSubmit('retyped'));
  act(() => { window.showLoading!('true'); window.onStreamStart!(); });
  act(() => { window.onStreamEnd!(); window.showLoading!('false'); });
  // Any later readiness change, even an unrelated catalog refresh, must not replay it behind newer turns.
  act(() => updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high'] }]));
  expect(sentTurns()).toHaveLength(1);
  expect(JSON.parse(sentTurns()[0].slice(sentTurns()[0].indexOf(':') + 1))).toMatchObject({ text: 'retyped' });
  expect(result.current.messageQueue.map(item => item.content)).toEqual(['first try']);
});

function renderDeferredSubmission() {
  const attachment = { id: 'draft-file', fileName: 'context.png', mediaType: 'image/png', data: 'aGk=' };
  const clearInput = vi.fn();
  const close = vi.fn();
  const { result } = renderHook(() => {
    const controller = useController();
    const submit = useSubmitHandler({
      getTextContent: () => 'preserve deferred draft', invalidateCache: vi.fn(), attachments: [attachment],
      sdkStatusLoading: false, sdkInstalled: true, currentProvider: 'codex',
      selectedModel: 'native-model', reasoningEffort: 'ultra', clearInput,
      externalAttachments: undefined, setInternalAttachments: vi.fn(),
      fileCompletion: { close }, commandCompletion: { close }, agentCompletion: { close },
      promptCompletion: { close }, dollarCommandCompletion: { close }, recordInputHistory: vi.fn(),
      onSubmit: controller.handleSubmit, t,
    });
    return { controller, submit };
  }, { wrapper: Providers });
  return { result, attachment, clearInput };
}

describe('the gap between clearing the input and handing off the send', () => {
  it('preserves a draft and its attachment during tab recovery, including the task that delivers the snapshot', () => {
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;
    try {
      const { result, clearInput } = renderDeferredSubmission();
      act(() => result.current.submit());
      act(() => {
        window.applyBackendTabState?.(JSON.stringify({ provider: 'codex', permissionMode: 'default' }));
        result.current.submit();
      });
      expect(clearInput).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(10));
      expect(sentTurns()).toHaveLength(0);
      act(() => result.current.submit());
      act(() => vi.advanceTimersByTime(10));
      expect(lastRequest('send_message_with_attachments')).toMatchObject({
        text: 'preserve deferred draft', attachments: [{ fileName: 'context.png' }], permissionMode: 'default',
      });
    } finally {
      delete window.__CCGUI_RECOVERY_RELOAD__;
      delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
    }
  });

  it.each([
    { source: undefined, sandbox: undefined, mode: 'acceptEdits', preset: 'request', expected: 'workspace-write' },
    { source: 'default', sandbox: 'danger-full-access', mode: 'acceptEdits', preset: 'request', expected: 'workspace-write' },
    { source: 'user', sandbox: 'danger-full-access', mode: 'acceptEdits', preset: 'request', expected: 'workspace-write' },
    { source: 'migrated', sandbox: 'read-only', mode: 'acceptEdits', preset: 'request', expected: 'read-only' },
    { source: 'native', sandbox: 'workspace-write', mode: 'acceptEdits', preset: 'request', expected: 'workspace-write' },
    { source: 'user', sandbox: 'danger-full-access', mode: 'auto', preset: 'auto', expected: 'workspace-write' },
    { source: 'user', sandbox: 'read-only', mode: 'auto', preset: 'auto', expected: 'read-only' },
    { source: 'native', sandbox: 'read-only', mode: 'bypassPermissions', preset: 'full-access', expected: 'read-only' },
    { source: 'migrated', sandbox: 'workspace-write', mode: 'plan', preset: 'full-access', expected: 'workspace-write' },
  ])('resumes a queued Codex turn in $mode with the recovered scope ($source, $sandbox)', ({ source, sandbox, mode, preset, expected }) => {
    window.__CCGUI_RECOVERY_RELOAD__ = true;
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'codex', codexPermissionMode: 'bypassPermissions',
      codexCollaborationMode: mode === 'plan' ? 'default' : 'plan',
      codexSandboxSource: source, codexSandboxSelection: sandbox, codexApprovalPreset: source ? 'full-access' : undefined,
    }));
    try {
      const { result, attachment } = renderDeferredSubmission();
      act(() => result.current.controller.handleSubmit('already queued', [attachment], undefined, 'outgoing'));
      expect(sentTurns()).toHaveLength(0);
      expect(result.current.controller.messageQueue).toHaveLength(1);
      act(() => window.applyBackendTabState?.(JSON.stringify({ provider: 'codex', permissionMode: mode })));
      expect(sentTurns()).toHaveLength(1);
      expect(lastRequest('send_message_with_attachments')).toMatchObject({
        permissionMode: mode, attachments: [{ fileName: 'context.png' }],
        codexSettings: { collaborationMode: mode === 'plan' ? 'plan' : 'default', approvalPreset: preset, sandboxSelection: expected },
      });
    } finally {
      delete window.__CCGUI_RECOVERY_RELOAD__;
      delete window.__CCGUI_RECOVERY_STATE_APPLIED__;
    }
  });

  const orders = permutations(['handoff', 'clear', 'complete'] as const);
  it.each(orders.map(order => ({ order, trace: order.join(' → ') })))(
    'never sends the old text or attachment to a replacement transcript ($trace)', ({ order }) => {
      const { result } = renderDeferredSubmission();
      act(() => result.current.submit());
      act(() => result.current.controller.loadHistorySession('new-thread', 'codex'));
      const token = lastRequest('load_session').transitionToken;
      const deliver = {
        handoff: () => vi.advanceTimersByTime(10),
        clear: () => window.clearMessages!(undefined, token),
        complete: () => window.historyLoadComplete!(0, token),
      };
      for (const event of order) {
        act(() => { deliver[event](); });
        expect(sentTurns()).toHaveLength(0);
      }
      expect(getSessionTransitionPending()).toBe(false);
      expect(result.current.controller.messageQueue).toEqual([]);
    });

  it.each([true, false])('sends once to the original thread after a refused switch (handoff first=%s)', handoffFirst => {
    const { result } = renderDeferredSubmission();
    act(() => result.current.submit());
    act(() => result.current.controller.loadHistorySession('other', 'codex'));
    const token = lastRequest('load_session').transitionToken;
    if (handoffFirst) act(() => vi.advanceTimersByTime(10));
    expect(sentTurns()).toHaveLength(0);
    act(() => window.sessionTransitionFailed!('failed', token));
    act(() => vi.advanceTimersByTime(10));
    expect(sentTurns()).toHaveLength(1);
    expect(lastRequest('send_message_with_attachments')).toMatchObject({
      text: 'preserve deferred draft', attachments: [{ fileName: 'context.png' }],
    });
  });

  it('waits for a turn that started after the keypress, then sends the draft once', () => {
    const { result, attachment } = renderDeferredSubmission();
    act(() => result.current.submit());
    act(() => { window.showLoading!('true'); window.onStreamStart!(); });
    act(() => vi.advanceTimersByTime(10));
    expect(sentTurns()).toHaveLength(0);
    expect(result.current.controller.messageQueue).toMatchObject([
      { content: 'preserve deferred draft', attachments: [attachment] },
    ]);
    act(() => { window.onStreamEnd!(); window.showLoading!('false'); });
    expect(sentTurns()).toHaveLength(1);
    expect(result.current.controller.messageQueue).toEqual([]);
  });
});

it.each(['catalog invalidation', 'bridge refusal'])('queues a cleared submission with attachments after %s during deferred dispatch', failure => {
  const { result, attachment, clearInput } = renderDeferredSubmission();

  act(() => result.current.submit());
  expect(clearInput).toHaveBeenCalledOnce();
  // Readiness can change between clearing the draft and handing it off.
  if (failure === 'catalog invalidation') act(() => updateCodexReasoningCapabilities([], true));
  else window.sendToJava = vi.fn(line => { if (line.startsWith('send_message')) throw new Error('handoff refused'); });
  act(() => vi.advanceTimersByTime(10));
  expect(result.current.controller.messageQueue).toHaveLength(1);
  expect(result.current.controller.messageQueue[0]).toMatchObject({ content: 'preserve deferred draft', attachments: [attachment] });
  expect(result.current.controller.mergedMessages.some(message => message.isOptimistic)).toBe(false);
  // A direct refusal is already an attempt. An idle render must not send
  // the same draft again before the conditions that blocked it change.
  expect(sentTurns()).toHaveLength(failure === 'catalog invalidation' ? 0 : 1);
  window.sendToJava = vi.fn();

  act(() => updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]));
  if (failure === 'bridge refusal') {
    expect(sentTurns()).toHaveLength(0);
    const [queued] = result.current.controller.messageQueue;
    act(() => result.current.controller.handleSendQueuedMessage!(queued.id));
  }
  expect(result.current.controller.messageQueue).toHaveLength(0);
  expect(sentTurns()).toHaveLength(1);
  const sent = vi.mocked(window.sendToJava!).mock.calls.find(([line]) => line.startsWith('send_message_with_attachments:'));
  expect(sent).toBeDefined();
  expect(JSON.parse(sent![0].slice('send_message_with_attachments:'.length))).toMatchObject({
    text: 'preserve deferred draft', reasoningEffort: 'ultra',
    attachments: [{ fileName: 'context.png', mediaType: 'image/png', data: 'aGk=' }],
  });
});

it.each(['/plan', '/compact', '/review', '/plugins', '/context', '/diff', '/approvals'])('keeps %s outside a capability-only queue pause', command => {
  updateCodexReasoningCapabilities([], true);
  const { result } = renderHook(() => ({ controller: useController(), ui: useUIState() }), { wrapper: Providers });
  act(() => result.current.controller.handleSubmit(command));
  expect(result.current.controller.messageQueue).toHaveLength(0);
  const bridgeMessages = vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line);
  const commandEvents: Record<string, string> = { '/compact': 'codex_compact:', '/review': 'codex_review:', '/diff': 'codex_read_workspace_diff:' };
  const expectedEvent = commandEvents[command];
  if (expectedEvent) expect(bridgeMessages.some(line => line.startsWith(expectedEvent))).toBe(true);
  if (command === '/approvals') expect(result.current.ui.currentView).toBe('settings');
  if (command === '/plugins') expect(result.current.controller.mergedMessages).toHaveLength(2);
  if (command === '/plan' || command === '/context') expect(result.current.ui.toasts).toHaveLength(1);
});

describe('Claude queue steering through the registered bridge callbacks', () => {
  const start = () => act(() => {
    window.showLoading?.('true');
    window.onStreamStart?.();
    window.onSteerCapabilities?.(JSON.stringify({ sessionId: 'old-session', steer: true }));
  });
  const finish = () => act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
  const steer = (result: ReturnType<typeof renderSessionController>['result'], text: string) => {
    act(() => result.current.controller.handleSubmit(text));
    const id = result.current.controller.messageQueue[0].id;
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('started'); });
    return lastRequest('steer_message').steerId;
  };

  it.each(['folded', 'deferred'])('preserves a distinct identical follow-up before history contains the steer (%s)', kind => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation', timestamp: Date.now() - 9000, raw: { uuid: 'q' } };
    const first = {
      type: 'assistant', content: 'OK', timestamp: Date.now() - 8000,
      raw: { uuid: 'a', message: { id: 'first', content: [{ type: 'text', text: 'OK' }] } },
    };
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    act(() => window.updateMessages!(JSON.stringify([question]), 101));
    start();
    act(() => window.updateMessageTail!(JSON.stringify([first]), 1, 102));
    const steerId = steer(result, 'Use B');
    const receipt = kind === 'deferred'
      ? { status: 'undelivered', reason: 'deferred_to_next_turn' }
      : { status: 'folded', atResult: false };
    act(() => window.onSteerReceipt!(JSON.stringify({ sessionId: 'old-session', steerId, ...receipt })));
    finish();
    act(() => vi.advanceTimersByTime(100));
    const followUp = JSON.stringify({
      sessionId: 'old-session',
      message: {
        type: 'assistant', uuid: 'b', timestamp: new Date().toISOString(),
        message: { id: 'second', stop_reason: 'end_turn', content: [{ type: 'text', text: 'OK' }] },
      },
    });
    act(() => window.onInterTurnMessage!(followUp));
    const expected = [question.content, 'OK', 'Use B', 'OK'];
    expect(rows()).toEqual(expected);
    for (const sequence of [103, 104]) {
      act(() => window.updateMessages!(JSON.stringify([question, first]), sequence));
      expect(rows()).toEqual(expected);
      expect(result.current.messages.messages.at(-1)?.raw).toMatchObject({ uuid: 'b' });
    }
    act(() => window.onInterTurnMessage!(followUp));
    expect(rows()).toEqual(expected);
  });

  it('does not replay text that history already includes before the saved steer', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation', timestamp: Date.now() - 9000, raw: { uuid: 'q' } };
    const answer = (text: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 8000,
      raw: { uuid: 'a', message: { id: 'first', content: [{ type: 'text', text }] } },
    });
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    act(() => window.updateMessages!(JSON.stringify([question]), 101));
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('I will')]), 1, 102));
    const steerId = steer(result, 'Use B');
    // The previous reply finishes between dispatch and command consumption;
    // the fold receipt re-anchors the bubble after it.
    act(() => window.updateMessageTail!(JSON.stringify([answer('I will check.')]), 1, 103));
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => vi.advanceTimersByTime(1500));
    finish();
    act(() => vi.advanceTimersByTime(100));
    expect(rows()).toEqual([question.content, 'I will check.', 'Use B']);
    expect(result.current.messages.messages[1].durationMs).toBe(1500);
    const saved = { type: 'user', content: 'Use B', timestamp: Date.now(), raw: { uuid: 's', steered: true, steerId } };
    const snapshot = JSON.stringify([question, answer('I will check.'), saved]);
    for (const sequence of [104, 105]) {
      act(() => window.updateMessages!(snapshot, sequence));
      expect(rows()).toEqual([question.content, 'I will check.', 'Use B']);
      expect(result.current.messages.messages[1].durationMs).toBe(1500);
    }
  });

  it('puts a live folded steer after the tool round that carried it', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const text = (value: string) => ({ type: 'text', text: value });
    const tool = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: id } });
    const assistant = (content: string, contentBlocks: unknown[]) => ({
      type: 'assistant', content, timestamp: Date.now() - 2000,
      raw: { type: 'assistant', message: { content: contentBlocks } },
    });
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    start();
    act(() => window.updateMessageTail!(JSON.stringify([assistant('先查找。', [text('先查找。')])]), 1));
    const steerId = steer(result, 'Use B');
    // The running assistant emits text and a tool round before the CLI consumes
    // the steer; the fold arrives with that round's tool result.
    const delivered = [text('先查找。'), text('核对框架 API 和现有用法。'), tool('t1'), tool('t2')];
    act(() => window.updateMessageTail!(
      JSON.stringify([assistant('先查找。核对框架 API 和现有用法。', delivered)]), 1,
    ));
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    const continued = [...delivered, text('继续处理。')];
    act(() => window.updateMessageTail!(
      JSON.stringify([assistant('先查找。核对框架 API 和现有用法。继续处理。', continued)]), 1,
    ));
    finish();
    expect(rows()).toEqual([
      question.content,
      '先查找。核对框架 API 和现有用法。',
      'Use B',
      '继续处理。',
    ]);
  });

  const steerAnswer = (text: string, uuid = 'live') => ({
    type: 'assistant', content: text, timestamp: Date.now() - 2000,
    raw: { uuid, message: { content: [{ type: 'text', text }] } },
  });
  const savedSteer = (steerId: string, content = 'Use B') => ({
    type: 'user', content, raw: { uuid: 'saved-' + steerId, steered: true, steerId },
  });

  it('ignores the next turn when a late confirmation shares its text prefix', () => {
    const { result } = renderSessionController();
    start();
    act(() => { window.onContentDelta!('A'); vi.advanceTimersByTime(60); });
    const steerId = steer(result, 'Use B');
    act(() => { window.onContentDelta!('BC'); vi.advanceTimersByTime(60); });
    finish();
    act(() => window.updateMessageTail!(JSON.stringify([{ type: 'user', content: 'next' }]), 2));
    start();
    act(() => { window.onContentDelta!('AB'); vi.advanceTimersByTime(60); });
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    expect(result.current.controller.mergedMessages.map(m => m.content))
      .toEqual(['old conversation', 'A', 'Use B', 'BC', 'next', 'AB']);
    finish();
  });

  it('includes a deferred text delta at a live fold before the next render', () => {
    const { result } = renderSessionController();
    start();
    const timestamp = Date.now() - 1000;
    const answer = (text: string) => ({
      type: 'assistant', content: text, timestamp, raw: { message: { content: [{ type: 'text', text }] } },
    });
    act(() => window.updateMessageTail!(JSON.stringify([answer('A')]), 1));
    act(() => { window.onContentDelta!('A'); vi.advanceTimersByTime(50); });
    const steerId = steer(result, 'Use B');
    act(() => window.updateMessages!(JSON.stringify([{ type: 'user', content: 'old conversation' }, answer('AB')])));
    act(() => window.onContentDelta!('B'));
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => vi.advanceTimersByTime(100));
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    expect(rows()).toEqual(['old conversation', 'AB', 'Use B']);
    act(() => { window.onContentDelta!('C'); vi.advanceTimersByTime(60); });
    finish();
    expect(rows()).toEqual(['old conversation', 'AB', 'Use B', 'C']);
  });

  it('keeps the first tool before an early live steer even when the Java row arrives after dispatch', () => {
    const { result } = renderSessionController();
    start();
    const steerId = steer(result, 'Use B');
    act(() => vi.advanceTimersByTime(100));
    const tool = { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'a.txt' } };
    const update = (text: string) => act(() => window.updateMessageTail!(JSON.stringify([{
      type: 'assistant', timestamp: Date.now(), content: text,
      raw: { message: { content: text ? [tool, { type: 'text', text }] : [tool] } },
    }]), 1));
    update('');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(['old conversation', '', 'Use B']);
    update('answer');
    finish();
    const rows = result.current.controller.mergedMessages;
    expect(rows.map(m => m.content)).toEqual(['old conversation', '', 'Use B', 'answer']);
    expect(rows[1].raw).toMatchObject({ message: { content: [tool] } });
  });

  it.each(['before', 'after', 'early', 'staged'])('keeps a later prompt across history splits (%s)', split => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    start();
    if (split !== 'early') act(() => window.updateMessageTail!(JSON.stringify([steerAnswer('AB')]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    if (split !== 'before') act(() => window.updateMessageTail!(JSON.stringify([steerAnswer('ABCD')]), 1));
    finish();
    const next = { type: 'user', content: 'Q2', timestamp: Date.now() + 2000, raw: { uuid: 'q2' } };
    act(() => window.updateMessageTail!(JSON.stringify([next]), 2));
    const prefix = split === 'before' ? [steerAnswer('A', 'a'), steerAnswer('B', 'b')] : [steerAnswer('AB', 'ab')];
    const suffix = split === 'after' || split === 'staged' ? [steerAnswer('C', 'c'), steerAnswer('D', 'd')]
      : split === 'early' ? [steerAnswer('CD', 'cd')] : [];
    const history = [question, ...prefix, savedSteer(steerId), ...suffix];
    if (split === 'staged') {
      act(() => window.updateMessages!(JSON.stringify(history.slice(0, 3))));
      expect(result.current.messages.messages.map(m => m.content)).toEqual([question.content, 'AB', 'Use B', 'CD', 'Q2']);
    }
    for (let replay = 0; replay < 2; replay++) {
      act(() => window.updateMessages!(JSON.stringify(history)));
      expect(result.current.messages.messages.map(m => m.content)).toEqual([...history, next].map(m => m.content));
      expect(result.current.messages.messages.at(-1)?.raw).toMatchObject({ uuid: 'q2' });
    }
  });

  it.each([false, true])('restores only missing text after a later saved boundary (partial=%s)', partial => {
    const { result } = renderSessionController();
    start();
    act(() => window.updateMessageTail!(JSON.stringify([steerAnswer('be')]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => window.updateMessageTail!(JSON.stringify([steerAnswer('beforeafter')]), 1));
    finish();
    const history = [{ type: 'user', content: 'old conversation' }, steerAnswer('before', 'a'), savedSteer(steerId)];
    if (partial) history.push(steerAnswer('af', 'af'));
    for (let replay = 0; replay < 2; replay++) {
      act(() => window.updateMessages!(JSON.stringify(history)));
      expect(result.current.controller.mergedMessages.map(m => m.content).slice(3).join('')).toBe('after');
      expect(result.current.messages.messages.slice(0, history.length).map(m => m.content)).toEqual(history.map(m => m.content));
    }
  });

  it.each(['full', 'tail'])('keeps a second steer in place after the first one is saved (%s)', mode => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    start();
    const insert = (text: string, prompt: string) => {
      act(() => window.updateMessageTail!(JSON.stringify([steerAnswer(text)]), 1));
      const steerId = steer(result, prompt);
      act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
      return steerId;
    };
    const first = insert('A', 'Use B');
    const second = insert('AB', 'Use C');
    act(() => window.updateMessageTail!(JSON.stringify([steerAnswer('ABC')]), 1));
    finish();
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    const expected = [question.content, 'A', 'Use B', 'B', 'Use C', 'C'];
    expect(rows()).toEqual(expected);
    const prefix = [question, steerAnswer('A', 'a'), savedSteer(first)];
    const partial = [...prefix, steerAnswer('BC', 'bc')];
    const full = [...prefix, steerAnswer('B', 'b'), savedSteer(second, 'Use C'), steerAnswer('C', 'c')];
    if (mode === 'tail') {
      act(() => window.updateMessageTail!(JSON.stringify(partial.slice(1)), 1));
      expect(rows()).toEqual(expected);
    }
    for (const history of [partial, partial, full, full]) {
      act(() => window.updateMessages!(JSON.stringify(history)));
      expect(rows()).toEqual(expected);
    }
  });

  it.each(['before', 'after'])('keeps a saved tool call out of the restored continuation (call %s the fold)', when => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const read = { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: '/a' } };
    const text = (value: string) => ({ type: 'text', text: value });
    const reply = (blocks: Array<{ type: string; text?: string }>, uuid = 'live') => ({
      type: 'assistant', content: blocks.map(block => block.text ?? '').join(''), timestamp: Date.now() - 2000,
      raw: { uuid, message: { content: blocks } },
    });
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    const reads = () => result.current.controller.mergedMessages.flatMap(m => {
      const content = typeof m.raw === 'object' ? m.raw?.message?.content : undefined;
      return Array.isArray(content) ? content.filter(block => block.type === 'tool_use') : [];
    }).length;
    start();
    act(() => window.updateMessageTail!(JSON.stringify([reply([text('Let me read.')])]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    // The call can start after the click and still precede the fold.
    const live = when === 'before'
      ? [text('Let me read.'), read, text('Done.')]
      : [text('Let me read.'), text('Checking'), read, text(' done.')];
    act(() => window.updateMessageTail!(JSON.stringify([reply(live)]), 1));
    finish();
    const expected = when === 'before'
      ? [question.content, 'Let me read.', 'Use B', 'Done.']
      : [question.content, 'Let me read.', 'Use B', 'Checking', ' done.'];
    // History already saved the call, but not the rest of the reply.
    const history = when === 'before'
      ? [question, reply([text('Let me read.'), read], 'a'), savedSteer(steerId)]
      : [question, reply([text('Let me read.')], 'a'), savedSteer(steerId), reply([text('Checking'), read], 'b')];
    for (let replay = 0; replay < 2; replay++) {
      act(() => window.updateMessages!(JSON.stringify(history)));
      expect(rows()).toEqual(expected);
      expect(reads()).toBe(1);
    }
  });

  it('ignores late capabilities from a different session', () => {
    const { result } = renderSessionController();
    start();
    act(() => window.onSteerCapabilities!(JSON.stringify({ sessionId: 'old-session', steer: false })));
    act(() => window.onSteerCapabilities!(JSON.stringify({ sessionId: 'other', steer: true })));
    expect(result.current.controller.canSteer).toBe(false);
    finish();
  });

  function lastProbe() {
    return vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line)
      .filter(line => line.startsWith('steerCapabilitiesRequest:')).at(-1)?.split(':')[1];
  }

  it.each(['before', 'after'])('ignores a stale Codex probe arriving %s the current one', order => {
    const { result } = renderSessionController('codex');
    const answer = (requestId: string | undefined, turnId: string) => act(() => window.onSteerCapabilities!(JSON.stringify({
      sessionId: 'old-session', steer: true, threadId: 'old-session', turnId, requestId, runtimeSessionEpoch: 'epoch',
    })));
    start();
    const old = lastProbe();
    act(() => window.onStreamStart?.());
    const fresh = lastProbe();
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(old);
    act(() => result.current.controller.handleSubmit('Use B'));
    const id = result.current.controller.messageQueue[0].id;
    if (order === 'before') answer(old, 'turn-1');
    expect(result.current.controller.canSteer).toBe(false);
    expect(result.current.controller.handleSteerFromQueue(id)).toBe('blocked');
    answer(fresh, 'turn-2');
    if (order === 'after') answer(old, 'turn-1');
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('started'); });
    const sent = lastRequest('steer_message');
    expect(sent).toMatchObject({ text: 'Use B', threadId: 'old-session', turnId: 'turn-2', runtimeSessionEpoch: 'epoch' });
    act(() => window.onSteerReceipt!(JSON.stringify({ ...sent, turnId: 'turn-1', status: 'folded' })));
    expect(result.current.controller.messageQueue[0].status).toBe('steering');
    act(() => window.onSteerReceipt!(JSON.stringify({ ...sent, status: 'folded' })));
    expect(result.current.controller.messageQueue).toHaveLength(0);
    finish();
  });

  it('drops a Codex probe after a reset and refuses incomplete targets', () => {
    const { result } = renderSessionController('codex');
    start();
    const requestId = lastProbe();
    act(() => window.__resetTransientUiState?.());
    start();
    act(() => window.onSteerCapabilities!(JSON.stringify({ requestId, sessionId: 'old-session', steer: true,
      threadId: 'old-session', turnId: 'turn-1', runtimeSessionEpoch: 'old' })));
    act(() => window.onSteerCapabilities!(JSON.stringify({ requestId: lastProbe(), sessionId: 'old-session', steer: true })));
    expect(result.current.controller.canSteer).toBe(false);
    finish();
  });

  it('keeps Codex steer disabled when the probe reports no live turn', () => {
    const { result } = renderSessionController('codex');
    act(() => { window.showLoading?.('true'); window.onStreamStart?.(); });
    act(() => window.onSteerCapabilities!(JSON.stringify({ sessionId: 'old-session', steer: false })));
    expect(result.current.controller.canSteer).toBe(false);
    act(() => result.current.controller.handleSubmit('Use B'));
    const id = result.current.controller.messageQueue[0].id;
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('blocked'); });
    finish();
  });

  it.each([true, false])('blocks even a stale steer click during a switch (accepted=%s)', accepted => {
    const close = vi.fn();
    const { result } = renderHook(() => {
      const controller = useController('claude');
      const submit = useSubmitHandler({
        getTextContent: () => 'deferred draft', invalidateCache: vi.fn(), attachments: [],
        sdkStatusLoading: false, sdkInstalled: true, currentProvider: 'claude',
        selectedModel: 'claude-opus-5', reasoningEffort: 'high', clearInput: vi.fn(),
        externalAttachments: undefined, setInternalAttachments: vi.fn(),
        fileCompletion: { close }, commandCompletion: { close }, agentCompletion: { close },
        promptCompletion: { close }, dollarCommandCompletion: { close }, recordInputHistory: vi.fn(),
        onSubmit: controller.handleSubmit, t,
      });
      return { controller, submit, session: useSession() };
    }, { wrapper: Providers });
    act(() => { window.setSessionId?.('old-session'); });
    start();
    expect(result.current.controller.canSteer).toBe(true);
    const staleClick = result.current.controller.handleSteerFromQueue;
    act(() => result.current.submit());
    act(() => result.current.controller.loadHistorySession('new-session', 'claude'));
    const token = lastRequest('load_session').transitionToken;
    act(() => vi.advanceTimersByTime(10));
    const draft = result.current.controller.messageQueue[0];
    expect(result.current.controller.canSteer).toBe(false);
    act(() => { expect(staleClick(draft.id)).toBe('blocked'); });
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^steer_message:/));
    expect(result.current.controller.messageQueue).toEqual([draft]);
    expect(sentTurns()).toHaveLength(0);
    if (accepted) {
      act(() => {
        window.clearMessages?.(undefined, token);
        window.setSessionId?.('new-session', token);
        window.historyLoadComplete?.(0, token);
      });
    } else {
      act(() => window.sessionTransitionFailed?.('refused', token));
      expect(result.current.controller.messageQueue).toEqual([draft]);
      expect(result.current.controller.canSteer).toBe(true);
      finish();
    }
    act(() => vi.advanceTimersByTime(61_000));
    expect(result.current.session.currentSessionId).toBe(accepted ? 'new-session' : 'old-session');
    expect(result.current.controller.messageQueue).toHaveLength(0);
    // The draft was queued for the old chat, so an accepted switch drops it with
    // that queue, while a refused switch sends it once in the old chat.
    expect(sentTurns()).toHaveLength(accepted ? 0 : 1);
    if (!accepted) {
      expect(JSON.parse(sentTurns()[0].split(/:(.*)/s)[1])).toMatchObject({ text: 'deferred draft' });
    }
  });

  it.each([true, false])('keeps a folded correction before its answer across updates (atResult=%s)', atResult => {
    const { result } = renderSessionController();
    const timestamp = new Date(Date.now() - 8000).toISOString();
    const rawTimestampAfterSteer = new Date(Date.now() + 1000).toISOString();
    const assistant = (text: string) => ({
      type: 'assistant', content: text, timestamp,
      // The live row is created before the steer but Java merges every
      // assistant frame's raw timestamp, moving it past the steer dispatch.
      raw: {
        type: 'assistant', timestamp: rawTimestampAfterSteer,
        message: { content: [{ type: 'text', text }] },
      },
    });
    const question = { type: 'user', content: 'old conversation' };
    const rows = () => result.current.controller.mergedMessages.map(message => message.content);
    start();
    act(() => window.updateMessageTail!(JSON.stringify([assistant('Preparing.')]), 1));
    expect(rows()).toEqual([question.content, 'Preparing.']);
    const steerId = steer(result, 'Use B');
    const fold = () => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult }));
    if (!atResult) act(fold);
    const combined = assistant('Preparing. Answer to B.');
    const tool = {
      type: 'user', content: '[tool_result]', timestamp: new Date().toISOString(),
      raw: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } },
    };
    act(() => window.updateMessageTail!(JSON.stringify([combined, tool]), 1));
    if (atResult) act(fold);
    finish();
    const expected = [question.content, 'Preparing.', 'Use B', ' Answer to B.'];
    expect(rows()).toEqual(expected);
    act(() => window.updateMessages!(JSON.stringify([question, combined, tool])));
    expect(rows()).toEqual(expected);

    // A display-only split and a local bubble consume no Java indices.
    const next = { type: 'user', content: 'Q2', timestamp: new Date(Date.now() + 1000).toISOString() };
    act(() => window.updateMessageTail!(JSON.stringify([next]), 3));
    act(() => window.updateMessageTail!(JSON.stringify([assistant('A2')]), 4));
    expect(rows()).toEqual([...expected, 'Q2', 'A2']);

    // Reload replaces the bubble by ID. That persisted user row now counts.
    const persisted = { type: 'user', content: 'Use B', raw: { uuid: 'row-b', steered: true, steerId } };
    act(() => window.updateMessages!(JSON.stringify([
      question, assistant('Preparing.'), persisted, assistant(' Answer to B.'), next, assistant('A2'),
    ])));
    expect(rows()).toEqual([...expected, 'Q2', 'A2']);
    act(() => window.updateMessageTail!(JSON.stringify([assistant('updated A2')]), 5));
    expect(rows()).toEqual([...expected, 'Q2', 'updated A2']);
  });

  it.each([false, true])('orders a steer before the first non-streaming response (prior steer=%s)', priorSteer => {
    const { result } = renderSessionController();
    const history = [
      { type: 'user', content: 'old conversation' },
      { type: 'assistant', content: 'old answer', timestamp: Date.now() - 8000 },
      { type: 'user', content: 'new question', timestamp: Date.now() - 5000 },
    ];
    act(() => {
      window.updateMessages!(JSON.stringify(history));
      window.showLoading!('true');
      window.onSteerCapabilities!(JSON.stringify({ sessionId: 'old-session', steer: true }));
    });
    // A previous local bubble shifts the assistant index relative to Java's list.
    if (priorSteer) act(() => result.current.messages.setMessages(prev => [
      prev[0],
      {
        type: 'user', content: 'Use A', timestamp: new Date(Date.now() - 9000).toISOString(),
        steerId: 'earlier', steered: true, raw: { steered: true },
      },
      ...prev.slice(1),
    ]));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    const answer = {
      type: 'assistant', content: 'Answer to B', timestamp: Date.now() + 1000,
      raw: { type: 'assistant', timestamp: new Date(Date.now() + 2000).toISOString() },
    };
    act(() => window.updateMessages!(JSON.stringify([...history, answer])));
    const expected = ['old conversation', ...(priorSteer ? ['Use A'] : []), 'old answer', 'new question', 'Use B', 'Answer to B'];
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);

    const repeated = { type: 'user', content: 'Use B', timestamp: Date.now() + 3000 };
    act(() => window.updateMessages!(JSON.stringify([...history, answer, repeated])));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual([...expected, 'Use B']);
  });

  it.each([true, false])('keeps later prompts and replies when a saved steer replaces its bubble (repeat=%s)', repeat => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = {
      type: 'assistant', content: 'A1', timestamp: new Date(Date.now() - 2000).toISOString(),
      raw: { type: 'assistant', message: { content: [{ type: 'text', text: 'A1' }] } },
    };
    const rows = () => result.current.controller.mergedMessages.map(message => message.content);
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    finish();
    const next = {
      type: 'user', content: repeat ? 'Use B' : 'Q2',
      timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    act(() => window.updateMessageTail!(JSON.stringify([next]), 2));
    const reply = {
      type: 'assistant', content: 'A2',
      timestamp: new Date(Date.now() + 2000).toISOString(),
      raw: { type: 'assistant', message: { content: [{ type: 'text', text: 'A2' }] } },
    };
    act(() => window.updateMessageTail!(JSON.stringify([reply]), 3));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', next.content, 'A2']);

    const saved = { type: 'user', content: 'Use B', raw: { uuid: 'row-b', steered: true, steerId } };
    const snapshot = JSON.stringify([question, answer, saved]);
    act(() => window.updateMessages!(snapshot));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', next.content, 'A2']);
    act(() => window.updateMessages!(snapshot));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', next.content, 'A2']);
  });

  it.each([true, false])('keeps the next turn when history splits a live reply (complete=%s)', complete => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = (text: string, uuid?: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 1000,
      raw: { type: 'assistant', ...(uuid ? { uuid } : {}), message: { content: [{ type: 'text', text }] } },
    });
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('before')]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforeafter')]), 1));
    finish();
    const next = { type: 'user', content: 'Use B', timestamp: Date.now() + 1000, raw: { uuid: 'next' } };
    act(() => window.updateMessageTail!(JSON.stringify([next, answer('A2')]), 2));
    const expected = [question.content, 'before', 'Use B', 'after', next.content, 'A2'];
    const rows = () => result.current.controller.mergedMessages.map(m => m.content);
    expect(rows()).toEqual(expected);
    const saved = { type: 'user', content: 'Use B', raw: { uuid: 'saved', steered: true, steerId } };
    const snapshot = JSON.stringify([question, answer('before', 'persisted-before'), saved, ...(complete ? [answer('after')] : [])]);
    for (let i = 0; i < 2; i++) {
      act(() => window.updateMessages!(snapshot));
      expect(rows()).toEqual(expected);
      expect(result.current.messages.messages[1].raw).toMatchObject({ uuid: 'persisted-before' });
      expect(result.current.messages.messages[4].raw).toMatchObject({ uuid: 'next' });
    }
  });

  it.each([false, true])('keeps both local cuts when history has only persisted the first steer (continuation=%s)', continuation => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = (text: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 1000,
      raw: { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    });
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('before')]), 1));
    const first = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId: first, status: 'folded' })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforebetween')]), 1));
    const second = steer(result, 'Use C');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId: second, status: 'folded' })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforebetweenafter')]), 1));
    finish();
    const expected = [question.content, 'before', 'Use B', 'between', 'Use C', 'after'];
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
    const saved = { type: 'user', content: 'Use B', raw: { steered: true, steerId: first } };
    const snapshot = JSON.stringify([question, answer('before'), saved,
      ...(continuation ? [answer('betweenafter')] : []),
    ]);
    for (let i = 0; i < 2; i++) {
      act(() => window.updateMessages!(snapshot));
      expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
    }
    const savedSecond = { type: 'user', content: 'Use C', raw: { steered: true, steerId: second } };
    act(() => window.updateMessages!(JSON.stringify([
      question, answer('before'), saved, answer('between'), savedSecond, answer('after'),
    ])));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
  });

  it('keeps an earlier local cut when history persisted only a later steer', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = (text: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 1000,
      raw: { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    });
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('before')]), 1));
    const first = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId: first, status: 'folded' })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforebetween')]), 1));
    const second = steer(result, 'Use C');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId: second, status: 'folded' })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforebetweenafter')]), 1));
    finish();
    const expected = [question.content, 'before', 'Use B', 'between', 'Use C', 'after'];
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
    const savedSecond = { type: 'user', content: 'Use C', raw: { steered: true, steerId: second } };
    const snapshot = JSON.stringify([question, answer('beforebetween'), savedSecond, answer('after')]);
    for (let i = 0; i < 2; i++) {
      act(() => window.updateMessages!(snapshot));
      expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
    }
    const savedFirst = { type: 'user', content: 'Use B', raw: { steered: true, steerId: first } };
    act(() => window.updateMessages!(JSON.stringify([
      question, answer('before'), savedFirst, answer('between'), savedSecond, answer('after'),
    ])));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual(expected);
  });

  it('aligns an unconfirmed steer bubble when persisted history splits the live reply', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = (text: string, uuid?: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 1000,
      raw: { type: 'assistant', ...(uuid ? { uuid } : {}), message: { content: [{ type: 'text', text }] } },
    });
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('before')]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforeafter')]), 1));
    // Stream ends before any steer receipt arrives, leaving the bubble unconfirmed.
    finish();
    const next = { type: 'user', content: 'Use B', timestamp: Date.now() + 1000, raw: { uuid: 'next' } };
    act(() => window.updateMessageTail!(JSON.stringify([next, answer('A2')]), 2));
    const saved = { type: 'user', content: 'Use B', raw: { uuid: 'saved', steered: true, steerId } };
    act(() => window.updateMessages!(JSON.stringify([question, answer('before', 'persisted-before'), saved, answer('after')])));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual([
      question.content, 'before', 'Use B', 'after', next.content, 'A2',
    ]);
    expect(result.current.messages.messages[1].raw).toMatchObject({ uuid: 'persisted-before' });
    expect(result.current.messages.messages[4].raw).toMatchObject({ uuid: 'next' });
  });

  it('keeps persisted uuids for both segments when history is the only turn replacement', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = (text: string, uuid?: string) => ({
      type: 'assistant', content: text, timestamp: Date.now() - 1000,
      raw: { type: 'assistant', ...(uuid ? { uuid } : {}), message: { content: [{ type: 'text', text }] } },
    });
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer('before')]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => window.updateMessageTail!(JSON.stringify([answer('beforeafter')]), 1));
    finish();
    const saved = { type: 'user', content: 'Use B', raw: { uuid: 'saved', steered: true, steerId } };
    act(() => window.updateMessages!(JSON.stringify([
      question, answer('before', 'persisted-before'), saved, answer('after', 'persisted-after'),
    ])));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual([
      question.content, 'before', 'Use B', 'after',
    ]);
    expect(result.current.messages.messages[1].raw).toMatchObject({ uuid: 'persisted-before' });
    expect(result.current.messages.messages[3].raw).toMatchObject({ uuid: 'persisted-after' });
  });

  it('keeps a live inter-turn reply when a saved steer replaces its bubble', () => {
    const { result } = renderSessionController();
    const question = { type: 'user', content: 'old conversation' };
    const answer = {
      type: 'assistant', content: 'A1', timestamp: new Date(Date.now() - 2000).toISOString(),
      raw: { type: 'assistant', message: { content: [{ type: 'text', text: 'A1' }] } },
    };
    const rows = () => result.current.controller.mergedMessages.map(message => message.content);
    start();
    act(() => window.updateMessageTail!(JSON.stringify([answer]), 1));
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    finish();
    act(() => window.onInterTurnMessage!(JSON.stringify({
      sessionId: 'old-session',
      message: {
        type: 'assistant', uuid: 'inter-turn-1', timestamp: new Date(Date.now() + 2000).toISOString(),
        message: {
          id: 'inter-turn-message', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Background report' }],
        },
      },
    })));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', 'Background report']);

    const saved = { type: 'user', content: 'Use B', raw: { uuid: 'row-b', steered: true, steerId } };
    const snapshot = JSON.stringify([question, answer, saved]);
    act(() => window.updateMessages!(snapshot));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', 'Background report']);
    act(() => window.updateMessages!(snapshot));
    expect(rows()).toEqual([question.content, 'A1', 'Use B', 'Background report']);
  });

  it('replaces a local steer at the tail splice with its persisted row exactly once', () => {
    const { result } = renderSessionController();
    start();
    act(() => { window.onContentDelta!('before'); vi.advanceTimersByTime(50); });
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    finish();
    const persisted = { type: 'user', content: 'Use B', raw: { uuid: 'row-b', steered: true, steerId } };
    act(() => window.updateMessageTail!(JSON.stringify([persisted, { type: 'assistant', content: 'after' }]), 2));
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual([
      'old conversation', 'before', 'Use B', 'after',
    ]);
    expect(result.current.messages.messages[2].raw).toMatchObject({ uuid: 'row-b' });
  });

  it('keeps streaming deltas on the same backend row across a tool-boundary fold', () => {
    const { result } = renderSessionController();
    start();
    act(() => { window.onContentDelta!('before'); vi.advanceTimersByTime(50); });
    const steerId = steer(result, 'Use B');
    act(() => window.onSteerReceipt!(JSON.stringify({ steerId, status: 'folded', atResult: false })));
    act(() => { window.onContentDelta!('after'); vi.advanceTimersByTime(50); });
    finish();
    expect(result.current.controller.mergedMessages.map(m => m.content)).toEqual([
      'old conversation', 'before', 'Use B', 'after',
    ]);
    expect(result.current.messages.messages.filter(m => m.type === 'assistant')).toHaveLength(1);
  });

  it.each([true, false])('distinguishes deferred execution from failure (late=%s)', late => {
    const { result } = renderSessionController();
    start();
    const steerId = steer(result, 'Use B');
    if (late) finish();
    act(() => window.onSteerReceipt!(JSON.stringify({
      steerId, status: 'undelivered', reason: 'deferred_to_next_turn', sessionId: 'old-session',
    })));
    if (!late) finish();
    expect(result.current.controller.messageQueue).toHaveLength(0);
    expect(result.current.ui.toasts).toHaveLength(0);
    expect(result.current.controller.mergedMessages.find(m => m.steerId === steerId)).toMatchObject({
      content: 'Use B', steerDeferred: true, steered: false, steerPending: false,
      steerUnconfirmed: false, raw: { steered: false },
    });
    expect(sentTurns()).toHaveLength(0);
  });

  function startCodex() {
    start();
    act(() => window.onSteerCapabilities!(JSON.stringify({
      requestId: lastProbe(), sessionId: 'old-session', threadId: 'old-session',
      turnId: 'turn', runtimeSessionEpoch: 'epoch', steer: true,
    })));
  }

  it('keeps a Codex row as sent but unconfirmed after the TTL backstop', () => {
    // The rows the user steered under Codex follow Codex's retention rule:
    // the CLI never confirmed an insertion, so the row stays visible as sent
    // but unconfirmed instead of vanishing.
    const { result } = renderSessionController('codex');
    startCodex();
    act(() => result.current.controller.handleSubmit('Use B'));
    const id = result.current.controller.messageQueue[0].id;
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('started'); });

    act(() => vi.advanceTimersByTime(STEER_TTL_MS));

    expect(result.current.controller.messageQueue.find(item => item.id === id)).toMatchObject({
      status: 'steered-unconfirmed',
    });
  });

  it('keeps a Codex row as sent but unconfirmed when the turn ends without a receipt', () => {
    const { result } = renderSessionController('codex');
    startCodex();
    act(() => result.current.controller.handleSubmit('Use B'));
    const id = result.current.controller.messageQueue[0].id;
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('started'); });

    act(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });

    expect(result.current.controller.messageQueue.find(item => item.id === id)).toMatchObject({
      status: 'steered-unconfirmed',
    });
  });

  it('names an undelivered Codex steer failure on its queue row', () => {
    const { result } = renderSessionController('codex');
    startCodex();
    act(() => result.current.controller.handleSubmit('Use B'));
    const id = result.current.controller.messageQueue[0].id;
    act(() => { expect(result.current.controller.handleSteerFromQueue(id)).toBe('started'); });
    act(() => window.onSteerReceipt!(JSON.stringify({
      ...lastRequest('steer_message'), status: 'undelivered', reason: 'turn_failed',
    })));

    // The row stays visible and names why it was not inserted.
    expect(result.current.controller.messageQueue.find(item => item.id === id)).toMatchObject({
      status: 'steered-failed', steerReason: 'turn_failed',
    });
  });
});

it('answers /btw while the main Claude turn is streaming without queueing or adding main messages', () => {
  const { result } = renderSessionController('claude');
  act(() => window.showLoading?.('true'));
  bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
  act(() => result.current.controller.handleSubmit('/btw private', undefined, undefined, 'outgoing'));
  expect(result.current.controller.messageQueue).toHaveLength(0);
  expect(getSideQuestionState().open).toBe(false);
  act(() => result.current.controller.handleSubmit('/btw what is foo?'));

  expect(result.current.controller.messageQueue).toHaveLength(0);
  expect(sentTurns()).toHaveLength(0);
  expect(result.current.controller.mergedMessages.some(message => message.isOptimistic)).toBe(false);
  expect(getSideQuestionState()).toMatchObject({
    open: true,
    turns: [{ question: 'what is foo?', status: 'pending' }],
  });
  const ask = vi.mocked(window.sendToJava!).mock.calls.find(([line]) => line.startsWith('ask_side_question:'));
  expect(ask).toBeDefined();
  expect(JSON.parse(ask![0].slice('ask_side_question:'.length))).toMatchObject({
    question: 'what is foo?', history: [], model: 'claude-opus-5[1m]',
  });
});

it('queues native /btw for a busy non-Claude provider', () => {
  const { result } = renderSessionController('codex');
  act(() => window.showLoading?.('true'));
  act(() => result.current.controller.handleSubmit('/btw private'));
  expect(result.current.controller.messageQueue).toHaveLength(0);
  act(() => window.updateSlashCommands!(JSON.stringify(['/btw'])));
  act(() => result.current.controller.handleSubmit('/btw native'));
  expect(result.current.controller.messageQueue).toHaveLength(1);
  expect(sentTurns()).toHaveLength(0);
  expect(getSideQuestionState().open).toBe(false);
});
