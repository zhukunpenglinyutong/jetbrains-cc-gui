/**
 * Helpers for steering a queued message into a running Claude turn. The shared
 * vocabulary (reject codes, id pattern, capability gate, map lifecycle, id
 * matching and the terminal-settlement set) lives here, along with the live
 * injection entry point, fold detection and result settlement. This module
 * emits authoritative receipts but never mutates the webview queue.
 *
 * Logging is restricted to process.stderr._originalStderrWrite, the pre-
 * interception writer daemon.js exposes at startup. Daemon.js rewrites
 * process.stderr.write to tag lines with the active request id, so a plain
 * console.error here could corrupt another turn's stream.
 */

import { randomUUID } from 'node:crypto';
import { getActiveTurnRuntime, getRuntimeForSession } from './runtime-registry.js';
import { emitDaemonEvent } from './runtime-lifecycle.js';

/** Undelivered reasons for a steer that never entered the turn it targeted. */
export const STEER_UNDELIVERED = {
  CANCELLED: 'cancelled',
  ABORTED: 'aborted',
  /** The CLI dequeued it into its own following turn, not into this one. */
  DEFERRED_TO_NEXT_TURN: 'deferred_to_next_turn',
};

/** Reject reasons returned on the `claude.steer` request done line. */
export const STEER_REJECT = {
  NO_ACTIVE_TURN: 'no_active_turn',
  SESSION_MISMATCH: 'session_mismatch',
  RUNTIME_CLOSED: 'runtime_closed',
  UNSUPPORTED_CLI_VERSION: 'unsupported_cli_version',
  INVALID_STEER_ID: 'invalid_steer_id',
  INVALID_SESSION: 'invalid_session',
  ATTACHMENT_LIMIT: 'attachment_limit',
};

/** A steerId is echoed to stderr and host logs: only an inert charset is safe. */
export const STEER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Maximum attachments a single steer may carry (design §2.2). */
export const MAX_STEER_ATTACHMENTS = 10;

/**
 * A caller-supplied sessionId becomes a ledger file name downstream, so it must
 * be a single safe path segment. Anything else is malformed rather than merely
 * belonging to another session.
 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Write a diagnostic line through the pre-interception stderr writer.
 * No-ops when daemon.js has not installed the writer (e.g. a direct node
 * import); deliberately never falls back to console so a log can never be
 * tagged with an unrelated active request id.
 *
 * @param {string} message - Already formatted, without a trailing newline.
 */
export function logSteer(message) {
  const write = process.stderr._originalStderrWrite;
  if (typeof write !== 'function') return;
  try {
    write.call(process.stderr, `[STEER] ${message}\n`, 'utf8');
  } catch {
    // Logging must never break a steer operation.
  }
}

