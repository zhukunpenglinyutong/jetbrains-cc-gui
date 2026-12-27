import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { hasPendingSendPreflight, restoreOnPreflightRejection } from '../utils/streamLifecycle';
import { invalidateRecoveryDraft } from '../contexts/draftStorage';
import { useRecoveryDraftGuard } from '../components/ChatInputBox/hooks/useAttachmentPersistence';
import type { Attachment, QueueMessageMetadata } from '../components/ChatInputBox/types';
import { snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { setQueuePending } from './queueRecoveryPending';
import { dispatchNextMessage, type DispatchState } from './queueDispatch';
import { applyQueueOrder } from './queueRows';
import { useQueueRestoration, type RestoreState } from './useQueueRestoration';
import { useQueueSteering } from './useQueueSteering';
import { selectedCodexSkillInputs } from '../components/ChatInputBox/providers/codexSkillSelection';
import { useQueueRecovery } from './useQueueRecovery';
import type { QueueRecoveryScope } from './useQueueRecovery';
import type { QueueBackup } from './queueRecoveryBridge';

/**
 * Delivery state of a queued row.
 * - `queued` waits for the idle dispatcher (absent means `queued`).
 * - `steering` is already injected into the live turn and waits for a receipt.
 * - `steered` is a legacy status. A confirmed fold now removes the queue row.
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

export interface QueuedMessage extends QueueMessageMetadata {
  id: string;
  content: string;
  attachments?: Attachment[];
  dispatching?: boolean;
  steerAttemptId?: string;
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
  onExecute: (content: string, attachments?: Attachment[], fileReferences?: QueuedMessage['fileReferences'], metadata?: QueueMessageMetadata) => MessageDispatchResult;
  /** Changes only when a condition that refused dispatch can have changed. */
  retryKey?: unknown;
  recoveryScope?: QueueRecoveryScope;
}

export interface UseMessageQueueReturn {
  /** Current queue */
  queue: QueuedMessage[];
  /** Add a message and retain the outcome of an earlier direct attempt, if any. */
  enqueue: (content: string, attachments?: Attachment[], options?: QueueMessageMetadata | DirectRefusal, explicitRefusal?: DirectRefusal) => string;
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
  markSteering: (id: string, attemptId?: string) => void;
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
  /** A confirmed insertion is represented only by its transcript row. */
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
  noteDirectSend: (content?: string, attachments?: Attachment[], metadata?: QueueMessageMetadata) => void;
  /** Whether queue has items */
  hasQueuedMessages: boolean;
  shouldEnqueue: () => boolean;
  recovery: {
    status: string; candidates: QueueBackup[]; paused: boolean; busy: boolean;
    unconfirmed?: boolean; writeFailed?: boolean;
    restore: (owner?: string, itemId?: string) => void;
    discard: (owner?: string, itemId?: string) => void;
    resume: () => void; retry: () => void;
  };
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
  const state = useRef<DispatchState & RestoreState>({
    restoredIds: new Set(),
    unresolvedRestore: null,
    restoring: false,
    dispatching: false,
    dispatchedAt: null,
    queuedRefusals: new WeakMap(),
    bridgeRefusals: new WeakSet(),
    directRefusals: new WeakMap(),
    directSendEpoch: 0,
  }).current;
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const paused = state.restoredIds.size > 0;
  const latest = useRef({ isLoading, onExecute, paused, backend, retryKey });
  latest.current = { isLoading, onExecute, paused, backend, retryKey };
  // The live queue. Every mutation moves it first and then publishes it to
  // state, so a removal can report what it took out and the idle dispatch
  // never sends a message an edit already took, even when either lands
  // between a render and its effects.
  const queueRef = useRef<QueuedMessage[]>(queue);
  // A queued message belongs to this page until the host confirms its attachments and manifest.
  const queueSaved = useRef(true);
  useRecoveryDraftGuard(useCallback(() =>
    state.restoring || state.dispatching || !queueSaved.current, [state]));

  const save = useCallback((items: QueuedMessage[]) => {
    const current = latest.current.backend;
    if (!current.enabled || !current.ready || state.restoring || state.dispatching) return;
    void current.request('write', items).then(() => {
      if (latest.current.backend.token === current.token && items === queueRef.current) queueSaved.current = true;
    }).catch(() => {});
  }, [state]);

  const commitQueue = useCallback((next: QueuedMessage[], persist = true) => {
    invalidateRecoveryDraft();
    if (latest.current.backend.enabled) {
      // Update eligibility synchronously. A delayed backup must never authorize a sent row again.
      const previous = new Set(queueRef.current);
      for (const item of next) {
        if (!previous.has(item)) {
          setQueuePending(item.id, !item.dispatching && (!item.status || item.status === 'queued'));
        }
      }
    }
    queueRef.current = next;
    queueSaved.current = next.length === 0;
    if (state.restoredIds.size > 0) {
      const retained = new Set(next.map(item => item.id));
      for (const id of state.restoredIds) {
        if (!retained.has(id)) state.restoredIds.delete(id);
      }
    }
    setQueue(next);
    if (persist) save(next);
  }, [save, state]);

