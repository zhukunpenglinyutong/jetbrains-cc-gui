import { useState, useCallback, useEffect, useRef } from 'react';
import type { Attachment } from '../components/ChatInputBox/types';
import { restoreQuotes, snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import type { QuoteSnapshot } from '../components/ChatInputBox/utils/quoteRegistry';

/**
 * Delivery state of a queued row.
 * - `queued` waits for the idle dispatcher (absent means `queued`).
 * - `steering` is already injected into the live turn and waits for a receipt.
 * - `steered` was confirmed as inserted into the live turn.
 * - `steered-unconfirmed` was sent, but the CLI never confirmed the insertion.
 * - `steered-failed` was authoritatively not delivered; it never auto-sends.
 *
 * Every steered row keeps its own state: the row a user steered first never
 * hides or steals the state of a row steered after it.
 */
export type QueuedMessageStatus =
  | 'queued'
  | 'steering'
  | 'steered'
  | 'steered-unconfirmed'
  | 'steered-failed';

export interface QueuedMessage {
  id: string;
  content: string;
  attachments?: Attachment[];
  /**
   * Text behind the quote chips in `content`. The input prunes quotes it no
   * longer shows, so a queued message keeps its own copy for send and edit.
   */
  quotes?: QuoteSnapshot;
  queuedAt: number;
  /**
   * Absent means `queued`, so rows created before steering existed stay valid.
   * Only `queued` (and absent) rows are handed to the idle dispatcher.
   */
  status?: QueuedMessageStatus;
  /**
   * Why the last steer attempt on this row ended the way it did.
   *
   * Set for `steered-failed` (not delivered) and `steered-rejected` (refused
   * before injection) so the row can name the reason instead of only
   * colouring its border.
   */
  steerReason?: string;
}

/** Readiness can unblock a send. A bridge refusal needs an explicit retry. */
export type MessageDispatchResult = 'started' | 'handled' | 'blocked' | 'refused';
type DirectRefusal = { retryKey: unknown } | 'refused';

export interface UseMessageQueueOptions {
  /** Whether AI is currently processing */
  isLoading: boolean;
  /** Synchronous handoff: started a turn, handled locally, or refused the message. */
  onExecute: (content: string, attachments?: Attachment[]) => MessageDispatchResult;
  /** Changes only when a condition that refused dispatch can have changed. */
  retryKey?: unknown;
}

export interface UseMessageQueueReturn {
  /** Current queue */
  queue: QueuedMessage[];
  /** Keep the readiness key of a direct attempt that was already refused. */
  enqueue: (content: string, attachments?: Attachment[], refusal?: DirectRefusal) => string;
  /** Remove message from queue by id */
  dequeue: (id: string) => void;
  /**
   * Remove a queued message and return it so its content and attachments can be
   * restored into the input draft for editing. Messages around it keep their
   * order; an unknown id returns undefined and leaves the queue untouched.
   */
  dequeueForEdit: (id: string) => QueuedMessage | undefined;
  /** Read a queued message without removing it */
  peekQueuedMessage: (id: string) => QueuedMessage | undefined;
  /** Clear the queue, keeping only items the optional predicate accepts */
  clearQueue: (keep?: (item: QueuedMessage) => boolean) => void;
  /** Reorder the queue by an ordered list of ids (index 0 executes first) */
  reorder: (orderedIds: string[]) => void;
  /** Mark a row as injected into the live turn and waiting for a receipt */
  markSteering: (id: string) => void;
  /**
   * Settle a row as confirmed inserted into the live turn; it never auto-sends.
   *
   * The row stays visible so the user can see that this queued message was
   * inserted. A provider that shows the outcome in the transcript itself
   * (Claude) drops the row instead; see `removeSteeredRow`.
   */
  markSteered: (id: string) => void;
  /**
   * Settle a row as sent but not confirmed (TTL or turn-end backstop).
   *
   * The CLI may still hold the message, so the row must not claim it was
   * inserted. It stays visible and never auto-sends.
   */
  markSteeredUnconfirmed: (id: string) => void;
  /** Settle a row as authoritatively not delivered; it never auto-sends */
  markSteeredFailed: (id: string, reason?: string) => void;
  /**
   * Settle a row as refused before injection.
   *
   * The row goes back to the queue so it can be sent again — the CLI never took
   * it — but it keeps the refusal reason, so the row can say why instead of
   * silently looking like an untouched message.
   */
  markSteeredRejected: (id: string, reason?: string) => void;
  /**
   * Drop a settled row from the queue entirely.
   *
   * Providers that confirm an insertion in the transcript itself (Claude) do
   * not need the queue row any more: the message lives in the conversation and
   * carries its own badge there.
   */
  removeSteeredRow: (id: string) => void;
  /**
   * Turn a `steered-failed` row back into `queued` in place (same id, quotes
   * and attachments). Any other status is left untouched.
   */
  requeue: (id: string) => void;
  /**
   * Put a rejected item back as `queued`. An existing row with the same id is
   * cleared in place; a missing row is re-inserted at the head.
   */
  restore: (item: QueuedMessage) => void;
  /** Whether the row is still mid-steer (injected, no terminal receipt yet) */
  isSteering: (id: string) => boolean;
  /** Request an explicit send on the next idle cycle. False if the row is gone. */
  prioritizeForSend: (id: string) => boolean;
  /** A direct send started; earlier refused direct sends now wait for an edit instead of overtaking it later. */
  noteDirectSend: () => void;
  /** Whether queue has items */
  hasQueuedMessages: boolean;
}

/**
 * Copy of the item with no `status`, i.e. back to the default `queued` state.
 *
 * The previous steer outcome is dropped as well: a row that returns to the
 * queue must not keep the reason of an attempt that never happened.
 */
function withoutStatus(item: QueuedMessage): QueuedMessage {
  const next = { ...item };
  delete next.status;
  delete next.steerReason;
  return next;
}

/**
 * Rebuild the queue in the order of `orderedIds` (index 0 executes next).
 * Kept out of the hook so the ordering rules read on their own; the hook still
 * has to move the queue mirror with the result.
 *
 * `fixedIds` are rows that cannot be dragged (steering / steered / failed).
 * They keep the exact index they had in `queue`; `orderedIds` fills the other
 * slots in order, and anything left over (e.g. enqueued mid-drag) follows in
 * its original order. With an empty `fixedIds` this is identical to the plain
 * "ordered ids first, remainder appended" ordering.
 */
function applyQueueOrder(
  queue: QueuedMessage[],
  orderedIds: string[],
  fixedIds: Set<string> = new Set(),
): QueuedMessage[] {
  const byId = new Map(queue.map(item => [item.id, item]));
  const placed: Array<QueuedMessage | undefined> = new Array(queue.length).fill(undefined);
  const seen = new Set<string>();
  // 1. Fixed rows hold their original slot.
  queue.forEach((item, index) => {
    if (fixedIds.has(item.id)) {
      placed[index] = item;
      seen.add(item.id);
    }
  });
  const nextFreeSlot = () => placed.findIndex(item => item === undefined);
  // 2. Ordered ids fill the remaining slots, in order.
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    const slot = nextFreeSlot();
    if (slot === -1) break;
    placed[slot] = item;
    seen.add(id);
  }
  // 3. Everything else fills what is left, in its original order.
  for (const item of queue) {
    if (seen.has(item.id)) continue;
    const slot = nextFreeSlot();
    if (slot === -1) break;
    placed[slot] = item;
    seen.add(item.id);
  }
  return placed.filter((item): item is QueuedMessage => item !== undefined);
}

