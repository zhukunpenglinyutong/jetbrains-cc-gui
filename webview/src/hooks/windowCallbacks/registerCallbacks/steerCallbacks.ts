/**
 * steerCallbacks.ts
 *
 * State machine for steering a queued message into the running turn.
 *
 * One entry per steer *attempt* (`attemptId`), keyed by the id that travels on
 * the wire as `steerId`. Every click on the steer button creates a new attempt,
 * so rejecting a row and steering it again can never be swallowed by state left
 * behind by the first attempt (R2-1).
 *
 * The attempt map is the single source of truth for:
 * - the TTL that settles a steer the CLI never confirms (R1-1);
 * - the recovery copy (`backup`) of the queued row, kept until the session
 *   switches so a late authoritative receipt can still settle the row;
 * - the terminal state, so folded and TTL cannot both rewrite the row.
 *
 * Queue-row states live in `useMessageQueue`; this module only calls into it.
 * Rows are never hidden: a steer in flight shows as `steering` and stays
 * visible (and un-draggable) until a receipt or the TTL settles it.
 */

import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage, ClaudeRawMessage } from '../../../types';
import type { MessageDispatchResult, QueuedMessage } from '../../useMessageQueue';
import { messageText } from '../../../utils/claudeMessageText';
import { restoreQuotes } from '../../../components/ChatInputBox/utils/quoteRegistry';
import { captureSteerBoundary } from '../../../utils/steerTranscript';
import { findStreamingAssistantIndex } from '../../../utils/turnScope';
import { getSessionTransitionPending } from '../../../utils/sessionTransitionState';
import { parseCodexCommand } from '../../codexCommandDispatcher';

/** A steer without delivery evidence becomes unconfirmed after this long. */
export const STEER_TTL_MS = 60_000;

/** Bound on the attempt map; a session cannot have more live steers than this. */
const MAX_STEER_ATTEMPTS = 64;

/**
 * Queue API a steer needs. Narrower than the hook return so the callback module
 * does not depend on the queue's unrelated methods.
 */
export interface SteerQueueApi {
  /** Read a row without removing it. */
  peekQueuedMessage: (id: string) => QueuedMessage | undefined;
  /** Row is injected into the live turn and waits for a receipt. */
  markSteering: (id: string, attemptId?: string) => void;
  /**
   * Row was confirmed inserted into the live turn; it never auto-sends.
   *
   * The row stays visible and names its outcome. A confirmed fold uses
   * `removeSteeredRow` for every provider (the transcript carries the badge),
   * so this primitive is kept for a provider that records no steer marker in
   * its own transcript.
   */
  markSteered: (id: string) => void;
  /**
   * Row was sent but the CLI never confirmed the insertion (TTL or turn-end
   * backstop). It never auto-sends and must not claim an insertion.
   */
  markSteeredUnconfirmed: (id: string) => void;
  /** Row was authoritatively not delivered; it never auto-sends. */
  markSteeredFailed: (id: string, reason?: string) => void;
  /**
   * Row was refused before injection. It stays in the queue and can be sent
   * again, but it keeps the refusal reason so the row can name it.
   */
  markSteeredRejected: (id: string, reason?: string) => void;
  /**
   * Drop a settled row entirely. A provider that confirms the insertion in
   * the transcript itself (Claude) needs no queue row for it.
   */
  removeSteeredRow: (id: string) => void;
  /** Put a rejected row back as queued (in place, or at the head when gone). */
  restore: (item: QueuedMessage) => void;
  /** Whether the row still has an unsettled steer in flight. */
  isSteering: (id: string) => boolean;
}

/** Sender API a steer needs (implemented by `useMessageSender.steerMessage`). */
export interface SteerSenderApi {
  steerMessage: (
    item: QueuedMessage,
    opts: { steerId: string; sessionId?: string; runtimeSessionEpoch?: string; threadId?: string; turnId?: string },
  ) => MessageDispatchResult;
}