/**
 * Resolve `promise`, or reject with a timeout error after `ms`.
 *
 * @param {Promise<any>} promise
 * @param {number} ms
 * @returns {Promise<any>}
 */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('steer cancel timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Whether a runtime can accept a steer into its live turn. A capable runtime
 * needs the SDK's cancelAsyncMessage control request and must still be open.
 *
 * @param {object|null} runtime
 * @returns {boolean}
 */
export function isSteerCapable(runtime) {
  return typeof runtime?.query?.cancelAsyncMessage === 'function' && !runtime.closed;
}

/**
 * Ensure the per-runtime steer bookkeeping containers exist. Tests and older
 * call sites may pass a partial runtime object, so this is defensive about
 * both the type and the presence of each container.
 *
 * @param {object|null} runtime
 */
export function ensureSteerMaps(runtime) {
  if (!runtime) return;
  if (!(runtime.pendingSteers instanceof Map)) runtime.pendingSteers = new Map();
  if (!(runtime.settledSteerUuids instanceof Set)) runtime.settledSteerUuids = new Set();
}

/**
 * Forget all steer bookkeeping at a turn boundary. The steer window itself is
 * owned by persistent-query-service (D6/D11) and is intentionally untouched.
 *
 * @param {object|null} runtime
 */
export function resetSteerMaps(runtime) {
  if (!runtime) return;
  ensureSteerMaps(runtime);
  runtime.pendingSteers.clear();
  runtime.settledSteerUuids.clear();
}

/**
 * Compare two ids after trimming. A blank id on either side is never a match:
 * several tool windows share one daemon, and a loose match could inject a
 * message into another session's live turn.
 *
 * @param {string|null|undefined} left
 * @param {string|null|undefined} right
 * @returns {boolean}
 */
export function idsMatch(left, right) {
  const a = typeof left === 'string' ? left.trim() : '';
  const b = typeof right === 'string' ? right.trim() : '';
  if (!a || !b) return false;
  return a === b;
}

/**
 * Whether a CLI uuid already received exactly one terminal receipt in the
 * current turn. Result settlement and abort settlement share this set so a
 * steer can never be reported twice.
 *
 * @param {object|null} runtime
 * @param {string} uuid
 * @returns {boolean}
 */
export function hasSettledSteer(runtime, uuid) {
  if (!runtime || !(runtime.settledSteerUuids instanceof Set)) return false;
  if (typeof uuid !== 'string' || !uuid) return false;
  return runtime.settledSteerUuids.has(uuid);
}

/**
 * Record a terminal receipt for a CLI uuid. Returns true only when the uuid
 * was newly settled; false means it was already settled (or invalid), so the
 * caller must not emit a second receipt.
 *
 * @param {object|null} runtime
 * @param {string} uuid
 * @returns {boolean}
 */
export function markSettledSteer(runtime, uuid) {
  if (!runtime || typeof uuid !== 'string' || !uuid) return false;
  ensureSteerMaps(runtime);
  if (runtime.settledSteerUuids.has(uuid)) return false;
  runtime.settledSteerUuids.add(uuid);
  return true;
}


/**
 * Inject a steer into the running foreground turn at the next tool boundary.
 * This is an insert, not a stop-and-send: the user message is enqueued with
 * priority 'next' and a self-assigned uuid, then recorded in pendingSteers and
 * the per-session ledger so a CLI source_uuid fold can be matched on reload.
 *
 * R1-2: buildUserMessage can do real file I/O for attachments. The turn is
 * snapshotted before the await and re-checked after it; if the turn changed,
 * closed, aborted, queued its result or left the steer window, the steer is
 * rejected rather than acknowledged with no way to settle it.
 *
 * No `origin` field is set and no origin.kind decision is made here — the
 * ledger plus source_uuid is the only provenance signal (R2-2 review).
 *
 * @param {object} params - {sessionId, runtimeSessionEpoch, steerId, message, attachments?}
 * @param {object} deps - {buildUserMessage(params, withAttachments, sessionId), appendSteer(sessionId, record)}
 * @returns {Promise<object>} {accepted:false,reason} or {accepted:true,steerId,steerUuid}
 */
export async function steerMessagePersistent(params, deps) {
  const requestedSessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
  const runtime = requestedSessionId
    ? (getRuntimeForSession(requestedSessionId) || getActiveTurnRuntime())
    : getActiveTurnRuntime();

  if (!runtime) return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
  if (runtime.closed) return { accepted: false, reason: STEER_REJECT.RUNTIME_CLOSED };
  if (runtime.abortRequested) return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
  if (!runtime.turnSink) return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
  if (runtime.turnSink.resultQueued) return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
  if (!runtime.steerWindowOpen) return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };

  // sessionId is the primary key when the caller knows it; the epoch must
  // always match, including the anonymous case before [SESSION_ID] lands.
  if ((requestedSessionId && !idsMatch(requestedSessionId, runtime.sessionId))
      || !idsMatch(params.runtimeSessionEpoch, runtime.runtimeSessionEpoch)) {
    return { accepted: false, reason: STEER_REJECT.SESSION_MISMATCH };
  }
  if (!isSteerCapable(runtime)) {
    return { accepted: false, reason: STEER_REJECT.UNSUPPORTED_CLI_VERSION };
  }
  // Host-side pre-checks (design §2.2): a malformed steerId or an oversized
  // attachment set is rejected with its contract code rather than silently
  // degraded, so the webview can surface the real reason.
  const rawSteerId = typeof params.steerId === 'string' ? params.steerId.trim() : '';
  if (!STEER_ID_PATTERN.test(rawSteerId)) {
    return { accepted: false, reason: STEER_REJECT.INVALID_STEER_ID };
  }
  // A malformed sessionId is rejected up front: it would otherwise surface as a
  // thrown ledger error (invalid path segment) after the turn gates passed.
  if (requestedSessionId && !SAFE_SESSION_ID_RE.test(requestedSessionId)) {
    return { accepted: false, reason: STEER_REJECT.INVALID_SESSION };
  }
  if (Array.isArray(params.attachments) && params.attachments.length > MAX_STEER_ATTACHMENTS) {
    return { accepted: false, reason: STEER_REJECT.ATTACHMENT_LIMIT };
  }
  if (typeof runtime.inputStream?.enqueue !== 'function' || typeof deps?.buildUserMessage !== 'function') {
    return { accepted: false, reason: STEER_REJECT.RUNTIME_CLOSED };
  }
  if (typeof deps?.appendSteer !== 'function') {
    return { accepted: false, reason: STEER_REJECT.RUNTIME_CLOSED };
  }

  ensureSteerMaps(runtime);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  // Snapshot the exact turn this steer targets before the async I/O.
  const sink = runtime.turnSink;
  const userMessage = await deps.buildUserMessage(params, hasAttachments, requestedSessionId || runtime.sessionId || '');
  if (runtime.turnSink !== sink || runtime.closed || runtime.abortRequested
      || sink.resultQueued || !runtime.steerWindowOpen) {
    return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
  }
  if (typeof runtime.inputStream?.enqueue !== 'function') {
    return { accepted: false, reason: STEER_REJECT.RUNTIME_CLOSED };
  }

  const uuid = randomUUID();
  userMessage.priority = 'next';
  userMessage.uuid = uuid;

  // rawSteerId was already validated above; reuse it for the ledger record.
  const steerId = rawSteerId;

  // Write the ledger BEFORE registering pendingSteers or enqueuing:
  //  - a ledger failure must not leave a phantom pending entry (that entry would
  //    later be settled as an undelivered receipt for a uuid the CLI never saw,
  //    and an error result would then dispose the runtime for nothing);
  //  - the anonymous case (no sessionId yet) must still inject, so the ledger
  //    write is skipped rather than throwing on an invalid sessionId.
  const ledgerSessionId = runtime.sessionId || requestedSessionId;
  if (ledgerSessionId) {
    await deps.appendSteer(ledgerSessionId, {
      steerUuid: uuid,
      steerId,
      // Prompt text is deliberately not recorded: the history reader needs
      // only the uuid, and a deleted session must not leave a copy of its
      // messages behind in the ledger (review item R4).
      timestamp: Date.now(),
    });
    // R1-2: the ledger write is real file I/O. Re-check the turn AFTER it — a
    // turn that ended in the meantime must not be enqueued, or the CLI would
    // run the steer as a new top-level turn while the host is told undelivered.
    if (runtime.turnSink !== sink || runtime.closed || runtime.abortRequested
        || sink.resultQueued || !runtime.steerWindowOpen) {
      return { accepted: false, reason: STEER_REJECT.NO_ACTIVE_TURN };
    }
    if (typeof runtime.inputStream?.enqueue !== 'function') {
      return { accepted: false, reason: STEER_REJECT.RUNTIME_CLOSED };
    }
  } else {
    logSteer('steering into an anonymous session before [SESSION_ID]; ledger record skipped');
  }

  runtime.pendingSteers.set(uuid, {
    steerId,
    steerUuid: uuid,
    enqueuedAt: Date.now(),
  });
  runtime.inputStream.enqueue(userMessage);
  return { accepted: true, steerId: params.steerId, steerUuid: uuid };
}

