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
import { emitSteerResult } from './runtime-lifecycle.js';

/** Undelivered reasons for a steer that never entered the turn it targeted. */
export const STEER_UNDELIVERED = {
  CANCELLED: 'cancelled',
  ABORTED: 'aborted',
  /** The CLI dequeued it into its own following turn, not into this one. */
  DEFERRED_TO_NEXT_TURN: 'deferred_to_next_turn',
};

// Before a start, these states reject the command. A failed turn can also
// cancel an already consumed prompt, so never downgrade an earlier receipt.
const LIFECYCLE_UNDELIVERED_STATES = new Set(['cancelled', 'discarded', 'refused']);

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
  if (!(runtime.followUpSteers instanceof Map)) runtime.followUpSteers = new Map();
  if (!(runtime.settledSteerUuids instanceof Set)) runtime.settledSteerUuids = new Set();
}

/**
 * Reset foreground bookkeeping after the reader drains follow-up UUIDs. The window is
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
 * @returns {boolean} True when this attachment belongs to a steer, including a repeated signal.
 */
export function tryFoldSteerFromAttachment(runtime, msg) {
  const attachment = msg?.attachment;
  if (!attachment || attachment.type !== 'queued_command') return false;
  if (attachment.commandMode !== 'prompt') return false;
  const sourceUuid = attachment.source_uuid;
  if (typeof sourceUuid !== 'string' || !sourceUuid) return false;
  if (!runtime || !(runtime.pendingSteers instanceof Map)) return false;
  // A lifecycle frame may already have confirmed this UUID. Its attachment
  // still belongs to the local bubble and must not appear as a second row.
  if (hasSettledSteer(runtime, sourceUuid)) return true;
  const record = runtime.pendingSteers.get(sourceUuid) ?? runtime.followUpSteers?.get(sourceUuid);
  if (!record) return false;
  emitFolded(runtime, sourceUuid, record, false, msg.uuid);
  return true;
}

/**
 * The CLI can report a mid-turn fold without a queued_command attachment.
 * A queued command is still cancellable. Only its start or completion proves
 * consumption. After the foreground result, observeInterTurnSteer owns starts
 * because they then identify a separate turn.
 *
 * @returns {boolean} Whether this frame belongs to one of our steers.
 */
export function tryFoldSteerFromCommandLifecycle(runtime, msg) {
  if (msg?.type !== 'command_lifecycle') return false;
  const uuid = msg.command_uuid;
  if (typeof uuid !== 'string' || !uuid) return false;
  if (hasSettledSteer(runtime, uuid)) return true;
  if (!(runtime?.pendingSteers instanceof Map)) return false;
  const record = runtime.pendingSteers.get(uuid);
  if (!record) return false;

  // Stop owns the aborted receipt. EOF alone is not a cancellation.
  if (runtime.abortRequested || runtime.abortPromise) return true;
  if (msg.state === 'started' || msg.state === 'completed') {
    emitFolded(runtime, uuid, record, false);
  } else if (LIFECYCLE_UNDELIVERED_STATES.has(msg.state)) {
    emitUndelivered(runtime, uuid, record, msg.state);
  }
  return true;
}

function settleSteerDelivery(runtime, uuid, { keepStartedFollowUp = false } = {}) {
  if (!runtime || typeof uuid !== 'string' || !uuid) return;
  markSettledSteer(runtime, uuid);
  runtime.pendingSteers?.delete(uuid);
  if (keepStartedFollowUp && runtime.followUpSteers?.get(uuid)?.started) return;
  runtime.followUpSteers?.delete(uuid);
}

function liveSteerRecord(runtime, uuid, fallback = null) {
  return runtime?.pendingSteers?.get(uuid) ?? runtime?.followUpSteers?.get(uuid) ?? fallback;
}

function steerTerminalReceipt(record) {
  return record && typeof record === 'object' && record.terminalReceipt
    && typeof record.terminalReceipt === 'object'
    ? record.terminalReceipt
    : null;
}

function rememberSteerTerminalReceipt(record, receipt) {
  if (!record || typeof record !== 'object' || !receipt) return receipt;
  const existing = steerTerminalReceipt(record);
  if (existing) return existing;
  record.terminalReceipt = { ...receipt };
  return record.terminalReceipt;
}

/**
 * Emit one terminal receipt and only settle local bookkeeping once the receipt
 * is accepted by the output path. A queued receipt settles on delivery; a
 * rejected one stays pending so a repeated lifecycle frame can retry it.
 * The first reliable terminal fact is retained on the pending record so a
 * later backpressure failure or cleanup sweep cannot downgrade it.
 *
 * @returns {boolean} True when the receipt was accepted (directly or queued).
 */
