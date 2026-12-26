import { resetSlashCommandsState, setupSlashCommandsCallback } from '../components/ChatInputBox/providers/slashCommandProvider';
import { act, renderHook } from '@testing-library/react';
import { useMessageSender } from './useMessageSender';
import type { UseMessageSenderOptions } from './useMessageSender';
import {
  bindSideQuestionSession,
  closeSideQuestion,
  getSideQuestionState,
  resetSideQuestionState,
  resolveSideQuestion,
} from '../utils/sideQuestionStore';
import { makeQuoteToken, registerQuote } from '../components/ChatInputBox/utils/quoteRegistry';

describe('useMessageSender - /btw side question', () => {
  const t = ((key: string, opts?: any) => opts?.defaultValue ?? key) as any;

  const createOptions = (overrides: Partial<UseMessageSenderOptions> = {}): UseMessageSenderOptions => ({
    t,
    addToast: vi.fn(),
    currentProvider: 'claude',
    selectedModel: 'claude-opus-5',
    permissionMode: 'default',
    reasoningEffort: 'high',
    codexFastMode: 'normal',
    codexNativeAutoReviewAvailable: true,
    selectedAgent: null,
    sdkStatusLoading: false,
    currentSdkInstalled: true,
    chatInputRef: { current: null },
    messagesContainerRef: { current: null },
    isUserAtBottomRef: { current: true },
    userPausedRef: { current: false },
    isStreamingRef: { current: false },
    setMessages: vi.fn(),
    setLoading: vi.fn(),
    setLoadingStartTime: vi.fn(),
    setStreamingActive: vi.fn(),
    setSettingsInitialTab: vi.fn(),
    setCurrentView: vi.fn(),
    forceCreateNewSession: vi.fn(),
    handleModeSelect: vi.fn(),
    longContextEnabled: false,
    openContextUsageDialog: vi.fn(),
    closeContextUsageDialog: vi.fn().mockReturnValue(true),
    startCodexCompaction: vi.fn(),
    ...overrides,
  });

  beforeEach(() => {
    resetSideQuestionState();
    resetSlashCommandsState();
    setupSlashCommandsCallback();
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    localStorage.clear();
    window.sendToJava = vi.fn();
  });

  it('intercepts /btw without adding a main message, loading state, or send_message call', () => {
    const options = createOptions({ longContextEnabled: true });
    const { result } = renderHook(() => useMessageSender(options));

    let dispatch: unknown;
    act(() => { dispatch = result.current.handleSubmit('/btw what is foo?'); });

    expect(dispatch).toBe('handled');
    expect(options.setMessages).not.toHaveBeenCalled();
    expect(options.setLoading).not.toHaveBeenCalled();
    expect(options.setLoadingStartTime).not.toHaveBeenCalled();
    expect(options.openContextUsageDialog).not.toHaveBeenCalled();

    const events = (window.sendToJava as any).mock.calls.map(([event]: [string]) => event);
    expect(events.some((event: string) => event.startsWith('send_message'))).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0].startsWith('ask_side_question:')).toBe(true);
    const payload = JSON.parse(events[0].substring('ask_side_question:'.length));
    expect(payload).toMatchObject({ question: 'what is foo?', history: [], model: 'claude-opus-5[1m]' });
    expect(getSideQuestionState().open).toBe(true);
    expect(getSideQuestionState().turns[0]).toMatchObject({ question: 'what is foo?', status: 'pending' });
  });

  it('reopens the side panel with the previous thread when /btw has no question', () => {
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));

    act(() => { result.current.handleSubmit('/btw first question'); });
    const first = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    act(() => resolveSideQuestion(first.requestId, { success: true, response: 'first answer' }));
    act(() => closeSideQuestion());
    expect(getSideQuestionState().open).toBe(false);

    act(() => expect(result.current.handleSubmit('/btw')).toBe('handled'));

    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    expect(options.addToast).not.toHaveBeenCalled();
    expect(getSideQuestionState()).toMatchObject({
      open: true,
      focusRequested: true,
      turns: [{ question: 'first question', status: 'done', answer: 'first answer' }],
    });
  });

  it('asks to wait when bare /btw runs before the session is bound', () => {
    bindSideQuestionSession(null);
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));

    act(() => expect(result.current.handleSubmit('/btw')).toBe('handled'));

    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(getSideQuestionState().open).toBe(false);
    expect(options.addToast).toHaveBeenCalledWith('Please wait for the current session to load, then try again.', 'info');
  });

  it('asks to wait when a /btw question runs before the session is bound', () => {
    bindSideQuestionSession(null);
    const options = createOptions();
    const refresh = vi.fn();
    window.addEventListener('session-suppliers-refresh', refresh);
    try {
      const { result } = renderHook(() => useMessageSender(options));
      act(() => expect(result.current.handleSubmit('/btw what is foo?')).toBe('handled'));

      expect(window.sendToJava).not.toHaveBeenCalled();
      expect(getSideQuestionState().open).toBe(false);
      expect(options.addToast).toHaveBeenCalledWith('Please wait for the current session to load, then try again.', 'info');
      expect(refresh).toHaveBeenCalled();
    } finally {
      window.removeEventListener('session-suppliers-refresh', refresh);
    }
  });

  it('keeps an unadvertised /btw out of a non-Claude transcript', () => {
    const options = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => expect(result.current.handleSubmit('/btw private?')).toBe('handled'));
    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(getSideQuestionState().open).toBe(false);
    expect(options.addToast).toHaveBeenCalledWith('/btw is only available for Claude provider', 'warning');
  });

  it('forwards a native /btw command to non-Claude providers', () => {
    window.updateSlashCommands!(JSON.stringify([{ name: 'btw', source: 'builtin' }]));
    const options = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => expect(result.current.handleSubmit('/btw why?')).toBe('started'));
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^send_message.*\/btw why/));
    expect(getSideQuestionState().open).toBe(false);
  });

  it('expands inline quote tokens into the side-question question text', () => {
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));
    const quoteId = registerQuote('Quoted paragraph');
    const token = makeQuoteToken(quoteId);

    act(() => { result.current.handleSubmit(`/btw explain this ${token}`); });

    const event = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(event.substring('ask_side_question:'.length));
    expect(payload.question).toBe('explain this > Quoted paragraph');
    expect(payload.question).not.toContain(quoteId);
  });

  it('carries the previous /btw exchange after the panel closes and /btw is used again', () => {
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));

    act(() => { result.current.handleSubmit('/btw first question'); });
    const firstEvent = (window.sendToJava as any).mock.calls[0][0] as string;
    const first = JSON.parse(firstEvent.substring('ask_side_question:'.length));
    act(() => resolveSideQuestion(first.requestId, { success: true, response: 'first answer' }));
    act(() => closeSideQuestion());
    expect(getSideQuestionState().open).toBe(false);

    act(() => { result.current.handleSubmit('/btw second question'); });
    const events = (window.sendToJava as any).mock.calls.map(([event]: [string]) => event);
    const second = JSON.parse(events[events.length - 1].substring('ask_side_question:'.length));
    expect(second).toMatchObject({
      question: 'second question',
      history: [{ question: 'first question', response: 'first answer' }],
    });
    expect(getSideQuestionState()).toMatchObject({
      open: true,
      turns: [
        { question: 'first question', status: 'done', answer: 'first answer' },
        { question: 'second question', status: 'pending' },
      ],
    });
  });

  it('warns and keeps the side-question draft when attachments are present', () => {
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));

    act(() => {
      result.current.handleSubmit('/btw explain this', [{
        id: 'a1', fileName: 'shot.png', mediaType: 'image/png', data: 'ZGF0YQ==',
      }]);
    });

    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(getSideQuestionState().open).toBe(false);
    expect(options.addToast).toHaveBeenCalledWith(
      '/btw side questions only support text. Remove the attachment to ask a side question.',
      'warning',
    );
  });
});
