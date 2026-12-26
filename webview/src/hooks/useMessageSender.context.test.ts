import { setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { updateClaudeModelCapabilities } from '../utils/claudeModelCapabilities';
import { publishNativeCodexSkills, rememberNativeCodexSkill, selectedCodexSkillInputs } from '../components/ChatInputBox/providers/dollarCommandProvider';
import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { isLocalContextCommand, useMessageSender } from './useMessageSender';
import type { UseMessageSenderOptions } from './useMessageSender';
import { setSessionClaudeModelMappingPending, writeClaudeModelMapping } from '../utils/claudeModelMapping';
import { updateCodexReasoningCapabilities } from '../utils/codexReasoningCapabilities';
import { useMessageQueue } from './useMessageQueue';
import { REVIEW_MESSAGE_MAX_CHARS } from '../utils/markdownReviewLimits';
import {
  makeQuoteToken,
  pruneQuoteRegistry,
  registerQuote,
} from '../components/ChatInputBox/utils/quoteRegistry';

describe('useMessageSender - /context command', () => {
  const t = ((key: string, opts?: any) => opts?.defaultValue ?? key) as any;

  const createOptions = (overrides: Partial<UseMessageSenderOptions> = {}): UseMessageSenderOptions => ({
    t,
    addToast: vi.fn(),
    currentProvider: 'claude',
    selectedModel: 'claude-opus-4-8',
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

  const getBridgePayload = (eventName: string) => {
    const calls = (window.sendToJava as any).mock.calls.map((call: [string]) => call[0]);
    const prefix = `${eventName}:`;
    const sendCall = calls.find((call: string) => call.startsWith(prefix));
    expect(sendCall).toBeTruthy();
    return JSON.parse(sendCall!.substring(prefix.length));
  };

  beforeEach(() => {
    updateClaudeModelCapabilities([]);
    updateCodexReasoningCapabilities([], true);
    localStorage.clear();
    act(() => setSessionClaudeModelMappingPending(false));
    window.sendToJava = vi.fn();
  });

  it('blocks Codex sends and native commands until the bound model is confirmed', () => {
    const options = createOptions({ currentProvider: 'codex', selectedModel: 'flash' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => setCodexModelSwitchPending(true));
    try {
      expect(result.current.executeMessage('direct')).toBe('blocked');
      expect(result.current.handleSubmit('hello')).toBe('blocked');
      expect(result.current.handleSubmit('/review')).toBe('blocked');
      expect(result.current.steerMessage({ id: 'row', content: 'queued', queuedAt: 1 },
        { steerId: 'pending-route' })).toBe('blocked');
      expect(window.sendToJava).not.toHaveBeenCalled();
    } finally {
      act(() => setCodexModelSwitchPending(false));
    }
    act(() => expect(result.current.handleSubmit('hello')).toBe('started'));
  });

  it('retains queued Codex messages until the supplier and model are confirmed', () => {
    const options = createOptions({ currentProvider: 'codex', selectedModel: 'flash' });
    setCodexModelSwitchPending(true);
    try {
      const { result } = renderHook(() => {
        const sender = useMessageSender(options);
        return useMessageQueue({ isLoading: false, onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
      });
      act(() => result.current.enqueue('queued'));
      expect(result.current.queue).toHaveLength(1);
      expect(window.sendToJava).not.toHaveBeenCalled();
      act(() => setCodexModelSwitchPending(false));
      expect(result.current.queue).toHaveLength(0);
      const sends = vi.mocked(window.sendToJava!).mock.calls.filter(([event]) => event.startsWith('send_message:'));
      expect(sends).toHaveLength(1);
      expect(getBridgePayload('send_message').text).toBe('queued');
    } finally {
      act(() => setCodexModelSwitchPending(false));
    }
  });

  it.each(['/compact', '/compact Keep unresolved issues.\nPreserve the API decisions.', '/init', '/review 123',
    '/mcp', '/goal Fix the regression', '/simplify', '/team:review src/main', '/my-skill task'])
  ('forwards Claude native command %s unchanged in both send paths', command => {
    for (const attachments of [undefined, [{ id: 'notes', fileName: 'notes.txt', mediaType: 'text/plain', data: 'bm90ZXM=' }]]) {
      window.sendToJava = vi.fn();
      const options = createOptions();
      const { result, unmount } = renderHook(() => useMessageSender(options));
      act(() => expect(result.current.handleSubmit(command, attachments)).toBe('started'));
      expect(getBridgePayload(attachments ? 'send_message_with_attachments' : 'send_message').text).toBe(command);
      expect((window.sendToJava as any).mock.calls.filter(([event]: [string]) => event.startsWith('send_message'))).toHaveLength(1);
      expect(options.startCodexCompaction).not.toHaveBeenCalled();
      expect(options.handleModeSelect).not.toHaveBeenCalled();
      expect(options.openContextUsageDialog).not.toHaveBeenCalled();
      unmount();
    }
  });

  it.each([false, true])('captures explicit Claude Ultracode=%s without changing effort in both send paths', claudeUltracode => {
    for (const attachments of [undefined, [{ id: 'a', fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }]]) {
      window.sendToJava = vi.fn();
      const { result, unmount } = renderHook(() => useMessageSender(createOptions({ claudeUltracode, reasoningEffort: 'low' })));
      act(() => result.current.handleSubmit('hello', attachments));
      expect(getBridgePayload(attachments ? 'send_message_with_attachments' : 'send_message'))
        .toMatchObject({ claudeUltracode, reasoningEffort: 'low' });
      unmount();
    }
  });

  it('sends native Ultra only to Codex even before the provider-change guard runs', () => {
    updateCodexReasoningCapabilities([{ id: 'gpt-6-astra', supportedReasoningEfforts: ['high', 'ultra'] }]);
    const { result, rerender } = renderHook(({ currentProvider }) => useMessageSender(createOptions({
      currentProvider, selectedModel: currentProvider === 'codex' ? 'gpt-6-astra' : 'claude-opus-5', reasoningEffort: 'ultra',
    })), { initialProps: { currentProvider: 'codex' } });
    act(() => result.current.handleSubmit('hello'));
    expect(getBridgePayload('send_message').reasoningEffort).toBe('ultra');
    expect(getBridgePayload('send_message')).not.toHaveProperty('claudeUltracode');
    window.sendToJava = vi.fn();
    rerender({ currentProvider: 'claude' });
    act(() => result.current.handleSubmit('hello'));
    expect(getBridgePayload('send_message').reasoningEffort).toBe('high');
  });

  it.each([false, true])('uses settled native capabilities before the picker has reconciled Ultra (attachments: %s)', withAttachments => {
    const { result } = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'codex', selectedModel: 'custom-model', reasoningEffort: 'ultra',
    })));
    act(() => {
      updateCodexReasoningCapabilities([]);
      // Deliberately use the old render's callback before any effect can run.
      result.current.handleSubmit('keep this submission', withAttachments
        ? [{ id: 'a', fileName: 'a.png', mediaType: 'image/png', data: 'aGk=' }] : undefined);
    });
    expect(getBridgePayload(withAttachments ? 'send_message_with_attachments' : 'send_message').reasoningEffort).toBe('high');
  });

  it('defers an unconfirmed Ultra send without starting a turn', () => {
    const options = createOptions({ currentProvider: 'codex', selectedModel: 'native-model', reasoningEffort: 'ultra' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => result.current.handleSubmit('keep this submission'));
    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(options.setMessages).not.toHaveBeenCalled();
    expect(options.setLoading).not.toHaveBeenCalled();
    expect(options.addToast).toHaveBeenCalledWith(expect.stringContaining('Checking Ultra availability'), 'info');
    expect(result.current.reasoningCapabilitiesUnconfirmed).toBe(true);
  });

  it('rechecks Claude capabilities at dispatch in both readiness directions', () => {
    const attachments = [{ id: 'a', fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }];
    const options = createOptions({ reasoningEffort: 'max' });
    const { result } = renderHook(() => useMessageSender(options));
    try {
      act(() => setSessionClaudeModelMappingPending(true));
      act(() => result.current.handleSubmit('wait for capabilities', attachments));
      expect(window.sendToJava).not.toHaveBeenCalled();
      expect(options.setMessages).not.toHaveBeenCalled();
      expect(options.addToast).not.toHaveBeenCalled();
      expect(result.current.reasoningCapabilitiesUnconfirmed).toBe(true);

      act(() => setSessionClaudeModelMappingPending(false));
      act(() => result.current.handleSubmit('ready now', attachments));
      expect(getBridgePayload('send_message_with_attachments')).toMatchObject({
        text: 'ready now', reasoningEffort: 'max',
        attachments: [{ fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }],
      });

      window.sendToJava = vi.fn();
      vi.mocked(options.setMessages).mockClear();
      act(() => setSessionClaudeModelMappingPending(true));
      act(() => result.current.handleSubmit('pending again', attachments));
      expect(window.sendToJava).not.toHaveBeenCalled();
      expect(options.setMessages).not.toHaveBeenCalled();
    } finally {
      act(() => setSessionClaudeModelMappingPending(false));
    }
  });

  it.each([false, true])('sends only the routed model effort and explicitly disables per turn (attachments: %s)', withFiles => {
    const files = withFiles ? [{ id: 'a', fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }] : undefined;
    const { result } = renderHook(() => useMessageSender(createOptions({
      reasoningEffort: 'max', selectedModel: 'claude-sonnet-5[1M]',
    })));
    for (const [flags, expected] of [['effort,-max_effort', 'high'], ['-effort', 'disabled'], ['effort,max_effort', 'max']]) {
      window.sendToJava = vi.fn();
      writeClaudeModelMapping({ sonnet: 'auto/glm', main: 'other',
        modelCapabilities: `auto/glm=${flags};other=effort,max_effort;claude-sonnet-5=effort,max_effort` });
      act(() => result.current.handleSubmit('test', files));
      expect(getBridgePayload(withFiles ? 'send_message_with_attachments' : 'send_message').reasoningEffort).toBe(expected);
    }
  });

  it('retries a blocked Claude draft once with its quotes and attachments intact', () => {
    const quoteId = registerQuote('the complete quoted source');
    const attachments = [{ id: 'a', fileName: 'notes.txt', mediaType: 'text/plain', data: 'bm90ZXM=' }];
    const options = createOptions({ reasoningEffort: 'max' });
    const { result } = renderHook(() => {
      const sender = useMessageSender(options);
      const queue = useMessageQueue({ isLoading: sender.reasoningCapabilitiesUnconfirmed,
        onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
      return { sender, queue };
    });
    try {
      act(() => setSessionClaudeModelMappingPending(true));
      act(() => {
        expect(result.current.sender.handleSubmit(`inspect ${makeQuoteToken(quoteId)}`, attachments)).toBe('blocked');
        result.current.queue.enqueue(`inspect ${makeQuoteToken(quoteId)}`, attachments);
      });
      expect(result.current.queue.queue).toHaveLength(1);
      expect(window.sendToJava).not.toHaveBeenCalled();
      pruneQuoteRegistry(new Set());

      act(() => setSessionClaudeModelMappingPending(false));
      expect(result.current.queue.queue).toHaveLength(0);
      expect(getBridgePayload('send_message_with_attachments')).toMatchObject({
        text: 'inspect > the complete quoted source',
        reasoningEffort: 'max',
        attachments: [{ fileName: 'notes.txt', mediaType: 'text/plain', data: 'bm90ZXM=' }],
      });
      expect(vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line.startsWith('send_message'))).toHaveLength(1);
    } finally {
      act(() => setSessionClaudeModelMappingPending(false));
    }
  });

  it('retains queued attachments while Ultra is unconfirmed, then sends after native confirmation', () => {
    const attachments = [{ id: 'a', fileName: 'a.png', mediaType: 'image/png', data: 'aGk=' }];
    const { result } = renderHook(() => {
      const sender = useMessageSender(createOptions({ currentProvider: 'codex', selectedModel: 'native-model', reasoningEffort: 'ultra' }));
      return useMessageQueue({ isLoading: sender.reasoningCapabilitiesUnconfirmed, onExecute: sender.handleSubmit });
    });
    act(() => result.current.enqueue('queued submission', attachments));
    expect(result.current.queue).toHaveLength(1);
    expect(window.sendToJava).not.toHaveBeenCalled();
    act(() => updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]));
    expect(result.current.queue).toHaveLength(0);
    expect(getBridgePayload('send_message_with_attachments')).toMatchObject({
      text: 'queued submission', reasoningEffort: 'ultra',
      attachments: [{ fileName: 'a.png', mediaType: 'image/png', data: 'aGk=' }],
    });
  });

  it('retains queued work when capabilities invalidate after render but before the drain effect', () => {
    updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]);
    const attachments = [{ id: 'race-file', fileName: 'notes.png', mediaType: 'image/png', data: 'aGk=' }];
    const options = createOptions({ currentProvider: 'codex', selectedModel: 'native-model', reasoningEffort: 'ultra' });
    const { result } = renderHook(() => {
      const [invalidate, setInvalidate] = useState(false);
      const sender = useMessageSender(options);
      useLayoutEffect(() => {
        if (invalidate) updateCodexReasoningCapabilities([], true);
      }, [invalidate]);
      const queue = useMessageQueue({ isLoading: sender.reasoningCapabilitiesUnconfirmed,
        onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
      return { queue, setInvalidate };
    });
    act(() => {
      result.current.queue.enqueue('survive the drain race', attachments);
      result.current.setInvalidate(true);
    });
    expect(result.current.queue.queue).toHaveLength(1);
    expect(result.current.queue.queue[0]).toMatchObject({ content: 'survive the drain race', attachments });
    expect(options.setMessages).not.toHaveBeenCalled();
    expect(window.sendToJava).not.toHaveBeenCalled();
    act(() => updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]));
    expect(result.current.queue.queue).toHaveLength(0);
    expect(getBridgePayload('send_message_with_attachments')).toMatchObject({ text: 'survive the drain race', reasoningEffort: 'ultra' });
    expect(vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line.startsWith('send_message_with_attachments:'))).toHaveLength(1);
  });

  it('retains a refused bridge dispatch without leaving a duplicate optimistic user bubble', () => {
    delete window.sendToJava;
    const options = createOptions();
    const { result } = renderHook(() => {
      const [messages, setMessages] = useState<import('../types').ClaudeMessage[]>([]);
      const sender = useMessageSender({ ...options, setMessages });
      const queue = useMessageQueue({ isLoading: false, onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
      return { queue, messages };
    });
    act(() => result.current.queue.enqueue('keep my refused message'));
    expect(result.current.queue.queue.map(item => item.content)).toEqual(['keep my refused message']);
    expect(result.current.messages).toEqual([]);
  });

  it.each([false, true])('rechecks route capability before sending (attachments: %s)', attachments => {
    const id = 'ccs-claude-haiku-provider--glm-flash';
    const { result } = renderHook(() => useMessageSender(createOptions({ selectedModel: id, longContextEnabled: true })));
    for (const supports1MContext of [true, false]) {
      window.sendToJava = vi.fn();
      updateClaudeModelCapabilities([{ id, supports1MContext }]);
      act(() => result.current.handleSubmit('hello', attachments
        ? [{ id: 'a', fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }] : undefined));
      const calls = vi.mocked(window.sendToJava!).mock.calls.map(([message]) => message);
      const modelCall = calls.findIndex(message => message.startsWith('set_model:'));
      const sendCall = calls.findIndex(message => message.startsWith('send_message'));
      expect(calls[modelCall]).toBe('set_model:' + id + (supports1MContext ? '[1m]' : ''));
      expect(sendCall).toBeGreaterThan(modelCall);
    }
    updateClaudeModelCapabilities([]);
  });

  it.each(['xhigh', 'max'] as const)('forwards %s in aggregate, route and direct modes', (effort) => {
    for (const mode of ['aggregate', 'route', 'direct']) {
      localStorage.clear();
      window.sendToJava = vi.fn();
      if (mode !== 'aggregate') {
        writeClaudeModelMapping({ sonnet: mode === 'route' ? 'claude-sonnet-5' : 'glm-pro' });
      }
      const { result, unmount } = renderHook(() => useMessageSender(createOptions({
        selectedModel: mode === 'aggregate' ? 'ccs-claude-provider-a--glm-pro' : 'claude-sonnet-5',
        reasoningEffort: effort,
      })));
      act(() => result.current.handleSubmit('hello'));
      expect(getBridgePayload('send_message').reasoningEffort).toBe(effort);
      unmount();
    }
  });

  it('passes the stored OMP effort through so omp picks the nearest level itself', () => {
    const { result } = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'omp', selectedModel: 'omp-model', reasoningEffort: 'max',
    })));
    act(() => result.current.handleSubmit('hello'));
    expect(getBridgePayload('send_message').reasoningEffort).toBe('max');
  });

  it('sends a stored Codex Ultra effort to OMP as max, the level its picker shows', () => {
    const { result } = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'omp', selectedModel: 'omp-model', reasoningEffort: 'ultra',
    })));
    act(() => result.current.handleSubmit('hello'));
    expect(getBridgePayload('send_message').reasoningEffort).toBe('max');
  });

  it.each([false, true])('ends a refused Codex message dispatch without sending a text fallback (attachments: %s)', withAttachments => {
    const opts = createOptions({ currentProvider: 'codex', selectedModel: 'gpt-5.5' });
    window.sendToJava = vi.fn(message => {
      if (message.startsWith('send_message')) throw new Error('fixture bridge unavailable');
    });
    const { result } = renderHook(() => useMessageSender(opts));
    act(() => result.current.handleSubmit('keep this submission', withAttachments
      ? [{ id: 'attachment', fileName: 'image.png', mediaType: 'image/png', data: 'synthetic-image' }] : undefined));
    expect(opts.setLoading).toHaveBeenLastCalledWith(false);
    expect(opts.setLoadingStartTime).toHaveBeenLastCalledWith(null);
    expect(opts.setStreamingActive).toHaveBeenLastCalledWith(false);
    expect(opts.addToast).toHaveBeenCalledWith(expect.any(String), 'error');
    const attempted = vi.mocked(window.sendToJava!).mock.calls.map(([message]) => message)
      .filter(message => message.startsWith('send_message'));
    expect(attempted).toHaveLength(1);
    expect(attempted[0]).toMatch(withAttachments ? /^send_message_with_attachments:/ : /^send_message:/);
  });

  it('sends get_context_usage with base model when longContext is disabled', () => {
    const opts = createOptions({
      selectedModel: 'claude-opus-4-8',
      longContextEnabled: false,
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('/context');
    });

    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    const call = (window.sendToJava as any).mock.calls[0][0] as string;
    expect(call).toMatch(/^get_context_usage:/);

    const payload = JSON.parse(call.substring('get_context_usage:'.length));
    expect(payload.model).toBe('claude-opus-4-8');
    expect(payload.requestId).toBeTruthy();
  });

  it('sends get_context_usage with [1m] suffix when longContext is enabled', () => {
    const opts = createOptions({
      selectedModel: 'claude-opus-4-8',
      longContextEnabled: true,
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('/context');
    });

    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    const call = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(call.substring('get_context_usage:'.length));
    expect(payload.model).toBe('claude-opus-4-8[1m]');
  });

  it('opens dialog with loading state before sending bridge event', () => {
    const openContextUsageDialog = vi.fn();
    const opts = createOptions({ openContextUsageDialog });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('/context');
    });

    expect(openContextUsageDialog).toHaveBeenCalledTimes(1);
    expect(openContextUsageDialog).toHaveBeenCalledWith(
      expect.any(String),
      true, // loading = true
    );
    // Dialog opened BEFORE bridge event sent
    expect(openContextUsageDialog.mock.invocationCallOrder[0]).toBeLessThan(
      (window.sendToJava as any).mock.invocationCallOrder[0],
    );
  });

  it('shows warning toast and does not send bridge event for Codex provider', () => {
    const addToast = vi.fn();
    const opts = createOptions({
      currentProvider: 'codex',
      addToast,
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('/context');
    });

    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(
      expect.stringContaining('Claude'),
      'warning',
    );
  });

  it('closes dialog with error toast when bridge is unavailable', () => {
    // Don't set window.sendToJava → bridge unavailable
    delete (window as any).sendToJava;

    const addToast = vi.fn();
    const closeContextUsageDialog = vi.fn().mockReturnValue(true);
    const opts = createOptions({ addToast, closeContextUsageDialog });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('/context');
    });

    expect(closeContextUsageDialog).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(
      expect.any(String),
      'error',
    );
  });

  it.each([
    { supported: false, withAttachment: false },
    { supported: false, withAttachment: true },
    { supported: true, withAttachment: false },
    { supported: true, withAttachment: true },
  ])('preserves Codex native auto mode ($supported, attachment: $withAttachment)', ({ supported, withAttachment }) => {
    const opts = createOptions({
      currentProvider: 'codex',
      permissionMode: 'auto',
      codexNativeAutoReviewAvailable: supported,
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello', withAttachment ? [{
        id: 'att-1', fileName: 'note.png', mediaType: 'image/png', data: 'aGVsbG8=',
      }] : undefined);
    });

    const event = withAttachment ? 'send_message_with_attachments' : 'send_message';
    expect(getBridgePayload(event).permissionMode).toBe('auto');
  });

  it('switches Codex to plan and sends a body after the command prefix exactly once', () => {
    const handleModeSelect = vi.fn();
    const opts = createOptions({ currentProvider: 'codex', handleModeSelect });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit('/plan inspect the workspace'); });

    expect(handleModeSelect).toHaveBeenCalledWith('plan');
    expect(getBridgePayload('send_message').text).toBe('inspect the workspace');
    expect(getBridgePayload('send_message').permissionMode).toBe('plan');
    expect(getBridgePayload('send_message').codexSettings.collaborationMode).toBe('plan');
    expect((window.sendToJava as any).mock.calls.filter((call: [string]) => call[0].startsWith('send_message:'))).toHaveLength(1);
  });

  it('freezes native collaboration and policy settings on the submitted turn', () => {
    const opts = createOptions({
      currentProvider: 'codex',
      codexCollaborationMode: 'plan',
      codexApprovalPreset: 'request',
      codexSandboxSelection: 'read-only',
    });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit('inspect only'); });

    expect(getBridgePayload('send_message').codexSettings).toEqual({
      collaborationMode: 'plan',
      approvalPreset: 'request',
      sandboxSelection: 'read-only',
      skills: [],
    });
  });

  it('retries a blocked message in Suggest while preserving the saved scope for other modes', () => {
    const opts = createOptions({
      currentProvider: 'codex', codexApprovalPreset: 'auto', codexSandboxSelection: 'danger-full-access',
    });
    const { result, rerender } = renderHook(({ mode }: { mode: 'plan' | 'default' }) => {
      const sender = useMessageSender({ ...opts, permissionMode: mode, codexCollaborationMode: mode });
      return useMessageQueue({ isLoading: false, onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
    }, { initialProps: { mode: 'plan' as 'plan' | 'default' } });
    act(() => { result.current.enqueue('describe the file'); });
    expect(result.current.queue).toHaveLength(1);
    rerender({ mode: 'default' });
    expect(result.current.queue).toHaveLength(0);
    expect(getBridgePayload('send_message')).toMatchObject({
      permissionMode: 'default',
      codexSettings: { approvalPreset: 'auto', sandboxSelection: 'danger-full-access' },
    });
  });

  it('uses the per-message Plan override for the auto review check even from Suggest', () => {
    const opts = createOptions({ currentProvider: 'codex', permissionMode: 'default',
      codexApprovalPreset: 'auto', codexSandboxSelection: 'danger-full-access' });
    const { result } = renderHook(() => useMessageSender(opts));
    act(() => { expect(result.current.handleSubmit('/plan explain this')).toBe('blocked'); });
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringContaining('send_message:'));
  });

  it('blocks native auto review when the desired sandbox is full access', () => {
    const addToast = vi.fn();
    const opts = createOptions({
      addToast,
      currentProvider: 'codex',
      permissionMode: 'auto',
      codexApprovalPreset: 'auto',
      codexSandboxSelection: 'danger-full-access',
    });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit('unsafe combination'); });

    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringContaining('send_message:'));
    expect(addToast).toHaveBeenCalledWith(expect.stringContaining('cannot use danger-full-access'), 'warning');
  });

  it('keeps compact waiting while Stop is awaiting the native terminal', () => {
    const opts = createOptions({ currentProvider: 'codex', codexCompactionPending: true });
    const { result } = renderHook(() => useMessageSender(opts));
    act(() => result.current.interruptSession());
    expect(window.sendToJava).toHaveBeenCalledWith('interrupt_session:');
    expect(opts.setLoading).not.toHaveBeenCalled();
    expect(opts.setLoadingStartTime).not.toHaveBeenCalled();
  });

  it.each(['/compact', '/review'])('dispatches %s as a Codex control command', (command) => {
    const opts = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit(command); });

    if (command === '/compact') {
      expect(opts.startCodexCompaction).toHaveBeenCalledOnce();
      expect(opts.addToast).not.toHaveBeenCalled();
    } else {
      expect(window.sendToJava).toHaveBeenCalledWith('codex_review:{}');
    }
    expect((window.sendToJava as any).mock.calls.filter((call: [string]) => call[0].startsWith('send_message:'))).toHaveLength(0);
  });

  it.each(['/review', '/diff'])('reports an unavailable bridge without claiming %s started', (command) => {
    delete window.sendToJava;
    const opts = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(opts));
    act(() => { result.current.handleSubmit(command); });
    expect(opts.addToast).toHaveBeenCalledExactlyOnceWith('Bridge is not available right now', 'error');
    expect(opts.setLoading).not.toHaveBeenCalled();
    expect(opts.setMessages).not.toHaveBeenCalled();
  });

  it.each(['/compact extra', '/review extra'])('rejects %s without sending a native operation', (command) => {
    const opts = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit(command); });

    expect(window.sendToJava).not.toHaveBeenCalledWith(`codex_${command.split(' ')[0].slice(1)}:{}`);
    expect((window.sendToJava as any).mock.calls.filter((call: [string]) => call[0].startsWith('send_message:'))).toHaveLength(0);
  });

  it('turns /init into one native user task without the slash prefix', () => {
    const opts = createOptions({ currentProvider: 'codex' });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit('/init inspect the repository'); });

    expect(getBridgePayload('send_message').text).toContain('AGENTS.md');
    expect(getBridgePayload('send_message').text).toContain('inspect the repository');
    expect((window.sendToJava as any).mock.calls.filter((call: [string]) => call[0].startsWith('send_message:'))).toHaveLength(1);
  });

  it('reuses the optimistic message identity in the backend payload', () => {
    const setMessages = vi.fn();
    const opts = createOptions({ currentProvider: 'codex', setMessages });
    const { result } = renderHook(() => useMessageSender(opts));

    act(() => { result.current.handleSubmit('same prompt'); });

    const payload = getBridgePayload('send_message');
    const optimisticUpdater = setMessages.mock.calls[0][0] as (messages: unknown[]) => Array<Record<string, any>>;
    const optimistic = optimisticUpdater([])[0];
    expect(payload.clientMessageId).toBeTruthy();
    expect(optimistic.raw.clientMessageId).toBe(payload.clientMessageId);
  });

  it('includes explicit Claude high reasoning effort in plain message payload', () => {
    const opts = createOptions({
      currentProvider: 'claude',
      selectedModel: 'claude-opus-4-8',
      reasoningEffort: 'high',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    const payload = getBridgePayload('send_message');
    expect(payload.reasoningEffort).toBe('high');
  });

  it.each([false, true])('forwards cc-switch reasoning effort with attachments=%s', (withAttachment) => {
    const { result } = renderHook(() => useMessageSender(createOptions({
      selectedModel: 'ccs-claude-provider-a--glm-pro', reasoningEffort: 'low',
    })));
    act(() => result.current.handleSubmit('hello', withAttachment
      ? [{ id: 'att-1', fileName: 'note.txt', mediaType: 'text/plain', data: 'aGVsbG8=' }] : undefined));
    expect(getBridgePayload(withAttachment ? 'send_message_with_attachments' : 'send_message').reasoningEffort).toBe('low');
  });

  it('includes explicit Claude high reasoning effort in attachment message payload', () => {
    const opts = createOptions({
      currentProvider: 'claude',
      selectedModel: 'claude-opus-4-8',
      reasoningEffort: 'high',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello', [{
        id: 'att-1',
        fileName: 'note.txt',
        mediaType: 'text/plain',
        data: 'aGVsbG8=',
      }]);
    });

    const payload = getBridgePayload('send_message_with_attachments');
    expect(payload.reasoningEffort).toBe('high');
  });

  it('omits reasoning effort for Claude models without adaptive thinking support', () => {
    const opts = createOptions({
      currentProvider: 'claude',
      selectedModel: 'claude-haiku-4-5',
      reasoningEffort: 'low',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    const payload = getBridgePayload('send_message');
    expect(payload).not.toHaveProperty('reasoningEffort');
  });

  it('never attaches reasoning effort to a gemini payload — the tier is in the slug', () => {
    const opts = createOptions({
      currentProvider: 'gemini',
      selectedModel: 'gemini-3.7-flash-high',
      reasoningEffort: 'high',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    // The model does NOT ride the send_message payload (for any provider) —
    // it travels as the separate set_model bridge event, which the
    // useModelProviderState tests pin. Here the payload contract is only:
    // no reasoningEffort key may leak for gemini.
    const payload = getBridgePayload('send_message');
    expect(payload).not.toHaveProperty('reasoningEffort');
  });

  it('carries the gemini plan mode onto the send payload unchanged', () => {
    const opts = createOptions({
      currentProvider: 'gemini',
      selectedModel: 'gemini-3.7-flash-high',
      permissionMode: 'plan',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    const payload = getBridgePayload('send_message');
    expect(payload.permissionMode).toBe('plan');
  });

  it('carries gemini auto mode and independent geminiSandbox toggle onto the send payload', () => {
    const opts = createOptions({
      currentProvider: 'gemini',
      selectedModel: 'gemini-3.7-flash-high',
      permissionMode: 'auto',
      geminiSandbox: true,
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    const payload = getBridgePayload('send_message');
    expect(payload.permissionMode).toBe('auto');
    expect(payload.geminiSandbox).toBe(true);
  });

  it.each(['claude', 'codex', 'gemini', 'opencode', 'omp'])(
    'blocks direct and queued %s sends until tab recovery commits', currentProvider => {
      vi.stubGlobal('__CCGUI_RECOVERY_RELOAD__', true);
      vi.stubGlobal('__CCGUI_RECOVERY_STATE_APPLIED__', false);
      try {
        const { result, rerender } = renderHook(({ applied }) => useMessageSender(createOptions({
          currentProvider,
          tabRecoveryApplied: applied,
          permissionMode: 'bypassPermissions',
          selectedModel: 'current-model',
          codexApprovalPreset: 'full-access',
          codexSandboxSelection: 'read-only',
          geminiSandbox: false,
        })), { initialProps: { applied: false } });
        const attachments = [{ id: 'a', fileName: 'a.png', mediaType: 'image/png', data: 'aGk=' }];
        for (const files of [undefined, attachments]) {
          act(() => expect(result.current.handleSubmit('hello', files)).toBe('blocked'));
          act(() => expect(result.current.executeMessage('hello', files)).toBe('blocked'));
        }
        expect(window.sendToJava).not.toHaveBeenCalled();
        window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
        rerender({ applied: true });
        act(() => expect(result.current.handleSubmit('hello', attachments)).toBe('started'));
        const payload = getBridgePayload('send_message_with_attachments');
        if (currentProvider === 'gemini') expect(payload.geminiSandbox).toBe(false);
        if (currentProvider === 'codex') expect(payload.codexSettings.sandboxSelection).toBe('read-only');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('includes explicit non-default Claude reasoning effort in plain message payload', () => {
    const opts = createOptions({
      reasoningEffort: 'low',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello');
    });

    const payload = getBridgePayload('send_message');
    expect(payload.reasoningEffort).toBe('low');
  });

  it('includes explicit non-default Claude reasoning effort in attachment message payload', () => {
    const opts = createOptions({
      reasoningEffort: 'low',
    });

    const { result } = renderHook(() => useMessageSender(opts));

    act(() => {
      result.current.handleSubmit('hello', [{
        id: 'att-1',
        fileName: 'note.txt',
        mediaType: 'text/plain',
        data: 'aGVsbG8=',
      }]);
    });

    const payload = getBridgePayload('send_message_with_attachments');
    expect(payload.reasoningEffort).toBe('low');
  });

  it.each([undefined, 'default'] as const)('distinguishes pending OMP approval from explicit default (%s)', mode => {
    const { result } = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'omp', selectedModel: 'auto', ompApprovalMode: mode,
    })));
    act(() => result.current.handleSubmit('hello'));
    const payload = getBridgePayload('send_message');
    if (mode === undefined) expect(payload).not.toHaveProperty('ompApprovalMode');
    else expect(payload.ompApprovalMode).toBe('default');
  });

  it.each([false, true])('sends ompApprovalMode for omp and never for claude (attachments: %s)', (withAttachments) => {
    const attachments = withAttachments
      ? [{ id: 'a', fileName: 'a.txt', mediaType: 'text/plain', data: 'aGk=' }]
      : undefined;
    const event = withAttachments ? 'send_message_with_attachments' : 'send_message';

    const omp = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'omp', selectedModel: 'auto', ompApprovalMode: 'write',
    })));
    act(() => omp.result.current.handleSubmit('hello', attachments));
    expect(getBridgePayload(event).ompApprovalMode).toBe('write');
    omp.unmount();

    window.sendToJava = vi.fn();
    const claude = renderHook(() => useMessageSender(createOptions({ ompApprovalMode: 'write' })));
    act(() => claude.result.current.handleSubmit('hello', attachments));
    expect(getBridgePayload(event)).not.toHaveProperty('ompApprovalMode');
  });

  it.each(['/context', '/plugins list'])('sends %s to OMP, which implements it itself', (command) => {
    const addToast = vi.fn();
    const openContextUsageDialog = vi.fn();
    const { result } = renderHook(() => useMessageSender(createOptions({
      currentProvider: 'omp', selectedModel: 'auto', addToast, openContextUsageDialog,
    })));

    act(() => result.current.handleSubmit(command));

    expect(getBridgePayload('send_message').text).toBe(command);
    expect(addToast).not.toHaveBeenCalled();
    expect(openContextUsageDialog).not.toHaveBeenCalled();
  });

  it('answers /context locally for Claude and Codex, never for OMP', () => {
    expect(isLocalContextCommand('/context', 'omp')).toBe(false);
    expect(isLocalContextCommand('/context', 'claude')).toBe(true);
    expect(isLocalContextCommand('/CONTEXT now', 'codex')).toBe(true);
  });

  it('does not treat other text as the local /context command', () => {
    expect(isLocalContextCommand('context', 'claude')).toBe(false);
    expect(isLocalContextCommand('/compact', 'claude')).toBe(false);
  });
});

describe('useMessageSender - steerMessage', () => {
  const t = ((key: string, opts?: any) => opts?.defaultValue ?? key) as any;

  const createOptions = (overrides: Partial<UseMessageSenderOptions> = {}): UseMessageSenderOptions => ({
    t,
    addToast: vi.fn(),
    currentProvider: 'claude',
    selectedModel: 'claude-opus-4-8',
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

  const getBridgePayload = (eventName: string) => {
    const calls = (window.sendToJava as any).mock.calls.map((call: [string]) => call[0]);
    const prefix = `${eventName}:`;
    const sendCall = calls.find((call: string) => call.startsWith(prefix));
    expect(sendCall).toBeTruthy();
    return JSON.parse(sendCall!.substring(prefix.length));
  };

  beforeEach(() => {
    updateClaudeModelCapabilities([]);
    updateCodexReasoningCapabilities([], true);
    localStorage.clear();
    pruneQuoteRegistry(new Set());
    act(() => setSessionClaudeModelMappingPending(false));
    window.sendToJava = vi.fn();
  });

  it('keeps selected Codex files and skill through a provider switch, later selection and serialization', () => {
    const options = createOptions();
    const { result, rerender } = renderHook((currentProvider: string) => {
      const sender = useMessageSender({ ...options, currentProvider });
      const queue = useMessageQueue({ isLoading: true, onExecute: sender.handleSubmit });
      return { sender, queue };
    }, { initialProps: 'claude' });
    rerender('codex');
    const fileTags = ['/one/code.ts', '/two with spaces/code.ts'].map(absolutePath => ({ displayPath: 'code.ts', absolutePath }));
    publishNativeCodexSkills(['/one/SKILL.md', '/two/SKILL.md'].map(path => ({ name: 'check', path })));
    const select = (path: string) => rememberNativeCodexSkill({ id: path, label: '$check', nativeSkillPath: path,
      description: '', contentType: 'skill', category: 'skill' });
    select('/one/SKILL.md');
    act(() => { result.current.queue.enqueue('$check @code.ts, then @code.ts.', undefined, {
      fileTags, skills: selectedCodexSkillInputs('$check'),
    }); });
    select('/two/SKILL.md');
    const restored = JSON.parse(JSON.stringify(result.current.queue.queue[0]));
    act(() => {
      expect(result.current.sender.steerMessage(restored, { steerId: 'chosen' })).toBe('blocked');
    });
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^steer_message:/));
    act(() => {
      result.current.sender.handleSubmit(restored.content, undefined, {}, restored);
    });
    expect(getBridgePayload('send_message')).toMatchObject({
      fileTags, codexSettings: { skills: [{ name: 'check', path: '/one/SKILL.md' }] },
    });
  });

  it.each([
    { fileName: 'rules.txt', mediaType: 'text/plain', data: 'aGk=' },
    { fileName: 'empty.png', mediaType: 'image/png', data: '' },
  ])('blocks both ordinary and in-turn Codex dispatch of $fileName', file => {
    const { result } = renderHook(() => useMessageSender(createOptions({ currentProvider: 'codex' })));
    const attachments = [{ id: '1', ...file }];
    act(() => {
      expect(result.current.handleSubmit('Use it', attachments)).toBe('blocked');
      expect(result.current.steerMessage({ id: 'row', content: 'Use it', attachments, queuedAt: 1 },
        { steerId: 'steer' })).toBe('blocked');
    });
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^(steer_message|send_message)/));
  });

  it('sends the quoted text of a queued message even after the input dropped its quotes', () => {
    const quoteId = registerQuote('the complete quoted source');
    const options = createOptions();
    const { result } = renderHook(() => {
      const sender = useMessageSender(options);
      // The queue snapshots the quotes when the message leaves the input.
      const queue = useMessageQueue({ isLoading: true, onExecute: sender.handleSubmit });
      return { sender, queue };
    });

    act(() => {
      result.current.queue.enqueue(`inspect ${makeQuoteToken(quoteId)}`);
    });
    const queued = result.current.queue.queue[0];
    // Typing the next message prunes every quote the input no longer shows,
    // including the queued one — the same path that used to blank a steer.
    pruneQuoteRegistry(new Set());

    let outcome: ReturnType<typeof result.current.sender.steerMessage> | undefined;
    act(() => {
      outcome = result.current.sender.steerMessage(queued, {
        steerId: 'steer-1', sessionId: 'session-a', runtimeSessionEpoch: 'epoch-a',
      });
    });

    expect(outcome).toBe('started');
    expect(getBridgePayload('steer_message')).toEqual({
      steerId: 'steer-1',
      text: 'inspect > the complete quoted source',
      sessionId: 'session-a',
      runtimeSessionEpoch: 'epoch-a',
    });
    // Steering never starts a turn on its own or adds a transcript row.
    expect(options.setLoading).not.toHaveBeenCalled();
    expect(options.setMessages).not.toHaveBeenCalled();
  });

  it('resolves the same selected file and line range for a normal Claude turn and a steer', () => {
    const { result } = renderHook(() => useMessageSender(createOptions()));
    const quoteId = registerQuote('keep @app.ts');
    const content = `inspect @app.ts @other/app.ts#L3-L5 @a b.ts @src/user@host.ts @app.tsx ${makeQuoteToken(quoteId)}`;
    const fileReferences = { 'app.ts': '/one/app.ts', 'other/app.ts#L3-L5': '/two/other/app.ts', 'a b.ts': '/external/a b.ts',
      'src/user@host.ts': '/one/src/user@host.ts' };
    act(() => {
      result.current.handleSubmit(content, undefined, fileReferences);
      result.current.steerMessage({ id: 'file', content, fileReferences, queuedAt: 1 }, { steerId: 'steer-file' });
    });
    const expected = 'inspect @/one/app.ts @/two/other/app.ts#L3-L5 @/external/a b.ts @/one/src/user@host.ts @app.tsx > keep @app.ts';
    expect(getBridgePayload('send_message').text).toBe(expected);
    expect(getBridgePayload('steer_message').text).toBe(expected);
  });

  const review = '<ccgui-markdown-review>{"batches":[{"annotations":[{"id":"a","path":"plan.md",'
    + '"kind":"review","selectedText":"test","comment":"check","startLine":1,"endLine":1}]}]}</ccgui-markdown-review>\n\n';

  it('ignores stale basename matches and expanded quotes in legacy queue rows', () => {
    const { result } = renderHook(() => useMessageSender(createOptions()));
    const content = review + 'compare @other/app.ts @service://app.ts with @app.ts > keep @app.ts unchanged\n> @app.ts';
    const fileReferences = { 'other/app.ts': '/one/app.ts', 'service://app.ts': '/one/app.ts', 'app.ts': '/one/app.ts' };
    act(() => {
      result.current.handleSubmit(content, undefined, fileReferences);
      result.current.steerMessage({ id: 'legacy', content, fileReferences, queuedAt: 1 }, { steerId: 'old' });
    });
    const expected = content.replace('with @app.ts', 'with @/one/app.ts');
    expect(getBridgePayload('send_message').text).toBe(expected);
    expect(getBridgePayload('steer_message').text).toBe(expected);
  });

  it('blocks a restored review that exceeds the final limit after path expansion', () => {
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));
    const content = review.padEnd(REVIEW_MESSAGE_MAX_CHARS - 12, 'x') + ' @app.ts';
    const fileReferences = { 'app.ts': '/long/path/app.ts' };
    act(() => {
      expect(result.current.handleSubmit(content, undefined, fileReferences)).toBe('blocked');
      expect(result.current.steerMessage({ id: 'old', content, fileReferences, queuedAt: 1 }, { steerId: 's' }))
        .toBe('blocked');
    });
    expect(options.setMessages).not.toHaveBeenCalled();
    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(options.addToast).toHaveBeenCalledWith('markdownReview.tooLarge', 'warning');
  });

  it('checks the Java steer limit after expansion without blocking a normal turn', () => {
    const { result } = renderHook(() => useMessageSender(createOptions()));
    const content = 'x'.repeat(199990) + ' @app.ts';
    const fileReferences = { 'app.ts': '/one/app.ts' };
    act(() => {
      expect(result.current.steerMessage({ id: 's', content, fileReferences, queuedAt: 1 }, { steerId: 's' }))
        .toBe('blocked');
      expect(window.sendToJava).not.toHaveBeenCalled();
      expect(result.current.handleSubmit(content, undefined, fileReferences)).toBe('started');
    });
  });

  it('preserves email addresses alongside a selected Windows file', () => {
    const { result } = renderHook(() => useMessageSender(createOptions()));
    const content = 'ask dev@app.ts about @app.ts';
    const fileReferences = { 'app.ts': 'C:\\work tree\\app.ts' };
    act(() => {
      result.current.handleSubmit(content, undefined, fileReferences);
      result.current.steerMessage({ id: 'win', content, fileReferences, queuedAt: 1 }, { steerId: 'steer-win' });
    });
    const expected = 'ask dev@app.ts about @C:\\work tree\\app.ts';
    expect(getBridgePayload('send_message').text).toBe(expected);
    expect(getBridgePayload('steer_message').text).toBe(expected);
  });

  it('passes attachments and leaves the send_message path untouched', () => {
    const attachment = { id: 'a', fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' };
    const { result } = renderHook(() => useMessageSender(createOptions()));

    act(() => {
      result.current.steerMessage({
        id: 'queue-1', content: 'use the other file', attachments: [attachment], queuedAt: 1,
      }, { steerId: 'steer-2' });
    });

    expect(getBridgePayload('steer_message')).toEqual({
      steerId: 'steer-2',
      text: 'use the other file',
      attachments: [{ fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' }],
      sessionId: '',
      runtimeSessionEpoch: '',
    });
    const events = vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line);
    expect(events.some(line => line.startsWith('send_message'))).toBe(false);
  });

  it('reports blocked when the bridge refuses the steer', () => {
    delete window.sendToJava;
    const options = createOptions();
    const { result } = renderHook(() => useMessageSender(options));

    let outcome: ReturnType<typeof result.current.steerMessage> | undefined;
    act(() => {
      outcome = result.current.steerMessage(
        { id: 'queue-1', content: 'hello', queuedAt: 1 },
        { steerId: 'steer-3' },
      );
    });

    expect(outcome).toBe('blocked');
    expect(options.addToast).toHaveBeenCalledWith(expect.any(String), 'error');
  });

  it('treats an empty steer with no attachments as handled without touching the bridge', () => {
    const { result } = renderHook(() => useMessageSender(createOptions()));

    let outcome: ReturnType<typeof result.current.steerMessage> | undefined;
    act(() => {
      outcome = result.current.steerMessage(
        { id: 'queue-1', content: '   ', queuedAt: 1 },
        { steerId: 'steer-4' },
      );
    });

    expect(outcome).toBe('handled');
    expect(window.sendToJava).not.toHaveBeenCalled();
  });
});
