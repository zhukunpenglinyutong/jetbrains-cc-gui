import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import type { ClaudeMessage } from '../types';
import { setSessionClaudeModelMappingPending } from '../utils/claudeModelMapping';
import { updateCodexReasoningCapabilities } from '../utils/codexReasoningCapabilities';
import { finishSessionTransition, prepareSessionTransition } from '../utils/sessionTransitionState';
import { clearPendingStreamStart } from '../utils/streamLifecycle';
import { useMessageQueue } from './useMessageQueue';
import { useMessageSender } from './useMessageSender';
import { createOptions, getBridgePayload } from './useMessageSender.fixture';

const first = { id: 'a', fileName: 'a.png', mediaType: 'image/png', data: 'YQ==' };
const second = { id: 'b', fileName: 'b.png', mediaType: 'image/png', data: 'Yg==' };

beforeEach(() => {
  act(() => setSessionClaudeModelMappingPending(false));
  window.sendToJava = vi.fn();
});

afterEach(() => {
  clearPendingStreamStart();
  finishSessionTransition();
  delete window.sendToJava;
});

it('rolls back only the refused attachment and never replays it after a later identical prompt', () => {
  const previous: ClaudeMessage = {
    type: 'user', content: 'same', isOptimistic: true,
    raw: {
      clientMessageId: 'previous',
      message: { content: [{ type: 'image', src: 'data:image/png;base64,Yw==' }, { type: 'text', text: 'same' }] },
    },
  };
  const options = createOptions();
  const sent: string[] = [];
  window.sendToJava = line => {
    if (!line.startsWith('send_message')) return true;
    sent.push(line);
    return sent.length !== 1;
  };
  const { result, rerender } = renderHook(({ selectedModel, busy }) => {
    const [messages, setMessages] = useState([previous]);
    const sender = useMessageSender({ ...options, selectedModel, setMessages });
    const queue = useMessageQueue({
      isLoading: busy,
      onExecute: sender.handleSubmit,
      retryKey: sender.queueRetryKey,
    });
    return { messages, sender, queue };
  }, { initialProps: { selectedModel: options.selectedModel, busy: false } });

  act(() => result.current.queue.enqueue('same', [first]));
  expect(result.current.messages).toEqual([previous]);
  expect(result.current.messages[0]).toBe(previous);
  expect(window.__pendingStreamClientMessageId).toBeUndefined();
  expect(result.current.queue.queue).toMatchObject([{ content: 'same', attachments: [first] }]);
  act(() => expect(result.current.sender.handleSubmit('same', [second])).toBe('started'));
  rerender({ selectedModel: 'claude-opus-5', busy: true });
  rerender({ selectedModel: 'claude-opus-5', busy: false });

  expect(sent).toHaveLength(2);
  const payloads = sent.map(line => JSON.parse(line.slice('send_message_with_attachments:'.length)));
  expect(payloads.map(payload => payload.attachments)).toEqual([
    [{ fileName: first.fileName, mediaType: first.mediaType, data: first.data }],
    [{ fileName: second.fileName, mediaType: second.mediaType, data: second.data }],
  ]);
  expect(payloads[0].clientMessageId).not.toBe(payloads[1].clientMessageId);
  expect(result.current.messages).toMatchObject([previous, {
    type: 'user', content: 'same', isOptimistic: true,
    raw: {
      clientMessageId: payloads[1].clientMessageId,
      message: { content: [{ type: 'image', src: 'data:image/png;base64,Yg==' }, { type: 'text', text: 'same' }] },
    },
  }]);
  expect(window.__pendingStreamClientMessageId).toBe(payloads[1].clientMessageId);
  expect(result.current.queue.queue).toMatchObject([{ content: 'same', attachments: [first] }]);
});

