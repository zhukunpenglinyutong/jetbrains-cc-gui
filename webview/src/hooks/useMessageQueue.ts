import { useState, useCallback, useEffect, useRef } from 'react';
import type { Attachment } from '../components/ChatInputBox/types';
import { restoreQuotes, snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { useQueueRecovery } from './useQueueRecovery';
import type { QueueRecoveryScope } from './useQueueRecovery';
import type { QueueBackup } from './queueRecoveryBridge';
import { makeQuoteToken, registerQuote } from '../components/ChatInputBox/utils/quoteRegistry';
import type { QueueMessageMetadata } from '../components/ChatInputBox/types';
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
  fileReferences?: Record<string, string>;
  dispatching?: boolean;
  queuedAt: number;
}

/** A refusal leaves ownership with the queue; only accepted work can be removed. */
export type MessageDispatchResult = 'started' | 'handled' | 'blocked';

export interface UseMessageQueueOptions {
  /** Whether AI is currently processing */
  isLoading: boolean;
  /** Synchronous handoff: started a turn, handled locally, or refused the message. */
  onExecute: (content: string, attachments?: Attachment[], fileReferences?: QueuedMessage['fileReferences']) => MessageDispatchResult;
  /** Changes only when a condition that refused dispatch can have changed. */
  retryKey?: unknown;
  recoveryScope?: QueueRecoveryScope;
}

