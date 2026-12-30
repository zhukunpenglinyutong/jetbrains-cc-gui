import { useCallback } from 'react';
import type { LiveQueue } from './queueDispatch';
import { requeuedCopy, withoutStatus } from './queueRows';
import type { QueuedMessage, QueuedMessageStatus } from './useMessageQueue';

function retryable(item: QueuedMessage) {
  return item.status === 'steered-failed'
    || item.status === 'steered-unconfirmed'
    || (item.status === 'steering' && item.dispatching === true);
}

function useSteerReceipts(
  { queueRef, latest, commitQueue }: LiveQueue,
  update: (id: string, transform: (item: QueuedMessage) => QueuedMessage) => void,
) {
  /**
   * Change one row's status in place, leaving the rest of the queue untouched.
   *
   * `reason` records why a steer attempt ended the way it did; a status
   * without a reason clears the previous one.
   */
  const setStatus = useCallback((id: string, status: QueuedMessageStatus, reason?: string, attemptId?: string) => {
    update(id, item => {
      const updated = { ...item, status };
      if (attemptId) updated.steerAttemptId = attemptId;
      if (reason) updated.steerReason = reason;
      else delete updated.steerReason;
      return updated;
    });
  }, [update]);

  /**
   * A steer was injected into the live turn; the row waits for a receipt.
   *
   * The previous attempt's reason is dropped: the row is in flight again, so
   * the old outcome no longer describes it.
   */
  const markSteering = useCallback((id: string, attemptId?: string) => {
    const current = latest.current.backend;
    if (current.ready && queueRef.current.some(item => item.id === id)) {
      void current.request('markDispatch', undefined, undefined, id).catch(() => {});
    }
    setStatus(id, 'steering', undefined, attemptId);
  }, [queueRef, latest, setStatus]);

  /**
   * Sent but not confirmed: the TTL or the turn-end backstop settled it.
   *
   * The CLI may still be holding the message, so this is deliberately NOT the
   * confirmed `steered` state: claiming an insertion nobody confirmed would
   * be a false terminal marker. The row stays visible, never auto-sends and
   * says so.
   */
  const markSteeredUnconfirmed = useCallback(
    (id: string) => setStatus(id, 'steered-unconfirmed'),
    [setStatus],
  );

  /**
   * Authoritatively not delivered: visible, never auto-sends, user may requeue.
   *
   * The reason travels with the row so the row can name it.
   */
  const markSteeredFailed = useCallback((id: string, reason?: string) => {
    setStatus(id, 'steered-failed', reason);
  }, [setStatus]);

  /**
   * Restore a missing row directly into its explicit-retry state. Splitting
   * this into restore + markSteeredFailed exposes a queued row between two
   * commits, where the idle dispatcher can send a rejected PI steer.
   */
  const restoreSteeredFailed = useCallback((item: QueuedMessage, reason?: string) => {
    if (queueRef.current.some(existing => existing.id === item.id)) {
      markSteeredFailed(item.id, reason);
      return;
    }
    const restored: QueuedMessage = { ...requeuedCopy(item), status: 'steered-failed' };
    if (reason) restored.steerReason = reason;
    commitQueue([restored, ...queueRef.current]);
  }, [queueRef, commitQueue, markSteeredFailed]);

  /**
   * Refused before injection: the row goes back to `queued` so the dispatcher
   * can send it later, and it keeps the refusal reason so the row can say why
   * the insertion never happened.
   */
  const markSteeredRejected = useCallback((id: string, reason?: string) => {
    update(id, item => {
      const restored = withoutStatus(item);
      if (reason) restored.steerReason = reason;
      return restored;
    });
  }, [update]);

  return {
    markSteering,
    markSteeredUnconfirmed,
    markSteeredFailed,
    markSteeredRejected,
    restoreSteeredFailed,
  };
}

export function useQueueSteering(live: LiveQueue) {
  const { queueRef, commitQueue } = live;
  const update = useCallback((id: string, transform: (item: QueuedMessage) => QueuedMessage) => {
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id) return item;
      const updated = transform(item);
      if (updated !== item) changed = true;
      return updated;
    });
    if (changed) commitQueue(next);
  }, [queueRef, commitQueue]);

  const receipts = useSteerReceipts(live, update);

  /** A confirmed insertion is represented only by its transcript row. */
  const removeSteeredRow = useCallback((id: string) => {
    commitQueue(queueRef.current.filter(item => item.id !== id));
  }, [queueRef, commitQueue]);

  /**
   * Turn a settled steer row back into `queued` in place. The id, quotes and
   * attachments are kept and the row is not re-enqueued (so it cannot move to
   * the tail). One call is enough: it clears the delivery status, the reason
   * and the recovery `dispatching` marker so the idle dispatcher can pick the
   * row up again immediately (orphan steer rows come back from a cold-restart
   * backup carrying `dispatching: true`, and leaving it set made the row look
   * stuck and required a second action).
   *
   * Retryable states:
   * - `steered-failed` / `steered-unconfirmed`: settled, always retryable;
   * - `steering`: only when the row was restored from a backup
   *   (`dispatching === true`). A live in-flight steer keeps its attempt
   *   (opinion R1: never requeue what the CLI may already have read), so a
   *   steering row without the recovery marker is left untouched.
   */
  const requeue = useCallback((id: string) => {
    update(id, item => retryable(item) ? requeuedCopy(item) : item);
  }, [update]);

  /**
   * Put a rejected item back as `queued`. When the row is still in the queue it
   * is cleared in place; when it is gone (the receipt outlived it, e.g. a
   * session transition cleared the queue) the copy is re-inserted at the head
   * so the message is never lost.
   */
  const restore = useCallback((item: QueuedMessage) => {
    if (queueRef.current.some(existing => existing.id === item.id)) {
      commitQueue(queueRef.current.map(existing => (
        existing.id === item.id ? withoutStatus(existing) : existing
      )));
      return;
    }
    commitQueue([withoutStatus(item), ...queueRef.current]);
  }, [queueRef, commitQueue]);

  /** Whether the row has an unsettled steer in flight. */
  const isSteering = useCallback(
    (id: string) => queueRef.current.some(item => item.id === id && item.status === 'steering'),
    [queueRef],
  );

  return {
    ...receipts,
    removeSteeredRow, requeue, restore, isSteering,
  };
}