it.each(['set_provider', 'set_model', 'send_message_with_attachments'])(
  'stops at a refused %s, resets the pending turn and never falls back to text',
  refused => {
    const events: string[] = [];
    window.sendToJava = line => {
      const event = line.split(':')[0];
      events.push(event);
      return event !== refused;
    };
    const options = createOptions({ selectedModel: 'ccs-claude-haiku-provider--glm-flash' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => expect(result.current.handleSubmit('inspect', [first])).toBe('refused'));
    const order = ['set_provider', 'set_model', 'send_message_with_attachments'];
    expect(events).toEqual(order.slice(0, order.indexOf(refused) + 1));
    expect(vi.mocked(options.setLoading).mock.calls).toEqual([[true], [false]]);
    expect(options.setLoadingStartTime).toHaveBeenLastCalledWith(null);
    expect(options.setStreamingActive).toHaveBeenCalledWith(false);
    expect(window.__pendingStreamStartAt).toBeUndefined();
    expect(options.addToast).toHaveBeenCalledWith('Bridge is not available right now', 'error');
  },
);

it('refuses unreadable attachment data without sending a text-only turn', () => {
  const options = createOptions();
  const { result } = renderHook(() => useMessageSender(options));
  const file = {
    id: 'lost', fileName: 'notes.txt', mediaType: 'text/plain',
    get data(): string {
      throw new Error('File data unavailable');
    },
  };
  act(() => expect(result.current.handleSubmit('inspect', [file])).toBe('refused'));
  expect(window.sendToJava).toHaveBeenCalledExactlyOnceWith('set_provider:claude');
  expect(window.__pendingStreamClientMessageId).toBeUndefined();
  expect(options.setLoading).toHaveBeenLastCalledWith(false);
});

it.each(['direct', 'queued'])('dispatches one %s Codex plan with the supplied file and skill snapshot', path => {
  const options = createOptions({ currentProvider: 'codex', selectedModel: 'native-model' });
  const { result } = renderHook(() => {
    const sender = useMessageSender(options);
    const queue = useMessageQueue({ isLoading: false, onExecute: sender.handleSubmit, retryKey: sender.queueRetryKey });
    return { sender, queue };
  });
  const metadata = {
    skills: [{ name: 'check', path: '/skills/check' }],
    fileTags: [{ displayPath: 'app.ts', absolutePath: '/a/app.ts' }],
    fileReferences: { 'app.ts': '/b/app.ts' },
  };
  const input = ' \u200b/PlAn\t inspect app.ts ';
  act(() => {
    if (path === 'direct') {
      expect(result.current.sender.handleSubmit(input, [first], metadata.fileReferences, metadata)).toBe('started');
    } else {
      result.current.queue.enqueue(input, [first], metadata);
    }
  });
  expect(options.handleModeSelect).toHaveBeenCalledExactlyOnceWith('plan');
  expect(window.sendToJava).toHaveBeenCalledTimes(2);
  expect(window.sendToJava).toHaveBeenNthCalledWith(1, 'set_provider:codex');
  expect(getBridgePayload('send_message_with_attachments')).toMatchObject({
    text: 'inspect app.ts',
    permissionMode: 'plan',
    fileTags: metadata.fileTags,
    codexSettings: { collaborationMode: 'plan', skills: metadata.skills },
  });
  expect(result.current.queue.queue).toEqual([]);
});

it('keeps send callbacks and retry identity across unrelated renders and catalog refreshes', () => {
  const options = createOptions({ currentProvider: 'codex', selectedModel: 'native-model' });
  const { result, rerender } = renderHook(props => useMessageSender({ ...props }), { initialProps: options });
  const original = result.current;
  act(() => updateCodexReasoningCapabilities([], true));
  rerender({ ...options, codexTurnActive: true });
  expect(result.current.executeMessage).toBe(original.executeMessage);
  expect(result.current.handleSubmit).toBe(original.handleSubmit);
  expect(result.current.steerMessage).toBe(original.steerMessage);
  expect(result.current.interruptSession).not.toBe(original.interruptSession);
  expect(result.current.queueRetryKey).toBe(original.queueRetryKey);
  rerender({ ...options, currentSdkInstalled: false });
  expect(result.current.executeMessage).not.toBe(original.executeMessage);
  expect(result.current.handleSubmit).not.toBe(original.handleSubmit);
  expect(result.current.queueRetryKey).not.toBe(original.queueRetryKey);
});

it('blocks both native commands and ordinary turns during an uncommitted session swap', () => {
  const options = createOptions({ currentProvider: 'codex' });
  const { result } = renderHook(() => useMessageSender(options));
  prepareSessionTransition('new-chat', vi.fn());
  expect(result.current.handleSubmit('/review')).toBe('blocked');
  expect(result.current.handleSubmit('/clear')).toBe('blocked');
  expect(result.current.executeMessage('old session')).toBe('blocked');
  expect(options.forceCreateNewSession).not.toHaveBeenCalled();
  expect(options.setMessages).not.toHaveBeenCalled();
  expect(window.sendToJava).not.toHaveBeenCalled();
});

it('preserves the native steer identity without starting or rolling back a turn', () => {
  const options = createOptions({ currentProvider: 'codex' });
  const { result } = renderHook(() => useMessageSender(options));
  const identity = { steerId: 'attempt', sessionId: 's', runtimeSessionEpoch: 'e', threadId: 'thread', turnId: 't' };
  const item = {
    id: 'queued', content: 'inspect', queuedAt: 1, attachments: [first],
    fileTags: [{ displayPath: 'a', absolutePath: '/a' }],
  };
  expect(result.current.steerMessage(item, identity)).toBe('started');
  expect(getBridgePayload('steer_message')).toEqual({
    ...identity, text: 'inspect', provider: 'codex', fileTags: item.fileTags,
    attachments: [{ fileName: first.fileName, mediaType: first.mediaType, data: first.data }],
  });
  expect(result.current.steerMessage({ ...item, skills: [{ name: 'a', path: '/a' }] }, identity)).toBe('blocked');
  expect(window.sendToJava).toHaveBeenCalledTimes(1);
  expect(options.setLoading).not.toHaveBeenCalled();
  expect(options.setMessages).not.toHaveBeenCalled();
});
