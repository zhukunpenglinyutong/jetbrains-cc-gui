import { act } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { captureRecoveryAttachments } from './components/ChatInputBox/hooks/useAttachmentPersistence';
import { lastRequest, renderSessionController, sentTurns } from './useAppChatController.fixture';

const image = { id: 'one', fileName: 'first.png', mediaType: 'image/png', data: 'aGk=' };

it.each(['claude', 'codex'] as const)('keeps a slow rejected %s submission and later inputs paused', provider => {
  const { result } = renderSessionController(provider);
  act(() => result.current.controller.handleSubmit('first', [image]));
  const firstId = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => result.current.controller.handleSubmit('second'));
  act(() => {
    window.showLoading!('false', '41');
    vi.advanceTimersByTime(8001);
  });
  expect(window.sendToJava).toHaveBeenCalledWith('sync_loading_state:');
  act(() => {
    window.showLoading!('true');
    // A batched message snapshot can copy the optimistic row while Node is still being checked.
    result.current.messages.setMessages(rows => rows.map(row => ({ ...row })));
  });
  act(() => window.addErrorMessage!('Node unavailable', firstId));
  expect(result.current.messages.loading).toBe(false);
  expect(lastRequest('tab_loading_changed')).toEqual({ loading: false });
  expect(result.current.messages.messages.map(row => row.content)).toEqual(['old conversation']);
  expect(result.current.controller.messageQueue).toMatchObject([
    { content: 'first', attachments: [image] }, { content: 'second' },
  ]);
  expect(result.current.controller.queueRecovery.paused).toBe(true);
  expect(sentTurns()).toHaveLength(1);
  expect(result.current.ui.toasts.at(-1)?.type).toBe('error');

  act(() => result.current.controller.queueRecovery.resume());
  const retryId = lastRequest('send_message_with_attachments').clientMessageId;
  expect(retryId).not.toBe(firstId);
  act(() => window.addErrorMessage!('stale', firstId));
  expect(result.current.messages.loading).toBe(true);
  expect(window.__pendingStreamClientMessageId).toBe(retryId);
  expect(result.current.controller.messageQueue.map(row => row.content)).toEqual(['second']);
  expect(sentTurns()).toHaveLength(2);
});

it('keeps the original queue identity, attachments and position when a queued send fails preflight', () => {
  const { result } = renderSessionController('codex');
  act(() => window.showLoading!(true));
  act(() => {
    result.current.controller.handleSubmit('one', [image], { draftContent: 'original draft' });
    result.current.controller.handleSubmit('two');
  });
  const before = result.current.controller.messageQueue;
  act(() => window.showLoading!(false));
  const id = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => window.addErrorMessage!('Node unavailable', id));
  expect(result.current.messages.loading).toBe(false);
  expect(result.current.controller.messageQueue).toEqual(before);
  act(() => result.current.controller.dequeueMessage(before[0].id));
  expect(result.current.controller.queueRecovery.paused).toBe(true);
  expect(sentTurns()).toHaveLength(1);
});

it('does not roll back a started turn or an unrelated error', () => {
  const { result } = renderSessionController();
  act(() => result.current.controller.handleSubmit('real turn'));
  const id = lastRequest('send_message').clientMessageId;
  act(() => window.addErrorMessage!('unrelated'));
  expect(result.current.messages.loading).toBe(true);
  act(() => window.onStreamStart!('', '', '', '42'));
  act(() => window.addErrorMessage!('late', id));
  expect(result.current.messages.loading).toBe(true);
  expect(result.current.controller.messageQueue).toEqual([]);
  expect(sentTurns()).toHaveLength(1);
});

it.each(['accept', 'refuse'])('respects the outcome of a session switch during Node preflight (%s)', outcome => {
  const { result } = renderSessionController('codex');
  act(() => result.current.controller.handleSubmit('outgoing'));
  const id = lastRequest('send_message').clientMessageId;
  act(() => result.current.controller.loadHistorySession('next', 'codex'));
  const token = lastRequest('load_session').transitionToken;
  act(() => {
    if (outcome === 'accept') {
      window.clearMessages!(undefined, token);
      window.historyLoadComplete!(0, token);
    } else window.sessionTransitionFailed!('refused', token);
  });
  act(() => window.addErrorMessage!('Node unavailable', id));
  const expected = outcome === 'accept' ? [] : ['outgoing'];
  expect(result.current.controller.messageQueue.map(row => row.content)).toEqual(expected);
  expect(result.current.messages.loading).toBe(false);
  expect(sentTurns()).toHaveLength(1);
});

it.each(['claude', 'codex'] as const)('queues the next %s input before loading re-renders', provider => {
  const { result } = renderSessionController(provider);
  const submit = result.current.controller.handleSubmit;
  act(() => {
    submit('one', [image], { draftContent: 'one draft' });
    submit('two');
  });
  const firstId = lastRequest('send_message_with_attachments').clientMessageId;
  expect(sentTurns()).toHaveLength(1);
  expect(window.__pendingStreamClientMessageId).toBe(firstId);
  expect(result.current.controller.messageQueue.map(item => item.content)).toEqual(['two']);

  act(() => window.addErrorMessage!('Node unavailable', firstId));
  expect(result.current.messages.loading).toBe(false);
  expect(result.current.controller.queueRecovery.paused).toBe(true);
  expect(result.current.controller.messageQueue).toMatchObject([
    { content: 'one', draftContent: 'one draft', attachments: [image] }, { content: 'two' },
  ]);
  expect(sentTurns()).toHaveLength(1);

  act(() => result.current.controller.queueRecovery.resume());
  expect(lastRequest('send_message_with_attachments').clientMessageId).not.toBe(firstId);
  expect(sentTurns()).toHaveLength(2);
  act(() => window.onStreamStart!('', '', '', '42'));
  act(() => window.onStreamEnd!('12', '42'));
  expect(lastRequest('send_message').text).toBe('two');
  expect(sentTurns()).toHaveLength(3);
});