export interface UseMessageQueueReturn {
  /** Current queue */
  queue: QueuedMessage[];
  /** Add message to queue; returns the new item's id */
  enqueue: (content: string, attachments?: Attachment[], metadata?: QueueMessageMetadata) => string;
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
  /** Whether queue has items */
  hasQueuedMessages: boolean;
  shouldEnqueue: () => boolean;
  recovery: {
    status: string; candidates: QueueBackup[]; paused: boolean; busy: boolean;
    restore: (owner?: string, itemId?: string) => void;
    discard: (owner?: string, itemId?: string) => void;
    resume: () => void; retry: () => void;
  };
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
  recoveryScope,
}: UseMessageQueueOptions): UseMessageQueueReturn {
  const backend = useQueueRecovery(recoveryScope);
  const [backupPaused, setBackupPaused] = useState(false);
  const restoredIdsRef = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const restoringRef = useRef(false);
  const dispatchingRef = useRef(false);
  const mutationVersionRef = useRef(0);
  const [dirty, setDirty] = useState(false);
  const unresolvedRestoreRef = useRef<QueuedMessage[] | null>(null);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const paused = queue.length > 0 && (backupPaused || restoredIdsRef.current.size > 0);
  const latest = useRef({ isLoading, onExecute, paused, backend });
  latest.current = { isLoading, onExecute, paused, backend };
  // Timestamp of the last dispatch. The drain effect re-runs synchronously after
  // its own dequeue (queue state change) while `isLoading` is still false — the
  // execute path flips it only in the next render. Without a gate the effect
  // drained the whole queue in one idle period, overlapping multiple sends on
  // the same Codex thread (writer-lock conflict).
  const dispatchedAtRef = useRef<number | null>(null);
  const refusedRef = useRef<{ id: string; retryKey: unknown } | null>(null);
  // The live queue. Every mutation moves it first and then publishes it to
  // state, so a removal can report what it took out and the idle dispatch
  // never sends a message an edit already took, even when either lands
  // between a render and its effects.
  const queueRef = useRef<QueuedMessage[]>(queue);

  useEffect(() => {
    restoringRef.current = false;
    unresolvedRestoreRef.current = null;
    dispatchingRef.current = false;
    dispatchedAtRef.current = null;
    refusedRef.current = null;
    setBusy(false);
  }, [backend.token]);

  const save = useCallback((items: QueuedMessage[]) => {
    const current = latest.current.backend;
    if (!current.enabled || !current.ready || restoringRef.current || dispatchingRef.current) return;
    void current.request('write', items).catch(() => {
      if (latest.current.backend.token === current.token && queueRef.current.length) setBackupPaused(true);
    });
  }, []);

  const commitQueue = useCallback((next: QueuedMessage[], persist = true) => {
    mutationVersionRef.current++;
    if (persist) setDirty(true);
    queueRef.current = next;
    if (restoredIdsRef.current.size > 0) {
      const retained = new Set(next.map(item => item.id));
      for (const id of restoredIdsRef.current) {
        if (!retained.has(id)) restoredIdsRef.current.delete(id);
      }
    }
    if (!next.length) setBackupPaused(false);
    setQueue(next);
    if (persist) save(next);
  }, [save]);

  // Generate unique ID
  const generateId = useCallback(() => {
    return `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }, []);

  // Add message to queue
  const enqueue = useCallback((content: string, attachments?: Attachment[], metadata?: QueueMessageMetadata) => {
    const quotes = metadata?.quotes ?? snapshotQuotes(content);
    const newItem: QueuedMessage = {
      id: generateId(),
      content,
      attachments,
      ...(quotes ? { quotes } : {}),
      ...(metadata?.fileReferences ? { fileReferences: metadata.fileReferences } : {}),
      queuedAt: Date.now(),
    };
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
    restoredIdsRef.current.clear();
    setBackupPaused(false);
    commitQueue(keep ? queueRef.current.filter(keep) : [], false);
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

  useEffect(() => {
    if (backend.generation && queueRef.current.length) save(queueRef.current);
  }, [backend.generation, save]);

  const recover = useCallback(async (action: 'restore' | 'retryItem' | 'discard' | 'list', owner?: string, itemId?: string) => {
    if (owner === '' && itemId) {
      if (action !== 'discard') restoredIdsRef.current.add(itemId);
      commitQueue(action === 'discard' ? queueRef.current.filter(item => item.id !== itemId)
        : queueRef.current.map(item => item.id === itemId ? { ...item, dispatching: false } : item));
      return;
    }
    if ((restoringRef.current && action !== 'list') || dispatchingRef.current) return;
    const current = latest.current.backend;
    const owners = owner ? [owner] : current.candidates.map(candidate => candidate.owner);
    const before = unresolvedRestoreRef.current ?? queueRef.current;
    unresolvedRestoreRef.current = before;
    restoringRef.current = true;
    setBusy(true);
    try {
      const reply = await current.request(action, queueRef.current, owners, itemId);
      if (latest.current.backend.token !== current.token) return;
      if (action !== 'discard') {
        const previousIds = new Set(before.map(item => item.id));
        const liveIds = new Set(queueRef.current.map(item => item.id));
        const restored = (reply.items ?? []).filter(item => !previousIds.has(item.id) && !liveIds.has(item.id));
        for (const item of restored) {
          restoredIdsRef.current.add(item.id);
          // Re-key restored quote tokens so they cannot overwrite the open draft's registry.
          if (item.quotes) {
            const quotes: Record<string, string> = {};
            for (const [id, text] of Object.entries(item.quotes)) {
              const nextId = registerQuote(text);
              item.content = item.content.split(makeQuoteToken(id)).join(makeQuoteToken(nextId));
              quotes[nextId] = text;
            }
            item.quotes = quotes;
          }
        }
        commitQueue([...queueRef.current, ...restored], false);
      }
      unresolvedRestoreRef.current = null;
      restoringRef.current = false;
      save(queueRef.current);
    } catch {
      if (latest.current.backend.token === current.token) setBackupPaused(true);
    } finally {
      if (latest.current.backend.token === current.token) setBusy(false);
    }
  }, [commitQueue, save]);

  // Keep the original synchronous drain for callers that do not enable durable recovery.
  useEffect(() => {
    if (isLoading) {
      dispatchedAtRef.current = null;
      refusedRef.current = null;
      return;
    }
    const [nextMessage] = queueRef.current;
    if (!nextMessage || nextMessage.dispatching || paused || restoringRef.current || dispatchingRef.current || dispatchedAtRef.current !== null) return;
    if (refusedRef.current?.id === nextMessage.id && Object.is(refusedRef.current.retryKey, retryKey)) return;
    const execute = () => {
      restoreQuotes(nextMessage.quotes);
      const result = latest.current.onExecute(nextMessage.content, nextMessage.attachments, nextMessage.fileReferences ?? {});
      if (result !== 'started' && result !== 'handled') {
        refusedRef.current = { id: nextMessage.id, retryKey };
        return false;
      }
      refusedRef.current = null;
      if (result === 'started') dispatchedAtRef.current = Date.now();
      commitQueue(queueRef.current.filter(item => item.id !== nextMessage.id), !backend.enabled);
      return true;
    };
    if (!backend.enabled) { execute(); return; }
    if (!backend.ready || backend.status === 'error') return;
    const binding = latest.current.backend;
    dispatchingRef.current = true;
    void (async () => {
      let outcomeKnown = true;
      try {
        await binding.request('write', queueRef.current.map(item => item.id === nextMessage.id ? { ...item, dispatching: true } : item));
        // Editing, switching, pausing, or a newly started turn can overtake disk I/O.
        if (!latest.current.backend.ready || latest.current.backend.token !== binding.token || latest.current.isLoading || latest.current.paused
            || restoringRef.current
            || queueRef.current[0]?.id !== nextMessage.id) return;
        outcomeKnown = false;
        execute();
        outcomeKnown = true;
      } catch {
        if (!outcomeKnown && latest.current.backend.token === binding.token) {
          commitQueue(queueRef.current.map(item => item.id === nextMessage.id ? { ...item, dispatching: true } : item), false);
        }
        if (latest.current.backend.token === binding.token && queueRef.current.length) setBackupPaused(true);
      } finally {
        if (latest.current.backend.token !== binding.token) return;
        try {
          if (outcomeKnown) {
            let savedVersion: number;
            do {
              savedVersion = mutationVersionRef.current;
              await binding.request('write', queueRef.current);
            } while (latest.current.backend.token === binding.token && savedVersion !== mutationVersionRef.current);
            setDirty(false);
          }
        } catch {
          if (latest.current.backend.token === binding.token && queueRef.current.length) setBackupPaused(true);
        }
        if (latest.current.backend.token !== binding.token) return;
        dispatchingRef.current = false;
        // Local commands may complete without a loading cycle.
        setQueue([...queueRef.current]);
      }
    })();
  }, [isLoading, queue, paused, onExecute, commitQueue, retryKey, backend.enabled, backend.ready, backend.status, backend.generation]);

  return {
    queue,
    enqueue,
    dequeue,
    dequeueForEdit,
    peekQueuedMessage,
    clearQueue,
    reorder,
    hasQueuedMessages: queue.length > 0,
    shouldEnqueue: () => queueRef.current.length > 0 || dispatchingRef.current || restoringRef.current,
    recovery: { status: recoveryScope?.sessionId || backend.status === 'error'
      ? (dirty && backend.status === 'saved' && dispatchingRef.current ? 'saving' : backend.status) : 'unbound',
      candidates: backend.candidates, paused, busy,
      restore: (owner, itemId) => { void recover(itemId ? 'retryItem' : 'restore', owner, itemId); },
      discard: (owner, itemId) => { void recover('discard', owner, itemId); },
      resume: () => {
        refusedRef.current = null;
        restoredIdsRef.current.clear();
        setBackupPaused(false);
        setQueue([...queueRef.current]);
      },
      retry: () => {
        if (unresolvedRestoreRef.current) { void recover('list'); return; }
        if (!backend.ready) backend.retry();
        else save(queueRef.current);
      },
    },
  };
}
