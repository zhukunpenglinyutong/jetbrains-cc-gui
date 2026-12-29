import { act, renderHook } from '@testing-library/react';
import { advanceTranscriptIdentity } from '../utils/sessionTransitionState';
import { useMessageSender } from './useMessageSender';
import { createOptions, getBridgePayload } from './useMessageSender.fixture';

describe('Codex /review responses', () => {
  const emit = (detail: unknown) => window.dispatchEvent(new CustomEvent('codex-interaction-response', { detail }));
  beforeEach(() => { window.sendToJava = vi.fn(); });
  afterEach(() => { delete window.sendToJava; });

  it('reports an immediate rejection in a threadless session without first announcing a review', () => {
    const options = createOptions({ currentProvider: 'codex' });
    window.sendToJava = vi.fn(line => {
      const { requestId } = JSON.parse(line.slice('codex_review:'.length));
      emit(JSON.stringify({ requestId, requestType: 'codex_review', error: 'Model changed' }));
    });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => result.current.handleSubmit('/review'));
    expect(options.addToast).toHaveBeenCalledExactlyOnceWith('chat.codexReviewFailed: Model changed', 'error');
  });

  it('only consumes the matching reply once', () => {
    const options = createOptions({ currentProvider: 'codex', currentSessionId: 'root' });
    const { result } = renderHook(() => useMessageSender(options));
    act(() => result.current.handleSubmit('/review'));
    const reply = { ...getBridgePayload('codex_review'), requestType: 'codex_review', error: 'Supplier changed' };
    emit('bad json');
    emit({ ...reply, requestId: 'old' });
    emit({ ...reply, requestType: 'codex_compact' });
    emit({ ...reply, threadId: 'another' });
    expect(options.addToast).not.toHaveBeenCalled();
    emit(reply);
    emit(reply);
    expect(options.addToast).toHaveBeenCalledExactlyOnceWith('chat.codexReviewFailed: Supplier changed', 'error');
  });

  it.each(['cancelled', 'interrupted', 'reported', 'success', 'stop', 'clear', 'switch'])(
    'ignores late and duplicate failures after %s', reason => {
      const options = createOptions({ currentProvider: 'codex' });
      const { result, rerender } = renderHook((currentSessionId: string | null) =>
        useMessageSender({ ...options, currentSessionId }), { initialProps: reason === 'clear' ? null : 'root' });
      act(() => result.current.handleSubmit('/review'));
      const reply = { ...getBridgePayload('codex_review'), requestType: 'codex_review' };
      if (reason === 'switch') {
        rerender('another');
        rerender('root');
      } else if (reason === 'clear') act(() => advanceTranscriptIdentity());
      else if (reason === 'stop') act(() => result.current.interruptSession());
      else if (reason === 'success') emit({ ...reply, success: true });
      else emit({ ...reply, error: 'Failed', errorReported: reason === 'reported', outcome: reason });
      emit({ ...reply, error: 'Late failure' });
      expect(options.addToast).not.toHaveBeenCalled();
    },
  );
});