/** Notification for callers observing confirmed folds. */
export interface SteerFoldedInfo {
  steerId: string;
  /** The result, rather than a live attachment, confirmed the fold. */
  atResult: boolean;
  rowUuid?: string;
}

export interface SteerTurn {
  threadId: string;
  turnId: string;
  runtimeSessionEpoch?: string;
  requestId?: string;
  sessionId?: string | null;
}

export interface SteerCallbacksOptions {
  addToast: (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  setMessages: Dispatch<SetStateAction<ClaudeMessage[]>>;
  /** Latest session id; a receipt for another session is ignored. */
  currentSessionIdRef: MutableRefObject<string | null>;
  /**
   * Latest provider; a settled row is only kept when the provider cannot show
   * the outcome in the transcript itself.
   */
  currentProviderRef?: MutableRefObject<string>;
  /**
   * Native thread/turn the latest capability probe answered for. A steer is
   * dispatched under this identity so a click that lags a turn change is
   * refused by the daemon instead of rewriting the next turn (opinion 1).
   */
  steerTurnRef?: MutableRefObject<SteerTurn>;
  streamingTurnIdRef?: MutableRefObject<number>;
  captureStreamingAssistantPatch?: () => (assistant: ClaudeMessage) => ClaudeMessage;
  /** Queue API, resolved through a ref because callbacks register once. */
  steerQueueRef: MutableRefObject<SteerQueueApi | null>;
  /** Sender API, resolved through a ref because callbacks register once. */
  steerSenderRef: MutableRefObject<SteerSenderApi | null>;
  /** Streaming-layer hook for a delivered steer. */
  onSteerFolded?: (info: SteerFoldedInfo) => void;
}

export interface SteerCallbacksApi {
  /** Steer the queued row `id` into the live turn under a fresh attempt id. */
  handleSteerFromQueue: (id: string) => MessageDispatchResult;
  /**
   * Turn ended: settle every attempt still waiting for a receipt as delivered.
   * Never requeues — the CLI may already have read the message.
   */
  settleUnsettledAtStreamEnd: () => void;
  /** Session switch: drop timers, attempts and recovery copies. */
  resetSteerState: () => void;
  /**
   * Whether any attempt is still `steering` (injected, no terminal receipt).
   * `steered` / `steered-failed` are settled and do not count.
   */
  hasUnsettledSteers: () => boolean;
}

/** Wire-format receipt forwarded by Java (`onSteerReceipt`). */
interface SteerReceiptPayload {
  threadId?: string;
  turnId?: string;
  runtimeSessionEpoch?: string;
  deliveryUnconfirmed?: boolean;
  steerId?: string;
  sessionId?: string;
  status?: string;
  rowUuid?: string;
  atResult?: boolean;
  reason?: string;
}

type AttemptStatus = 'steering' | 'steered' | 'steered-failed' | 'rejected';

interface SteerAttempt {
  /** Wire id: the attempt id, echoed back by every layer. */
  steerId: string;
  /** Queue row this attempt was made from (may be gone after a session reset). */
  rowId: string;
  /** Session the steer was dispatched under; receipts must name it. */
  sessionId: string;
  /**
   * Provider the steer was dispatched under.
   *
   * Captured per attempt so a steer is settled by the rules of the provider
   * that received it, even if the user switches the provider tab before the
   * receipt arrives.
   */
  provider: string;
  turnId: number;
  /** Native thread/turn captured from the capability probe at click time. */
  nativeThreadId: string;
  nativeTurnId: string;
  runtimeSessionEpoch: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** Recovery copy of the queued row; kept until the session switches. */
  backup: QueuedMessage;
  status: AttemptStatus;
  /** The CLI confirmed a fold or started a separate turn for this UUID. */
  deliveryConfirmed: boolean;
  /**
   * True when the row was removed by our own TTL / turn-end delivery backstop
   * (not by the user deleting it). Only then may a late authoritative
   * rejection/undelivered restore the backup — a row the user deliberately
   * removed must stay gone.
   */
  removedBySteer: boolean;
}

/**
 * Copy a queued row deeply enough that later mutations of the queue cannot
 * change the recovery copy (attachments and quotes included).
 */
function cloneQueuedMessage(item: QueuedMessage): QueuedMessage {
  return {
    ...item,
    ...(item.attachments
      ? { attachments: item.attachments.map(attachment => ({ ...attachment })) }
      : {}),
    ...(item.quotes ? { quotes: { ...item.quotes } } : {}),
  };
}

function createAttemptId(): string {
  return `steer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Optimistic transcript bubble for a steer that has not been confirmed yet.
 *
 * The bubble must show what the user will actually see in the transcript:
 * `item.content` still carries quote TOKENS, so the chip placeholder would be
 * rendered instead of the quoted text. The bubble is built before the sender,
 * so it must restore the queue's quote snapshot too.
 * Image attachments are emitted as real image blocks, otherwise
 * `raw.steerAttachments` is stored but never rendered.
 */
function buildSteerBubble(item: QueuedMessage, steerId: string): ClaudeMessage {
  restoreQuotes(item.quotes);
  const content = messageText(item.content, item.fileReferences);
  const imageBlocks = (item.attachments ?? [])
    .filter(attachment => typeof attachment.data === 'string' && attachment.data.length > 0
      && (attachment.mediaType ?? '').startsWith('image/'))
    .map(attachment => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: attachment.mediaType,
        data: attachment.data,
      },
    }));
  const raw: ClaudeRawMessage = {
    steerId,
    steered: true,
    ...(item.attachments && item.attachments.length > 0
      ? { steerAttachments: item.attachments }
      : {}),
    ...(imageBlocks.length > 0
      ? { message: { content: imageBlocks } }
      : {}),
  };
  return {
    type: 'user',
    content,
    timestamp: new Date().toISOString(),
    isOptimistic: true,
    steered: true,
    steerId,
    steerPending: true,
    raw,
  };
}

/** Whether a transcript row belongs to the given steer attempt. */
export function getSteerIdOf(message: ClaudeMessage): string | undefined {
  if (message.type !== 'user') return undefined;
  if (typeof message.steerId === 'string') return message.steerId;
  const raw = message.raw;
  if (!raw || typeof raw !== 'object') return undefined;
  return typeof raw.steerId === 'string' ? raw.steerId : undefined;
}

/**
 * Commands that must never be steered into the running turn.
 *
 * A steer injects the message as user input, so a control command would arrive
 * as literal text and skip what it stands for (a mode switch, a compaction, a
 * review). The classification is provider-agnostic: the same names are control
 * commands for every provider that accepts them, and an unknown command
 * (`/foo`) stays steerable because it is ordinary prompt text.
 */
export function isSteerBlockedCommand(text: string): boolean {
  const command = parseCodexCommand(text);
  return command !== null && command.kind !== 'unknown';
}

/**
 * Retract the webview-only bubble of one attempt (rejected / undelivered).
 *
 * Only a bubble the webview added itself may be removed: it carries the attempt
 * id on the message, while a row the provider already persisted carries it in
 * `raw`. A persisted row really is in the transcript, so an authoritative
 * non-delivery keeps it and only downgrades its badge — deleting it would erase
 * a message the user can still see.
 */
function withoutSteerBubble(
  list: ClaudeMessage[],
  steerId: string,
  degradePersisted = false,
): ClaudeMessage[] {
  let changed = false;
  const next: ClaudeMessage[] = [];
  for (const message of list) {
    if (getSteerIdOf(message) !== steerId) {
      next.push(message);
      continue;
    }
    if (message.type === 'user' && message.steerId === steerId) {
      changed = true;
      continue;
    }
    if (degradePersisted && message.steerUnconfirmed !== true) {
      changed = true;
      next.push({ ...message, steerPending: false, steerUnconfirmed: true, isOptimistic: false });
      continue;
    }
    next.push(message);
  }
  return changed ? next : list;
}

/**
 * Settle a bubble by a backstop (TTL / turn end) rather than by a fold receipt.
 *
 * Clears `steerPending` and flags `steerUnconfirmed`, so the badge reads
 * "Sent, not confirmed" instead of claiming the CLI inserted it. A later
 * authoritative fold must clear the flag; an authoritative undelivered still
 * retracts the bubble.
 */
function markSteerUnconfirmed(list: ClaudeMessage[], steerId: string): ClaudeMessage[] {
  let changed = false;
  const next = list.map(message => {
    if (getSteerIdOf(message) !== steerId) return message;
    if (message.steerPending !== true && message.steerUnconfirmed !== true) return message;
    changed = true;
    return {
      ...message,
      steerPending: false,
      steerUnconfirmed: true,
      isOptimistic: false,
    };
  });
  return changed ? next : list;
}

/** A deferred message begins a new turn, including for tool/undo grouping. */
function confirmSteer(
  list: ClaudeMessage[],
  steerId: string,
  deferred: boolean,
  boundary?: ClaudeMessage['steerBoundary'],
): ClaudeMessage[] {
  let changed = false;
  const next = list.map(message => {
    if (getSteerIdOf(message) !== steerId) return message;
    if (message.steerPending !== true && message.steerUnconfirmed !== true) return message;
    changed = true;
    const confirmed = { ...message, steerPending: false, steerUnconfirmed: false, isOptimistic: false };
    if (!deferred) {
      // A late snapshot must not move an established cut backwards.
      const previous = message.steerBoundary;
      const candidate = boundary && (!previous
        || (boundary.text.startsWith(previous.text) && boundary.blockCount >= previous.blockCount))
        ? boundary : previous;
      if (!candidate?.text && !candidate?.blockCount) return confirmed;
      return { ...confirmed, steerBoundary: candidate };
    }
    const raw = typeof message.raw === 'object' ? { ...message.raw, steered: false } : message.raw;
    return { ...confirmed, raw, steered: false, steerDeferred: true };
  });
  return changed ? next : list;
}

/**
 * Register the steer receipt handler and return the queue-side state machine.
 *
 * @param options window callback dependencies plus the queue/sender refs
 * @param tRef    live translator for user-facing toasts
 * @returns API used by the queue UI (steer click) and by stream-end settlement
 */
export function registerSteerCallbacks(
  options: SteerCallbacksOptions,
  tRef: MutableRefObject<TFunction>,
): SteerCallbacksApi {
  const attempts = new Map<string, SteerAttempt>();
  // Requeuing a row releases its old attempt, even before the next click.
  const queueFor = (attempt: SteerAttempt) => {
    const queue = options.steerQueueRef.current;
    const row = queue?.peekQueuedMessage(attempt.rowId);
    if (!row) return attempt.removedBySteer ? queue : null;
    return row.steerAttemptId === attempt.steerId ? queue : null;
  };

  const disarm = (attempt: SteerAttempt): void => {
    if (attempt.timer !== null) {
      clearTimeout(attempt.timer);
      attempt.timer = null;
    }
  };

  /** Drop the oldest *settled* attempt when the map is full. */
  const trimAttempts = (): void => {
    while (attempts.size > MAX_STEER_ATTEMPTS) {
      let evictable: SteerAttempt | undefined;
      for (const attempt of attempts.values()) {
        // An attempt still `steering` must keep its TTL and receipt match;
        // evicting it would strand its row in `steering` forever.
        if (attempt.status !== 'steering') {
          evictable = attempt;
          break;
        }
      }
      if (!evictable) return;
      disarm(evictable);
      attempts.delete(evictable.steerId);
    }
  };

  /**
   * A receipt belongs to the attempt only when it names the session the steer
   * was dispatched under. Falling back to the live session id would let a
   * receipt from the session being left settle a row of the incoming one.
   */
  const isForAttemptSession = (payload: SteerReceiptPayload, attempt: SteerAttempt): boolean => {
    if (!payload.sessionId) return true;
    // The dispatch-time id wins even when the live ref has since changed or
    // been cleared by a session switch.
    if (attempt.sessionId) return payload.sessionId === attempt.sessionId;
    // Unknown at dispatch (no bound session yet): Java used the session it had,
    // so compare against the live one when it is known, and accept otherwise.
    const current = options.currentSessionIdRef.current;
    return current === null || payload.sessionId === current;
  };

  /**
   * Whether an UNCONFIRMED row (TTL / turn-end backstop, a refusal, or an
   * authoritative non-delivery) stays visible in the queue for this attempt.
   *
   * A confirmed fold always retires its row, because every provider now
   * persists the inserted badge in the transcript. The unconfirmed outcomes
   * differ: the message may never have reached the turn, so no badge landed
   * there and Codex keeps the queue row as the only record of what happened.
   * Claude keeps its original behaviour of dropping the row and naming the
   * outcome only through the toast.
   *
   * The provider is captured per attempt, so a steer dispatched under one
   * provider is settled by that provider's rules even if the user switches
   * the provider tab before the receipt arrives.
   */
  const keepsSettledRow = (attempt: SteerAttempt): boolean => attempt.provider === 'codex';

  /**
   * Settle an attempt the CLI never confirmed (the TTL or the turn-end
   * backstop): the row stops dispatching but stays visible. Never requeues
   * (R1-1).
   *
   * The message may still be on its way, so the row must not claim it was
   * inserted. Codex keeps it with a neutral "sent, not confirmed" state;
   * Claude drops the row as it always did.
   */
  const settleAttemptAsUnconfirmed = (attempt: SteerAttempt, keepRow = false): void => {
    if (attempt.status !== 'steering') return;
    attempt.status = 'steered';
    disarm(attempt);
    const queue = queueFor(attempt);
    if (keepsSettledRow(attempt)) {
      // The row stays visible: it names its own outcome instead of vanishing.
      // It was never removed, so a late authoritative receipt must not treat
      // it as one that has to be restored.
      queue?.markSteeredUnconfirmed(attempt.rowId);
      attempt.removedBySteer = false;
    } else if (!keepRow) {
      queue?.removeSteeredRow(attempt.rowId);
      attempt.removedBySteer = true;
    }
    // The optimistic bubble must not keep saying "inserting into this turn…"
    // after a TTL / turn-end backstop settled the row. But this backstop is NOT
    // a delivery confirmation: the CLI may never have taken the message, so the
    // row must show a neutral "Sent, not confirmed" label instead of the
    // confirmed "Inserted into this turn" badge (review round 2, item 4).
    // A real fold receipt still upgrades it to the confirmed badge.
    // Clearing is idempotent; do NOT touch deliveryConfirmed — a late authoritative
    // `undelivered` must still be able to override this row to `steered-failed`.
    options.setMessages(prev => markSteerUnconfirmed(prev, attempt.steerId));
  };

  /** TTL from dispatch: the CLI may still be holding the message, so keep it. */
  const armTtl = (attempt: SteerAttempt): void => {
    attempt.timer = setTimeout(() => {
      attempt.timer = null;
      if (attempts.get(attempt.steerId) !== attempt) return;
      settleAttemptAsUnconfirmed(attempt);
    }, STEER_TTL_MS);
  };

  const handleSteerFromQueue = (id: string): MessageDispatchResult => {
    const queue = options.steerQueueRef.current;
    const sender = options.steerSenderRef.current;
    if (!queue || !sender) return 'blocked';
    const item = queue.peekQueuedMessage(id);
    if (!item) return 'blocked';
    if (item.status !== undefined && item.status !== 'queued') return 'blocked';

    // A command changes the session, the mode or the transcript instead of
    // submitting a turn, so it can never be inserted as user input. The row
    // stays queued and the user is told why nothing was inserted.
    if (isSteerBlockedCommand(item.content)) {
      options.addToast(
        tRef.current('chat.steer.commandBlocked', {
          defaultValue: 'This command cannot be inserted into a running turn.',
        }),
        'warning',
      );
      return 'blocked';
    }

    // A queued click can still hold the render from before the switch began.
    if (getSessionTransitionPending()) return 'blocked';
    const steerId = createAttemptId();
    const sessionId = options.currentSessionIdRef.current ?? '';
    const nativeTurn: SteerTurn = options.steerTurnRef?.current ?? { threadId: '', turnId: '' };
    if (options.currentProviderRef?.current === 'codex' && (!sessionId || sessionId !== nativeTurn.threadId
        || !nativeTurn.turnId || !nativeTurn.runtimeSessionEpoch)) return 'blocked';
    const attempt: SteerAttempt = {
      steerId,
      rowId: id,
      sessionId,
      provider: options.currentProviderRef?.current ?? '',
      turnId: options.streamingTurnIdRef?.current ?? -1,
      nativeThreadId: nativeTurn.threadId,
      nativeTurnId: nativeTurn.turnId,
      runtimeSessionEpoch: nativeTurn.runtimeSessionEpoch ?? '',
      timer: null,
      backup: cloneQueuedMessage(item),
      status: 'steering',
      deliveryConfirmed: false,
      removedBySteer: false,
    };
    attempts.set(steerId, attempt);
    trimAttempts();

    queue.markSteering(id, steerId);
    const bubble = buildSteerBubble(item, steerId);
    if (attempt.provider === 'codex') {
      bubble.raw = { ...(bubble.raw as ClaudeRawMessage), codexThreadId: attempt.nativeThreadId, codexTurnId: attempt.nativeTurnId };
    }
    options.setMessages(prev => [...prev, { ...bubble, steerBoundary: captureSteerBoundary(prev) }]);

    const outcome = sender.steerMessage(item, {
      steerId,
      sessionId,
      // The webview does not track the runtime epoch; Java fills it in.
      runtimeSessionEpoch: attempt.runtimeSessionEpoch,
      threadId: attempt.nativeThreadId,
      turnId: attempt.nativeTurnId,
    });
    if (outcome !== 'started') {
      // No receipt can ever arrive for this attempt: take the row back so the
      // message is not stranded in `steering`.
      disarm(attempt);
      attempts.delete(steerId);
      options.setMessages(prev => withoutSteerBubble(prev, steerId));
      queueFor(attempt)?.restore(attempt.backup);
      return outcome;
    }
    armTtl(attempt);
    return 'started';
  };

  const handleReceipt = (payload: SteerReceiptPayload): void => {
    const steerId = payload.steerId;
    if (!steerId || !payload.status) return;
    const attempt = attempts.get(steerId);
    if (!attempt) return;
    if (!isForAttemptSession(payload, attempt)) return;
    if (attempt.provider === 'codex') {
      if (payload.sessionId !== attempt.sessionId) return;
      if (payload.threadId !== attempt.nativeThreadId || payload.turnId !== attempt.nativeTurnId
          || payload.runtimeSessionEpoch !== attempt.runtimeSessionEpoch) return;
      if (payload.deliveryUnconfirmed || payload.reason === 'delivery_unknown') {
        settleAttemptAsUnconfirmed(attempt);
        return;
      }
    }
    const queue = queueFor(attempt);
    if (payload.status === 'accepted') {
      // `accepted` (and the unconfirmed host timeout mapped to it) means the
      // CLI holds the message: keep the row steering and the TTL armed.
      return;
    }

    // The wire status refers to the targeted turn. The CLI may already be
    // running the same message separately, so offering a retry would duplicate it.
    const deferred = payload.status === 'undelivered' && payload.reason === 'deferred_to_next_turn';
    if (payload.status === 'folded' || deferred) {
      if (attempt.deliveryConfirmed || attempt.status === 'rejected' || attempt.status === 'steered-failed') return;
      attempt.deliveryConfirmed = true;
      disarm(attempt);
      // Also retires the copy an unconfirmed delivery left in the queue.
      if (attempt.status !== 'steered' || queue?.peekQueuedMessage(attempt.rowId)) {
        attempt.status = 'steered';
        // A confirmed insertion is the terminal state of this row, and every
        // provider now persists the steer badge in the transcript (the live
        // bubble plus the history rewrite), so the queue row retires rather
        // than repeat what the transcript already says. The unconfirmed
        // backstops below still keep a Codex row, where no badge landed.
        queue?.removeSteeredRow(attempt.rowId);
      }
      // The CLI folds a steer with the next tool result, so the assistant can
      // grow between dispatch and the fold. Re-anchor the bubble on the text
      // visible now; a result-only fold arrives after the answer and keeps the
      // dispatch boundary.
      const reanchor = !deferred && payload.atResult !== true
        && attempt.turnId > 0 && attempt.turnId === options.streamingTurnIdRef?.current;
      if (reanchor) window.__flushPendingUpdateMessages?.();
      // Capture deltas now: the throttled paint can lag the receipt, or React
      // can run this updater after another delta has already arrived.
      const patch = reanchor ? options.captureStreamingAssistantPatch?.() : undefined;
      options.setMessages(prev => {
        if (!reanchor) return confirmSteer(prev, steerId, deferred);
        const index = findStreamingAssistantIndex(prev);
        const assistant = prev[index];
        if (assistant?.__turnId !== attempt.turnId || assistant.__interTurn) {
          return confirmSteer(prev, steerId, deferred);
        }
        const rows = patch ? [...prev] : prev;
        if (patch) rows[index] = patch(assistant);
        return confirmSteer(rows, steerId, deferred, captureSteerBoundary(rows));
      });
      if (!deferred) {
        options.onSteerFolded?.({
          steerId,
          atResult: payload.atResult === true,
          ...(payload.rowUuid ? { rowUuid: payload.rowUuid } : {}),
        });
      }
      return;
    }

    if (payload.status === 'rejected') {
      // A rejection after the TTL backstop is authoritative: the CLI never took
      // the message, so the row goes back to the queue (LOW-1). A fold always
      // wins — the CLI already read it.
      if (attempt.deliveryConfirmed) return;
      if (attempt.status === 'rejected' || attempt.status === 'steered-failed') return;
      // `duplicate_steer_id` is not an ordinary refusal: the daemon already
      // injected this steer, so the reply only names a duplicate replay of the
      // same attempt. Restoring the backup here would hand the message back to
      // the idle dispatcher as a fresh `queued` row and send it a second time.
      // Leave the row in its current steer state (still steering, so a real
      // terminal receipt can still settle it and the TTL backstop never claims
      // an insertion it did not confirm) and only tell the user, so nothing is
      // auto-sent. Every other refusal keeps its requeue-on-reject behaviour.
      if (payload.reason === 'duplicate_steer_id') {
        options.addToast(
          tRef.current('chat.steer.rejected.duplicate_steer_id', {
            defaultValue: 'This message was already steered into the running turn.',
          }),
          'warning',
        );
        return;
      }
      attempt.status = 'rejected';
      disarm(attempt);
      // The CLI never took the message: retract the bubble and put the row
      // back. A new steer click starts a fresh attempt id (R2-1).
      options.setMessages(prev => withoutSteerBubble(prev, steerId));
      // Restore only when our own delivery backstop removed the row: an
      // authoritative rejection afterwards is proof it was never delivered.
      // A row the user deliberately deleted while steering must stay gone.
      // `restore` is a no-op for position when the row is still present.
      if (attempt.removedBySteer || queue?.peekQueuedMessage(attempt.rowId)) {
        queue?.restore(attempt.backup);
      }
      if (!queue) return;
      const reason = attempt.provider === 'codex' && payload.reason === 'runtime_closed'
        ? 'codex_runtime_closed' : payload.reason || 'no_active_turn';
      // The row itself names the refusal, so the user sees which message was
      // refused and why — the toast alone disappears with the next action.
      // Claude keeps its original behaviour: the row goes back to the queue
      // untouched and only the toast names the refusal.
      if (keepsSettledRow(attempt)) queue?.markSteeredRejected?.(attempt.rowId, reason);
      options.addToast(
        tRef.current(`chat.steer.rejected.${reason}`, {
          defaultValue: tRef.current('chat.steer.rejected.no_active_turn', {
            defaultValue: 'There is no running turn to insert this message into.',
          }),
        }),
        'warning',
      );
      return;
    }

    if (payload.status === 'undelivered' && payload.reason === 'cancel_refused_disposed') {
      // Losing the transport does not prove whether the message was read: keep
      // the neutral bubble, and a copy the user may deliberately send again
      // (requeue asks first, since it may already have run).
      if (attempt.deliveryConfirmed || attempt.status === 'rejected' || attempt.status === 'steered-failed') return;
      // Mark the row in place; restore (at the head) only if a backstop already removed it.
      const present = !!queue?.peekQueuedMessage(attempt.rowId);
      settleAttemptAsUnconfirmed(attempt, present);
      if (!present) queue?.restore(attempt.backup);
      queue?.markSteeredFailed(attempt.rowId);
      return;
    }

    if (payload.status === 'undelivered') {
      // Authoritative "not delivered" may override a TTL-settled `steered`
      // row, but never a fold (the CLI already read it) or an earlier
      // terminal receipt.
      if (attempt.status === 'rejected' || attempt.status === 'steered-failed') return;
      if (attempt.deliveryConfirmed) return;
      disarm(attempt);
      attempt.status = 'steered-failed';
      // The webview bubble is retracted; a row the provider already persisted
      // for this attempt stays visible with a neutral badge.
      options.setMessages(prev => withoutSteerBubble(prev, steerId, true));
      // The row may have been removed already by a TTL / turn-end `steered`
      // backstop. Restore the backup first so an authoritative undelivered is
      // never lost; `restore` is a no-op for position when the row still exists.
      // Keep it visible as `steered-failed` — never auto-send (the CLI may have
      // dequeued it already), the user decides whether to re-send.
      if (attempt.removedBySteer || queue?.peekQueuedMessage(attempt.rowId)) {
        queue?.restore(attempt.backup);
      }
      // The reason names the failure on the row. Claude keeps its original
      // behaviour: the failed row stays visible without a reason and only the
      // toast explains it.
      if (!queue) return;
      queue.markSteeredFailed(
        attempt.rowId,
        keepsSettledRow(attempt) ? payload.reason : undefined,
      );
      options.addToast(
        tRef.current('chat.steer.undelivered', {
          defaultValue: 'A steered message was not delivered. It stays in the queue so you can send it again.',
        }),
        'warning',
      );
    }
  };

  window.onSteerReceipt = (json: string) => {
    try {
      handleReceipt(JSON.parse(json) as SteerReceiptPayload);
    } catch {
      // Ignore malformed receipts; the authoritative one for the same attempt
      // may still arrive.
    }
  };

  const settleUnsettledAtStreamEnd = (): void => {
    for (const attempt of attempts.values()) {
      settleAttemptAsUnconfirmed(attempt);
    }
  };

  const resetSteerState = (): void => {
    for (const attempt of attempts.values()) {
      disarm(attempt);
    }
    attempts.clear();
  };

  /** A `steering` attempt still holds the turn: it has no terminal receipt yet. */
  const hasUnsettledSteers = (): boolean => {
    for (const attempt of attempts.values()) {
      if (attempt.status === 'steering') return true;
    }
    return false;
  };

  return { handleSteerFromQueue, settleUnsettledAtStreamEnd, resetSteerState, hasUnsettledSteers };
}