/**
 * Recognize the CLI's fold of an in-flight steer and emit the authoritative
 * `steer_result` receipt. The CLI persists a consumed steer as a
 * `queued_command` attachment whose `source_uuid` is the uuid we assigned in
 * steerMessagePersistent. Matching is strictly by that uuid — never by prompt
 * text, which would retire a fresh steer that happens to repeat an earlier
 * message. Non-steer queued commands (task notifications, CLI-native prompts)
 * are left alone.
 *
 * The receipt goes through emitDaemonEvent (runtime-lifecycle.js), which
 * writes straight to process.stdout._originalStdoutWrite. It must never go
 * through daemon.js's sendDaemonEvent: that would wrap the line with whatever
 * activeRequestId happens to be set and misdeliver the process-level event.
 *
 * @param {object} runtime - Owning runtime (pendingSteers / settledSteerUuids).
 * @param {object} msg - A message from the CLI stream.
 * @returns {boolean} True when this message folded a pending steer.
 */
export function tryFoldSteerFromAttachment(runtime, msg) {
  const attachment = msg?.attachment;
  if (!attachment || attachment.type !== 'queued_command') return false;
  if (attachment.commandMode !== 'prompt') return false;
  const sourceUuid = attachment.source_uuid;
  if (typeof sourceUuid !== 'string' || !sourceUuid) return false;
  if (!runtime || !(runtime.pendingSteers instanceof Map)) return false;
  if (!runtime.pendingSteers.has(sourceUuid)) return false;

  const record = runtime.pendingSteers.get(sourceUuid) || {};
  if (!markSettledSteer(runtime, sourceUuid)) return false;
  runtime.pendingSteers.delete(sourceUuid);

  emitDaemonEvent('steer_result', runtime.sessionId, {
    runtimeSessionEpoch: runtime.runtimeSessionEpoch,
    steerId: record.steerId,
    steerUuid: sourceUuid,
    rowUuid: msg.uuid,
    status: 'folded',
    atResult: false,
  });
  return true;
}