function emitTerminalSteerReceipt(runtime, uuid, record, receipt, { keepStartedFollowUp = false } = {}) {
  if (hasSettledSteer(runtime, uuid)) return false;
  const liveRecord = liveSteerRecord(runtime, uuid, record);
  const effectiveReceipt = { ...rememberSteerTerminalReceipt(liveRecord, receipt) };
  let finalized = false;
  const isBoundedQueueFull = (reason) => reason === 'event_queue_full' || reason === 'receipt_queue_full';
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    settleSteerDelivery(runtime, uuid, { keepStartedFollowUp });
  };
  const onDropped = (reason) => {
    // A full bounded queue is short-term backpressure: keep the pending entry
    // so a later lifecycle frame or the turn-end sweep can retry it.
    if (!isBoundedQueueFull(reason)) finalize();
  };
  const result = emitSteerResult(runtime, effectiveReceipt, { onDelivered: finalize, onDropped });
  if (result?.accepted === false) {
    if (isBoundedQueueFull(result.reason)) return true;
    // No output path will ever accept this receipt. Release local pending
    // state so the runtime can be disposed, while the failure stays logged.
    finalize();
    return true;
  }
  if (result?.duplicate === true) return false;
  if (result?.queued !== true) finalize();
  return true;
}

function retryTerminalSteerReceipt(runtime, uuid, record, options = {}) {
  const receipt = steerTerminalReceipt(record);
  if (!receipt) return false;
  return emitTerminalSteerReceipt(runtime, uuid, record, receipt, options);
}

/**
 * Emit a terminal `undelivered` receipt for one pending steer. Both the
 * cancelled and deferred paths refer to delivery into the original turn.
 * The reason distinguishes a failure from confirmed separate execution.
 *
 * @returns {boolean} True when this call newly settled or queued the uuid.
 */
function emitUndelivered(runtime, uuid, record, reason, options = {}) {
  return emitTerminalSteerReceipt(runtime, uuid, record, {
    steerId: record?.steerId,
    steerUuid: uuid,
    status: 'undelivered',
    reason,
  }, options);
}

/** A lifecycle frame, attachment and result can all name the same fold. */
function emitFolded(runtime, uuid, record, atResult, rowUuid = record.rowUuid) {
  return emitTerminalSteerReceipt(runtime, uuid, record, {
    steerId: record.steerId,
    steerUuid: uuid,
    rowUuid,
    status: 'folded',
    atResult,
  });
}

/** Bound on one `cancelAsyncMessage` round trip (review round 2, item 7). */
export const STEER_CANCEL_TIMEOUT_MS = 5_000;

/**
 * UUIDs consumed by the time the CLI produced this reply or result.
 *
 * Use the plural list to confirm foreground folds. The singular field alone
 * can identify a turn's initiating command, including a separate follow-up.
 *
 * @param {object|null} msg - The SDK reply or result.
 * @returns {Set<string>} Steer-relevant uuids folded into this turn.
 */
function consumedUuids(msg) {
  const uuids = new Set();
  const list = msg?.user_message_uuids;
  if (Array.isArray(list)) {
    for (const value of list) {
      if (typeof value === 'string' && value) uuids.add(value);
    }
  }
  return uuids;
}

/** Resolve all listed UUIDs before any later lifecycle frame or asynchronous cancellation. */
function confirmConsumedSteers(runtime, msg, atResult) {
  if (!runtime?.pendingSteers?.size || runtime.abortRequested || runtime.abortPromise) return;
  if (!Array.isArray(msg?.user_message_uuids)) return;
  for (const uuid of consumedUuids(msg)) {
    const record = runtime.pendingSteers.get(uuid);
    if (record) emitFolded(runtime, uuid, record, atResult);
  }
}

/** Consume only steer-specific frames. The foreground result must still reach executeTurn. */
export function observeSteer(runtime, msg, foreground) {
  if (msg?.parent_tool_use_id) return false;
  if (!foreground) return observeInterTurnSteer(runtime, msg);
  if (msg?.type === 'command_lifecycle') return tryFoldSteerFromCommandLifecycle(runtime, msg);
  if (msg?.type === 'attachment') return tryFoldSteerFromAttachment(runtime, msg);
  // A reply can be the only evidence of consumption if the turn later fails.
  if ((msg?.type === 'result' || msg?.type === 'assistant' || msg?.type === 'stream_event')
      && msg.origin?.kind !== 'task-notification') {
    confirmConsumedSteers(runtime, msg, msg.type === 'result');
  }
  return false;
}

/**
 * The reader can pass the foreground result and even drain the next turn
 * while executeTurn is still awaiting cancellation. Observe both maps here.
 * Only a matching start/result confirms separate execution. Keep the UUID
 * reserved until its own result, even across unrelated background results.
 */