/**
 * Hook for managing message queue
 * Automatically executes next message when loading completes
 */
export function useMessageQueue({
  isLoading,
  onExecute,
  retryKey,
}: UseMessageQueueOptions): UseMessageQueueReturn {
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  // Timestamp of the last dispatch. The drain effect re-runs synchronously after
  // its own dequeue (queue state change) while `isLoading` is still false — the
  // execute path flips it only in the next render. Without a gate the effect
  // drained the whole queue in one idle period, overlapping multiple sends on
  // the same Codex thread (writer-lock conflict).
  const dispatchedAtRef = useRef<number | null>(null);
  // A drag can expose several refused heads within one idle period. Each
  // must wait for a readiness change or a new turn before retrying.
  const queuedRefusals = useRef(new WeakMap<QueuedMessage, unknown>());
  // A catalog refresh may change even the selected model. No readiness
  // transition confirms delivery of a request the bridge already refused.
  const bridgeRefusals = useRef(new WeakSet<QueuedMessage>());
  // Several direct submissions can be refused before the queue drains.
  // Moving or removing one must not trigger another attempt for its neighbor.
  const directRefusals = useRef(new WeakMap<QueuedMessage, { retryKey: unknown; epoch: number }>());
  // Bumped by each accepted direct send. A refusal from an older epoch was overtaken
  // by newer input, so auto-sending it later would reorder or duplicate the user's turns.
  const directSendEpoch = useRef(0);
  // The live queue. Every mutation moves it first and then publishes it to
  // state, so a removal can report what it took out and the idle dispatch
  // never sends a message an edit already took, even when either lands
  // between a render and its effects.
  const queueRef = useRef<QueuedMessage[]>(queue);

  const commitQueue = useCallback((next: QueuedMessage[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  // Generate unique ID
  const generateId = useCallback(() => {
    return `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }, []);

  // Add message to queue
  const enqueue = useCallback((content: string, attachments?: Attachment[], refusal?: DirectRefusal) => {
    const quotes = snapshotQuotes(content);
    const newItem: QueuedMessage = {
      id: generateId(),
      content,
      attachments,
      ...(quotes ? { quotes } : {}),
      queuedAt: Date.now(),
    };
    if (refusal) {
      if (refusal === 'refused') bridgeRefusals.current.add(newItem);
      directRefusals.current.set(newItem, {
        retryKey: refusal === 'refused' ? undefined : refusal.retryKey, epoch: directSendEpoch.current,
      });
    }
    commitQueue([...queueRef.current, newItem]);
    return newItem.id;
  }, [generateId, commitQueue]);

  // Remove a message for editing: the caller gets its payload back so the
  // draft can be restored in the same interaction (same semantics as dequeue
  // for the remaining items). The ref keeps repeated calls in one tick safe —
  // a state read would hand the same message out twice.
  const dequeueForEdit = useCallback((id: string): QueuedMessage | undefined => {
    const removed = queueRef.current.find(item => item.id === id);
    if (!removed) return undefined;
    commitQueue(queueRef.current.filter(item => item.id !== id));
    return removed;
  }, [commitQueue]);

  /** Read a queued message without removing it (used to vet an edit first) */
  const peekQueuedMessage = useCallback(
    (id: string): QueuedMessage | undefined => queueRef.current.find(item => item.id === id),
    [],
  );

  // Remove message from queue (the removed payload is ignored here)
  const dequeue = useCallback((id: string) => {
    dequeueForEdit(id);
  }, [dequeueForEdit]);

  // Clear entire queue
  const clearQueue = useCallback((keep?: (item: QueuedMessage) => boolean) => {
    commitQueue(keep ? queueRef.current.filter(keep) : []);
  }, [commitQueue]);

  /**
   * Reorder the queue by the given id sequence (orderedIds[0] executes next).
   * - Ids not present in the current queue are ignored.
   * - Rows that cannot be dragged (any non-queued status) keep their original
   *   index, so a hidden-in-place steer row does not jump to the tail.
   * - Items missing from orderedIds (e.g. enqueued mid-drag) are appended in
   *   their original order so no message is ever dropped.
   */
  const reorder = useCallback((orderedIds: string[]) => {
    const fixedIds = new Set(
      queueRef.current
        .filter(item => item.status !== undefined && item.status !== 'queued')
        .map(item => item.id),
    );
    commitQueue(applyQueueOrder(queueRef.current, orderedIds, fixedIds));
  }, [commitQueue]);

  /**
   * Change one row's status in place, leaving the rest of the queue untouched.
   *
   * `reason` records why a steer attempt ended the way it did; a status
   * without a reason clears the previous one.
   */
  const setStatus = useCallback((id: string, status: QueuedMessageStatus, reason?: string) => {
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id) return item;
      changed = true;
      const updated = { ...item, status };
      if (reason) updated.steerReason = reason;
      else delete updated.steerReason;
      return updated;
    });
    if (changed) commitQueue(next);
  }, [commitQueue]);

  /**
   * A steer was injected into the live turn; the row waits for a receipt.
   *
   * The previous attempt's reason is dropped: the row is in flight again, so
   * the old outcome no longer describes it.
   */
  const markSteering = useCallback((id: string) => setStatus(id, 'steering'), [setStatus]);

  /**
   * Confirmed inserted: a fold receipt settled it.
   *
   * The row stays in the queue and shows "Inserted into this turn". Dropping it
   * silently left the user with no terminal marker for that message: the
   * queue shrank and nothing said what happened to it. The steer layer keeps
   * its own backup for a late authoritative `undelivered`, which can re-insert
   * the row if delivery turns out to have failed after all.
   */
  const markSteered = useCallback((id: string) => setStatus(id, 'steered'), [setStatus]);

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
   * Refused before injection: the row goes back to `queued` so the dispatcher
   * can send it later, and it keeps the refusal reason so the row can say why
   * the insertion never happened.
   */
  const markSteeredRejected = useCallback((id: string, reason?: string) => {
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id) return item;
      changed = true;
      const restored = withoutStatus(item);
      if (reason) restored.steerReason = reason;
      else delete restored.steerReason;
      return restored;
    });
    if (changed) commitQueue(next);
  }, [commitQueue]);

  /**
   * Drop a settled row from the queue entirely.
   *
   * This is the settled-row counterpart of `markSteered`: the message is
   * already in the conversation, so the queue has nothing left to show.
   */
  const removeSteeredRow = useCallback((id: string) => {
    commitQueue(queueRef.current.filter(item => item.id !== id));
  }, [commitQueue]);

  /**
   * Turn a `steered-failed` row back into `queued` in place. The id, quotes and
   * attachments are kept and the row is not re-enqueued (so it cannot move to
   * the tail). Rows in any other status are ignored.
   */
  const requeue = useCallback((id: string) => {
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id || item.status !== 'steered-failed') return item;
      changed = true;
      const cleared = withoutStatus(item);
      delete cleared.steerReason;
      return cleared;
    });
    if (changed) commitQueue(next);
  }, [commitQueue]);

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
  }, [commitQueue]);

  /** Whether the row has an unsettled steer in flight. */
  const isSteering = useCallback(
    (id: string) => queueRef.current.some(item => item.id === id && item.status === 'steering'),
    [],
  );

  const prioritizeForSend = useCallback((id: string) => {
    const item = peekQueuedMessage(id);
    // A steering or settled row is no longer a pending send.
    if (!item || (item.status !== undefined && item.status !== 'queued')) return false;
    // A click explicitly retries this row, even if readiness hasn't changed.
    // Leave dispatch and removal to the same single-flight drain as usual.
    bridgeRefusals.current.delete(item);
    directRefusals.current.delete(item);
    queuedRefusals.current.delete(item);
    reorder([id]);
    return true;
  }, [peekQueuedMessage, reorder]);

  // Read the live queue so an edit between render and effects cannot be sent.
  // Ownership transfers only after synchronous acceptance. Refused items keep
  // their ID, attachments, quotes and position until a permitted retry.
  // Accepted model turns retain the single-flight gate until loading cycles;
  // locally handled commands can drain without waiting for a nonexistent turn.
  useEffect(() => {
    if (isLoading) {
      dispatchedAtRef.current = null;
      queuedRefusals.current = new WeakMap();
      return;
    }
    if (dispatchedAtRef.current !== null) return;
    const pending = queueRef.current;
    for (const item of pending) {
      // `steering` is in the live turn; `steered` / `steered-failed` are settled.
      if (item.status !== undefined && item.status !== 'queued') continue;
      // A refused direct send stays editable without blocking later work.
      // A normal queued send holds its place at the head of the queue.
      const refusal = directRefusals.current.get(item);
      const direct = refusal !== undefined;
      if (bridgeRefusals.current.has(item)) {
        if (direct) continue;
        return;
      }
      if (refusal && (refusal.epoch !== directSendEpoch.current || Object.is(refusal.retryKey, retryKey))) continue;
      if (queuedRefusals.current.has(item) && Object.is(queuedRefusals.current.get(item), retryKey)) return;

      restoreQuotes(item.quotes);
      const result = onExecute(item.content, item.attachments);
      if (result !== 'started' && result !== 'handled') {
        if (result === 'refused') bridgeRefusals.current.add(item);
        if (!direct) {
          queuedRefusals.current.set(item, retryKey);
          return;
        }
        directRefusals.current.set(item, { retryKey, epoch: refusal.epoch });
        // A retry can edit or clear the queue. Its commit schedules a fresh scan.
        if (pending !== queueRef.current) return;
        continue;
      }
      if (result === 'started') dispatchedAtRef.current = Date.now();
      // Remove only the accepted item, preserving changes made by the callback.
      commitQueue(queueRef.current.filter(queued => queued !== item));
      return;
    }
  }, [isLoading, queue, onExecute, commitQueue, retryKey]);

  const noteDirectSend = useCallback(() => { directSendEpoch.current += 1; }, []);

  return {
    queue,
    enqueue,
    dequeue,
    dequeueForEdit,
    peekQueuedMessage,
    clearQueue,
    reorder,
    markSteering,
    markSteered,
    markSteeredUnconfirmed,
    markSteeredFailed,
    markSteeredRejected,
    removeSteeredRow,
    requeue,
    restore,
    isSteering,
    prioritizeForSend,
    noteDirectSend,
    hasQueuedMessages: queue.length > 0,
  };
}