/**
 * Emit a terminal `undelivered` receipt for one pending steer. Both the
 * cancelled and the cancel-refused paths go through here: neither requeues the
 * message (design §2.4). A refused cancel means the CLI already dequeued the
 * uuid as its next top-level turn, so putting it back would run it twice.
 *
 * @returns {boolean} True when this call newly settled the uuid.
 */
function emitUndelivered(runtime, uuid, record, reason) {
  if (!markSettledSteer(runtime, uuid)) return false;
  runtime.pendingSteers.delete(uuid);
  emitDaemonEvent('steer_result', runtime.sessionId, {
    runtimeSessionEpoch: runtime.runtimeSessionEpoch,
    steerId: record?.steerId,
    steerUuid: uuid,
    status: 'undelivered',
    reason,
  });
  return true;
}

/**
 * Settle a steer as delivered when the CLI has already taken it (a refused
 * cancel means the uuid was dequeued into the live/next turn). Reporting
 * `undelivered` here would leave the webview row as `steered-failed`, inviting
 * a manual requeue that runs the same message twice; disposing the runtime
 * would also kill the very reply the CLI is already producing. The CLI's
 * `queued_command` fold frame can arrive after the result, so this is the only
 * authoritative signal available at result time.
 */
function emitFoldedAtResult(runtime, uuid, record) {
  if (!markSettledSteer(runtime, uuid)) return false;
  runtime.pendingSteers.delete(uuid);
  emitDaemonEvent('steer_result', runtime.sessionId, {
    runtimeSessionEpoch: runtime.runtimeSessionEpoch,
    steerId: record?.steerId,
    steerUuid: uuid,
    rowUuid: record?.rowUuid,
    status: 'folded',
    atResult: true,
  });
  return true;
}

/** Bound on one `cancelAsyncMessage` round trip (review round 2, item 7). */
export const STEER_CANCEL_TIMEOUT_MS = 5_000;

/**
 * Uuids the CLI reports as folded into this turn's result.
 *
 * `result.user_message_uuid` (singular) is the submitMessage uuid that
 * TRIGGERED the turn and never a steer, but SDK 0.3.311 also reports
 * `user_message_uuids` (plural) listing every queued message folded into the
 * turn. A steer uuid found there is authoritative evidence it was inserted.
 *
 * @param {object|null} resultMsg - The SDK result message.
 * @returns {Set<string>} Steer-relevant uuids folded into this turn.
 */