export function observeInterTurnSteer(runtime, msg) {
  if (runtime.abortRequested || runtime.abortPromise || msg?.parent_tool_use_id) return false;
  if (msg?.type === 'attachment') return tryFoldSteerFromAttachment(runtime, msg);
  if (!runtime.pendingSteers?.size && !runtime.followUpSteers?.size) return false;

  if (msg?.type === 'command_lifecycle' && LIFECYCLE_UNDELIVERED_STATES.has(msg.state)) {
    const uuid = msg.command_uuid;
    const record = runtime.pendingSteers?.get(uuid) ?? runtime.followUpSteers?.get(uuid);
    // A started follow-up already has its receipt and still owns its result.
    if (record) emitUndelivered(runtime, uuid, record, msg.state);
    return false;
  }

  const started = msg?.type === 'command_lifecycle' && msg.state === 'started';
  if (!started && msg?.type !== 'result') return false;
  const ids = started ? new Set([msg.command_uuid]) : consumedUuids(msg);
  if (!started && msg.user_message_uuid) ids.add(msg.user_message_uuid);
  for (const uuid of ids) {
    const record = runtime.pendingSteers?.get(uuid) ?? runtime.followUpSteers?.get(uuid);
    if (!record) continue;
    emitUndelivered(runtime, uuid, record, STEER_UNDELIVERED.DEFERRED_TO_NEXT_TURN,
      { keepStartedFollowUp: started });
    if (started) runtime.followUpSteers.set(uuid, { ...record, started: true });
    else runtime.followUpSteers.delete(uuid);
  }
  // Results still need normal inter-turn routing and activity cleanup.
  return false;
}

/**
 * Settle only UUIDs named in this result or successfully cancelled. A refused
 * cancellation can mean the CLI has already started its next turn, even when
 * queued_turn_count is zero. Reserve its output until the reader identifies it.
 * Transport failures remain pending for the turn-end disposal sweep.
 */
export async function settleSteersOnResult(runtime, resultMsg = null) {
  ensureSteerMaps(runtime);
  const outcome = { needsDispose: false, deferredToAbort: false };
  if (!runtime) return outcome;

  const aborted = () => !!(runtime.abortRequested || runtime.abortPromise);
  // Nothing to settle: this must be a pure no-op for every non-steer turn,
  // including a turn that raced a session switch / resetRuntime (runtime.closed).
  // Deferring here would make executeTurn throw 'Turn aborted' on an unrelated
  // turn's result (hard rule 3 / R1-6).
  if (runtime.pendingSteers.size === 0) return outcome;
  if (aborted()) {
    outcome.deferredToAbort = true;
    return outcome;
  }

  confirmConsumedSteers(runtime, resultMsg, true);

  for (const [uuid, record] of [...runtime.pendingSteers.entries()]) {
    if (hasSettledSteer(runtime, uuid)) continue;
    if (aborted()) {
      outcome.deferredToAbort = true;
      break;
    }

    // EOF can follow a valid queued result. Leave any unknown deliveries
    // for the disconnect sweep without turning the result into a Stop.
    if (runtime.closed) break;

    const initialRecord = liveSteerRecord(runtime, uuid, record);
    if (steerTerminalReceipt(initialRecord)) {
      // A folded/cancelled outcome already exists but its receipt is waiting
      // for output capacity. Retry that receipt instead of cancelling a steer
      // the CLI already confirmed.
      retryTerminalSteerReceipt(runtime, uuid, initialRecord);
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
        if (cancelled === true) cancellation = 'cancelled';
        if (cancelled === false) cancellation = 'refused';
      } catch {
        cancellation = 'unknown';
      }
    }

    if (aborted()) {
      outcome.deferredToAbort = true;
      break;
    }

    // The reader may have already observed this UUID during the await.
    if (hasSettledSteer(runtime, uuid)) continue;
    const settledRecord = liveSteerRecord(runtime, uuid, record);
    if (steerTerminalReceipt(settledRecord)) {
      retryTerminalSteerReceipt(runtime, uuid, settledRecord);
      continue;
    }
    if (cancellation === 'cancelled') {
      // Cancellation succeeded: the CLI never took the steer. It is genuinely
      // undelivered and the row stays settled (never auto-requeued).
      emitUndelivered(runtime, uuid, record, 'cancelled');
    } else if (cancellation === 'refused' && !runtime.closed) {
      // No receipt until a matching frame arrives. The UI's stream-end
      // backstop keeps the row unconfirmed and prevents an automatic retry.
      runtime.pendingSteers.delete(uuid);
      runtime.followUpSteers.set(uuid, { ...record, reservedAt: Date.now() });
    }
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
    const liveRecord = liveSteerRecord(runtime, uuid, record);
    const confirmedFolded = steerTerminalReceipt(liveRecord)?.status === 'folded';
    if (emitUndelivered(runtime, uuid, liveRecord, reason) && !confirmedFolded) settledAny = true;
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
    const liveRecord = liveSteerRecord(runtime, uuid, record);
    if (steerTerminalReceipt(liveRecord)) {
      // An abort must never downgrade a steer the CLI already confirmed folded.
      retryTerminalSteerReceipt(runtime, uuid, liveRecord);
      continue;
    }
    // emitUndelivered marks settled (skipping already-settled uuids), removes
    // the pending entry and emits exactly one process-level undelivered event.
    emitUndelivered(runtime, uuid, liveRecord, 'aborted');
  }
}
