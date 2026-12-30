import { useCallback, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { sendBridgeEvent } from '../../utils/bridge';
import { getTranscriptIdentity } from '../../utils/sessionTransitionState';
import type { UseMessageSenderOptions } from '../useMessageSender';
import { createMessageRequestId, notifyBridgeUnavailable } from './bridge';

/** A bridge handoff can still be rejected before the native review callback takes over. */
export function useCodexReview({
  currentProvider, currentSessionId: threadId = null, currentSessionIdRef, addToast, t,
}: Pick<UseMessageSenderOptions, 'currentProvider' | 'currentSessionId' | 'currentSessionIdRef' | 'addToast' | 't'>) {
  const pending = useRef(new Map<string, string>());
  const forgetReviews = useCallback(() => pending.current.clear(), []);
  const reportFailure = useEffectEvent((reason: unknown) => {
    const label = t('chat.codexReviewFailed');
    addToast(typeof reason === 'string' && reason ? `${label}: ${reason}` : label, 'error');
  });

  useLayoutEffect(() => {
    if (currentProvider !== 'codex') return;
    const onResponse = (event: Event) => {
      if (!pending.current.size) return;
      let detail: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof detail === 'string') {
        try { detail = JSON.parse(detail); } catch { return; }
      }
      if (!detail || typeof detail !== 'object') return;
      const reply = detail as Record<string, unknown>;
      if (reply.requestType !== 'codex_review' || typeof reply.requestId !== 'string'
          || (reply.threadId ?? null) !== threadId) return;
      const transcript = pending.current.get(reply.requestId);
      pending.current.delete(reply.requestId);
      // A session callback and an old refusal can arrive in the same React batch.
      if (currentSessionIdRef && currentSessionIdRef.current !== threadId) return;
      if (transcript !== getTranscriptIdentity() || reply.errorReported === true
          || reply.outcome === 'cancelled' || reply.outcome === 'interrupted') return;
      if (reply.error || reply.success === false || reply.outcome === 'failed') reportFailure(reply.error);
    };
    window.addEventListener('codex-interaction-response', onResponse);
    return () => {
      window.removeEventListener('codex-interaction-response', onResponse);
      forgetReviews();
    };
  }, [currentProvider, threadId, currentSessionIdRef, forgetReviews]);

  const startReview = useCallback(() => {
    const requestId = `review-${createMessageRequestId()}`;
    // A synchronous refusal can arrive inside sendBridgeEvent.
    pending.current.set(requestId, getTranscriptIdentity());
    if (sendBridgeEvent('codex_review', JSON.stringify({ requestId, threadId }))) return 'started';
    pending.current.delete(requestId);
    notifyBridgeUnavailable({ addToast, t });
    return 'refused';
  }, [threadId, addToast, t]);

  return { startReview, forgetReviews };
}