function foldedUuidsFromResult(resultMsg) {
  const uuids = new Set();
  const list = resultMsg?.user_message_uuids;
  if (Array.isArray(list)) {
    for (const value of list) {
      if (typeof value === 'string' && value) uuids.add(value);
    }
  }
  return uuids;
}

/**
 * Whether another CLI turn is queued behind this one.
 *
 * The SDK documents `cancel_async_message` as a no-op once a message is
 * "already dequeued for execution" and notes the drain loop starts the next
 * queued turn immediately. `queued_turn_count` tells us whether such a turn
 * follows, so a steer that missed the last tool round can be reported as
 * "delivered in the next turn" instead of "inserted into this one".
 */
function hasQueuedFollowUpTurn(resultMsg) {
  const count = resultMsg?.queued_turn_count;
  return typeof count === 'number' && Number.isFinite(count) && count > 0;
}

/**
 * Settle pending steers when the foreground turn reaches its `result`.
 *
 * Four outcomes per pending steer:
 *  - the result frame lists its uuid in `user_message_uuids` -> `folded`
 *    (authoritative: it was inserted into THIS turn);
 *  - `cancelAsyncMessage` returns true -> `undelivered reason:cancelled`;
 *  - the cancel is refused AND another CLI turn is queued -> `undelivered`
 *    with `reason:deferred_to_next_turn`, while `cliTurnInFlight` is marked
 *    so `waitForReaderQuiescent` does not let the next send absorb that
 *    turn's output (the #1410 one-behind shift). The UI shows "not delivered"
 *    and never auto-resends;
 *  - the cancel is refused with no follow-up turn -> `folded` (the CLI
 *    dequeued it into this turn's tail);
 *  - a thrown / timed-out cancel -> NO receipt (delivery unknown); the pending
 *    entry stays so a later authoritative fold or the `finally` sweep in
 *    executeTurn settles it as undelivered. Never a success badge.
 *
 * After every await we re-check the abort/close flags: if Stop landed during
 * the cancel loop, the abort path (D10) owns settlement and we defer to it.
 *
 * @param {object} runtime - Owning runtime.
 * @param {object|null} resultMsg - The SDK result message.
 * @returns {Promise<{needsDispose:boolean, deferredToAbort:boolean}>}
 */
