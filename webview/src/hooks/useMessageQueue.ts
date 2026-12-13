import { useState, useCallback, useEffect, useRef } from 'react';
import type { Attachment } from '../components/ChatInputBox/types';
import { restoreQuotes, snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import type { QuoteSnapshot } from '../components/ChatInputBox/utils/quoteRegistry';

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
  /** Request an explicit send on the next idle cycle. False if the row is gone. */
  prioritizeForSend: (id: string) => boolean;
  /** A direct send started; earlier refused direct sends now wait for an edit instead of overtaking it later. */
  noteDirectSend: () => void;
  /** Whether queue has items */
  hasQueuedMessages: boolean;
}

/**
 * Rebuild the queue in the order of `orderedIds` (index 0 executes next).
 * Kept out of the hook so the ordering rules read on their own; the hook still
 * has to move the queue mirror with the result.
 */
function applyQueueOrder(queue: QueuedMessage[], orderedIds: string[]): QueuedMessage[] {
  const byId = new Map(queue.map(item => [item.id, item]));
  const seen = new Set<string>();
  const ordered: QueuedMessage[] = [];
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      ordered.push(item);
      seen.add(id);
    }
  }
  const remaining = queue.filter(item => !seen.has(item.id));
  return [...ordered, ...remaining];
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
   * - Items missing from orderedIds (e.g. enqueued mid-drag) are appended in
   *   their original order so no message is ever dropped.
   */
  const reorder = useCallback((orderedIds: string[]) => {
    commitQueue(applyQueueOrder(queueRef.current, orderedIds));
  }, [commitQueue]);

  const prioritizeForSend = useCallback((id: string) => {
    const item = peekQueuedMessage(id);
    if (!item) return false;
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
    prioritizeForSend,
    noteDirectSend,
    hasQueuedMessages: queue.length > 0,
  };
}