it.each([
  ['claude', 'loading', 10], ['codex', 'loading', 8001], ['codex', 'end', 10], ['codex', 'end', 8001],
] as const)('restores the %s preflight after a failed switch and an old %s at %i ms', (provider, signal, lag) => {
  const { result } = renderSessionController(provider);
  act(() => result.current.controller.handleSubmit('one', [image]));
  const firstId = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => result.current.controller.handleSubmit('two'));
  act(() => result.current.controller.loadHistorySession('next', provider));
  const token = lastRequest('load_session').transitionToken;
  act(() => {
    window.__pendingStreamStartAt = Date.now() - lag;
    if (signal === 'loading') window.showLoading!('false', '41');
    else window.onStreamEnd!('11', '41');
  });
  act(() => window.sessionTransitionFailed!('refused', token));
  act(() => window.addErrorMessage!('Node unavailable', firstId));
  expect(sentTurns()).toHaveLength(1);
  expect(result.current.messages.loading).toBe(false);
  expect(result.current.controller.queueRecovery.paused).toBe(true);
  expect(result.current.controller.messageQueue).toMatchObject([
    { content: 'one', attachments: [image] }, { content: 'two' },
  ]);
  act(() => { vi.advanceTimersByTime(8001); });
  expect(window.sendToJava).not.toHaveBeenCalledWith('sync_loading_state:');
});

it.each(['claude', 'codex'] as const)('drains same-batch %s input once the first turn finishes', provider => {
  const { result } = renderSessionController(provider);
  act(() => {
    result.current.controller.handleSubmit('one', [image]);
    result.current.controller.handleSubmit('two');
  });
  expect(sentTurns()).toHaveLength(1);
  act(() => {
    window.onStreamStart!('', '', '', '42');
    window.onStreamEnd!('12', '42');
  });
  expect(sentTurns()).toHaveLength(2);
  expect(lastRequest('send_message').text).toBe('two');
  expect(result.current.controller.messageQueue).toEqual([]);
  expect(result.current.controller.queueRecovery.paused).toBe(false);
});

it.each(['loading', 'end'])('keeps a failed send across a refused swap and late unnumbered %s', signal => {
  const { result } = renderSessionController('codex');
  act(() => result.current.controller.handleSubmit('first'));
  const id = lastRequest('send_message').clientMessageId;
  act(() => result.current.controller.handleSubmit('second'));
  act(() => result.current.controller.loadHistorySession('next', 'codex'));
  const token = lastRequest('load_session').transitionToken;
  act(() => {
    if (signal === 'loading') window.showLoading!(false);
    else window.onStreamEnd!();
  });
  act(() => window.sessionTransitionFailed!('refused', token));
  act(() => window.addErrorMessage!('Node unavailable', id));
  expect(sentTurns()).toHaveLength(1);
  expect(result.current.controller.messageQueue.map(item => item.content)).toEqual(['first', 'second']);
});

it('prevents replacing a page that owns a preflight submission', () => {
  const { result } = renderSessionController('claude');
  act(() => result.current.controller.handleSubmit('pending', [image]));
  expect(result.current.messages.loading).toBe(true);
  const id = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => window.onSendPreflightResult!('old-id', 'accepted'));
  expect(captureRecoveryAttachments()).toBeNull();
  act(() => window.onSendPreflightResult!(id, 'accepted'));
  expect(captureRecoveryAttachments()).toEqual([]);
});

it.each(['grok', 'omp', 'gemini', 'claude', 'codex'])('keeps %s preflight through an old error snapshot', provider => {
  const { result } = renderSessionController(provider);
  act(() => result.current.controller.handleSubmit('current', [image]));
  const id = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => window.updateMessages!(JSON.stringify([
    { type: 'user', content: 'old conversation' },
    { type: 'error', content: 'old error', clientMessageId: 'old-id' },
  ]), 10));
  act(() => window.addErrorMessage!('Node unavailable', id));
  expect(result.current.controller.messageQueue).toMatchObject([{ content: 'current', attachments: [image] }]);
});

it('keeps a stopped submission paused and ignores late acknowledgements', () => {
  const { result } = renderSessionController('codex');
  act(() => result.current.controller.handleSubmit('cancelled', [image]));
  const id = lastRequest('send_message_with_attachments').clientMessageId;
  act(() => result.current.controller.handleSubmit('next'));
  act(() => {
    vi.advanceTimersByTime(9000);
    window.showLoading!(false);
    window.onSendPreflightResult!(id, 'cancelled');
    window.onSendPreflightResult!(id, 'accepted');
  });
  expect(result.current.messages.loading).toBe(false);
  expect(sentTurns()).toHaveLength(1);
  expect(result.current.controller.queueRecovery.paused).toBe(true);
  expect(result.current.controller.messageQueue).toMatchObject([
    { content: 'cancelled', attachments: [image] }, { content: 'next' },
  ]);
});