  // Generate unique ID
  const generateId = useCallback(() => {
    return `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }, []);

  const makeItem = useCallback((content: string, attachments?: Attachment[], metadata?: QueueMessageMetadata): QueuedMessage => {
    const quotes = metadata?.quotes ?? snapshotQuotes(content);
    return {
      id: generateId(),
      content,
      attachments,
      ...(quotes ? { quotes } : {}),
      ...(metadata?.draftContent !== undefined ? {
        draftContent: metadata.draftContent,
        ...(metadata.draftFileReferences ? { draftFileReferences: { ...metadata.draftFileReferences } } : {}),
      } : {}),
      ...(metadata?.draftFileSpans ? { draftFileSpans: metadata.draftFileSpans } : {}),
      ...(metadata?.fileReferences ? { fileReferences: { ...metadata.fileReferences } } : {}),
      ...(metadata?.fileTags ? { fileTags: metadata.fileTags.map(tag => ({ ...tag })) } : {}),
      ...(metadata?.skills || (recoveryScope?.provider === 'codex' && content.includes('$')) ? {
        skills: (metadata?.skills ?? selectedCodexSkillInputs(content)).map(skill => ({ ...skill })),
      } : {}),
      queuedAt: Date.now(),
    };
  }, [generateId, recoveryScope?.provider]);

  const trackSubmission = useCallback((item: QueuedMessage) => {
    restoreOnPreflightRejection(() => {
      // The bridge refused the send before starting any work. Keep it and
      // later rows paused until the user fixes Node and explicitly resumes.
      const next = [item, ...queueRef.current.filter(row => row.id !== item.id)];
      for (const row of next) {
        if (!row.dispatching && (!row.status || row.status === 'queued')) state.restoredIds.add(row.id);
      }
      state.dispatchedAt = null;
      commitQueue(next);
    });
  }, [commitQueue, state]);

  // Add message to queue
  const enqueue = useCallback((content: string, attachments?: Attachment[], options?: QueueMessageMetadata | DirectRefusal, explicitRefusal?: DirectRefusal) => {
    const isRefusal = options === 'refused' || (options != null && 'retryKey' in options);
    const metadata = isRefusal ? undefined : options;
    const refusal = isRefusal ? options : explicitRefusal;
    const newItem = makeItem(content, attachments, metadata);
    if (refusal) {
      if (refusal === 'refused') state.bridgeRefusals.add(newItem);
      state.directRefusals.set(newItem, {
        retryKey: refusal === 'refused' ? undefined : refusal.retryKey, epoch: state.directSendEpoch,
      });
    }
    commitQueue([...queueRef.current, newItem]);
    return newItem.id;
  }, [makeItem, commitQueue, state]);

  // Remove a message for editing: the caller gets its payload back so the
  // draft can be restored in the same interaction (same semantics as dequeue
  // for the remaining items). The ref keeps repeated calls in one tick safe —
  // a state read would hand the same message out twice.
  const dequeueForEdit = useCallback((id: string): QueuedMessage | undefined => {
    const removed = queueRef.current.find(item => item.id === id);
    if (!removed) return undefined;
    if (latest.current.backend.enabled) setQueuePending(id, false);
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
    state.unresolvedRestore = null;
    state.restoring = false;
    state.restoredIds.clear();
    commitQueue(keep ? queueRef.current.filter(keep) : [], false);
  }, [commitQueue, state]);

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

  const live = useMemo(() => ({
    queueRef, latest, commitQueue, save, setQueue, trackSubmission,
  }), [commitQueue, save, trackSubmission]);
  const recovery = useQueueRestoration(live, state, recoveryScope?.sessionId);
  const steering = useQueueSteering(live);

  const prioritizeForSend = useCallback((id: string) => {
    const item = peekQueuedMessage(id);
    // A steering or settled row is no longer a pending send.
    if (!item || item.dispatching || (item.status !== undefined && item.status !== 'queued')) return false;
    // A click explicitly retries this row, even if readiness hasn't changed.
    // Leave dispatch and removal to the same single-flight drain as usual.
    state.bridgeRefusals.delete(item);
    state.directRefusals.delete(item);
    state.queuedRefusals.delete(item);
    reorder([id]);
    return true;
  }, [peekQueuedMessage, reorder, state]);

  // Read the live queue so an edit between render and effects cannot be sent.
  // Accepted model turns retain the single-flight gate until loading cycles;
  // locally handled commands can drain without waiting for a nonexistent turn.
  useEffect(() => {
    if (isLoading) {
      state.dispatchedAt = null;
      state.queuedRefusals = new WeakMap();
      return;
    }
    if (paused || state.restoring || state.dispatching || state.dispatchedAt !== null) return;
    if (backend.enabled && !backend.ready && (backend.status !== 'error' || recoveryScope?.transitioning)) return;
    dispatchNextMessage(live, state, retryKey, backend.enabled);
  }, [
    isLoading, queue, paused, recovery.busy, onExecute, live, retryKey, state,
    backend.enabled, backend.ready, backend.status, backend.generation, recoveryScope?.transitioning,
  ]);

  const noteDirectSend = useCallback<UseMessageQueueReturn['noteDirectSend']>((content, attachments, metadata) => {
    state.directSendEpoch += 1;
    if (content !== undefined) trackSubmission(makeItem(content, attachments, metadata));
  }, [state, trackSubmission, makeItem]);

  return {
    queue,
    enqueue,
    dequeue,
    dequeueForEdit,
    peekQueuedMessage,
    clearQueue,
    reorder,
    ...steering,
    prioritizeForSend,
    noteDirectSend,
    hasQueuedMessages: queue.length > 0,
    // A second submit can use the same render before loading becomes visible.
    // Do not replace the first request's rejection handler in that gap.
    shouldEnqueue: () => hasPendingSendPreflight() || state.restoredIds.size > 0 || state.dispatching || state.restoring
      || queueRef.current.some(item => !state.directRefusals.has(item) && (!item.status || item.status === 'queued')),
    recovery,
  };
}
