import { useState, useCallback, useEffect, useRef } from 'react';
import { invalidateRecoveryDraft } from '../contexts/draftStorage';
import { useRecoveryDraftGuard } from '../components/ChatInputBox/hooks/useAttachmentPersistence';
import type { Attachment, FileTagSpan, QueueMessageMetadata } from '../components/ChatInputBox/types';
import { makeQuoteToken, quoteTokenRegex, registerQuote, restoreQuotes, snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { checkPendingRows, setQueuePending } from './queueRecoveryPending';
import { selectedCodexSkillInputs } from '../components/ChatInputBox/providers/codexSkillSelection';
import { useQueueRecovery } from './useQueueRecovery';
import type { QueueRecoveryScope } from './useQueueRecovery';
import type { QueueBackup } from './queueRecoveryBridge';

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

// A recovered quote must not overwrite a token still in the open draft.
function rekeyRestoredQuotes(item: QueuedMessage): void {
  if (!item.quotes) return;
  const tokens = new Map<string, string>();
  const quotes: Record<string, string> = {};
  for (const [id, text] of Object.entries(item.quotes)) {
    const next = registerQuote(text);
    tokens.set(id, makeQuoteToken(next));
    quotes[next] = text;
  }
  // Positions refer to the editable text. Only earlier tokens affect each chip.
  const spans = item.draftFileSpans?.map(span => ({ ...span }));
  const replaceTokens = (text: string, chips: FileTagSpan[] = []) => {
    let index = 0;
    let delta = 0;
    const shiftBefore = (offset: number) => {
      while (index < chips.length && chips[index].offset < offset) chips[index++].offset += delta;
    };
    const result = text.replace(quoteTokenRegex(), (token, id: string, offset: number) => {
      shiftBefore(offset);
      const replacement = tokens.get(id) ?? token;
      delta += replacement.length - token.length;
      return replacement;
    });
    shiftBefore(text.length);
    return result;
  };
  item.content = replaceTokens(item.content, item.draftContent === undefined ? spans : undefined);
  if (item.draftContent !== undefined) item.draftContent = replaceTokens(item.draftContent, spans);
  if (spans) item.draftFileSpans = spans;
  item.quotes = quotes;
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
   * Settle a row as confirmed inserted into the live turn; it never auto-sends.
   *
   * The row stays visible so the user can see that this queued message was
   * inserted. Both Claude and Codex now mark the inserted row in the
   * transcript itself, so a confirmed fold drops the queue row instead;
   * see `removeSteeredRow`.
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
 * Copy of the item with no `status`, i.e. back to the default `queued` state.
 *
 * The previous steer outcome is dropped as well: a row that returns to the
 * queue must not keep the reason of an attempt that never happened.
 */
function withoutStatus(item: QueuedMessage): QueuedMessage {
  const next = { ...item };
  delete next.status;
  delete next.steerAttemptId;
  delete next.steerReason;
  return next;
}

/**
 * Explicit-retry copy: `queued` with the recovery `dispatching` marker cleared,
 * keeping id / attachments / quotes / position. Used by every surface that
 * retries a settled steer row (the queue row button and the recovery notice),
 * so ONE confirmation is enough — the previous two-step behaviour (restore to
 * review state, then requeue again) left orphan rows stuck.
 */
function requeuedCopy(item: QueuedMessage): QueuedMessage {
  const next = withoutStatus(item);
  delete next.dispatching;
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
  recoveryScope,
}: UseMessageQueueOptions): UseMessageQueueReturn {
  const backend = useQueueRecovery(recoveryScope);
  const restoredIdsRef = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const restoringRef = useRef(false);
  const dispatchingRef = useRef(false);
  const unresolvedRestoreRef = useRef<{ owner: string; requestedIds: Set<string>; retryId?: string } | null>(null);
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  const paused = restoredIdsRef.current.size > 0;
  const latest = useRef({ isLoading, onExecute, paused, backend, retryKey });
  latest.current = { isLoading, onExecute, paused, backend, retryKey };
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
  // A queued message belongs to this page until the host confirms its attachments and manifest.
  const queueSaved = useRef(true);
  useRecoveryDraftGuard(useCallback(() =>
    restoringRef.current || dispatchingRef.current || !queueSaved.current, []));

  useEffect(() => {
    // A rejected switch can return to an owner whose restore committed without a reply.
    restoringRef.current = unresolvedRestoreRef.current !== null;
    dispatchingRef.current = false;
    dispatchedAtRef.current = null;
    setBusy(false);
  }, [backend.token]);

  const save = useCallback((items: QueuedMessage[]) => {
    const current = latest.current.backend;
    if (!current.enabled || !current.ready || restoringRef.current || dispatchingRef.current) return;
    void current.request('write', items).then(() => {
      if (latest.current.backend.token === current.token && items === queueRef.current) queueSaved.current = true;
    }).catch(() => {});
  }, []);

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
    if (restoredIdsRef.current.size > 0) {
      const retained = new Set(next.map(item => item.id));
      for (const id of restoredIdsRef.current) {
        if (!retained.has(id)) restoredIdsRef.current.delete(id);
      }
    }
    setQueue(next);
    if (persist) save(next);
  }, [save]);

  // Generate unique ID
  const generateId = useCallback(() => {
    return `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }, []);

  // Add message to queue
  const enqueue = useCallback((content: string, attachments?: Attachment[], options?: QueueMessageMetadata | DirectRefusal, explicitRefusal?: DirectRefusal) => {
    const isRefusal = options === 'refused' || (options != null && 'retryKey' in options);
    const metadata = isRefusal ? undefined : options;
    const refusal = isRefusal ? options : explicitRefusal;
    const quotes = metadata?.quotes ?? snapshotQuotes(content);
    const newItem: QueuedMessage = {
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
    if (refusal) {
      if (refusal === 'refused') bridgeRefusals.current.add(newItem);
      directRefusals.current.set(newItem, {
        retryKey: refusal === 'refused' ? undefined : refusal.retryKey, epoch: directSendEpoch.current,
      });
    }
    commitQueue([...queueRef.current, newItem]);
    return newItem.id;
  }, [generateId, commitQueue, recoveryScope?.provider]);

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
    unresolvedRestoreRef.current = null;
    restoringRef.current = false;
    restoredIdsRef.current.clear();
    commitQueue(keep ? queueRef.current.filter(keep) : [], false);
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

  const recover = useCallback(async (action: 'restore' | 'retryItem' | 'discard' | 'list', owner?: string, itemId?: string) => {
    if (owner === '' && itemId) {
      if (action === 'retryItem') restoredIdsRef.current.add(itemId);
      commitQueue(action === 'discard' ? queueRef.current.filter(item => item.id !== itemId)
        // A live row put back through the recovery surface is an explicit retry
        // behind its confirm dialog: clear the steer outcome AND the recovery
        // marker in one step so it becomes a plain queued row immediately
        // (one Requeue, not two), keeping id / attachments / quotes / position.
        : queueRef.current.map(item => item.id === itemId ? requeuedCopy(item) : item));
      return;
    }
    if ((restoringRef.current && action !== 'list') || dispatchingRef.current) return;
    const current = latest.current.backend;
    if (!current.ready || !current.owner) return;
    const owners = owner ? [owner] : current.candidates.map(candidate => candidate.owner);
    const before = queueRef.current;
    let selection: string[] | undefined;
    if (action === 'restore' || action === 'retryItem') {
      // Another page may have revoked a pending ID since the candidates were displayed.
      const requestedIds = new Set(itemId ? [itemId] : checkPendingRows(current.candidates).flatMap(candidate =>
        candidate.items.filter(item => !item.dispatching && !item.error).map(item => item.id)));
      for (const item of before) requestedIds.delete(item.id);
      if (action === 'restore') {
        if (!requestedIds.size) return;
        selection = [...requestedIds];
      }
      unresolvedRestoreRef.current = { owner: current.owner, requestedIds, retryId: itemId };
    }
    restoringRef.current = true;
    invalidateRecoveryDraft();
    setBusy(true);
    try {
      const reply = await current.request(action, before, owners, itemId, selection);
      if (latest.current.backend.token !== current.token) return;
      if (action !== 'discard') {
        const requestedIds = unresolvedRestoreRef.current?.requestedIds;
        const liveIds = new Set(queueRef.current.map(item => item.id));
        const restored = (reply.items ?? []).filter(item => requestedIds?.has(item.id) && !liveIds.has(item.id));
        for (const item of restored) {
          restoredIdsRef.current.add(item.id);
          rekeyRestoredQuotes(item);
          // An explicit single-row retry (the recovery notice's Requeue) is a
          // confirmed decision behind its own dialog: the host row comes back
          // carrying the saved steer outcome and the `dispatching` review
          // marker, so without this the row would need a SECOND requeue click
          // in the live queue before it can be dispatched. Strip the outcome,
          // the reason and the marker here so ONE retry returns a plain queued
          // row — attachments, quotes, ids and the append position are kept.
          // A bulk restore keeps the review state untouched.
          if (item.id === unresolvedRestoreRef.current?.retryId || (item.status === 'steering' && !item.dispatching)) {
            delete item.steerAttemptId;
            delete item.status;
            delete item.steerReason;
            delete item.dispatching;
          }
        }
        commitQueue([...queueRef.current, ...restored], false);
      }
      unresolvedRestoreRef.current = null;
      restoringRef.current = false;
      save(queueRef.current);
    } catch (error) {
      if (latest.current.backend.token !== current.token) return;
      // Only a lost merge acknowledgement needs reconciliation. A rejected
      // upload or discard never transferred ownership of any rows.
      if (action === 'list' || (error instanceof Error && error.message === 'QUEUE_RESTORE_UNCONFIRMED')) return;
      unresolvedRestoreRef.current = null;
      restoringRef.current = false;
      if (before !== queueRef.current) save(queueRef.current);
    } finally {
      if (latest.current.backend.token === current.token) setBusy(false);
    }
  }, [commitQueue, save]);

  useEffect(() => {
    if (!backend.generation || !backend.ready) return;
    if (unresolvedRestoreRef.current && unresolvedRestoreRef.current.owner === backend.owner) {
      void recover('list');
      return;
    }
    unresolvedRestoreRef.current = null;
    restoringRef.current = false;
    if (queueRef.current.length) save(queueRef.current);
  }, [backend.generation, backend.ready, backend.owner, recover, save]);

  /**
   * Change one row's status in place, leaving the rest of the queue untouched.
   *
   * `reason` records why a steer attempt ended the way it did; a status
   * without a reason clears the previous one.
   */
  const setStatus = useCallback((id: string, status: QueuedMessageStatus, reason?: string, attemptId?: string) => {
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id) return item;
      changed = true;
      const updated = { ...item, status };
      if (attemptId) updated.steerAttemptId = attemptId;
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
  const markSteering = useCallback((id: string, attemptId?: string) => {
    const current = latest.current.backend;
    if (current.ready && peekQueuedMessage(id)) {
      void current.request('markDispatch', undefined, undefined, id).catch(() => {});
    }
    setStatus(id, 'steering', undefined, attemptId);
  }, [peekQueuedMessage, setStatus]);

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
    let changed = false;
    const next = queueRef.current.map(item => {
      if (item.id !== id) return item;
      const retryable = item.status === 'steered-failed'
        || item.status === 'steered-unconfirmed'
        || (item.status === 'steering' && item.dispatching === true);
      if (!retryable) return item;
      changed = true;
      return requeuedCopy(item);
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
    if (!item || item.dispatching || (item.status !== undefined && item.status !== 'queued')) return false;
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
    if (paused || restoringRef.current || dispatchingRef.current || dispatchedAtRef.current !== null) return;
    if (backend.enabled && !backend.ready && (backend.status !== 'error' || recoveryScope?.transitioning)) return;
    const pending = queueRef.current;
    const nextMessage = pending.find(item => {
      if (item.status && item.status !== 'queued') return false;
      const refusal = directRefusals.current.get(item);
      return !refusal || (!bridgeRefusals.current.has(item)
        && refusal.epoch === directSendEpoch.current && !Object.is(refusal.retryKey, retryKey));
    });
    if (!nextMessage || nextMessage.dispatching || bridgeRefusals.current.has(nextMessage)) return;
    if (queuedRefusals.current.has(nextMessage) && Object.is(queuedRefusals.current.get(nextMessage), retryKey)) return;

    const execute = () => {
      restoreQuotes(nextMessage.quotes);
      if (backend.enabled) setQueuePending(nextMessage.id, false);
      const result = latest.current.onExecute(nextMessage.content, nextMessage.attachments, nextMessage.fileReferences ?? {},
        ...(nextMessage.skills || nextMessage.fileTags ? [nextMessage] : []));
      if (result !== 'started' && result !== 'handled') {
        if (backend.enabled) setQueuePending(nextMessage.id, true);
        if (result === 'refused') bridgeRefusals.current.add(nextMessage);
        const refusal = directRefusals.current.get(nextMessage);
        if (refusal) {
          directRefusals.current.set(nextMessage, { retryKey, epoch: refusal.epoch });
          if (!backend.enabled && pending === queueRef.current) setQueue([...pending]);
        } else {
          queuedRefusals.current.set(nextMessage, retryKey);
        }
        return;
      }
      if (result === 'started') dispatchedAtRef.current = Date.now();
      commitQueue(queueRef.current.filter(item => item !== nextMessage), !backend.enabled);
    };
    if (!backend.enabled) { execute(); return; }
    const binding = latest.current.backend;
    dispatchingRef.current = true;
    invalidateRecoveryDraft();
    void (async () => {
      if (binding.ready) await binding.request('markDispatch', undefined, undefined, nextMessage.id).catch(() => {});
      if (latest.current.backend.token !== binding.token) return;
      if (!latest.current.isLoading && !latest.current.paused && !restoringRef.current
          && pending === queueRef.current && Object.is(latest.current.retryKey, retryKey)) {
        try {
          execute();
        } catch {
          commitQueue(queueRef.current.map(item => item === nextMessage ? { ...item, dispatching: true } : item), false);
        }
      }
      if (latest.current.backend.token !== binding.token) return;
      dispatchingRef.current = false;
      // Later edits enqueue their own ordered snapshots. Do not hold up the next turn for this acknowledgement.
      save(queueRef.current);
      setQueue([...queueRef.current]);
    })();
  }, [isLoading, queue, paused, busy, onExecute, commitQueue, save, retryKey, backend.enabled, backend.ready, backend.status, backend.generation, recoveryScope?.transitioning]);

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
    shouldEnqueue: () => restoredIdsRef.current.size > 0 || dispatchingRef.current || restoringRef.current
      || queueRef.current.some(item => !directRefusals.current.has(item) && (!item.status || item.status === 'queued')),
    recovery: { status: recoveryScope?.sessionId || backend.status === 'error' ? backend.status : 'unbound',
      candidates: backend.candidates, paused, busy, writeFailed: backend.writeFailed, unconfirmed: unresolvedRestoreRef.current !== null,
      restore: (owner, itemId) => { void recover(itemId ? 'retryItem' : 'restore', owner, itemId); },
      discard: (owner, itemId) => { void recover('discard', owner, itemId); },
      resume: () => {
        restoredIdsRef.current.clear();
        setQueue([...queueRef.current]);
      },
      retry: () => {
        if (!backend.ready) backend.retry();
        else if (unresolvedRestoreRef.current) void recover('list');
        else save(queueRef.current);
      },
    },
  };
}