export async function settleSteersOnResult(runtime, resultMsg = null) {
  ensureSteerMaps(runtime);
  const outcome = { needsDispose: false, deferredToAbort: false };
  if (!runtime) return outcome;

  const aborted = () => !!(runtime.abortRequested || runtime.abortPromise || runtime.closed);
  // Nothing to settle: this must be a pure no-op for every non-steer turn,
  // including a turn that raced a session switch / resetRuntime (runtime.closed).
  // Deferring here would make executeTurn throw 'Turn aborted' on an unrelated
  // turn's result (hard rule 3 / R1-6).
  if (runtime.pendingSteers.size === 0) return outcome;
  if (aborted()) {
    outcome.deferredToAbort = true;
    return outcome;
  }

  const foldedUuids = foldedUuidsFromResult(resultMsg);
  const followUpQueued = hasQueuedFollowUpTurn(resultMsg);

  for (const [uuid, record] of [...runtime.pendingSteers.entries()]) {
    if (hasSettledSteer(runtime, uuid)) continue;
    if (aborted()) {
      outcome.deferredToAbort = true;
      break;
    }

    // Authoritative evidence first: the result frame names this uuid as
    // folded into the turn, so no cancel call is needed (review round 2,
    // blocker 2).
    if (foldedUuids.has(uuid)) {
      emitFoldedAtResult(runtime, uuid, record);
      continue;
    }

    const cancel = runtime.query?.cancelAsyncMessage;
    // Three states, not two: a thrown OR timed-out cancel is a transport
    // error, so delivery is UNKNOWN. Treating it as a refused cancel folded
    // the steer and showed the user a success badge for a message that may
    // never have been taken. It stays unsettled (no receipt, no auto-resend)
    // until evidence tied to this uuid arrives.
    let cancellation = 'unknown';
    if (typeof cancel === 'function') {
      try {
        // The SDK resolves with a boolean (response.cancelled); do not inspect
        // r.cancelled — a wrapped object shape is not what this SDK returns.
        // A cancel that never answers must not wedge the turn past the stall
        // watchdog (review round 2, item 7).
        const cancelled = await withTimeout(
          Promise.resolve(cancel.call(runtime.query, uuid)),
          STEER_CANCEL_TIMEOUT_MS,
        );
        cancellation = cancelled === true ? 'cancelled' : 'refused';
      } catch {
        cancellation = 'unknown';
      }
    }

    if (aborted()) {
      outcome.deferredToAbort = true;
      break;
    }

    if (cancellation === 'cancelled') {
      // Cancellation succeeded: the CLI never took the steer. It is genuinely
      // undelivered and the row stays settled (never auto-requeued).
      emitUndelivered(runtime, uuid, record, 'cancelled');
    } else if (cancellation === 'refused') {
      if (followUpQueued) {
        // The cancel was refused because the CLI already dequeued the uuid,
        // and another turn is queued behind this one: the steer missed the
        // last tool round and runs as its own untracked turn. Mark the CLI
        // turn in flight so the next send cannot absorb its output, and
        // report it as NOT inserted into this turn.
        runtime.cliTurnInFlight = true;
        emitUndelivered(runtime, uuid, record, 'deferred_to_next_turn');
      } else {
        // Refused with no follow-up turn: the CLI dequeued it into this
        // turn's tail. That is a delivery, not a failure — reporting
        // `undelivered` here is what caused the message to be re-sent twice.
        emitFoldedAtResult(runtime, uuid, record);
      }
    }
    // 'unknown': no terminal receipt from a transport error. Keep the pending
    // entry and the uuid unsettled so a later authoritative fold/reject (or
    // executeTurn's finally sweep, which emits undelivered and disposes the
    // runtime) is the only thing that settles it. Never resend.
  }
  return outcome;
}

/**
 * Settle any still-pending steer with a terminal `undelivered` receipt. Used at
 * turn end (reader disconnect / stall) and at the next turn's start, so a
 * pending entry is never silently dropped (which would leave the webview row
 * stuck in `steering` until the TTL). Deduplicated via settledSteerUuids.
 *
 * @param {object|null} runtime
 * @param {string} reason - One of the STEER undelivered reasons.
 * @returns {boolean} True when at least one steer was newly settled.
 */
export function settleResidualPendingSteers(runtime, reason) {
  if (!runtime) return false;
  ensureSteerMaps(runtime);
  let settledAny = false;
  for (const [uuid, record] of [...runtime.pendingSteers.entries()]) {
    if (!markSettledSteer(runtime, uuid)) continue;
    runtime.pendingSteers.delete(uuid);
    settledAny = true;
    emitDaemonEvent('steer_result', runtime.sessionId, {
      runtimeSessionEpoch: runtime.runtimeSessionEpoch,
      steerId: record?.steerId,
      steerUuid: uuid,
      status: 'undelivered',
      reason,
    });
  }
  return settledAny;
}

/**
 * Settle every still-pending steer when the runtime is aborted. The process is
 * being destroyed, so each steer is `undelivered reason:aborted`. The shared
 * settledSteerUuids set deduplicates against folds/cancels already emitted by
 * D5/D7 on this runtime, so each uuid produces exactly one terminal receipt
 * even if result settlement and abort race (LOW-3).
 *
 * @param {object|null} runtime - Owning runtime.
 */
export function dumpPendingSteersAsUndeliveredOnAbort(runtime) {
  if (!runtime) return;
  ensureSteerMaps(runtime);
  for (const [uuid, record] of [...runtime.pendingSteers.entries()]) {
    // emitUndelivered marks settled (skipping already-settled uuids), removes
    // the pending entry and emits exactly one process-level undelivered event.
    emitUndelivered(runtime, uuid, record, 'aborted');
  }
}
