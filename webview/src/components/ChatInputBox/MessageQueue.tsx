import { useCallback, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { TFunction } from 'i18next';
import type { QueuedMessage } from '../../hooks/useMessageQueue';
import { createEdgeInsertResolver, useDragSort } from '../settings/hooks/useDragSort';
import ConfirmDialog from '../ConfirmDialog';
import { useDragAutoScroll } from './hooks/useDragAutoScroll.js';
import { isSteerBlockedCommand } from '../../hooks/windowCallbacks/registerCallbacks/steerCallbacks';

export interface MessageQueueProps {
  /** Queue items */
  queue: QueuedMessage[];
  /** Remove item callback */
  onRemove: (id: string) => void;
  onSendNow?: (id: string) => void;
  /**
   * Edit item callback: the caller removes the message from the queue and
   * restores its content and attachments into the input draft. The edit action
   * is only rendered when a handler is provided.
   */
  onEdit?: (id: string) => void;
  /** Reorder callback (orderedIds[0] executes first); drag is disabled when absent */
  onReorder?: (orderedIds: string[]) => void;
  /**
   * Steer callback: inject the row into the running turn. The action only
   * renders for `queued` rows and when both the handler and `canSteer` allow it.
   */
  onSteer?: (id: string) => void;
  /** Whether the live runtime accepts steers (capability gate, design §2.1). */
  canSteer?: boolean;
  /**
   * Requeue callback for a `steered-failed` row. The click asks for
   * confirmation first: the CLI may already have executed the message.
   */
  onRequeue?: (id: string) => void;
  /** Translation function */
  t: TFunction;
}

/** Only waiting rows can be steered or dragged. */
const isQueuedRow = (item: QueuedMessage): boolean =>
  item.status === undefined || item.status === 'queued';

/**
 * Whether this row was restored from a cold-restart backup rather than steered
 * by the live page: saved steer rows always carry the recovery `dispatching`
 * marker, a live steer never does. Only such an orphan row has no attempt left
 * behind, so removing or retrying it cannot race a late receipt.
 */
const isOrphanSteeringRow = (item: QueuedMessage): boolean =>
  item.status === 'steering' && item.dispatching === true;

/**
 * Rows the explicit-retry (requeue) action may settle back into `queued`:
 * the two unconfirmed outcomes always, and a `steering` row only after a cold
 * restart (the live page has no attempt to strand). One click is enough.
 */
const canRetryRow = (item: QueuedMessage): boolean =>
  item.status === 'steered-failed'
  || item.status === 'steered-unconfirmed'
  || isOrphanSteeringRow(item);

/**
 * The visible state of a steered row.
 *
 * Every steered row carries its own state, so a row steered second never
 * inherits or loses the state of the row steered first: the label is derived
 * from that row alone.
 */
function steerStateLabel(item: QueuedMessage, t: TFunction): string | null {
  if (item.status === 'steering') {
    return t('chat.queue.steering', { defaultValue: 'Inserting into this turn…' });
  }
  if (item.status === 'steered') {
    return t('chat.queue.steered', { defaultValue: 'Inserted into this turn' });
  }
  if (item.status === 'steered-unconfirmed') {
    // The CLI never confirmed this one, so the row must not claim it was
    // inserted — it was sent, and the outcome is still unknown.
    return t('chat.queue.steeredUnconfirmed', { defaultValue: 'Sent, not confirmed' });
  }
  if (item.status === 'steered-failed') {
    return t('chat.queue.steeredFailed', { defaultValue: 'Not delivered' });
  }
  // A refused steer went back to the queue but keeps its reason, so the row
  // still says why the insertion never happened.
  if (item.steerReason && item.status === undefined) {
    return t('chat.queue.steerRejected', { defaultValue: 'Insertion refused' });
  }
  return null;
}

function isEditableRefusal(item: QueuedMessage): boolean {
  return item.status === 'steered-failed' && !!item.steerReason
    && ['attachment_failed', 'attachment_limit', 'message_too_large', 'no_active_turn',
      'pi_runtime_closed', 'session_mismatch', 'invalid_session'].includes(item.steerReason);
}

/** The reason a steer attempt ended, already localized where possible. */
function steerReasonLabel(item: QueuedMessage, t: TFunction): string | null {
  if (!item.steerReason) return null;
  const key = item.status === 'steered-failed' && !isEditableRefusal(item)
    ? `chat.steer.undeliveredReason.${item.steerReason}`
    : `chat.steer.rejected.${item.steerReason}`;
  const text = t(key, { defaultValue: '' });
  return text ? String(text) : null;
}

/**
 * MessageQueue - Displays queued messages above input box
 * Shows numbered rows with a drag handle, message preview, send, edit and remove buttons.
 * Items render in reverse order so the next message to execute (queue[0]) is at the bottom.
 * Drag is initiated only from the gripper handle (pointer-based), so text in the
 * row stays selectable and other controls are unaffected.
 */
export function MessageQueue({
  queue, onRemove, onSendNow, onEdit, onReorder, onSteer, canSteer = false, onRequeue, t,
}: MessageQueueProps) {
  /**
   * Rows that are settled or in flight (steering / steered / steered-failed)
   * cannot be dragged. They are pinned for `useDragSort` so they never appear
   * in `onSort`, and the queue's own reorder puts them back at their original
   * index (applyQueueOrder fixedIds).
   */
  const pinnedIds = useMemo(
    () => queue.filter(item => !isQueuedRow(item)).map(item => item.id),
    [queue],
  );

  /**
   * Sort callback fired when a drag completes.
   * useDragSort emits orderedIds in real queue order (not display order), so
   * they can be handed straight to the parent reorder.
   */
  const handleSort = useCallback((orderedIds: string[]) => {
    onReorder?.(orderedIds);
  }, [onReorder]);
  /**
   * Keyboard reorder for the drag handle: the list renders reversed (queue[0]
   * at the bottom), so ArrowUp moves the message later in the queue (visually
   * up) and ArrowDown moves it earlier (visually down). Only queued rows take
   * part: a pinned row must never be swapped out of its slot.
   */
  const handleReorderKeyDown = useCallback((e: KeyboardEvent, id: string) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    const index = queue.findIndex(item => item.id === id);
    if (index === -1 || !isQueuedRow(queue[index])) return;
    const direction = e.key === 'ArrowUp' ? 1 : -1;
    // Skip over pinned rows to the nearest queued neighbour.
    let swapIndex = index + direction;
    while (swapIndex >= 0 && swapIndex < queue.length && !isQueuedRow(queue[swapIndex])) {
      swapIndex += direction;
    }
    if (swapIndex < 0 || swapIndex >= queue.length) return;
    const next = [...queue];
    [next[index], next[swapIndex]] = [next[swapIndex], next[index]];
    onReorder?.(next.map(item => item.id));
  }, [queue, onReorder]);

  const containerRef = useRef<HTMLDivElement>(null);

  // Row middle drops 'on' the row (legacy dashed highlight); row edges, gaps
  // and container padding resolve to insert slots. Rows are displayed in
  // reverse of queue order, so `reversed` flips placements into queue order.
  const resolveDropTarget = useMemo(
    () => createEdgeInsertResolver(() => containerRef.current, { reversed: true }),
    [],
  );

  // Only the pointer-based path is used; `queue` (parent state) is the single
  // source of truth for rendering because reorder applies synchronously.
  const { draggedId, dragOverId, dragOverPlacement, handlePointerDown } = useDragSort({
    items: queue,
    onSort: handleSort,
    pinnedIds,
    resolveDropTarget,
  });

  // The list is a fixed-height scroll container; auto-scroll it while dragging
  // near its edges so rows outside the viewport can be reached.
  useDragAutoScroll(containerRef, draggedId !== null);

  // Requeue asks for confirmation first: the CLI may already have executed the
  // message, so the click opens an in-app dialog instead of running it again.
  // `window.confirm` is not used because JCEF does not provide a handler for it.
  const [requeueCandidate, setRequeueCandidate] = useState<string | null>(null);
  const closeRequeueConfirm = useCallback(() => setRequeueCandidate(null), []);
  const confirmRequeue = useCallback(() => {
    const id = requeueCandidate;
    setRequeueCandidate(null);
    if (id && onRequeue) onRequeue(id);
  }, [requeueCandidate, onRequeue]);

  if (queue.length === 0) {
    return null;
  }

  const canReorder = typeof onReorder === 'function' && queue.length > 1;

  return (
    <div className="message-queue" ref={containerRef}>
      <ConfirmDialog
        isOpen={requeueCandidate !== null}
        title={t('chat.queue.requeue', { defaultValue: 'Put back in the queue' })}
        message={t('chat.queue.requeueConfirm', {
          defaultValue: 'This message may already have been executed. '
            + 'Putting it back in the queue can run it a second time. Continue?',
        })}
        confirmText={t('common.confirm', { defaultValue: 'Confirm' })}
        cancelText={t('common.cancel', { defaultValue: 'Cancel' })}
        onConfirm={confirmRequeue}
        onCancel={closeRequeueConfirm}
      />
      {/* Render in reverse order so newest is at bottom (closest to input) */}
      {[...queue].reverse().map((item, reversedIndex) => {
        // Calculate actual queue position (1-based, from bottom)
        const queuePosition = queue.length - reversedIndex;
        // Placement is in queue order; the display is reversed, so 'after'
        // (higher index) draws the insert line above the row and 'before' below it.
        const isDragOver = dragOverId === item.id;
        const queuedRow = isQueuedRow(item);
        // Each row states its own steer outcome; a settled or in-flight row
        // keeps it visible instead of looking like an untouched message.
        const skillWaits = canSteer && queuedRow && !!item.skills?.length;
        const stateLabel = skillWaits ? t('chat.steer.rejected.skill_requires_turn') : steerStateLabel(item, t);
        const reasonLabel = steerReasonLabel(item, t);
        const itemClassName = [
          'message-queue-item',
          !queuedRow && `message-queue-item-${item.status}`,
          draggedId === item.id && 'dragging',
          isDragOver && dragOverPlacement === 'on' && 'drag-over',
          isDragOver && dragOverPlacement === 'after' && 'insert-above',
          isDragOver && dragOverPlacement === 'before' && 'insert-below',
        ].filter(Boolean).join(' ');
        return (
          <div key={item.id} className={itemClassName} data-drag-sort-id={item.id}>
            {canReorder && queuedRow && (
              <div
                className="message-queue-drag-handle"
                data-drag-sort-handle
                role="button"
                tabIndex={0}
                aria-label={t('chat.queue.reorderLabel', { position: queuePosition })}
                title={t('chat.queue.reorderHint')}
                onKeyDown={(e) => handleReorderKeyDown(e, item.id)}
                onPointerDown={(e) => handlePointerDown(e, item.id, e.currentTarget.closest<HTMLElement>('[data-drag-sort-id]'))}
              >
                <span className="codicon codicon-gripper" />
              </div>
            )}
            <span className="message-queue-number">{queuePosition}</span>
            <span className="message-queue-content" title={item.content}>
              {item.content || item.attachments?.map(attachment => attachment.fileName).join(', ')}
            </span>
            {stateLabel && (
              <span
                className={`message-queue-state message-queue-state-${skillWaits ? 'queued' : item.status ?? 'rejected'}`}
                data-queue-state={skillWaits ? 'queued' : item.status ?? 'rejected'}
                title={reasonLabel ?? stateLabel}
              >
                {stateLabel}
                {reasonLabel ? ` · ${reasonLabel}` : ''}
              </span>
            )}
            {onSendNow && queuedRow && !item.dispatching && (
              <button
                type="button"
                className="message-queue-send-now"
                aria-label={t('chat.queue.sendNowLabel', { position: queuePosition })}
                title={t('chat.queue.sendNow')}
                onClick={() => onSendNow(item.id)}
              >
                <span className="codicon codicon-arrow-up" aria-hidden="true" />
              </button>
            )}
            {onEdit && (queuedRow || isEditableRefusal(item)) && (
              <button
                type="button"
                className="message-queue-edit"
                aria-label={t('chat.queue.editLabel', { position: queuePosition })}
                title={t('chat.queue.edit')}
                onClick={() => onEdit(item.id)}
              >
                <span className="codicon codicon-edit" aria-hidden="true" />
              </button>
            )}
            {canSteer && !skillWaits && onSteer && queuedRow && !item.dispatching && !isSteerBlockedCommand(item.content) && (
              <button
                type="button"
                className="message-queue-steer"
                aria-label={t('chat.queue.steerLabel', {
                  position: queuePosition, defaultValue: 'Steer message {{position}}',
                })}
                title={t('chat.queue.steer', { defaultValue: 'Insert into the running turn' })}
                onClick={() => onSteer(item.id)}
              >
                <span className="codicon codicon-run-above" aria-hidden="true" />
              </button>
            )}
            {onRequeue && canRetryRow(item) && (
              <button
                type="button"
                className="message-queue-requeue"
                aria-label={t('chat.queue.requeueLabel', {
                  position: queuePosition, defaultValue: 'Requeue message {{position}}',
                })}
                title={t('chat.queue.requeue', { defaultValue: 'Put back in the queue' })}
                onClick={() => setRequeueCandidate(item.id)}
              >
                <span className="codicon codicon-history" aria-hidden="true" />
              </button>
            )}
            {/* A live steering row is mid-injection: deleting it would let a late
                rejected receipt re-insert it at the head and auto-send it. An
                orphan row restored from a cold-restart backup has no attempt
                left, so the user may still discard it (opinion 5). */}
            {(item.status !== 'steering' || isOrphanSteeringRow(item)) && (
              <button
                type="button"
                className="message-queue-remove"
                aria-label={t('chat.queue.removeLabel', { position: queuePosition })}
                title={t('chat.queue.remove')}
                onClick={() => onRemove(item.id)}
              >
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default MessageQueue;
